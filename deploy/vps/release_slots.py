"""Move a shared database between two already prepared application containers."""

import asyncio
import hashlib
import json
import re

from release_router import save_marker, sync_directory
from release_sandbox import pinned_profile, split_sandbox
from release_telemetry import SHA

SLOTS = {3402: "viewport-witness", 3404: "viewport-witness-next"}
IMAGE_ID = re.compile(r"sha256:[a-f0-9]{64}")
CONTAINER_ID = re.compile(r"[a-f0-9]{64}")
FENCED = ["sh", "./serve-exclusive.sh"]
LEGACY = ["node", "dist/server.js"]


def error_fingerprint(state):
    return hashlib.sha256((state.get("Error") or "").encode()).hexdigest()


class WarmSlots:
    def __init__(self, run, readiness, pending, slots=None, volume="viewport-witness_vw-data"):
        self.run = run
        self.readiness = readiness
        self.pending = pending
        self.slots = SLOTS if slots is None else slots
        self.volume = volume

    async def inspect(self):
        output = await asyncio.to_thread(self.run, "docker", "inspect", "--type", "container",
                                         *self.slots.values(), timeout=2)
        rows = json.loads(output)
        if not isinstance(rows, list) or len(rows) != len(self.slots):
            raise RuntimeError("Both release slots must be prepared.")
        result = {}
        runtime = None
        profile = pinned_profile()
        for port, row in zip(self.slots, rows, strict=True):
            config, host, state = row["Config"], row["HostConfig"], row["State"]
            descriptor = {"port": port, "container": row["Id"], "image": row["Image"],
                          "sha": config["Labels"].get("org.opencontainers.image.revision", "")}
            command = config.get("Cmd")
            bindings = {"3000/tcp": [{"HostIp": "127.0.0.1", "HostPort": str(port)}]}
            mount = [m for m in row["Mounts"] if m["Destination"] == "/data"]
            env = sorted(value for value in config["Env"] if value.startswith(("DB_PATH=", "DATA_DIR=")))
            if (
                row["Name"] != "/" + self.slots[port] or not SHA.fullmatch(descriptor["sha"])
                or not CONTAINER_ID.fullmatch(descriptor["container"]) or not IMAGE_ID.fullmatch(descriptor["image"])
                or command not in (FENCED, LEGACY) or [row["Path"], *row["Args"]] != command
                or host["PortBindings"] != bindings or host["RestartPolicy"]["Name"] not in ("no", "")
                or not host["ReadonlyRootfs"] or host["Privileged"]
                or len(mount) != 1 or mount[0].get("Name") != self.volume
                or mount[0].get("Type") != "volume" or mount[0].get("RW") is not True
                or env != ["DATA_DIR=/data", "DB_PATH=/data/vw.db"]
                or state["Status"] not in ("created", "exited", "running")
                or state["Running"] != (state["Status"] == "running")
            ):
                raise RuntimeError("A release slot does not match its required runtime configuration.")
            # The slots may differ only in the pinned browser-sandbox hardening (release_sandbox.py).
            env, security = split_sandbox(config["Env"], host.get("SecurityOpt"), profile)
            settings = (sorted(env), config["User"], host["NetworkMode"], security or None,
                        *(host.get(key) for key in ("CapAdd", "CapDrop", "PidsLimit", "Memory",
                                                    "NanoCpus", "Init", "Sysctls")))
            if runtime is not None and settings != runtime:
                raise RuntimeError("The prepared release slots do not have matching runtime settings.")
            runtime = settings
            result[port] = {"release": descriptor, "command": command, "state": state}
        return result

    def reconcile_intent(self, inventory):
        try:
            intent = json.loads(self.pending.read_text(encoding="utf-8"))
        except FileNotFoundError:
            return
        target = inventory.get(intent.get("port"))
        if not target or target["release"]["container"] != intent.get("container"):
            raise RuntimeError("The container in the pending release operation changed.")
        state = target["state"]
        if intent.get("action") == "start":
            settled = state["StartedAt"] != intent.get("startedAt") or (
                state["Status"] in ("created", "exited") and bool(state.get("Error"))
                and error_fingerprint(state) != intent.get("errorFingerprint")
            )
        elif intent.get("action") == "stop":
            settled = state["Status"] == "exited" and state["StartedAt"] == intent.get("startedAt")
        else:
            settled = False
        if not settled:
            raise RuntimeError("A Docker transition is still unconfirmed.")
        self.pending.unlink()
        sync_directory(self.pending.parent)

    async def inventory(self):
        inventory = await self.inspect()
        self.reconcile_intent(inventory)
        return inventory

    @staticmethod
    def active(inventory):
        running = [slot for slot in inventory.values() if slot["state"]["Running"]]
        if len(running) > 1:
            raise RuntimeError("More than one release slot is running.")
        return running[0] if running else None

    async def current(self):
        active = self.active(await self.inventory())
        return active["release"] if active else None

    async def candidate(self, active, sha, image):
        matches = [slot for slot in (await self.inventory()).values()
                   if slot["release"]["port"] != active["port"] and slot["release"]["sha"] == sha
                   and slot["release"]["image"] == image and slot["command"] == FENCED
                   and not slot["state"]["Running"] and not slot["state"].get("Error")]
        if len(matches) != 1:
            raise RuntimeError("Prepare the exact fenced candidate in the other slot before cutover.")
        return matches[0]["release"]

    async def healthy(self, release):
        try:
            return (await self.current() == release and
                    await asyncio.to_thread(self.readiness, release["port"], 1))
        except (OSError, RuntimeError, ValueError):
            return False

    async def transition(self, target, action, command):
        release = target["release"]
        intent = {"port": release["port"], "container": release["container"], "action": action,
                  "startedAt": target["state"]["StartedAt"], "errorFingerprint": error_fingerprint(target["state"])}
        save_marker(self.pending, json.dumps(intent))
        try:
            await asyncio.to_thread(self.run, "docker", *command, release["container"], timeout=3)
        except RuntimeError:
            # A timed-out request may still have reached Docker. Reconcile from the observed container.
            pass
        try:
            async with asyncio.timeout(4):
                while self.pending.exists():
                    # Keep the intent until the exact container has moved, even across process restarts.
                    try:
                        self.reconcile_intent(await self.inspect())
                    except RuntimeError:
                        await asyncio.sleep(.1)
        except TimeoutError as error:
            raise RuntimeError("The exact Docker transition could not be verified.") from error

    async def replace(self, release):
        inventory = await self.inventory()
        target = inventory.get(release.get("port"))
        if not target or target["release"] != release or target["state"]["Running"]:
            raise RuntimeError("The exact prepared slot changed.")
        previous = self.active(inventory)
        if previous:
            await self.transition(previous, "stop", ("kill", "--signal=TERM"))
            if self.active(await self.inventory()) is not None:
                raise RuntimeError("The previous database owner did not exit.")
        refreshed = (await self.inventory()).get(release["port"])
        if not refreshed or refreshed["release"] != release or refreshed["state"]["Running"]:
            raise RuntimeError("The target slot changed before startup.")
        await self.transition(refreshed, "start", ("start",))
        try:
            async with asyncio.timeout(4):
                while not await self.healthy(release):
                    await asyncio.sleep(.1)
        except TimeoutError as error:
            raise RuntimeError("The exact prepared slot did not become ready.") from error
