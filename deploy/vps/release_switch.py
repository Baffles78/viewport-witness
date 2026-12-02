"""Own the transition between two verified application images."""

import asyncio
import json
import os
from pathlib import Path
from uuid import uuid4
from release_router import sync_directory


class ReleaseSwitch:
    def __init__(self, router, backend, journal, drain_seconds=5):
        self.router = router
        self.backend = backend
        self.journal = Path(journal)
        self.drain_seconds = drain_seconds
        self.lock = asyncio.Lock()

    def record(self, previous, candidate, state):
        result = {"previous": previous, "candidate": candidate, "state": state}
        temporary = self.journal.with_name(self.journal.name + "." + uuid4().hex)
        with temporary.open("x", encoding="utf-8") as stream:
            json.dump(result, stream)
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(self.journal)
        sync_directory(self.journal.parent)
        return result

    async def finish(self, previous, candidate, state, expected):
        if await self.backend.current() != expected or not await self.backend.healthy(expected):
            raise RuntimeError("The expected release is not serving.")
        result = self.record(previous, candidate, state)
        self.router.resume()
        return result

    async def drain(self):
        async with asyncio.timeout(self.drain_seconds):
            while self.router.status()["active"]:
                await asyncio.sleep(0.05)

    async def restore(self, previous, candidate):
        try:
            if await self.backend.current() != previous:
                await self.drain()
                await self.backend.replace(previous)
            return await self.finish(previous, candidate, "rolled-back", previous)
        except (OSError, RuntimeError, TimeoutError):
            self.router.hold()
            return self.record(previous, candidate, "rollback-unverified")

    async def switch(self, candidate):
        async with self.lock:
            if self.journal.exists():
                saved = json.loads(self.journal.read_text(encoding="utf-8"))
                if saved["state"] in {"holding", "switching", "rollback-unverified"}:
                    raise RuntimeError("Recover the interrupted release before starting another.")
            if self.router.status()["held"]:
                raise RuntimeError("The release relay is already held.")
            previous = await self.backend.current()
            if not previous or previous == candidate or not await self.backend.healthy(previous):
                raise RuntimeError("An exact, healthy previous release is required.")
            self.record(previous, candidate, "holding")
            self.router.hold()
            try:
                await self.drain()
            except TimeoutError:
                try:
                    return await self.finish(previous, candidate, "drain-timed-out", previous)
                except (OSError, RuntimeError, TimeoutError):
                    return await self.restore(previous, candidate)
            self.record(previous, candidate, "switching")
            try:
                await self.backend.replace(candidate)
                return await self.finish(previous, candidate, "switched", candidate)
            except (OSError, RuntimeError, TimeoutError):
                return await self.restore(previous, candidate)

    async def recover(self):
        async with self.lock:
            if not self.journal.exists():
                return {"state": "held" if self.router.status()["held"] else "idle"}
            saved = json.loads(self.journal.read_text(encoding="utf-8"))
            previous, candidate, state = saved["previous"], saved["candidate"], saved["state"]
            if state in {"switched", "rolled-back", "drain-timed-out"}:
                if self.router.status()["held"]:
                    expected = candidate if state == "switched" else previous
                    try:
                        return await self.finish(previous, candidate, state, expected)
                    except (OSError, RuntimeError, TimeoutError):
                        return await self.restore(previous, candidate)
                return saved
            self.router.hold()
            return await self.restore(previous, candidate)
