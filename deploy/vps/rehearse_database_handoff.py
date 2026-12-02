"""Rehearse a fenced writer handoff between two disposable ViewportWitness slots."""

import argparse
import asyncio
import contextlib
import json
import tempfile
from pathlib import Path
from uuid import uuid4

from rehearse_release import docker, unused_port
from release_router import ReleaseRouter


LEASE = "/data/vw.db.service.lock"
PID = "/tmp/rehearsal-app.pid"
LOCK = ("flock", "-n", "-E", "75", "-F", LEASE)
SEED = """
import { JobStore } from './dist/db.js'
const store = new JobStore('/data/vw.db')
const id = process.argv[1]
store.init()
try {
  store.createJob({id, url:'https://example.invalid', idempotencyKey:id,
    expiresAt:Date.now()+3600000})
  store.updateJobStatus(id, 'failed', {error:'fixture'})
} finally { store.close() }
"""
INTEGRITY = """
import { DatabaseSync } from 'node:sqlite'
const db = new DatabaseSync('/data/vw.db', { readOnly: true })
const rows = db.prepare('SELECT id, status, idempotency_key FROM jobs ORDER BY id').all()
const feedback = db.prepare("SELECT mode, json_extract(body_json, '$.requestedChange') AS label FROM feedback ORDER BY label").all()
const check = db.prepare('PRAGMA integrity_check').get().integrity_check
console.log(JSON.stringify({rows,feedback,check}))
db.close()
"""


async def until(predicate):
    while not await predicate():
        await asyncio.sleep(.05)


async def response(reader, status=200):
    headers = await reader.readuntil(b"\r\n\r\n")
    assert headers.startswith(f"HTTP/1.1 {status} ".encode()), headers.splitlines()[0]
    return json.loads(await reader.read())


def feedback_request(label):
    body = json.dumps({"product": "service", "reason": "other",
                       "requestedChange": label, "purchaseIntent": "not_stated"}).encode()
    headers = (f"POST /v1/feedback HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n"
               f"Content-Type: application/json\r\nContent-Length: {len(body)}\r\n\r\n").encode()
    return headers + body


async def exchange(port, payload, status=200):
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    try:
        writer.write(payload)
        await writer.drain()
        return await response(reader, status)
    finally:
        writer.close()
        await writer.wait_closed()


async def verify_request(port, marker):
    payload = f"GET /v1/checks/{marker} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n".encode()
    reply = await exchange(port, payload)
    assert (reply["id"], reply["status"]) == (marker, "failed")


class Slot:
    def __init__(self, name, image):
        self.name = name
        self.image = image
        self.port = unused_port()

    async def provision(self, network, volume):
        await docker("run", "-d", "--rm", "--name", self.name, "--pull=never",
                     "--network", network, "--read-only", "--cap-drop", "ALL",
                     "--security-opt", "no-new-privileges", "--init", "--memory", "768m",
                     "--cpus", "1", "--pids-limit", "96", "--entrypoint", "sleep",
                     "--publish", f"127.0.0.1:{self.port}:3000",
                     "--mount", f"type=volume,src={volume},dst=/data",
                     "--tmpfs", "/tmp:rw,mode=1777,size=64m", "--env", "PAYMENT_MODE=test",
                     "--env", "ENABLE_MAINNET_PAYMENTS=false", "--env", "ENABLE_SOLANA_PAYMENTS=false",
                     self.image, "infinity")

    async def exec(self, *arguments):
        return await docker("exec", self.name, *arguments)

    async def lease(self):
        # The helper itself takes the lease only for the instant it probes it.
        return await self.exec("sh", "-c", 'flock -n -E 75 -F "$1" true; echo "$?"', "lease", LEASE)

    async def refusal_code(self):
        return await self.exec("sh", "-c", "sh ./serve-exclusive.sh 2>/tmp/rehearsal-refusal.log; echo $?")

    async def start(self, marker):
        if await self.lease() != "0":
            raise RuntimeError("The previous application still owns the shared database.")
        await self.exec(*LOCK, "node", "--input-type=module", "-e", SEED, marker)
        launcher = f'echo "$$" > {PID}; exec "$@" >>/tmp/rehearsal-app.log 2>&1'
        await docker("exec", "-d", self.name, "sh", "-ec", launcher, "launcher", "sh", "./serve-exclusive.sh")

        async def ready():
            try:
                async with asyncio.timeout(.5):
                    await verify_request(self.port, marker)
                    return True
            except (OSError, TimeoutError, asyncio.IncompleteReadError, AssertionError):
                return False

        try:
            async with asyncio.timeout(8):
                await until(ready)
        except TimeoutError as error:
            recent = await self.exec("tail", "-n", "12", "/tmp/rehearsal-app.log")
            raise RuntimeError(f"The fenced app could not serve its new database row.\n{recent}") from error

    async def stop(self, signal="TERM"):
        await self.exec("sh", "-ec", f'kill -"$1" "$(cat {PID})"', "stop", signal)
        async with asyncio.timeout(4):
            await until(self.released)

    async def released(self):
        return await self.lease() == "0"


async def turn(relay, port, outgoing, incoming, marker, label, recovery_marker=None):
    # Hold after admitting a write. Finish it before the outgoing database owner exits.
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    submission = feedback_request(label)
    queued = feedback_request(label + " queued")
    try:
        writer.write(submission[:-1])
        await writer.drain()
        async with asyncio.timeout(10):
            await until(lambda: asyncio.sleep(0, result=relay.active == 1))
            started = asyncio.get_running_loop().time()
            relay.hold()
            async with asyncio.TaskGroup() as tasks:
                waiting = [tasks.create_task(verify_request(port, "previous-marker")) for _ in range(24)]
                queued_write = tasks.create_task(exchange(port, queued, status=201))
                waiting.append(queued_write)
                await until(lambda: asyncio.sleep(0, result=relay.pending == len(waiting)))
                writer.write(submission[-1:])
                await writer.drain()
                accepted = (await response(reader, 201))["status"] == "accepted"
                assert accepted
                writer.close()
                await writer.wait_closed()
                await until(lambda: asyncio.sleep(0, result=relay.active == 0))
                await outgoing.stop()
                await incoming.start(marker)
                blocked = await outgoing.lease() == "75"
                assert blocked, "The active app did not fence the stopped slot."
                target = incoming
                if recovery_marker:
                    # Simulate a rejected candidate that terminates abruptly before admitting traffic.
                    await incoming.stop("KILL")
                    await outgoing.start(recovery_marker)
                    assert await incoming.lease() == "75"
                    target, marker = outgoing, recovery_marker
                relay.upstream_port = target.port
                relay.resume()
            await verify_request(port, marker)
            saved_queued = queued_write.result()["status"] == "accepted"
            assert saved_queued
            replays = [(await exchange(port, payload))["status"] for payload in (submission, queued)]
            assert replays == ["duplicate", "duplicate"]
            return {"seconds": round(asyncio.get_running_loop().time() - started, 3),
                    "held": sum(task.done() for task in waiting), "writes": accepted + saved_queued,
                    "duplicates": replays.count("duplicate"), "fenced": blocked}
    finally:
        writer.close()
        await writer.wait_closed()


async def rehearse(previous_image, candidate_image):
    if not __debug__:
        raise RuntimeError("Run this rehearsal with Python assertions enabled.")
    if previous_image == candidate_image:
        raise ValueError("Supply two distinct application images.")
    prefix = "peer-vw-db-" + uuid4().hex[:10]
    network, volume = prefix + "-net", prefix + "-db"
    old, new = Slot(prefix + "-old", previous_image), Slot(prefix + "-new", candidate_image)
    await docker("volume", "create", volume)
    try:
        await docker("network", "create", network)
        try:
            await old.provision(network, volume)
            await new.provision(network, volume)
            await old.start("previous-marker")
            refused = await new.refusal_code() == "75"
            assert refused, "The candidate startup did not respect the existing database owner."
            with tempfile.TemporaryDirectory(prefix=prefix) as folder:
                relay = ReleaseRouter(old.port, Path(folder) / "held", max_pending=256)
                server = await asyncio.start_server(relay.handle_client, "127.0.0.1", 0)
                async with server:
                    port = server.sockets[0].getsockname()[1]
                    await verify_request(port, "previous-marker")
                    promoted = await turn(relay, port, old, new, "candidate-marker", "Promotion handoff fixture")
                    rolled_back = await turn(relay, port, new, old, "rollback-marker", "Rollback handoff fixture")
                    await verify_request(port, "candidate-marker")
                    rejected = await turn(relay, port, old, new, "rejected-marker", "Rejected handoff fixture",
                                          recovery_marker="recovered-marker")
            await old.stop()
            proof = json.loads(await old.exec(*LOCK, "node", "--input-type=module", "-e", INTEGRITY))
            expected = ["candidate-marker", "previous-marker", "recovered-marker", "rejected-marker", "rollback-marker"]
            assert proof["check"] == "ok"
            assert [(row["id"], row["status"], row["idempotency_key"]) for row in proof["rows"]] == [
                (marker, "failed", marker) for marker in expected
            ]
            labels = ["Promotion handoff fixture", "Rejected handoff fixture", "Rollback handoff fixture"]
            assert proof["feedback"] == [{"mode": "test", "label": label + suffix}
                                         for label in labels for suffix in ("", " queued")]
            turns = (promoted, rolled_back, rejected)
            return {"cutoverSeconds": promoted["seconds"], "rollbackSeconds": rolled_back["seconds"],
                    "rejectedCandidateRecoverySeconds": rejected["seconds"],
                    "heldRequests": sum(turn["held"] for turn in turns),
                    "acceptedWrites": sum(turn["writes"] for turn in turns),
                    "duplicateWritesPrevented": sum(turn["duplicates"] for turn in turns),
                    "verifiedRows": len(expected)+len(proof["feedback"]), "integrity": proof["check"],
                    "fencedWriter": refused and all(turn["fenced"] for turn in turns), "database": "one disposable volume"}
        finally:
            for slot in (new, old):
                with contextlib.suppress(RuntimeError):
                    await docker("stop", "--time", "5", slot.name)
            await docker("network", "rm", network)
    finally:
        await docker("volume", "rm", volume)


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("previous")
    parser.add_argument("candidate")
    options = parser.parse_args()
    print(json.dumps(asyncio.run(rehearse(options.previous, options.candidate))))
