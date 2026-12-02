"""Exercise cutover and rollback with two images and a disposable, shared database."""

import argparse
import asyncio
import contextlib
import json
import socket
import subprocess
import tempfile
from pathlib import Path
from uuid import uuid4

from release_router import ReleaseRouter
from release_switch import ReleaseSwitch


async def docker(*arguments):
    result = await asyncio.to_thread(subprocess.run, ["docker", *arguments],
                                     capture_output=True, text=True, timeout=30)
    if result.returncode:
        raise RuntimeError(result.stderr.strip()[:250] or f"Docker returned {result.returncode}")
    return result.stdout.strip()


def unused_port():
    with socket.socket() as local:
        local.bind(("127.0.0.1", 0))
        return local.getsockname()[1]


async def request(port, timeout=24):
    async with asyncio.timeout(timeout):
        reader, writer = await asyncio.open_connection("127.0.0.1", port)
        try:
            writer.write(b"GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n")
            await writer.drain()
            line = await reader.readline()
            await reader.read()
            return line.startswith(b"HTTP/1.1 200 ")
        finally:
            writer.close()


class TestBackend:
    def __init__(self, name, port, volume, network, images):
        self.name = name
        self.port = port
        self.volume = volume
        self.network = network
        self.images = images
        self.reject = set()
        self.replacements = []

    async def current(self):
        rows = await docker("ps", "--filter", "name=^/" + self.name + "$", "--format", "{{.Image}}")
        return rows if rows in self.images else None

    async def healthy(self, expected):
        return expected not in self.reject and await request(self.port)

    async def replace(self, image):
        if image not in self.images:
            raise RuntimeError("Image is outside the rehearsal.")
        if await self.current():
            await docker("stop", "--time", "5", self.name)
        self.replacements.append(image)
        await docker("run", "--detach", "--rm", "--name", self.name, "--pull=never",
                     "--network", self.network, "--read-only", "--cap-drop", "ALL",
                     "--security-opt", "no-new-privileges", "--init", "--memory", "640m",
                     "--cpus", "1", "--pids-limit", "96",
                     "--publish", f"127.0.0.1:{self.port}:3000",
                     "--mount", f"type=volume,src={self.volume},dst=/data",
                     "--tmpfs", "/tmp:rw,mode=1777,size=64m", "--env", "PAYMENT_MODE=test",
                     "--env", "ENABLE_MAINNET_PAYMENTS=false", "--env", "ENABLE_SOLANA_PAYMENTS=false", image)
        for _ in range(36):
            try:
                if await request(self.port, timeout=1):
                    return
            except (OSError, TimeoutError):
                pass
            await asyncio.sleep(0.15)
        raise RuntimeError("The private backend could not serve.")


async def rehearse(previous, candidate):
    if previous == candidate:
        raise RuntimeError("Use two distinct images.")
    prefix = "peer-vw-handoff-" + uuid4().hex[:10]
    backend = TestBackend(prefix + "-api", unused_port(), prefix + "-db", prefix + "-net", (previous, candidate))
    await docker("volume", "create", backend.volume)
    try:
        # The service is bound to the host loopback only and runs with test payment settings.
        await docker("network", "create", backend.network)
        try:
            with tempfile.TemporaryDirectory(prefix=prefix) as folder:
                return await exercise(backend, Path(folder), previous, candidate)
        finally:
            with contextlib.suppress(RuntimeError):
                await docker("stop", "--time", "3", backend.name)
            await docker("network", "rm", backend.network)
    finally:
        await docker("volume", "rm", backend.volume)


async def exercise(backend, folder, previous, candidate):
    await backend.replace(previous)
    router = ReleaseRouter(backend.port, folder / "held")
    switch = ReleaseSwitch(router, backend, folder / "receipt.json")
    listener = await asyncio.start_server(router.handle_client, "127.0.0.1", 0)
    port = listener.sockets[0].getsockname()[1]
    attempts = []
    stopped = asyncio.Event()

    async def probe():
        while not stopped.is_set():
            started = asyncio.get_running_loop().time()
            try:
                succeeded = await request(port)
            except (OSError, TimeoutError):
                succeeded = False
            attempts.append((succeeded, asyncio.get_running_loop().time() - started))
            await asyncio.sleep(0.025)

    async with listener:
        traffic = asyncio.create_task(probe())
        try:
            await asyncio.sleep(0.3)
            backend.reject.add(candidate)
            rejected = await switch.switch(candidate)
            backend.reject.clear()
            promoted = await switch.switch(candidate)
            await asyncio.sleep(0.3)
        finally:
            stopped.set()
            await traffic
    assert rejected["state"] == "rolled-back" and promoted["state"] == "switched"
    assert len(attempts) >= 10 and all(succeeded for succeeded, _ in attempts)
    return {"requests": len(attempts), "failures": 0, "rollback": rejected["state"],
            "promotion": promoted["state"], "longestSeconds": round(max(t for _, t in attempts), 3)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("previous")
    parser.add_argument("candidate")
    arguments = parser.parse_args()
    print(json.dumps(asyncio.run(rehearse(arguments.previous, arguments.candidate))))
