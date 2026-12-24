"""Measure release health without reading URLs, credentials, or visitor identifiers."""

import argparse
import datetime
import json
import math
import os
import re
import subprocess
import time
import urllib.request
from pathlib import Path

LOG = Path("/var/log/nginx/viewport-witness-release.log")
SHA = re.compile(r"[a-f0-9]{40}")
LINE = re.compile(rb"(\d+\.\d+) (000|[1-5]\d\d) (\d+\.\d+)\n")
BYTE_LIMIT = 262144


def read_records(path, earliest, now):
    with path.open("rb") as stream:
        stat = os.fstat(stream.fileno())
        offset = max(0, stat.st_size - BYTE_LIMIT)
        stream.seek(offset)
        if offset:
            stream.readline()
        data = stream.read(BYTE_LIMIT)
    durations = []
    errors = 0
    oldest = None
    if data and not data.endswith(b"\n"):
        data = data[:data.rfind(b"\n") + 1]
    for raw in data.splitlines(keepends=True):
        fields = LINE.fullmatch(raw)
        if not fields:
            raise RuntimeError("The release metrics log does not match its configured format.")
        timestamp, status, duration = float(fields[1]), int(fields[2]), float(fields[3])
        if not math.isfinite(timestamp) or not math.isfinite(duration):
            raise RuntimeError("The release measurements are invalid.")
        oldest = timestamp if oldest is None else min(oldest, timestamp)
        if earliest <= timestamp - duration and timestamp <= now:
            durations.append(duration * 1000)
            errors += status in (0, 499) or status >= 500
    if offset and (oldest is None or oldest > earliest):
        raise RuntimeError("The metrics read does not cover the requested window.")
    return (stat.st_dev, stat.st_ino), durations, errors


def request_metrics(path, earliest, now):
    identity, durations, errors = read_records(path, earliest, now)
    previous = path.with_name(path.name + ".1")
    if previous.is_file():
        old_identity, old_durations, old_errors = read_records(previous, earliest, now)
        if old_identity != identity:
            durations.extend(old_durations)
            errors += old_errors
    if not durations:
        raise RuntimeError("No requests were measured for this release.")
    durations.sort()
    return {"requests": len(durations), "errorRate": errors / len(durations),
            "p95Ms": round(durations[math.ceil(len(durations) * .95) - 1], 3)}


def docker(*args):
    output = subprocess.run(["docker", *args], capture_output=True, text=True, timeout=8, check=True)
    return output.stdout.strip()


def deployed_identity(container="viewport-witness"):
    template = '{{index .Config.Labels "org.opencontainers.image.revision"}} {{.Id}} {{.State.StartedAt}}'
    identity = docker("inspect", "--format", template, container).split()
    if len(identity) != 3:
        raise RuntimeError("The active container identity is unavailable.")
    return identity


def readiness(port=3402, timeout=4):
    addr = f"http://127.0.0.1:{port}/ready"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    with opener.open(addr, timeout=timeout) as response:
        if response.geturl() != addr or response.status != 200:
            return False
        try:
            body = json.loads(response.read(4096))
        except ValueError:
            return False
        # A build that reports its browser sandbox off (the auto fallback) is not healthy.
        # Older builds omit the field and remain acceptable rollback targets.
        return isinstance(body, dict) and body.get("browserSandbox") != "off"


def sample(expected_sha, activated_at, container="viewport-witness", port=3402, log=LOG):
    if not SHA.fullmatch(expected_sha) or not math.isfinite(activated_at) or activated_at <= 0:
        raise ValueError("Use an exact release revision and activation timestamp.")
    identity = deployed_identity(container)
    if identity[0] != expected_sha:
        raise RuntimeError("The requested release is not active.")
    now = time.time()
    started = datetime.datetime.fromisoformat(identity[2].replace("Z", "+00:00"))
    if started.tzinfo is None or not started.timestamp() <= activated_at <= now:
        raise RuntimeError("The traffic window is outside the active container lifetime.")
    metrics = request_metrics(log, max(activated_at, now - 60), now)
    healthy = readiness(port)
    raw = docker("stats", "--no-stream", "--format", "{{.CPUPerc}} {{.MemPerc}}", container)
    cpu, memory = [float(value.rstrip("%")) for value in raw.split()]
    if not all(math.isfinite(value) and value >= 0 for value in (cpu, memory)):
        raise RuntimeError("Container telemetry is unavailable.")
    if deployed_identity(container) != identity:
        raise RuntimeError("The active release changed during telemetry sampling.")
    return {**metrics, "sha": expected_sha, "releaseId": expected_sha, "scope": "production", "healthy": healthy,
            "cpuPercent": cpu, "memoryPercent": memory, "sampledAt": int(now * 1000)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--sha", required=True)
    parser.add_argument("--activated-at", type=float, required=True, help="Unix seconds when this release became active")
    options = parser.parse_args()
    print(json.dumps(sample(options.sha, options.activated_at)))
