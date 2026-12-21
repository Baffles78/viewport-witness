"""Close or reopen paid ingress at nginx and confirm the result from the public endpoint.

The managed systemd unit clears ExecStop, so stopping it leaves the serving container
running and paid ingress open. This switch does not depend on the unit: it rewrites the
nginx state file `paid-ingress.geo`, validates and reloads nginx, then probes every paid
route through the public hostname. The state file is changed atomically; a change nginx
rejects is rolled back. A failed confirmation leaves the new state in place and exits
non-zero, so the caller treats paid ingress as unverified, never as closed.
"""

import argparse
import json
import os
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

STATE = Path("/etc/viewport-witness/paid-ingress.geo")
PUBLIC = "https://qa.honeygate.app"
CONSECUTIVE_PASSES = 3
CLOSED = "default closed;\n"
OPEN = "default open;\n"
# 402 is the unpaid challenge on the REST routes. /v1/history and /mcp answer differently
# when open, so they are only checked for the closed answer.
CHALLENGED = ("/v1/checks", "/v1/verify", "/v1/compare", "/v1/extract", "/v1/security-gate")
PAID_ROUTES = CHALLENGED + ("/v1/history", "/mcp")
BODY = b'{"url":"https://example.com"}'


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def probe(base, path, method="POST", context=None):
    """Return (status, body) for one request to the public endpoint, never following redirects."""
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect(),
                                         urllib.request.HTTPSHandler(context=context))
    request = urllib.request.Request(base + path, data=BODY if method == "POST" else None, method=method, headers={
        "Cache-Control": "no-cache", "Content-Type": "application/json", "X-ViewportWitness-Source": "monitor"})
    try:
        with opener.open(request, timeout=6) as response:
            return response.status, response.read(4096)
    except urllib.error.HTTPError as error:
        with error:
            return error.code, error.read(4096)


def refused(status, body):
    if status != 503:
        return False
    try:
        return json.loads(body).get("error") == "paid_ingress_closed"
    except ValueError:
        return False


def confirm(want_closed, base, send=probe, gap=0):
    """List every way the public endpoint disagrees with the wanted state; empty means confirmed.

    `gap` spaces the requests: the vhost rate-limits an open site at 5 requests a second per
    client, and a limited 503 must not be mistaken for the wrong state.
    """
    problems = []
    status, _ = send(base, "/health", "GET")
    if status != 200:
        problems.append(f"GET /health answered {status}, not 200")
    for path in PAID_ROUTES:
        time.sleep(gap)
        status, body = send(base, path)
        if want_closed and not refused(status, body):
            problems.append(f"POST {path} answered {status}; paid ingress is not closed")
        elif not want_closed and refused(status, body):
            problems.append(f"POST {path} is still refused by the paid-ingress switch")
        elif not want_closed and path in CHALLENGED and status != 402:
            problems.append(f"POST {path} answered {status}, not the 402 payment challenge")
    return problems


def current(state=STATE):
    try:
        text = state.read_text(encoding="utf-8")
    except OSError:
        return None
    return {OPEN: "open", CLOSED: "closed"}.get(text)


def write_state(state, content):
    temporary = state.with_name(state.name + ".tmp")
    with temporary.open("w", encoding="utf-8") as stream:
        stream.write(content)
        stream.flush()
        os.fsync(stream.fileno())
    temporary.replace(state)


def run_command(command):
    done = subprocess.run(command, capture_output=True, text=True, timeout=30)
    if done.returncode:
        lines = [line for line in done.stderr.splitlines() if "[warn]" not in line]
        raise subprocess.SubprocessError(f"{command[0]} failed: {' '.join(lines[-3:])}")


def switch(want_closed, state=STATE, base=PUBLIC, send=probe, execute=run_command, wait=30, pause=0.5, gap=0.3):
    """Apply the wanted state. Returns problems found; an empty list means it is confirmed publicly.

    A reload is graceful: for a moment old workers can still accept connections, so one good
    answer proves nothing. The state counts as confirmed only after several consecutive passes.
    """
    previous = current(state)
    write_state(state, CLOSED if want_closed else OPEN)
    try:
        execute(("nginx", "-t"))
    except (OSError, subprocess.SubprocessError) as error:
        if previous:
            write_state(state, CLOSED if previous == "closed" else OPEN)
        else:
            state.unlink(missing_ok=True)
        return [f"nginx rejected the change and the previous state was restored: {error}"]
    try:
        execute(("systemctl", "reload", "nginx"))
    except (OSError, subprocess.SubprocessError) as error:
        return [f"nginx could not reload: {error}"]
    deadline = time.monotonic() + wait
    streak = 0
    while True:
        try:
            problems = confirm(want_closed, base, send, gap)
        except (OSError, ValueError) as error:
            problems = [f"the public endpoint could not be reached: {error}"]
        streak = 0 if problems else streak + 1
        if streak >= CONSECUTIVE_PASSES:
            return []
        if problems and time.monotonic() >= deadline:
            return problems
        time.sleep(pause)


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("command", choices=("status", "close", "open"))
    parser.add_argument("--public", default=PUBLIC)
    options = parser.parse_args(argv)
    if options.command == "status":
        problems = confirm(current() == "closed", options.public)
        print(json.dumps({"state": current(), "confirmedPublicly": not problems, "problems": problems}))
        return 1 if problems else 0
    if os.geteuid() != 0:
        parser.error("Run using the project's authorized operations account.")
    problems = switch(options.command == "close", base=options.public)
    print(json.dumps({"state": current(), "confirmedPublicly": not problems, "problems": problems}))
    return 1 if problems else 0


if __name__ == "__main__":
    sys.exit(main())
