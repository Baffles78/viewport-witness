"""Measure release health without reading URLs, credentials, or visitor identifiers."""

import argparse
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
LINE = re.compile(rb"(\d+\.\d+) ([1-5]\d\d) (\d+\.\d+)\n")
BYTE_LIMIT = 262144


def request_metrics(path, earliest, now):
    with path.open("rb") as stream:
        offset = max(0, os.fstat(stream.fileno()).st_size - BYTE_LIMIT)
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
        if earliest <= timestamp <= now:
            durations.append(duration * 1000)
            errors += status == 499 or status >= 500
    if offset and (oldest is None or oldest > earliest):
        raise RuntimeError("The metrics read does not cover the requested window.")
    if not durations:
        raise RuntimeError("No requests were measured for this release.")
    durations.sort()
    return {"requests": len(durations), "errorRate": errors / len(durations),
            "p95Ms": round(durations[math.ceil(len(durations) * .95) - 1], 3)}


def docker(*args):
    output = subprocess.run(["docker", *args], capture_output=True, text=True, timeout=8, check=True)
    return output.stdout.strip()


def deployed_revision():
    template = '{{index .Config.Labels "org.opencontainers.image.revision"}}'
    return docker("inspect", "--format", template, "viewport-witness")


def readiness():
    addr = "https://qa.honeygate.app/ready"
    with urllib.request.urlopen(addr, timeout=4) as response:
        return response.geturl() == addr and response.status == 200


def sample(expected_sha, activated_at):
    if not SHA.fullmatch(expected_sha) or not math.isfinite(activated_at) or activated_at <= 0:
        raise ValueError("Use an exact release revision and activation timestamp.")
    if deployed_revision() != expected_sha:
        raise RuntimeError("The requested release is not active.")
    healthy = readiness()
    now = time.time()
    metrics = request_metrics(LOG, max(activated_at, now - 60), now)
    raw = docker("stats", "--no-stream", "--format", "{{.CPUPerc}} {{.MemPerc}}", "viewport-witness")
    cpu, memory = [float(value.rstrip("%")) for value in raw.split()]
    if not all(math.isfinite(value) and value >= 0 for value in (cpu, memory)):
        raise RuntimeError("Container telemetry is unavailable.")
    if deployed_revision() != expected_sha:
        raise RuntimeError("The active release changed during telemetry sampling.")
    return {**metrics, "sha": expected_sha, "releaseId": expected_sha, "scope": "production", "healthy": healthy,
            "cpuPercent": cpu, "memoryPercent": memory, "sampledAt": int(now * 1000)}


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--sha", required=True)
    parser.add_argument("--activated-at", type=float, required=True, help="Unix seconds when this release became active")
    options = parser.parse_args()
    print(json.dumps(sample(options.sha, options.activated_at)))
