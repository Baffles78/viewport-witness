import tempfile
import unittest
from pathlib import Path

from release_router import ReleaseRouter
from release_switch import ReleaseSwitch, TrafficUnconfirmed


class Backend:
    def __init__(self):
        self.active = "previous"
        self.replacements = []
        self.failed = set()

    async def current(self):
        return self.active

    async def healthy(self, image):
        reference = image["sha"] if isinstance(image, dict) else image
        return image == self.active and reference not in self.failed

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

    async def test_active_work_check_runs_only_after_holding_traffic(self):
        async def busy():
            self.assertTrue(self.router.status()["held"])
            return False

        self.assertEqual((await self.switch.switch("candidate", ready_to_switch=busy))["state"], "active-work")
        self.assertEqual(self.backend.replacements, [])
        self.assertFalse(self.router.status()["held"])

    async def test_restart_recovers_interrupted_switch(self):
        self.switch.record("previous", "candidate", "switching", "a"*32)
        self.router.hold("a"*32)
        self.backend.active = "candidate"
        router = ReleaseRouter(12345, self.path / "hold")
        recovery = ReleaseSwitch(router, self.backend, self.path / "release")
        self.assertTrue(router.status()["held"])
        self.assertEqual((await recovery.recover())["state"], "rolled-back")
        self.assertEqual(self.backend.replacements, ["previous"])
        self.assertFalse(router.status()["held"])

    async def test_recovery_restores_the_configured_image_even_when_old_one_is_still_running(self):
        pinned = []

        async def pin(image):
            pinned.append(image)

        self.switch.record("previous", "candidate", "switching", "a"*32)
        self.router.hold("a"*32)
        recovery = ReleaseSwitch(self.router, self.backend, self.path / "release", restore_configuration=pin)
        self.assertEqual((await recovery.recover())["state"], "rolled-back")
        self.assertEqual(self.backend.replacements, [])
        self.assertEqual(pinned, ["previous"])

    async def test_restart_resumes_a_committed_healthy_release(self):
        self.switch.record("previous", "candidate", "switched", "a"*32)
        self.router.hold("a"*32)
        self.backend.active = "candidate"
        self.assertEqual((await self.switch.recover())["state"], "switched")
        self.assertEqual(self.backend.replacements, [])
        self.assertFalse(self.router.status()["held"])

    async def test_recovery_cannot_replace_the_image_with_a_disconnected_route(self):
        self.switch.record("previous", "candidate", "switching", "a"*32)
        self.router.hold("a"*32)
        self.backend.active = "candidate"
        self.assertEqual(await self.switch.recover(allow_replace=False), {"state": "recovery-unverified"})
        self.assertEqual(self.backend.replacements, [])
        self.assertTrue(self.router.status()["held"])

    async def test_verified_post_promotion_rollback_is_safe_to_retry(self):
        previous = {"sha": "b"*40}
        candidate = {"sha": "c"*40}
        self.backend.active = previous
        await self.switch.switch(candidate)
        with self.assertRaisesRegex(RuntimeError, "not the last candidate"):
            await self.switch.rollback("d"*40)
        self.assertEqual((await self.switch.rollback(candidate["sha"]))["state"], "rolled-back")
        self.assertEqual((await self.switch.rollback(candidate["sha"]))["state"], "rolled-back")
        self.assertEqual(self.backend.replacements, [candidate, previous])
        self.assertFalse(self.router.status()["held"])

    async def test_busy_rollback_keeps_the_current_version_serving_and_can_resume_later(self):
        previous = {"sha": "b"*40}
        candidate = {"sha": "c"*40}
        self.backend.active = previous
        await self.switch.switch(candidate)
        checks = []

        async def work_appeared(_previous, _candidate):
            checks.append(self.router.status()["held"])
            return not checks[-1]

        receipt = await self.switch.rollback(candidate["sha"], ready_to_rollback=work_appeared)
        self.assertEqual(receipt["state"], "rollback-deferred")
        self.assertEqual(checks, [False, True])
        self.assertFalse(self.router.status()["held"])
        self.assertEqual(self.backend.replacements, [candidate])
        self.assertEqual((await self.switch.rollback(candidate["sha"]))["state"], "rolled-back")

    async def test_recovery_of_pre_stop_hold_keeps_the_current_version_serving(self):
        self.switch.record("previous", "candidate", "holding", "a"*32)
        self.router.hold("a"*32)
        self.assertEqual((await self.switch.recover())["state"], "active-work")
        self.assertFalse(self.router.status()["held"])
        self.assertEqual(self.backend.replacements, [])

    async def test_lost_traffic_confirmation_does_not_start_an_unplanned_rollback(self):
        self.router = ReleaseRouter(12345, self.path / "hold", alternate_port=12346)
        journal = self.path / "release"
        responses = []

        def confirm(owner, release):
            self.assertEqual(release, "candidate")
            responses.append(self.router.status()["held"])
            if self.router.status()["held"]:
                self.router.resume_at(owner, 12346)
                raise OSError("Response not delivered.")
            self.assertEqual(self.router.status()["upstreamPort"], 12346)

        controller = ReleaseSwitch(self.router, self.backend, journal, resume_release=confirm)
        with self.assertRaises(TrafficUnconfirmed):
            await controller.switch("candidate")
        self.assertFalse(self.router.status()["held"])
        self.assertEqual(self.backend.replacements, ["candidate"])
        recovered = await controller.recover()
        self.assertEqual(recovered["state"], "switched")
        self.assertTrue(recovered["trafficConfirmed"])
        self.assertEqual(self.backend.replacements, ["candidate"])
        self.assertEqual(responses, [True, False])

    async def test_failed_final_journal_write_does_not_stop_the_release_already_serving(self):
        write = self.switch.record
        failed = False

        def record(*args, **kwargs):
            nonlocal failed
            if kwargs.get("traffic_confirmed") and not failed:
                failed = True
                raise OSError("Journal temporarily unavailable.")
            return write(*args, **kwargs)

        self.switch.record = record
        with self.assertRaises(TrafficUnconfirmed):
            await self.switch.switch("candidate")
        self.assertFalse(self.router.status()["held"])
        self.assertEqual(self.backend.replacements, ["candidate"])
        self.assertTrue((await self.switch.recover())["trafficConfirmed"])
        self.assertEqual(self.backend.replacements, ["candidate"])

    async def test_data_incompatibility_blocks_rollback_until_verified(self):
        previous = {"sha": "b"*40}
        candidate = {"sha": "c"*40}
        self.backend.active = previous
        eligible = False

        async def can_restore(original, promoted):
            self.assertEqual((original, promoted), (previous, candidate))
            return eligible

        self.switch.can_restore = can_restore
        await self.switch.switch(candidate)
        self.assertEqual((await self.switch.rollback(candidate["sha"]))["state"], "rollback-unverified")
        self.assertEqual(self.backend.replacements, [candidate])
        self.assertTrue(self.router.status()["held"])
        eligible = True
        self.assertEqual((await self.switch.recover())["state"], "rolled-back")
        self.assertEqual(self.backend.replacements, [candidate, previous])
        self.assertFalse(self.router.status()["held"])

    async def test_unavailable_cutover_check_releases_previous(self):
        async def check():
            raise RuntimeError("A prerequisite was unavailable")

        self.assertEqual((await self.switch.switch("candidate", ready_to_switch=check))["state"], "active-work")
        self.assertEqual(self.backend.replacements, [])
        self.assertFalse(self.router.status()["held"])

    async def test_operator_hold_survives_missing_journal(self):
        self.router.hold()
        self.assertEqual(await self.switch.recover(), {"state": "held"})
        with self.assertRaisesRegex(RuntimeError, "already held"):
            await self.switch.switch("candidate")
        self.assertTrue(self.router.status()["held"])

    async def test_old_success_does_not_clear_a_new_operator_hold(self):
        self.switch.record("previous", "candidate", "switched", "a"*32)
        self.backend.active = "candidate"
        self.router.hold()
        self.assertEqual(await self.switch.recover(), {"state": "held"})
        self.assertEqual(self.router.status()["holder"], "operator")
        self.assertEqual(self.backend.replacements, [])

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
