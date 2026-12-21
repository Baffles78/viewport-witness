"""Run queued, exact-source ViewportWitness production promotions under systemd."""

import argparse
import asyncio
import errno
import json
import os
import subprocess
import time
import urllib.error
import urllib.request

import paid_ingress
import release_controller as controller
from release_router import save_marker
from release_slots import WarmSlots
from release_telemetry import SHA, readiness, sample

PUBLIC = "https://qa.honeygate.app"
CANARY_SECONDS = 900
MAX_GAP_SECONDS = 120
TERMINAL_SWITCHES = {"switched", "rolled-back", "drain-timed-out", "active-work"}


def optional_record(path):
    if path.exists():
        return controller.trusted_json(path)
    return None


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def invoke_public(path, body=None):
    url = PUBLIC + path
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    request = urllib.request.Request(url, data=body, headers={
        "Cache-Control": "no-cache", "Content-Type": "application/json",
        "X-ViewportWitness-Source": "monitor",
    })
    return opener.open(request, timeout=6)


def public_probe():
    path = "/openapi.json?release_probe=" + str(time.time_ns())
    with invoke_public(path) as response:
        if response.status != 200 or response.geturl() != PUBLIC + path:
            raise RuntimeError("The live endpoint did not verify the release.")
        if "openapi" not in json.loads(response.read(262144)):
            raise RuntimeError("The live API contract did not verify.")


def verify_payment_challenges():
    if paid_ingress.current() == "closed":
        # Ingress was closed on purpose (a fix-forward release): its refusals are the expected answer.
        paid_ingress.verify_public(PUBLIC)
        return
    for route in ("checks", "verify", "compare", "extract", "security-gate"):
        path = "/v1/" + route
        try:
            with invoke_public(path, b'{"url":"https://example.com"}'):
                raise RuntimeError("A live paid route unexpectedly accepted an unpaid request.")
        except urllib.error.HTTPError as error:
            with error:
                if error.code != 402 or error.geturl() != PUBLIC + path:
                    raise RuntimeError("A live paid route did not return its expected challenge.") from error


def close_paid_ingress():
    """Close paid ingress through its own unit: this one is sandboxed (ProtectSystem=strict) and cannot."""
    try:
        subprocess.run(["systemctl", "start", "viewport-witness-paid-ingress@close.service"],
                       check=True, capture_output=True, timeout=110)
    except (OSError, subprocess.SubprocessError) as error:
        return [f"The paid-ingress service did not confirm the closure: {error}"]
    return []


def journal_release(journal):
    return journal["candidate"] if journal["state"] == "switched" else journal["previous"]


class ReleaseService:
    def __init__(self):
        self.state = controller.STATE
        self.router = controller.SocketRelay()
        self.backend = WarmSlots(controller.run, readiness, self.state / "docker-intent.json")

    def receipt(self, sha, status, **fields):
        result = {"sha": sha, "state": status, **fields}
        save_marker(self.state / "queue-result.json", json.dumps(result))
        return result

    async def boot(self, require_ready=True):
        if not controller.route_connected():
            raise RuntimeError("The verified public relay route is required.")
        route = self.router.status()
        if route.get("slots") != sorted(controller.SLOTS):
            raise RuntimeError("The supervised relay does not have both approved release slots.")
        journal = optional_record(self.state / "switch.json")
        if journal and (route["held"] or journal.get("trafficConfirmed") is False
                        or journal["state"] not in TERMINAL_SWITCHES):
            await controller.operate("recover", None)
            journal = controller.trusted_json(self.state / "switch.json")
            route = self.router.status()
        if route["held"] or (journal and journal["state"] not in TERMINAL_SWITCHES):
            raise RuntimeError("An interrupted release needs verified recovery.")
        expected = journal_release(journal) if journal else controller.trusted_json(self.state / "baseline.json")
        if expected["port"] != route["upstreamPort"]:
            raise RuntimeError("The approved release does not match the saved traffic slot.")
        current = await self.backend.current()
        if current is None:
            blocked = await asyncio.to_thread(controller.retention_block, expected["sha"])
            if blocked:
                raise RuntimeError("The saved release cannot be started on this volume: " + blocked)
            await self.backend.replace(expected)
        elif current != expected:
            raise RuntimeError("The running container does not match the saved release.")
        if require_ready and not await self.backend.healthy(expected):
            raise RuntimeError("The approved running release is not ready.")
        return expected

    async def observe(self, active, started):
        await asyncio.to_thread(public_probe)
        metrics = await asyncio.to_thread(sample, active["sha"], started, active["container"], active["port"])
        if (not metrics["healthy"] or metrics["errorRate"] > .02 or metrics["p95Ms"] > 1500
                or metrics["cpuPercent"] > 88 or metrics["memoryPercent"] > 90):
            raise RuntimeError("Live release metrics moved outside the approved limits.")
        return metrics

    async def rollback(self, sha):
        result = await controller.operate("rollback", sha)
        if result.get("state") == "rollback-blocked":
            # The previous build cannot keep the paid reports safe: fail closed and fix forward.
            problems = await asyncio.to_thread(close_paid_ingress)
            return self.receipt(sha, "rollback-blocked", reason=result["reason"],
                                paidIngressClosed=not problems, problems=problems)
        if result.get("state") == "rollback-deferred":
            return self.receipt(sha, "rollback-pending")
        if result.get("state") != "rolled-back":
            return self.receipt(sha, "rollback-unverified")
        rejected = self.state / "rejected"
        rejected.mkdir(mode=0o700, exist_ok=True)
        controller.trusted_directory(rejected)
        save_marker(rejected / sha, "rolled-back")
        await asyncio.to_thread(public_probe)
        await asyncio.to_thread(verify_payment_challenges)
        return self.receipt(sha, "rolled-back", active=(await self.boot())["sha"])

    async def tick(self, now=time.time):
        active = await self.boot(require_ready=False)
        request = optional_record(self.state / "queue.json")
        if not request:
            return {"state": "idle", "active": active["sha"]}
        sha = request.get("sha")
        if not SHA.fullmatch(sha or ""):
            raise RuntimeError("The queue requires an exact approved revision.")
        saved = optional_record(self.state / "queue-result.json")
        status = saved.get("state") if saved and saved.get("sha") == sha else None
        if status in {"deployed", "rolled-back", "rejected"} or (
                status == "rollback-blocked" and saved.get("paidIngressClosed") is True):
            return saved
        if status in {"rollback-pending", "rollback-unverified", "rollback-blocked"}:
            return await self.rollback(sha)
        journal = optional_record(self.state / "switch.json")
        if journal and journal["candidate"]["sha"] == sha and journal["state"] == "rolled-back":
            return await self.rollback(sha)
        if (self.state / "rejected" / sha).exists():
            return self.receipt(sha, "rejected", reason="previously-rolled-back")
        if active["sha"] != sha:
            if not (await controller.operate("preflight", sha))["ready"]:
                return self.receipt(sha, "waiting-for-idle")
            await asyncio.to_thread(public_probe)
            await asyncio.to_thread(verify_payment_challenges)
            result = await controller.operate("switch", sha)
            if result.get("state") in {"active-work", "drain-timed-out"}:
                return self.receipt(sha, "waiting-for-idle")
            if result.get("state") == "rolled-back":
                return await self.rollback(sha)
            if result.get("state") != "switched":
                return self.receipt(sha, "rejected", reason=result.get("state"))
            active = await self.boot(require_ready=False)
        journal = controller.trusted_json(self.state / "switch.json")
        if journal["state"] != "switched" or journal["candidate"] != active:
            raise RuntimeError("The queue does not match the active verified release.")
        try:
            stamp = now()
            if status != "observing":
                await asyncio.to_thread(verify_payment_challenges)
            started = saved["started"] if status == "observing" else stamp - .001
            if status == "observing" and stamp - saved["lastSample"] > MAX_GAP_SECONDS:
                raise RuntimeError("The live monitoring window was interrupted.")
            metrics = await self.observe(active, started)
            status = "deployed" if stamp - started >= CANARY_SECONDS else "observing"
            return self.receipt(sha, status, active=active["sha"], started=started, lastSample=stamp,
                                requests=metrics["requests"])
        except (OSError, RuntimeError, ValueError, subprocess.SubprocessError):
            self.receipt(sha, "rollback-pending")
            return await self.rollback(sha)


def main():
    import fcntl

    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("boot", "tick"))
    command = parser.parse_args().command
    if os.geteuid() != 0:
        parser.error("Run through the reviewed production service.")
    controller.trusted_directory(controller.STATE)
    with (controller.STATE / "run.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as error:
            if error.errno not in {errno.EACCES, errno.EAGAIN}:
                raise
            return 75 if command == "boot" else 0
        service = ReleaseService()
        result = asyncio.run(service.boot() if command == "boot" else service.tick())
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
