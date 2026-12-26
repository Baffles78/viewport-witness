"""Run one authorized ViewportWitness cutover or recover one interrupted cutover."""

import argparse
import asyncio
import datetime
import errno
import hashlib
import json
import os
import re
import socket
import sqlite3
import stat
import struct
import subprocess
from pathlib import Path

from paid_retention import payment_aware, required_policy, rollback_gate
from release_switch import ReleaseSwitch
from release_slots import IMAGE_ID, SLOTS, WarmSlots
from release_telemetry import SHA, readiness

STATE = Path("/var/lib/viewport-witness-release-control")
CONTROL = "/run/viewport-witness-release-router/control.sock"
HOLD_MARKER = Path("/var/lib/viewport-witness-release-router/held")
SITE = Path("/etc/nginx/sites-available/qa.honeygate.app")
APP = Path("/opt/viewport-witness")
BACKUP = Path("/var/lib/viewport-witness-backups/latest-success.json")
DATABASE = Path("/var/lib/docker/volumes/viewport-witness_vw-data/_data/vw.db")
IMAGE = "viewport-witness-viewport-witness:latest"
COMPOSE = ("docker", "compose", "--project-directory", str(APP), "-f", str(APP / "deploy/docker-compose.vps.yml"))
IMAGE_FORMAT = '{{.Id}} {{index .Config.Labels "org.opencontainers.image.revision"}}'
RELAY_UNIT = "viewport-witness-release-router.service"


def run(*command, timeout=10):
    try:
        output = subprocess.run(command, capture_output=True, text=True, timeout=timeout)
    except (OSError, subprocess.SubprocessError) as error:
        raise RuntimeError(f"{command[0]} did not complete the release operation.") from error
    if output.returncode:
        raise RuntimeError(f"{command[0]} did not confirm the release operation.")
    return output.stdout.strip()


def relay_config(config):
    upstreams = re.findall(rb"^\s*proxy_pass\s+(\S+);", config, re.M)
    relay = b"http://127.0.0.1:3403"
    if upstreams == [relay]:
        # Installed vhosts from before the dedicated webhook route.
        return b"location = /launch-check/stripe/webhook" not in config
    webhook = re.search(rb"location = /launch-check/stripe/webhook\s*\{([^{}]*)\}", config)
    return (upstreams == [relay, relay] and webhook is not None
            and re.search(rb"^\s*proxy_pass\s+http://127\.0\.0\.1:3403;", webhook[1], re.M) is not None)


def relay_on_disk():
    try:
        return relay_config(SITE.read_bytes())
    except OSError:
        return False


def route_connected():
    try:
        config = SITE.read_bytes()
        if not relay_config(config):
            return False
        proof = trusted_json(STATE / "route-proof.json")
        return proof.get("publicProbeVerified") is True and proof.get("configSha256") == hashlib.sha256(config).hexdigest()
    except (OSError, RuntimeError, ValueError):
        return False


def trusted_directory(path):
    metadata = path.stat()
    if path.is_symlink() or metadata.st_uid != 0 or not stat.S_ISDIR(metadata.st_mode) or metadata.st_mode & 0o022:
        raise RuntimeError("A trusted operations directory is required.")


def trusted_json(path):
    trusted_directory(path.parent)
    if path.is_symlink() or not path.is_file():
        raise RuntimeError("A regular release verification record is required.")
    metadata = path.stat()
    if metadata.st_uid != 0 or metadata.st_mode & (stat.S_IWGRP | stat.S_IWOTH):
        raise RuntimeError("The release verification record has unexpected ownership.")
    return json.loads(path.read_text(encoding="utf-8"))


def valid_backup(record, now):
    try:
        completed = datetime.datetime.fromisoformat(record["completed_at"].replace("Z", "+00:00"))
        age = (now - completed).total_seconds()
    except (AttributeError, KeyError, TypeError, ValueError):
        return False
    return (record.get("schema") == "viewport-witness-backup/v1" and 0 <= age <= 1800
            and record.get("online_sqlite_backup") is True and record.get("full_r2_readback") is True
            and record.get("authenticated_decryption") is True
            and record.get("restored_integrity") == "ok")


def database_ready(path=DATABASE):
    try:
        database = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=1)
        try:
            database.execute("BEGIN")
            active = database.execute(
                "SELECT 1 FROM jobs WHERE status IN ('queued','running','retryable','payment_pending') "
                "OR settlement_state IN ('settling','unknown') LIMIT 1"
            ).fetchone()
            schema = database.execute("SELECT type,name,sql FROM sqlite_master ORDER BY type,name").fetchall()
            return active is None, hashlib.sha256(json.dumps(schema).encode()).hexdigest()
        finally:
            database.close()
    except (OSError, sqlite3.Error):
        return False, None


class SocketRelay:
    def request(self, command):
        path = Path(CONTROL)
        parent = path.parent.stat()
        location = path.stat()
        if path.is_symlink() or path.parent.is_symlink() or not stat.S_ISSOCK(location.st_mode) or (
                parent.st_uid != location.st_uid or parent.st_mode & 0o077 or location.st_mode & 0o077):
            raise RuntimeError("The relay control socket is not private.")
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
            client.settimeout(3)
            client.connect(CONTROL)
            credentials = client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize("3i"))
            pid, uid, _ = struct.unpack("3i", credentials)
            expected_pid = int(run("systemctl", "show", RELAY_UNIT, "-p", "MainPID", "--value"))
            if pid != expected_pid or uid != location.st_uid:
                raise RuntimeError("The expected supervised release relay did not answer.")
            client.sendall((command + "\n").encode("ascii"))
            with client.makefile("rb") as response:
                result = json.loads(response.readline(1000))
        if "error" in result:
            raise RuntimeError(result["error"])
        return result

    def status(self):
        result = self.request("status")
        if not self.has_owned_holds(result):
            raise RuntimeError("Install the release relay with per-transaction hold ownership.")
        return result

    @staticmethod
    def has_owned_holds(result):
        return "holder" in result and (result["holder"] is not None) == result.get("held")

    def hold(self, owner):
        if not re.fullmatch(r"[a-f0-9]{32}", owner):
            raise ValueError("Use the transaction's release owner.")
        return self.request("hold " + owner)

    def resume(self, owner):
        if not re.fullmatch(r"[a-f0-9]{32}", owner):
            raise ValueError("Use the transaction's release owner.")
        return self.request("resume " + owner)

    def resume_release(self, owner, release):
        port = release["port"]
        current = self.status()
        if not current["held"]:
            if current.get("upstreamPort") != port:
                raise RuntimeError("The relay is already admitting traffic to a different slot.")
            return
        if current.get("upstreamPort") == port:
            result = self.resume(owner)
        else:
            if not re.fullmatch(r"[a-f0-9]{32}", owner) or port not in SLOTS:
                raise ValueError("Use the transaction's owner and an approved release slot.")
            result = self.request(f"resume-at {owner} {port}")
        if result.get("upstreamPort") != port or result.get("held") is not False:
            raise RuntimeError("Traffic did not resume at the verified slot.")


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
        fields = run("docker", "image", "inspect", "--format", IMAGE_FORMAT, ref).split()
        if len(fields) != 2 or fields[1] != sha or not IMAGE_ID.fullmatch(fields[0]):
            raise RuntimeError("The immutable release image could not be verified.")
        return fields[0]

    async def replace(self, release):
        # Compose keeps the same volume, runtime settings, and loopback port.
        await self.pin_selected(release)
        await asyncio.to_thread(run, *COMPOSE, "up", "-d", "--no-build", "--no-deps",
                                "--force-recreate", "viewport-witness", timeout=130)
        deadline = asyncio.get_running_loop().time() + 10
        while asyncio.get_running_loop().time() < deadline:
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


def retention_block(sha):
    """Why rolling back to this source revision would endanger paid reports, or None."""
    return rollback_gate(payment_aware(sha, APP), DATABASE)


def release_plan_matches(plan, previous, candidate):
    if (plan.get("previous"), plan.get("previousImage"), plan.get("candidate"), plan.get("image")) != (
            previous["sha"], previous["image"], candidate["sha"], candidate["image"]):
        return False
    return "port" not in previous or (
        plan.get("previousContainer") == previous["container"]
        and plan.get("candidateContainer") == candidate.get("container")
    )


async def operate(command, sha):
    relay = SocketRelay()
    relay_status = relay.request("status")
    warm = "upstreamPort" in relay_status
    if warm and (relay_status.get("slots") != sorted(SLOTS) or relay_status["upstreamPort"] not in SLOTS):
        raise RuntimeError("The relay's configured release slots could not be verified.")
    journal = STATE / "switch.json"
    if not warm and journal.exists() and "port" in json.loads(journal.read_text(encoding="utf-8"))["previous"]:
        raise RuntimeError("Restore the two-slot relay configuration before operating this release.")
    backend = WarmSlots(run, readiness, STATE / "docker-intent.json") if warm else DockerBackend()
    if command == "status":
        active = await backend.current()
        aligned = active and (not warm or active["port"] == relay_status["upstreamPort"])
        return {"release": active, "routeConnected": route_connected(), "relay": relay_status,
                "relaySupportsOwnedHolds": relay.has_owned_holds(relay_status),
                "ready": bool(aligned and await backend.healthy(active))}
    async def can_restore(previous, candidate):
        plan = trusted_json(STATE / "approved" / (candidate["sha"] + ".json"))
        if not release_plan_matches(plan, previous, candidate):
            return False
        if await asyncio.to_thread(retention_block, previous["sha"]):
            return False
        idle, schema = await asyncio.to_thread(database_ready)
        # Before the candidate first starts the volume has the approved schema; once it has migrated the
        # volume, a rollback sees the migrated schema, which the plan records separately.
        approved = {plan.get("schemaSha256"), plan.get("migratedSchemaSha256")} - {None}
        return idle and schema in approved

    switch = ReleaseSwitch(relay, backend, journal,
                           restore_configuration=None if warm else backend.pin_selected, can_restore=can_restore,
                           resume_release=relay.resume_release if warm else None)
    if command == "recover":
        return await switch.recover(allow_replace=relay_on_disk())
    # Holding a disconnected relay cannot drain the public service.
    if not route_connected():
        raise RuntimeError("The public route is not connected to the release relay.")
    relay.status()
    active = await backend.current()
    if not active:
        raise RuntimeError("The active production release could not be identified.")
    if warm and active["port"] != relay_status["upstreamPort"]:
        raise RuntimeError("The selected traffic slot does not match the active application.")
    if command == "rollback":
        saved = json.loads(journal.read_text(encoding="utf-8"))
        # Only the exact release this controller switched to, still serving, can be blocked this way;
        # anything else falls through to the normal rollback checks, which reject it.
        blocked = None
        if saved["state"] == "switched" and saved["candidate"].get("sha") == sha and active == saved["candidate"]:
            blocked = await asyncio.to_thread(retention_block, saved["previous"]["sha"])
        if blocked:
            # Never start a build that cannot keep paid reports. Close paid ingress and fix forward.
            return {**saved, "state": "rollback-blocked", "reason": blocked}
        return await switch.rollback(sha, ready_to_rollback=can_restore)
    plan = trusted_json(STATE / "approved" / (sha + ".json"))
    if (plan.get("candidate") != sha or plan.get("previous") != active["sha"] or plan.get("previousImage") != active["image"]
            or not isinstance(plan.get("independentReview"), str) or not plan["independentReview"].strip()
            or not isinstance(plan.get("schemaSha256"), str) or not re.fullmatch(r"[a-f0-9]{64}", plan["schemaSha256"])):
        raise RuntimeError("The recorded release review does not match these two commits.")
    if not isinstance(plan.get("migratedSchemaSha256"), str) or not re.fullmatch(r"[a-f0-9]{64}", plan["migratedSchemaSha256"]):
        # Equal to schemaSha256 when the candidate does not change the schema.
        raise RuntimeError("The plan must record the schema hash expected after the candidate has migrated the volume.")
    if plan.get("image") != await asyncio.to_thread(DockerBackend.image_for, sha):
        raise RuntimeError("The approved image changed.")
    if active["image"] != await asyncio.to_thread(DockerBackend.image_for, active["sha"]):
        raise RuntimeError("The pinned rollback artifact does not match the running image.")
    aware = await asyncio.to_thread(payment_aware, active["sha"], APP)
    if plan.get("rollbackPolicy") != required_policy(aware):
        raise RuntimeError("The release plan must record the rollback policy that matches the previous release.")
    if not aware and not (isinstance(plan.get("rollbackException"), str) and plan["rollbackException"].strip()):
        # A previous build that is not payment-aware is an exception to the rollback rule on issue #150.
        raise RuntimeError("A rollback image that is not payment-aware needs the recorded decision in rollbackException.")
    blocked = await asyncio.to_thread(retention_block, active["sha"])
    if blocked:
        raise RuntimeError("The previous release is not a safe rollback target: " + blocked)
    # The image about to start must keep paid reports safe too: an approved older build is refused.
    blocked = await asyncio.to_thread(retention_block, sha)
    if blocked:
        raise RuntimeError("The candidate cannot be started on this volume: " + blocked)
    candidate = await backend.candidate(active, sha, plan["image"]) if warm else {"sha": sha, "image": plan["image"]}
    if not release_plan_matches(plan, active, candidate):
        raise RuntimeError("The prepared containers do not match the approved release.")
    backup = trusted_json(BACKUP)
    if not valid_backup(backup, datetime.datetime.now(datetime.timezone.utc)) or (
            plan.get("backupCiphertextSha256") != backup.get("ciphertext_sha256")
            or not re.fullmatch(r"[a-f0-9]{64}", backup.get("ciphertext_sha256", ""))):
        raise RuntimeError("A fresh, verified recovery copy is required.")

    async def verified_idle():
        idle, schema = await asyncio.to_thread(database_ready)
        # Repeated after the relay is held and drained: a paid job can finish after the early checks.
        safe = not await asyncio.to_thread(retention_block, active["sha"]) and not await asyncio.to_thread(
            retention_block, sha)
        return (idle and safe and schema == plan["schemaSha256"] and await backend.current() == active
                and valid_backup(backup, datetime.datetime.now(datetime.timezone.utc)))

    ready = await verified_idle()
    if command == "preflight":
        return {"approvedImage": plan["image"], "candidate": sha, "ready": ready,
                "rollbackPolicy": plan["rollbackPolicy"]}
    if not ready:
        return {"state": "active-work"}
    return await switch.switch(candidate, ready_to_switch=verified_idle)


def recovery_needed(journal, marker):
    try:
        saved = json.loads(journal.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return False
    except (OSError, ValueError):
        return True
    if not isinstance(saved, dict) or saved.get("state") not in ("switched", "rolled-back", "drain-timed-out", "active-work"):
        return True
    if saved.get("trafficConfirmed") is False:
        return True
    try:
        return marker.read_text(encoding="utf-8").strip() == saved.get("owner")
    except FileNotFoundError:
        return False
    except (OSError, ValueError):
        return True


def outcome_exit_code(command, result):
    state = result.get("state")
    if state in {"rollback-unverified", "recovery-unverified"}:
        return 1
    if command == "preflight" and not result.get("ready"):
        return 75
    if command == "switch" and state != "switched":
        return 75 if state in {"active-work", "drain-timed-out"} else 1
    if command == "rollback" and state != "rolled-back":
        return 75 if state == "rollback-deferred" else 1
    return 0


def main():
    import fcntl

    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=["status", "preflight", "switch", "rollback", "recover", "recovery-needed"])
    parser.add_argument("--sha")
    options = parser.parse_args()
    if options.command in ("preflight", "switch", "rollback") and not SHA.fullmatch(options.sha or ""):
        parser.error("Supply the exact approved release with --sha.")
    if os.geteuid() != 0:
        parser.error("Run using the project's authorized operations account.")
    if options.command == "recovery-needed":
        return 0 if recovery_needed(STATE / "switch.json", HOLD_MARKER) else 1
    if options.command == "status":
        print(json.dumps(asyncio.run(operate(options.command, options.sha))))
        return
    STATE.mkdir(mode=0o700, exist_ok=True)
    if STATE.is_symlink() or STATE.stat().st_uid != 0 or STATE.stat().st_mode & 0o077:
        parser.error("Release state must be a private directory owned by the operations account.")
    if options.command != "recover" and not route_connected():
        parser.error("The public route is not connected to the release relay.")
    with (STATE / "run.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            if error.errno not in {errno.EACCES, errno.EAGAIN}:
                raise
            print(json.dumps({"state": "busy"}))
            return 0 if options.command == "recover" else 75
        result = asyncio.run(operate(options.command, options.sha))
        print(json.dumps(result))
        return outcome_exit_code(options.command, result)


if __name__ == "__main__":
    raise SystemExit(main())
