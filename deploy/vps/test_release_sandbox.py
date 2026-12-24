import copy
import io
import json
import unittest
from pathlib import Path
from unittest.mock import patch

import release_telemetry
from release_sandbox import PROFILE, REQUIRED, pinned_profile, split_sandbox
from release_slots import FENCED, LEGACY, WarmSlots
from test_release_slots import container

PROFILE_TEXT = (Path(__file__).resolve().parents[1] / "chromium-seccomp.json").read_text(encoding="utf-8")
PROFILE_JSON = json.loads(PROFILE_TEXT)
# Docker stores the profile compacted inside SecurityOpt.
HARDENED = "seccomp=" + json.dumps(PROFILE_JSON, separators=(",", ":"))


class SplitTests(unittest.TestCase):
    def test_removes_the_pinned_profile_and_required_flag(self):
        env, opts = split_sandbox(["A=1", REQUIRED], ["no-new-privileges", HARDENED], PROFILE_JSON)
        self.assertEqual((env, opts), (["A=1"], ["no-new-privileges"]))

    def test_refuses_any_other_profile(self):
        other = copy.deepcopy(PROFILE_JSON)
        other["defaultAction"] = "SCMP_ACT_ALLOW"
        for option in ("seccomp=" + json.dumps(other), "seccomp=unconfined", HARDENED):
            with self.assertRaisesRegex(RuntimeError, "unrecognised seccomp"):
                split_sandbox([], [option], None if option == HARDENED else PROFILE_JSON)

    def test_refuses_required_without_profile_or_other_modes(self):
        with self.assertRaisesRegex(RuntimeError, "without the profile"):
            split_sandbox([REQUIRED], ["no-new-privileges"], PROFILE_JSON)
        with self.assertRaisesRegex(RuntimeError, "unrecognised BROWSER_SANDBOX"):
            split_sandbox(["BROWSER_SANDBOX=auto"], [], PROFILE_JSON)

    def test_missing_pin_fails_closed(self):
        self.assertIsNone(pinned_profile(Path("/nonexistent/profile.json")))
        self.assertEqual(PROFILE.name, "chromium-seccomp.json")


class SlotTransitionTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.old = container("a", "old-slot", 3402, LEGACY, "running")
        self.new = container("b", "new-slot", 3404, FENCED, "created")
        self.backend = WarmSlots(lambda *args, timeout: json.dumps([self.old, self.new]), None,
                                 Path("/nonexistent/pending.json"),
                                 slots={3402: "old-slot", 3404: "new-slot"}, volume="fixture-db")

    def harden(self, slot, required=True):
        slot["HostConfig"]["SecurityOpt"] = ["no-new-privileges", HARDENED]
        if required:
            slot["Config"]["Env"].append(REQUIRED)

    async def inspect(self):
        with patch("release_slots.pinned_profile", return_value=PROFILE_JSON):
            return await self.backend.inspect()

    async def test_one_slot_may_gain_the_sandbox(self):
        self.harden(self.new)
        self.assertEqual(sorted(await self.inspect()), [3402, 3404])

    async def test_both_slots_hardened_match(self):
        self.harden(self.new)
        self.harden(self.old)
        self.assertEqual(sorted(await self.inspect()), [3402, 3404])

    async def test_other_differences_are_still_refused(self):
        self.harden(self.new)
        self.new["HostConfig"]["PidsLimit"] = 4096
        with self.assertRaisesRegex(RuntimeError, "matching runtime settings"):
            await self.inspect()
        self.new["HostConfig"]["PidsLimit"] = 96
        self.new["Config"]["Env"].append("EXTRA=1")
        with self.assertRaisesRegex(RuntimeError, "matching runtime settings"):
            await self.inspect()

    async def test_required_without_profile_is_refused(self):
        self.new["Config"]["Env"].append(REQUIRED)
        with self.assertRaisesRegex(RuntimeError, "without the profile"):
            await self.inspect()


class Response(io.BytesIO):
    def __init__(self, body, status=200, url="http://127.0.0.1:3402/ready"):
        super().__init__(body)
        self.status, self.url = status, url

    def geturl(self):
        return self.url

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


class ReadinessTests(unittest.TestCase):
    def check(self, body):
        with patch("urllib.request.OpenerDirector.open", return_value=Response(body)):
            return release_telemetry.readiness(3402)

    def test_refuses_a_build_running_without_its_sandbox(self):
        self.assertFalse(self.check(b'{"ready":true,"browserSandbox":"off"}'))

    def test_accepts_sandboxed_and_older_builds(self):
        self.assertTrue(self.check(b'{"ready":true,"browserSandbox":"on"}'))
        self.assertTrue(self.check(b'{"ready":true,"db":"ok","worker":"ok"}'))
        self.assertFalse(self.check(b"not json"))


if __name__ == "__main__":
    unittest.main()
