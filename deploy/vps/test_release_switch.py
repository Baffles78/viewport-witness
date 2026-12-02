import tempfile
import unittest
from pathlib import Path

from release_router import ReleaseRouter
from release_switch import ReleaseSwitch


class Backend:
    def __init__(self):
        self.active = "previous"
        self.replacements = []
        self.failed = set()

    async def current(self):
        return self.active

    async def healthy(self, image):
        return image == self.active and image not in self.failed

    async def replace(self, image):
        self.replacements.append(image)
        self.active = image


class ReleaseSwitchTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name)
        self.router = ReleaseRouter(12345, self.path / "hold")
        self.backend = Backend()
        self.switch = ReleaseSwitch(self.router, self.backend, self.path / "release", drain_seconds=0.05)

    async def test_failed_candidate_restores_verified_previous(self):
        self.backend.failed.add("candidate")
        result = await self.switch.switch("candidate")
        self.assertEqual(result["state"], "rolled-back")
        self.assertEqual(self.backend.replacements, ["candidate", "previous"])
        self.assertFalse(self.router.status()["held"])

    async def test_pending_request_cancels_switch_without_stopping_owner(self):
        self.router.active = 1
        result = await self.switch.switch("candidate")
        self.assertEqual(result["state"], "drain-timed-out")
        self.assertEqual(self.backend.replacements, [])
        self.assertFalse(self.router.status()["held"])

    async def test_restart_recovers_interrupted_switch(self):
        self.switch.record("previous", "candidate", "switching")
        self.router.hold()
        self.backend.active = "candidate"
        router = ReleaseRouter(12345, self.path / "hold")
        recovery = ReleaseSwitch(router, self.backend, self.path / "release")
        self.assertTrue(router.status()["held"])
        self.assertEqual((await recovery.recover())["state"], "rolled-back")
        self.assertEqual(self.backend.replacements, ["previous"])
        self.assertFalse(router.status()["held"])

    async def test_restart_resumes_a_committed_healthy_release(self):
        self.switch.record("previous", "candidate", "switched")
        self.router.hold()
        self.backend.active = "candidate"
        self.assertEqual((await self.switch.recover())["state"], "switched")
        self.assertEqual(self.backend.replacements, [])
        self.assertFalse(self.router.status()["held"])

    async def test_operator_hold_survives_missing_journal(self):
        self.router.hold()
        self.assertEqual(await self.switch.recover(), {"state": "held"})
        with self.assertRaisesRegex(RuntimeError, "already held"):
            await self.switch.switch("candidate")
        self.assertTrue(self.router.status()["held"])

    async def test_failed_rollback_does_not_forward_traffic(self):
        self.backend.failed.add("candidate")
        original_replace = self.backend.replace

        async def replace(image):
            await original_replace(image)
            if image == "previous":
                self.backend.failed.add(image)

        self.backend.replace = replace
        self.assertEqual((await self.switch.switch("candidate"))["state"], "rollback-unverified")
        self.assertTrue(self.router.status()["held"])
        with self.assertRaises(RuntimeError):
            await self.switch.switch("other")


if __name__ == "__main__":
    unittest.main()
