import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, Mock, patch

from live_release import CANARY_SECONDS, ReleaseService, close_paid_ingress, verify_payment_challenges


class DispatchTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.old = {"sha": "a"*40, "port": 3402, "container": "a"*64, "image": "sha256:"+"a"*64}
        self.new = {"sha": "b"*40, "port": 3404, "container": "b"*64, "image": "sha256:"+"b"*64}
        self.service = ReleaseService()
        self.service.boot = AsyncMock(return_value=self.old)
        self.service.receipt = Mock(side_effect=lambda sha, state, **data: {"sha": sha, "state": state, **data})

    async def test_checked_queue_defers_busy_work(self):
        with (patch("live_release.optional_record", side_effect=[{"sha": self.new["sha"]}, None, None]),
              patch("live_release.controller.operate", new_callable=AsyncMock, return_value={"ready": False}) as operate):
            result = await self.service.tick()
        self.assertEqual(result["state"], "waiting-for-idle")
        operate.assert_awaited_once_with("preflight", self.new["sha"])

    async def test_full_monitor_window_is_required(self):
        journal = {"state": "switched", "previous": self.old, "candidate": self.new, "trafficConfirmed": True}
        self.service.boot.return_value = self.new
        self.service.observe = AsyncMock(return_value={"requests": 4})
        started = 1000
        with (patch("live_release.controller.trusted_json", return_value=journal),
              patch("live_release.optional_record", side_effect=[
                  {"sha": self.new["sha"]},
                  {"sha": self.new["sha"], "state": "observing", "started": started,
                   "lastSample": started+CANARY_SECONDS-20},
                  journal,
              ])):
            result = await self.service.tick(now=lambda: started+CANARY_SECONDS)
        self.assertEqual(result["state"], "deployed")
        self.service.observe.assert_awaited_once_with(self.new, started)

    async def test_risky_sample_checks_rollback_without_interrupting_busy_work(self):
        journal = {"state": "switched", "previous": self.old, "candidate": self.new, "trafficConfirmed": True}
        self.service.boot.return_value = self.new
        self.service.observe = AsyncMock(side_effect=subprocess.CalledProcessError(1, ["docker", "stats"]))
        with (patch("live_release.controller.trusted_json", return_value=journal),
              patch("live_release.optional_record", side_effect=[
                  {"sha": self.new["sha"]},
                  {"sha": self.new["sha"], "state": "observing", "started": 10, "lastSample": 15},
                  journal,
              ]),
              patch("live_release.controller.operate", new_callable=AsyncMock,
                    return_value={"state": "rollback-deferred"}) as operate):
            result = await self.service.tick(now=lambda: 20)
        self.assertEqual(result["state"], "rollback-pending")
        operate.assert_awaited_once_with("rollback", self.new["sha"])

    async def test_rolled_back_revision_stays_rejected_after_queue_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.service.state = Path(tmp)
            with (patch("live_release.controller.operate", new_callable=AsyncMock,
                        return_value={"state": "rolled-back"}) as operate,
                  patch("live_release.controller.trusted_directory"),
                  patch("live_release.public_probe"), patch("live_release.verify_payment_challenges")):
                result = await self.service.rollback(self.new["sha"])
                self.assertEqual(result["state"], "rolled-back")
                with patch("live_release.optional_record", side_effect=[{"sha": self.new["sha"]}, None, None]):
                    replayed = await self.service.tick()
            self.assertEqual(replayed["state"], "rejected")
            self.assertEqual(replayed["reason"], "previously-rolled-back")
            operate.assert_awaited_once_with("rollback", self.new["sha"])

    async def test_blocked_rollback_closes_paid_ingress_and_stops_retrying_once_confirmed(self):
        blocked = {"state": "rollback-blocked", "reason": "2 paid record(s) on the volume"}
        with (patch("live_release.controller.operate", new_callable=AsyncMock, return_value=blocked),
              patch("live_release.close_paid_ingress", return_value=[]) as close):
            result = await self.service.rollback(self.new["sha"])
        close.assert_called_once_with()
        self.assertEqual((result["state"], result["paidIngressClosed"]), ("rollback-blocked", True))
        self.assertEqual(result["reason"], blocked["reason"])
        saved = {"sha": self.new["sha"], "state": "rollback-blocked", "paidIngressClosed": True}
        with (patch("live_release.optional_record", side_effect=[{"sha": self.new["sha"]}, saved]),
              patch("live_release.controller.operate", new_callable=AsyncMock) as operate):
            self.assertEqual(await self.service.tick(), saved)
        operate.assert_not_awaited()

    async def test_an_unconfirmed_closure_is_reported_and_retried(self):
        blocked = {"state": "rollback-blocked", "reason": "paid records"}
        with (patch("live_release.controller.operate", new_callable=AsyncMock, return_value=blocked),
              patch("live_release.close_paid_ingress", return_value=["POST /mcp answered 402"])):
            result = await self.service.rollback(self.new["sha"])
        self.assertFalse(result["paidIngressClosed"])
        saved = {"sha": self.new["sha"], "state": "rollback-blocked", "paidIngressClosed": False}
        with (patch("live_release.optional_record", side_effect=[{"sha": self.new["sha"]}, saved]),
              patch("live_release.controller.operate", new_callable=AsyncMock, return_value=blocked) as operate,
              patch("live_release.close_paid_ingress", return_value=[])):
            retried = await self.service.tick()
        operate.assert_awaited_once_with("rollback", self.new["sha"])
        self.assertTrue(retried["paidIngressClosed"])

    def test_closing_goes_through_its_own_unit_because_this_one_is_sandboxed(self):
        with patch("live_release.subprocess.run") as run:
            self.assertEqual(close_paid_ingress(), [])
        self.assertEqual(run.call_args.args[0], ["systemctl", "start", "viewport-witness-paid-ingress@close.service"])
        with patch("live_release.subprocess.run", side_effect=subprocess.CalledProcessError(1, "systemctl")):
            self.assertIn("did not confirm", close_paid_ingress()[0])
        unit = (Path(__file__).parent / "viewport-witness-paid-ingress@.service").read_text()
        self.assertNotIn("ProtectSystem", unit)
        self.assertIn("paid_ingress.py %i", unit)

    def test_a_closed_ingress_is_verified_by_its_refusals_not_its_challenges(self):
        with (patch("live_release.paid_ingress.current", return_value="closed"),
              patch("live_release.paid_ingress.verify_public") as verify,
              patch("live_release.invoke_public") as invoke):
            verify_payment_challenges()
        verify.assert_called_once()
        invoke.assert_not_called()

    async def test_boot_refuses_to_start_a_saved_image_the_volume_cannot_keep_safe(self):
        service = ReleaseService()
        backend = AsyncMock()
        backend.current.return_value = None
        service.backend = backend
        journal = {"state": "switched", "previous": self.old, "candidate": self.new, "trafficConfirmed": True}
        route = {"held": False, "slots": [3402, 3404], "upstreamPort": 3404}
        with (patch("live_release.controller.route_connected", return_value=True),
              patch("live_release.controller.SLOTS", {3402, 3404}),
              patch("live_release.optional_record", return_value=journal),
              patch("live_release.controller.retention_block", return_value="paid records on the volume"),
              patch.object(service.router, "status", return_value=route)):
            with self.assertRaisesRegex(RuntimeError, "cannot be started on this volume"):
                await service.boot()
        backend.replace.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
