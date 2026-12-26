"""Reload startup configuration on the deployed, fenced slot without changing releases."""

import argparse
import asyncio
import datetime
import fcntl
import json
import os
from uuid import uuid4

import release_controller as controller
from live_release import ReleaseService, optional_record
from release_router import save_marker, sync_directory
from release_slots import FENCED
from release_switch import ReleaseSwitch


def deployed(state, sha):
    journal = controller.trusted_json(state / "switch.json")
    result = controller.trusted_json(state / "queue-result.json")
    request = optional_record(state / "queue.json")
    plan = controller.trusted_json(state / "approved" / (sha + ".json"))
    release = journal["candidate"]
    if (journal["state"] != "switched" or journal.get("trafficConfirmed") is not True
            or result["state"] != "deployed" or result["active"] != sha or result["sha"] != sha
            or (request is not None and request["sha"] != sha) or release["sha"] != sha
            or not controller.release_plan_matches(plan, journal["previous"], release)
            or not isinstance(plan.get("independentReview"), str) or not plan["independentReview"].strip()):
        raise RuntimeError("A completed deployment with matching approval is required.")
    return release, plan["migratedSchemaSha256"]


def verify_data(sha, schema):
    idle, actual = controller.database_ready()
    if not idle or not actual or actual != schema or controller.retention_block(sha):
        raise RuntimeError("The database is busy or incompatible with this release.")
    backup = controller.trusted_json(controller.BACKUP)
    if not controller.valid_backup(backup, datetime.datetime.now(datetime.timezone.utc)):
        raise RuntimeError("Take a fresh verified recovery copy first.")


def verify_route(router, target, owner):
    route = router.status()
    if (not controller.route_connected() or route["slots"] != sorted(controller.SLOTS)
            or route["upstreamPort"] != target["port"] or route["holder"] != owner
            or route["held"] != (owner is not None)):
        raise RuntimeError("The verified relay route or its owner changed.")


async def restart(service, sha, recover=False):
    state, router, backend = service.state, service.router, service.backend
    target, schema = deployed(state, sha)
    marker = state / "restart.json"
    saved = optional_record(marker)
    if recover:
        if not saved or saved["release"] != target:
            raise RuntimeError("No matching restart to recover.")
        owner = saved["owner"]
    else:
        if saved is not None:
            raise RuntimeError("Recover the previous restart first.")
        verify_route(router, target, None)
        if not await backend.healthy(target):
            raise RuntimeError("The deployed slot is not ready.")
        verify_data(sha, schema)
        owner = uuid4().hex
        save_marker(marker, json.dumps({"release": target, "owner": owner}))

    # A separate hold owner keeps normal switch recovery from choosing the previous image.
    # Recovery never stops a running container, even if the original stop was interrupted.
    if not recover or router.status()["held"]:
        router.hold(owner)
        verify_route(router, target, owner)
        try:
            await ReleaseSwitch(router, backend, state / "switch.json").drain()
            inventory = await backend.inventory()
            slot = inventory[target["port"]]
            if slot["release"] != target or slot["command"] != FENCED:
                raise RuntimeError("The fenced slot changed.")
            active = backend.active(inventory)
            if active is not None and active != slot:
                raise RuntimeError("A different slot is running.")
            if not recover:
                if active is None or not await backend.healthy(target):
                    raise RuntimeError("The expected slot is no longer ready.")
                if deployed(state, sha) != (target, schema):
                    raise RuntimeError("The deployment changed during the drain.")
                verify_data(sha, schema)
                verify_route(router, target, owner)
        except (OSError, RuntimeError, ValueError, KeyError):
            # No stop was issued. Leave a healthy unchanged service serving,
            # even when an existing request outlives the drain deadline.
            if not recover and await backend.healthy(target):
                verify_route(router, target, owner)
                router.resume_release(owner, target)
                verify_route(router, target, None)
                marker.unlink()
                sync_directory(state)
            raise
        if not recover:
            await backend.transition(slot, "stop", ("kill", "--signal=TERM"))
        current = await backend.current()
        if current is not None and (not recover or current != target):
            raise RuntimeError("The previous database owner did not exit.")
        if current is None:
            verify_data(sha, schema)
            verify_route(router, target, owner)
            inventory = await backend.inventory()
            stopped = inventory[target["port"]]
            if (backend.active(inventory) or stopped["release"] != target
                    or stopped["command"] != FENCED or stopped["state"]["Status"] != "exited"):
                raise RuntimeError("The stopped slot changed before startup.")
            await backend.transition(stopped, "start", ("start",))
            async with asyncio.timeout(8):
                while not await backend.healthy(target):
                    await asyncio.sleep(.1)
        if not await backend.healthy(target):
            raise RuntimeError("Keep traffic held until the same slot is ready.")
        verify_route(router, target, owner)
        router.resume_release(owner, target)

    verify_route(router, target, None)
    if not await backend.healthy(target):
        raise RuntimeError("The deployed slot could not be verified.")
    marker.unlink()
    sync_directory(state)
    return {"state": "recovered" if recover else "restarted", "release": target}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--recover", action="store_true")
    args = parser.parse_args()
    if os.geteuid() != 0 or not controller.SHA.fullmatch(args.sha):
        parser.error("Run as the authorized operator with the full deployed revision.")
    controller.trusted_directory(controller.STATE)
    with (controller.STATE / "run.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 75
        print(json.dumps(asyncio.run(restart(ReleaseService(), args.sha, args.recover))))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
