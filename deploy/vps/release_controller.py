"""Run one authorized ViewportWitness cutover or recover one interrupted cutover."""

import argparse
import asyncio
import datetime
import hashlib
import json
import os
import re
import socket
import sqlite3
import stat
import subprocess
from pathlib import Path

from release_switch import ReleaseSwitch
from release_telemetry import SHA, readiness

STATE = Path("/var/lib/viewport-witness-release-control")
CONTROL = "/run/viewport-witness-release-router/control.sock"
SITE = Path("/etc/nginx/sites-available/qa.honeygate.app")
APP = Path("/opt/viewport-witness")
BACKUP = Path("/var/lib/viewport-witness-backups/latest-success.json")
DATABASE = Path("/var/lib/docker/volumes/viewport-witness_vw-data/_data/vw.db")
IMAGE = "viewport-witness-viewport-witness:latest"
COMPOSE = ("docker", "compose", "--project-directory", str(APP), "-f", str(APP / "deploy/docker-compose.vps.yml"))
IMAGE_ID = re.compile(r"sha256:[a-f0-9]{64}")
IMAGE_FORMAT = '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}'


def run(*command, timeout=10):
    try:
        output = subprocess.run(command, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.SubprocessError) as error:
        raise RuntimeError(f"{command[0]} did not complete the release operation.") from error
    if output.returncode:
        raise RuntimeError(f"{command[0]} did not confirm the release operation.")
    return output.stdout.strip()


def route_connected():
    config = SITE.read_bytes()
    if re.findall(rb"^\s*proxy_pass\s+(\S+);", config, re.M) != [b"http://127.0.0.1:3403"]:
        return False
    try:
        proof = trusted_json(STATE / "route-proof.json")
        return proof.get("publicProbeVerified") is True and proof.get("configSha256") == hashlib.sha256(config).hexdigest()
    except (OSError, RuntimeError, ValueError):
        return False


def trusted_json(path):
    if path.is_symlink() or not path.is_file():
        raise RuntimeError("A regular release verification record is required.")
    metadata = path.stat()
    if metadata.st_uid != 0 or metadata.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
        raise RuntimeError("The release verification record has unexpected ownership.")
    return json.loads(path.read_text(encoding="utf-8"))


def valid_backup(record, now):
    completed = datetime.datetime.fromisoformat(record["completed_at"].replace("Z", "+00:00"))
    age = (now - completed).total_seconds()
    return (record.get("schema") == "viewport-witness-backup/v1" and 0 <= age <= 1800
            and record.get("full_r2_readback") is True and record.get("authenticated_decryption") is True
            and record.get("restored_integrity") == "ok")


def no_active_work(path=DATABASE):
    try:
        database = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)
        try:
            return database.execute("SELECT 1 FROM jobs WHERE status='running' OR settlement_state='settling' LIMIT 1").fetchone() is None
        finally:
            database.close()
    except (OSError, sqlite3.Error):
        return False


class SocketRelay:
    def request(self, command):
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(3)
            client.connect(CONTROL)
            client.sendall((command + "\n").encode("ascii"))
            with client.makefile("rb") as response:
                result = json.loads(response.readline(1000))
        if "error" in result:
            raise RuntimeError(result["error"])
        return result

    def status(self):
        return self.request("status")

    def hold(self, owner):
        return self.request("hold " + owner)

    def resume(self, owner):
        return self.request("resume " + owner)


class DockerBackend:
    async def current(self):
        running = await asyncio.to_thread(run, "docker", "ps", "--filter", "name=^/viewport-witness$", "--format", "{{.Names}}")
        if not running:
            return None
        template = '{{index .Config.Labels "org.opencontainers.image.revision"}} {{.Image}}'
        identity = await asyncio.to_thread(run, "docker", "inspect", "--format", template, "viewport-witness")
        fields = identity.split()
        if len(fields) != 2 or not SHA.fullmatch(fields[0]) or not IMAGE_ID.fullmatch(fields[1]):
            raise RuntimeError("The active container image could not be identified.")
        return {"sha": fields[0], "image": fields[1]}

    async def healthy(self, expected):
        try:
            return await self.current() == expected and await asyncio.to_thread(readiness)
        except (OSError, RuntimeError, subprocess.SubprocessError):
            return False

    @staticmethod
    def image_for(sha):
        if not SHA.fullmatch(sha):
            raise ValueError("Use an exact release revision.")
        ref = "viewport-witness:release-" + sha
        identity, actual_sha = run("docker", "image", "inspect", "--format", IMAGE_FORMAT, ref).split()
        if actual_sha != sha or not IMAGE_ID.fullmatch(identity):
            raise RuntimeError("The immutable release image could not be verified.")
        return identity

    async def replace(self, release):
        # Compose keeps the same volume, runtime settings, and loopback port.
        await self.pin_selected(release)
        await asyncio.to_thread(run, *COMPOSE, "up", "-d", "--no-build", "--no-deps",
                                "--force-recreate", "viewport-witness", timeout=12)
        for _ in range(25):
            if await self.healthy(release):
                return
            await asyncio.sleep(.2)
        raise RuntimeError("The exact image did not become ready.")

    async def pin_selected(self, release):
        image_id, sha = release["image"], release["sha"]
        if not IMAGE_ID.fullmatch(image_id) or not SHA.fullmatch(sha):
            raise ValueError("Use an immutable release image and its exact source revision.")
        found = await asyncio.to_thread(run, "docker", "image", "inspect", "--format", IMAGE_FORMAT, image_id)
        if found.split() != [image_id, sha]:
            raise RuntimeError("The pinned release artifact is unavailable.")
        await asyncio.to_thread(run, "docker", "tag", image_id, IMAGE)


async def operate(command, sha):
    relay = SocketRelay()
    backend = DockerBackend()
    if command == "status":
        active = await backend.current()
        return {"release": active, "routeConnected": route_connected(), "relay": relay.status(),
                "ready": bool(active and await backend.healthy(active))}
    # Holding a disconnected relay cannot drain the public service.
    if not route_connected():
        raise RuntimeError("The public route is not connected to the release relay.")
    switch = ReleaseSwitch(relay, backend, STATE / "switch.json", restore_configuration=backend.pin_selected)
    if command == "recover":
        return await switch.recover()
    active = await backend.current()
    if not active:
        raise RuntimeError("The active production release could not be identified.")
    plan = trusted_json(STATE / "approved" / (sha + ".json"))
    if (plan.get("candidate") != sha or plan.get("previous") != active["sha"] or plan.get("previousImage") != active["image"]
            or not isinstance(plan.get("independentReview"), str) or not plan["independentReview"].strip()):
        raise RuntimeError("The recorded release review does not match these two commits.")
    if plan.get("image") != await asyncio.to_thread(backend.image_for, sha):
        raise RuntimeError("The approved image changed.")
    if active["image"] != await asyncio.to_thread(backend.image_for, active["sha"]):
        raise RuntimeError("The pinned rollback artifact does not match the running image.")
    if not valid_backup(trusted_json(BACKUP), datetime.datetime.now(datetime.timezone.utc)):
        raise RuntimeError("A fresh, verified recovery copy is required.")
    return await switch.switch({"sha": sha, "image": plan["image"]}, ready_to_switch=lambda: asyncio.to_thread(no_active_work))


def main():
    import fcntl

    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["status", "switch", "recover"])
    parser.add_argument("--sha")
    options = parser.parse_args()
    if options.command == "switch" and not SHA.fullmatch(options.sha or ""):
        parser.error("Supply the exact approved release with --sha.")
    if os.geteuid() != 0:
        parser.error("Run using the project's authorized operations account.")
    if options.command == "status":
        print(json.dumps(asyncio.run(operate(options.command, options.sha))))
        return
    if not route_connected():
        parser.error("The public route is not connected to the release relay.")
    STATE.mkdir(mode=0o700, exist_ok=True)
    if STATE.is_symlink() or STATE.stat().st_uid != 0 or STATE.stat().st_mode & 0o077:
        parser.error("Release state must be a private directory owned by the operations account.")
    with (STATE / "run.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        print(json.dumps(asyncio.run(operate(options.command, options.sha))))


if __name__ == "__main__":
    main()
