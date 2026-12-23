"""Test the paid-ingress switch: unit checks, then the real vhost in a real nginx container.

The container test needs Docker. Without it the test is skipped with a message saying so;
CI runners have Docker, so the real-nginx proof runs there.
"""

import io
import json
import os
import shutil
import ssl
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path
from unittest.mock import patch

import paid_ingress
from paid_ingress import CLOSED, OPEN, PAID_ROUTES, confirm, current, refused, switch

ROOT = Path(__file__).resolve().parents[2]
NGINX = ROOT / "deploy" / "nginx"
IMAGE = "nginx:1.27-alpine"
REFUSAL = json.dumps({"error": "paid_ingress_closed"}).encode()


def docker_ready():
    try:
        return subprocess.run(("docker", "info"), capture_output=True, timeout=20).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


class SwitchLogic(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        patcher = patch.object(paid_ingress, "LOCK", Path(directory.name) / "lock")
        patcher.start()
        self.addCleanup(patcher.stop)

    def sender(self, closed):
        def send(_base, path, method="POST"):
            if method == "GET":
                return 200, b"ok"
            if closed:
                return 503, REFUSAL
            return (402 if path in paid_ingress.CHALLENGED else 400), b"{}"
        return send

    def test_the_public_probe_sends_its_own_user_agent_so_cloudflare_does_not_refuse_it(self):
        seen = []

        class Opener:
            def open(self, request, timeout):
                seen.append(request.get_header("User-agent"))
                raise urllib.error.HTTPError(request.full_url, 402, "x", {}, io.BytesIO(b"{}"))

        with patch.object(urllib.request, "build_opener", lambda *handlers: Opener()):
            for method in ("GET", "POST"):
                self.assertEqual(paid_ingress.probe("https://example.test", "/health", method)[0], 402)
        self.assertEqual(seen, [paid_ingress.USER_AGENT] * 2)
        self.assertNotIn("python", paid_ingress.USER_AGENT.lower())

    def test_the_app_own_503_is_not_mistaken_for_a_closed_ingress(self):
        self.assertTrue(refused(503, REFUSAL))
        self.assertFalse(refused(503, b'{"error":"payment_admission_paused"}'))
        self.assertFalse(refused(503, b"not json"))
        self.assertFalse(refused(402, REFUSAL))

    def test_closed_means_every_paid_route_is_refused_and_free_routes_still_work(self):
        self.assertEqual(confirm(True, "x", self.sender(True)), [])
        problems = confirm(True, "x", self.sender(False))
        self.assertEqual(len(problems), len(PAID_ROUTES))
        down = lambda _b, path, method="POST": (503, REFUSAL) if method == "POST" else (502, b"")
        self.assertEqual(confirm(True, "x", down), ["GET /health answered 502, not 200"])

    def test_open_means_the_payment_challenge_is_back_on_every_challenged_route(self):
        self.assertEqual(confirm(False, "x", self.sender(False)), [])
        self.assertEqual(len(confirm(False, "x", self.sender(True))), len(PAID_ROUTES))
        wrong = lambda _b, path, method="POST": (200, b"") if method == "GET" else (200, b"{}")
        self.assertEqual(len(confirm(False, "x", wrong)), len(paid_ingress.CHALLENGED))

    def test_a_change_nginx_rejects_restores_the_previous_state(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "paid-ingress.geo"
            state.write_text(OPEN)

            def reject(command):
                raise subprocess.CalledProcessError(1, command)

            problems = switch(True, state, "x", self.sender(True), reject, wait=0, pause=0, gap=0)
            self.assertIn("previous state was restored", problems[0])
            self.assertEqual(current(state), "open")
            state.unlink()
            switch(True, state, "x", self.sender(True), reject, wait=0, pause=0, gap=0)
            self.assertFalse(state.exists())

    def test_a_failed_public_confirmation_is_reported_and_never_treated_as_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "paid-ingress.geo"
            commands = []
            problems = switch(True, state, "x", self.sender(False), commands.append, wait=0, pause=0, gap=0)
            self.assertTrue(problems)
            self.assertEqual(commands, [("nginx", "-t"), ("systemctl", "reload", "nginx")])
            self.assertEqual(current(state), "closed")
            self.assertEqual(switch(False, state, "x", self.sender(False), commands.append, wait=0, pause=0, gap=0), [])
            self.assertEqual(current(state), "open")

    def test_an_unreachable_endpoint_is_a_problem_not_a_crash(self):
        def unreachable(*_args, **_kwargs):
            raise OSError("no route")
        with tempfile.TemporaryDirectory() as directory:
            problems = switch(True, Path(directory) / "state", "x", unreachable, lambda _c: None, wait=0, pause=0, gap=0)
        self.assertIn("could not be reached", problems[0])

    def test_a_second_change_waits_for_the_first_and_never_runs_alongside_it(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "state"
            with paid_ingress.exclusive(paid_ingress.LOCK):
                problems = switch(True, state, "x", self.sender(True), lambda _c: None, wait=0, pause=0, gap=0,
                                  lock_timeout=0.3)
            self.assertIn("Another paid-ingress change", problems[0])
            self.assertFalse(state.exists())  # the refused change touched nothing
            self.assertEqual(switch(True, state, "x", self.sender(True), lambda _c: None, wait=0, pause=0, gap=0), [])

    def test_a_state_file_that_cannot_be_written_is_an_unconfirmed_closure_not_a_crash(self):
        # This is what a read-only /etc looks like to the sandboxed release service.
        with tempfile.TemporaryDirectory() as directory:
            problems = switch(True, Path(directory) / "missing" / "state", "x", self.sender(True), lambda _c: None,
                              wait=0, pause=0, gap=0)
        self.assertIn("could not be applied", problems[0])

    def test_each_write_uses_its_own_temporary_file(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "paid-ingress.geo"
            paid_ingress.write_state(state, CLOSED)
            paid_ingress.write_state(state, OPEN)
            self.assertEqual(sorted(path.name for path in Path(directory).iterdir()), ["paid-ingress.geo"])
            self.assertEqual(current(state), "open")

    def test_verify_public_checks_whichever_state_is_recorded(self):
        with tempfile.TemporaryDirectory() as directory:
            state = Path(directory) / "paid-ingress.geo"
            state.write_text(CLOSED)
            with patch.object(paid_ingress, "probe", self.sender(True)):
                paid_ingress.verify_public("x", state, gap=0)
            with patch.object(paid_ingress, "probe", self.sender(False)):
                with self.assertRaisesRegex(RuntimeError, "not confirmed"):
                    paid_ingress.verify_public("x", state, gap=0)
                state.write_text(OPEN)
                paid_ingress.verify_public("x", state, gap=0)

    def test_the_vhost_installs_the_switch_after_the_cloudflare_check(self):
        vhost = (NGINX / "qa.honeygate.app.conf").read_text()
        self.assertIn("include /etc/nginx/snippets/viewport-witness-paid-ingress-map.conf;", vhost)
        server = vhost.index("include /etc/nginx/snippets/viewport-witness-paid-ingress-server.conf;")
        self.assertLess(vhost.index("return 444;"), server)
        self.assertLess(server, vhost.index("location / {"))


# CI sets VW_REQUIRE_DOCKER so a runner without Docker fails instead of silently skipping.
REQUIRED = bool(os.environ.get("VW_REQUIRE_DOCKER"))


@unittest.skipUnless(docker_ready() or REQUIRED, "Docker is not available: the real-nginx container test did not run")
class RealNginx(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not docker_ready():
            raise RuntimeError("Docker is required for the real-nginx test (VW_REQUIRE_DOCKER is set).")
        # Docker VMs on macOS (Colima, Docker Desktop) only share some folders, not $TMPDIR:
        # set VW_DOCKER_TMP to a folder under your home directory there.
        cls.directory = Path(tempfile.mkdtemp(prefix="vw-paid-ingress-", dir=os.environ.get("VW_DOCKER_TMP")))
        root = cls.directory
        for name in ("certs", "snippets", "state", "conf"):
            (root / name).mkdir()
        subprocess.run(("openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=test",
                        "-keyout", str(root / "certs/key.pem"), "-out", str(root / "certs/cert.pem")),
                       check=True, capture_output=True)
        for name in ("map", "server"):
            shutil.copy(NGINX / f"viewport-witness-paid-ingress-{name}.conf", root / "snippets")
        # The Cloudflare snippets are not under test: admit the test client and skip the address rewrite.
        (root / "snippets/cloudflare-origin-check.conf").write_text(
            "geo $realip_remote_addr $viewport_from_cloudflare { default 1; }\n")
        (root / "snippets/cloudflare-real-ip.conf").write_text("")
        vhost = (NGINX / "qa.honeygate.app.conf").read_text()
        vhost = vhost.replace("/etc/ssl/cloudflare/honeygate.app.pem", "/certs/cert.pem")
        vhost = vhost.replace("/etc/ssl/cloudflare/honeygate.app.key", "/certs/key.pem")
        (root / "conf/vhost.conf").write_text(vhost)
        (root / "conf/nginx.conf").write_text("""events {}
http {
    log_format apex_combined_host '$remote_addr $status';
    include /conf/vhost.conf;
    server {  # stands in for the release relay on 127.0.0.1:3403
        listen 127.0.0.1:3403;
        location = /health { return 200 'ok'; }
        location /mcp { if ($request_method = POST) { return 400 '{}'; } return 404; }
        location /v1/history { if ($request_method = POST) { return 400 '{}'; } return 404; }
        location /v1/ { if ($request_method = POST) { return 402 '{}'; } return 404; }
        location = /launch-check/stripe/webhook {
            if ($request_method != POST) { return 405; }
            return 200 "$http_stripe_signature";
        }
        location / { return 404; }
    }
}
""")
        (root / "state/paid-ingress.geo").write_text(OPEN)
        cls.name = "vw-paid-ingress-" + root.name[-8:]
        mounts = []
        for source, target in (("conf", "/conf"), ("snippets", "/etc/nginx/snippets"), ("certs", "/certs"),
                               ("state", "/etc/viewport-witness")):
            mounts += ["-v", f"{root / source}:{target}"]
        started = subprocess.run(("docker", "run", "-d", "--name", cls.name, "-p", "127.0.0.1::443", *mounts,
                                  IMAGE, "nginx", "-c", "/conf/nginx.conf", "-g", "daemon off;"),
                                 capture_output=True, text=True)
        if started.returncode:
            shutil.rmtree(root, ignore_errors=True)
            raise RuntimeError("docker could not start the nginx container: " + started.stderr)
        mapped = subprocess.run(("docker", "port", cls.name, "443/tcp"), capture_output=True, text=True)
        if mapped.returncode:
            logs = subprocess.run(("docker", "logs", cls.name), capture_output=True, text=True)
            cls.tearDownClass()
            raise RuntimeError("nginx did not start:\n" + logs.stdout + logs.stderr)
        port = mapped.stdout.split(":")[-1].strip()
        cls.base = f"https://127.0.0.1:{port}"
        cls.state = root / "state/paid-ingress.geo"
        cls.context = ssl._create_unverified_context()
        cls.wait_until_serving()

    @classmethod
    def tearDownClass(cls):
        subprocess.run(("docker", "rm", "-f", cls.name), capture_output=True)
        shutil.rmtree(cls.directory, ignore_errors=True)

    @classmethod
    def wait_until_serving(cls):
        for _ in range(40):
            try:
                if cls.send("/health", "GET")[0] == 200:
                    return
            except OSError:
                pass
            time.sleep(0.25)
        logs = subprocess.run(("docker", "logs", cls.name), capture_output=True, text=True)
        cls.tearDownClass()
        raise RuntimeError("nginx did not start:\n" + logs.stdout + logs.stderr)

    @classmethod
    def send(cls, path, method="POST", base=None):
        return paid_ingress.probe(base or cls.base, path, method, context=cls.context)

    @classmethod
    def execute(cls, command):
        # A host-side rename can reach a macOS Docker VM's shared folder a moment late; Linux is immediate.
        for _ in range(50):
            seen = subprocess.run(("docker", "exec", cls.name, "cat", "/etc/viewport-witness/paid-ingress.geo"),
                                  capture_output=True, text=True)
            if seen.stdout == cls.state.read_text():
                break
            time.sleep(0.1)
        paid_ingress.run_command(("docker", "exec", cls.name, "nginx", "-c", "/conf/nginx.conf",
                                  *(("-t",) if command[0] == "nginx" else ("-s", "reload"))))

    def flip(self, closed):
        return switch(closed, self.state, self.base, lambda _b, path, method="POST": self.send(path, method),
                      self.execute, wait=10)

    def setUp(self):
        patcher = patch.object(paid_ingress, "LOCK", self.directory / "lock")
        patcher.start()
        self.addCleanup(patcher.stop)
        self.assertEqual(self.flip(False), [])

    def test_closing_refuses_every_paid_route_through_the_real_vhost_and_reopening_restores_the_challenge(self):
        self.assertEqual(self.send("/v1/checks")[0], 402)
        self.assertEqual(self.flip(True), [])
        self.assertEqual(current(self.state), "closed")
        status, body = self.send("/v1/checks")
        self.assertEqual((status, json.loads(body)["error"]), (503, "paid_ingress_closed"))
        self.assertEqual(self.flip(False), [])
        self.assertEqual(self.send("/v1/checks")[0], 402)

    def test_only_paid_ingress_closes_and_odd_spellings_of_paid_routes_do_not_slip_through(self):
        self.assertEqual(self.flip(True), [])
        for path in ("/V1/Checks", "/v1//checks", "/v1/checks/", "/v1/checks/extra", "/MCP", "/mcp/", "/v1/history/x",
                     "/v1/Security-Gate"):
            self.assertTrue(refused(*self.send(path)), path)
        for method in ("PUT", "PATCH", "DELETE"):
            self.assertTrue(refused(*self.send("/v1/checks", method)), method)
        # Free work stays available, so reports can still be read while paid checks are paused.
        self.assertEqual(self.send("/health", "GET")[0], 200)
        self.assertEqual(self.send("/v1/checks/abc", "GET")[0], 404)  # reaches the application
        self.assertEqual(self.send("/v1/history/availability", "GET")[0], 404)
        self.assertFalse(refused(*self.send("/v1/feedback")))  # a free POST is not paid ingress

    def test_webhook_forwards_post_and_signature_with_its_own_body_limit(self):
        self.assertEqual(self.flip(True), [])
        opener = urllib.request.build_opener(urllib.request.HTTPSHandler(context=self.context))
        for path, size, expected in (("/launch-check/stripe/webhook", 16 * 1024, 200),
                                      ("/launch-check/stripe/webhook", 65 * 1024, 413),
                                      ("/launch-check/orders", 16 * 1024, 413)):
            request = urllib.request.Request(self.base + path, data=b"x" * size, method="POST",
                                             headers={"Stripe-Signature": "fixture-signature"})
            with self.subTest(path=path, size=size):
                if expected == 200:
                    with opener.open(request, timeout=5) as result:
                        self.assertEqual((result.status, result.read()), (200, b"fixture-signature"))
                else:
                    with self.assertRaises(urllib.error.HTTPError) as raised:
                        opener.open(request, timeout=5)
                    self.assertEqual(raised.exception.code, expected)
                    raised.exception.close()

    def test_a_refusal_is_not_cached_and_keeps_the_security_headers(self):
        self.assertEqual(self.flip(True), [])
        request = urllib.request.Request(self.base + "/v1/checks", data=b"{}", method="POST")
        opener = urllib.request.build_opener(urllib.request.HTTPSHandler(context=self.context))
        with self.assertRaises(urllib.error.HTTPError) as caught:
            opener.open(request, timeout=6)
        headers = {key.lower(): value for key, value in caught.exception.headers.items()}
        caught.exception.close()
        self.assertEqual(headers["retry-after"], "60")
        self.assertEqual(headers["cache-control"], "no-store")
        self.assertEqual(headers["content-type"], "application/json")
        self.assertIn("x-content-type-options", headers)
        self.assertIn("strict-transport-security", headers)

    def test_deliberate_refusals_stay_out_of_the_canary_error_log(self):
        self.assertEqual(self.flip(True), [])
        log = "/var/log/nginx/viewport-witness-release.log"
        subprocess.run(("docker", "exec", self.name, "sh", "-c", f": > {log}"), check=True)
        for path in ("/v1/checks", "/v1/verify", "/mcp"):
            self.assertTrue(refused(*self.send(path)))
        self.assertEqual(self.send("/health", "GET")[0], 200)
        time.sleep(0.5)
        lines = subprocess.run(("docker", "exec", self.name, "cat", log), capture_output=True, text=True).stdout
        self.assertEqual([line for line in lines.splitlines() if line.split()[1] == "503"], [])
        self.assertEqual(self.flip(False), [])
        self.assertEqual(self.send("/v1/checks")[0], 402)  # real application answers are still logged
        time.sleep(0.5)
        lines = subprocess.run(("docker", "exec", self.name, "cat", log), capture_output=True, text=True).stdout
        self.assertIn("402", [line.split()[1] for line in lines.splitlines()])

    def test_a_bad_state_file_is_rejected_by_nginx_and_the_previous_state_is_restored(self):
        with patch.object(paid_ingress, "CLOSED", "default closed\n"):
            problems = self.flip(True)
        self.assertIn("previous state was restored", problems[0])
        self.assertEqual(current(self.state), "open")
        self.assertEqual(self.send("/v1/checks")[0], 402)


if __name__ == "__main__":
    unittest.main()
