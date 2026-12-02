"""Own the transition between two verified application images."""

import asyncio
import json
import os
from pathlib import Path
from uuid import uuid4
from release_router import sync_directory


class TrafficUnconfirmed(RuntimeError):
    """The application is verified but the relay acknowledgement is uncertain."""


class ReleaseSwitch:
    def __init__(self, router, backend, journal, drain_seconds=5, restore_configuration=None, can_restore=None,
                 resume_release=None):
        self.router = router
        self.backend = backend
        self.journal = Path(journal)
        self.drain_seconds = drain_seconds
        self.restore_configuration = restore_configuration
        self.can_restore = can_restore
        self.resume_release = resume_release
        self.lock = asyncio.Lock()

    def record(self, previous, candidate, state, owner, traffic_confirmed=None):
        result = {"previous": previous, "candidate": candidate, "state": state, "owner": owner}
        if traffic_confirmed is not None:
            result["trafficConfirmed"] = traffic_confirmed
        temporary = self.journal.with_name(self.journal.name + "." + uuid4().hex)
        with temporary.open("x", encoding="utf-8") as stream:
            json.dump(result, stream)
            stream.flush()
            os.fsync(stream.fileno())
        temporary.replace(self.journal)
        sync_directory(self.journal.parent)
        return result

    async def finish(self, previous, candidate, state, expected, owner):
        if await self.backend.current() != expected or not await self.backend.healthy(expected):
            raise RuntimeError("The expected release is not serving.")
        self.record(previous, candidate, state, owner, traffic_confirmed=False)
        try:
            if self.resume_release:
                self.resume_release(owner, expected)
            else:
                self.router.resume(owner)
            return self.record(previous, candidate, state, owner, traffic_confirmed=True)
        except (OSError, RuntimeError, ValueError) as error:
            raise TrafficUnconfirmed("The verified traffic change could not be confirmed durably.") from error

    async def drain(self):
        async with asyncio.timeout(self.drain_seconds):
            while self.router.status()["active"]:
                await asyncio.sleep(0.05)

    async def restore(self, previous, candidate, owner, allow_replace=True):
        try:
            self.router.hold(owner)
            if await self.backend.current() != previous:
                await self.drain()
                if not allow_replace or (self.can_restore and not await self.can_restore(previous, candidate)):
                    return self.record(previous, candidate, "rollback-unverified", owner)
                await self.backend.replace(previous)
            elif self.restore_configuration:
                await self.restore_configuration(previous)
            return await self.finish(previous, candidate, "rolled-back", previous, owner)
        except TrafficUnconfirmed:
            raise
        except (OSError, RuntimeError, TimeoutError):
            self.router.hold(owner)
            return self.record(previous, candidate, "rollback-unverified", owner)

    async def switch(self, candidate, ready_to_switch=None):
        async with self.lock:
            if self.journal.exists():
                saved = json.loads(self.journal.read_text(encoding="utf-8"))
                if (saved.get("trafficConfirmed") is False or
                        saved["state"] in {"holding", "switching", "rollback-checking", "rolling-back", "rollback-unverified"}):
                    raise RuntimeError("Recover the interrupted release before starting another.")
            if self.router.status()["held"]:
                raise RuntimeError("The release relay is already held.")
            previous = await self.backend.current()
            if not previous or previous == candidate or not await self.backend.healthy(previous):
                raise RuntimeError("An exact, healthy previous release is required.")
            owner = uuid4().hex
            self.record(previous, candidate, "holding", owner)
            self.router.hold(owner)
            try:
                await self.drain()
            except TimeoutError:
                try:
                    return await self.finish(previous, candidate, "drain-timed-out", previous, owner)
                except TrafficUnconfirmed:
                    raise
                except (OSError, RuntimeError, TimeoutError):
                    return await self.restore(previous, candidate, owner)
            if ready_to_switch:
                try:
                    ready = await ready_to_switch()
                except (OSError, RuntimeError, TimeoutError):
                    ready = False
                if not ready:
                    return await self.finish(previous, candidate, "active-work", previous, owner)
            self.record(previous, candidate, "switching", owner)
            try:
                await self.backend.replace(candidate)
                return await self.finish(previous, candidate, "switched", candidate, owner)
            except TrafficUnconfirmed:
                raise
            except (OSError, RuntimeError, TimeoutError):
                return await self.restore(previous, candidate, owner)

    async def rollback(self, candidate_sha, ready_to_rollback=None):
        async with self.lock:
            saved = json.loads(self.journal.read_text(encoding="utf-8"))
            previous, candidate, state, owner = (saved[key] for key in ("previous", "candidate", "state", "owner"))
            if candidate.get("sha") != candidate_sha:
                raise RuntimeError("The requested revision is not the last candidate.")
            if saved.get("trafficConfirmed") is False:
                raise RuntimeError("Confirm the interrupted traffic switch before requesting rollback.")
            if state == "rolled-back" and await self.backend.healthy(previous):
                return saved
            if state != "switched" or await self.backend.current() != candidate or self.router.status()["held"]:
                raise RuntimeError("The target is not the current release from this controller.")
            if ready_to_rollback:
                if not await ready_to_rollback(previous, candidate):
                    return {**saved, "state": "rollback-deferred"}
                self.record(previous, candidate, "rollback-checking", owner)
                self.router.hold(owner)
                try:
                    await self.drain()
                    ready = await ready_to_rollback(previous, candidate)
                except (OSError, RuntimeError, TimeoutError):
                    ready = False
                if not ready:
                    settled = await self.finish(previous, candidate, "switched", candidate, owner)
                    return {**settled, "state": "rollback-deferred"}
            self.record(previous, candidate, "rolling-back", owner)
            self.router.hold(owner)
            return await self.restore(previous, candidate, owner)

    async def recover(self, allow_replace=True):
        async with self.lock:
            if not self.journal.exists():
                return {"state": "held" if self.router.status()["held"] else "idle"}
            saved = json.loads(self.journal.read_text(encoding="utf-8"))
            previous, candidate, state = saved["previous"], saved["candidate"], saved["state"]
            owner = saved.get("owner")
            holder = self.router.status()["holder"]
            if not owner or (holder is not None and holder != owner):
                return {"state": "held" if holder else "recovery-unverified"}
            if state == "holding":
                return await self.finish(previous, candidate, "active-work", previous, owner)
            if state == "rollback-checking":
                return await self.finish(previous, candidate, "switched", candidate, owner)
            if state in {"switched", "rolled-back", "drain-timed-out", "active-work"}:
                expected = candidate if state == "switched" else previous
                if holder or saved.get("trafficConfirmed") is False:
                    try:
                        return await self.finish(previous, candidate, state, expected, owner)
                    except TrafficUnconfirmed:
                        raise
                    except (OSError, RuntimeError, TimeoutError):
                        if not holder:
                            return {"state": "recovery-unverified"}
                        return await self.restore(previous, candidate, owner, allow_replace)
                return saved
            if not allow_replace and await self.backend.current() != previous:
                return {"state": "recovery-unverified"}
            self.router.hold(owner)
            return await self.restore(previous, candidate, owner, allow_replace)
