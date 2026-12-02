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


LEASE = "/data/.rehearsal-writer.lock"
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


async def exchange(port, payload):
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    try:
        writer.write(payload)
        await writer.drain()
        return await response(reader)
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

    async def start(self, marker):
        launcher = f'echo "$$" > {PID}; exec "$@" >>/tmp/rehearsal-app.log 2>&1'
        application = 'node --input-type=module -e "$1" "$2"; exec node dist/server.js'
        await docker("exec", "-d", self.name, "sh", "-ec", launcher, "launcher",
                     *LOCK, "sh", "-ec", application, "application", SEED, marker)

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

    async def stop(self):
        await self.exec("sh", "-ec", f'kill -TERM "$(cat {PID})"')
        async with asyncio.timeout(4):
            await until(self.released)

    async def released(self):
        return await self.lease() == "0"


async def turn(relay, port, outgoing, incoming, marker, label):
    # Hold after admitting a write. Finish it before the outgoing database owner exits.
    reader, writer = await asyncio.open_connection("127.0.0.1", port)
    submission = feedback_request(label)
    try:
        writer.write(submission[:-1])
        await writer.drain()
        async with asyncio.timeout(10):
            await until(lambda: asyncio.sleep(0, result=relay.active == 1))
            started = asyncio.get_running_loop().time()
            relay.hold()
            async with asyncio.TaskGroup() as tasks:
                for _ in range(25):
                    tasks.create_task(verify_request(port, "previous-marker"))
                await until(lambda: asyncio.sleep(0, result=relay.pending == 25))
                writer.write(submission[-1:])
                await writer.drain()
                assert (await response(reader, 201))["status"] == "accepted"
                writer.close()
                await writer.wait_closed()
                await until(lambda: asyncio.sleep(0, result=relay.active == 0))
                await outgoing.stop()
                await incoming.start(marker)
                assert await outgoing.lease() == "75", "The old slot could reacquire the active writer lease."
                relay.upstream_port = incoming.port
                relay.resume()
            await verify_request(port, marker)
            assert (await exchange(port, submission))["status"] == "duplicate"
            return round(asyncio.get_running_loop().time() - started, 3)
    finally:
        writer.close()
        await writer.wait_closed()


async def rehearse(previous_image, candidate_image):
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
            assert await new.lease() == "75", "The candidate obtained the lease while the old app was serving."
            with tempfile.TemporaryDirectory(prefix=prefix) as folder:
                relay = ReleaseRouter(old.port, Path(folder) / "held", max_pending=256)
                server = await asyncio.start_server(relay.handle_client, "127.0.0.1", 0)
                async with server:
                    port = server.sockets[0].getsockname()[1]
                    await verify_request(port, "previous-marker")
                    promoted = await turn(relay, port, old, new, "candidate-marker", "Promotion handoff fixture")
                    rolled_back = await turn(relay, port, new, old, "rollback-marker", "Rollback handoff fixture")
                    await verify_request(port, "candidate-marker")
            await old.stop()
            proof = json.loads(await old.exec(*LOCK, "node", "--input-type=module", "-e", INTEGRITY))
            expected = ["candidate-marker", "previous-marker", "rollback-marker"]
            assert proof["check"] == "ok"
            assert [(row["id"], row["status"], row["idempotency_key"]) for row in proof["rows"]] == [
                (marker, "failed", marker) for marker in expected
            ]
            assert proof["feedback"] == [
                {"mode": "test", "label": "Promotion handoff fixture"},
                {"mode": "test", "label": "Rollback handoff fixture"},
            ]
            return {"cutoverSeconds": promoted, "rollbackSeconds": rolled_back, "heldRequests": 50,
                    "acceptedWritesDrained": 2, "duplicateWritesPrevented": 2,
                    "verifiedRows": len(expected)+len(proof["feedback"]), "integrity": proof["check"],
                    "fencedWriter": True, "database": "one disposable volume"}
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
