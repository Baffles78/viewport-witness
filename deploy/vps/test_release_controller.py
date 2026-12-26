import datetime
import hashlib
import json
import sqlite3
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import AsyncMock, patch

from release_controller import (
    relay_on_disk,
    DockerBackend, IMAGE, SocketRelay, database_ready, operate, outcome_exit_code, recovery_needed, route_connected,
    valid_backup,
)


class ReleaseControllerTests(unittest.IsolatedAsyncioTestCase):
    def test_route_must_match_a_verified_public_connection(self):
        with tempfile.TemporaryDirectory() as directory:
            site = Path(directory) / "site"
            direct = b"    proxy_pass http://127.0.0.1:3402;\n"
            relay = b"    proxy_pass http://127.0.0.1:3403;\n"
            proof = {"publicProbeVerified": True, "configSha256": hashlib.sha256(relay).hexdigest()}
            with patch("release_controller.SITE", site), patch("release_controller.trusted_json", return_value=proof):
                self.assertFalse(route_connected())
                site.write_bytes(direct)
                self.assertFalse(route_connected())
                site.write_bytes(relay)
                self.assertTrue(route_connected())
                site.write_bytes(relay + b"# Changed without verifying the route\n")
                self.assertFalse(route_connected())

    def test_launch_check_webhook_must_share_the_verified_relay(self):
        config = (Path(__file__).resolve().parent.parent / "nginx" / "qa.honeygate.app.conf").read_bytes()
        with patch("release_controller.SITE") as site:
            site.read_bytes.return_value = config
            self.assertTrue(relay_on_disk())
            site.read_bytes.return_value = config.replace(b"            proxy_pass http://127.0.0.1:3403;\n", b"")
            self.assertFalse(relay_on_disk())
            site.read_bytes.return_value = config.replace(b"            proxy_pass http://127.0.0.1:3403;",
                                                          b"            proxy_pass http://127.0.0.1:3402;")
            self.assertFalse(relay_on_disk())

    def test_backup_must_be_recent_and_verified(self):
        now = datetime.datetime(2026, 12, 3, tzinfo=datetime.timezone.utc)
        receipt = {"schema": "viewport-witness-backup/v1", "online_sqlite_backup": True, "full_r2_readback": True,
                   "authenticated_decryption": True, "restored_integrity": "ok",
                   "completed_at": "2026-12-02T23:55:00Z"}
        self.assertTrue(valid_backup(receipt, now))
        self.assertFalse(valid_backup({**receipt, "full_r2_readback": False}, now))
        self.assertFalse(valid_backup({**receipt, "online_sqlite_backup": False}, now))
        self.assertFalse(valid_backup(receipt, now + datetime.timedelta(hours=1)))

    def test_older_relay_cannot_own_a_release(self):
        with patch.object(SocketRelay, "request", return_value={"held": False}) as command:
            with self.assertRaisesRegex(RuntimeError, "hold ownership"):
                SocketRelay().status()
            command.assert_called_once_with("status")

    def test_resume_at_verified_slot_requires_confirmed_traffic(self):
        owner = "a"*32
        replies = [
            {"held": True, "holder": owner, "upstreamPort": 3402, "slots": [3402, 3404]},
            {"held": False, "holder": None, "upstreamPort": 3402, "slots": [3402, 3404]},
        ]
        with patch.object(SocketRelay, "request", side_effect=replies) as command:
            with self.assertRaisesRegex(RuntimeError, "Traffic did not resume"):
                SocketRelay().resume_release(owner, {"port": 3404})
            self.assertEqual(command.call_args.args, (f"resume-at {owner} 3404",))

    def release(self, policy="pre-paid-window"):
        previous = {"port": 3402, "container": "a"*64, "image": "sha256:"+"a"*64, "sha": "a"*40}
        candidate = {"port": 3404, "container": "b"*64, "image": "sha256:"+"b"*64, "sha": "b"*40}
        plan = {"previous": previous["sha"], "previousImage": previous["image"],
                "previousContainer": previous["container"], "candidate": candidate["sha"],
                "image": candidate["image"], "candidateContainer": candidate["container"],
                "independentReview": "test receipt", "schemaSha256": "c"*64,
                "backupCiphertextSha256": "d"*64, "rollbackPolicy": policy,
                "migratedSchemaSha256": "e"*64}
        if policy == "pre-paid-window":
            plan["rollbackException"] = "Decision recorded on issue 150 (test receipt)"
        backend = AsyncMock()
        backend.current.return_value = previous
        backend.candidate.return_value = candidate
        return previous, candidate, plan, backend

    def operation(self, plan, backend, aware=False, block=None, ready=False, port=3402):
        relay_status = {"held": False, "holder": None, "upstreamPort": port, "slots": [3402, 3404]}
        backup = {"ciphertext_sha256": "d"*64}
        stack = ExitStack()
        stack.enter_context(patch.object(SocketRelay, "request", return_value=relay_status))
        stack.enter_context(patch("release_controller.WarmSlots", return_value=backend))
        stack.enter_context(patch("release_controller.route_connected", return_value=True))
        stack.enter_context(patch("release_controller.database_ready", return_value=(ready, "c"*64)))
        stack.enter_context(patch("release_controller.valid_backup", return_value=True))
        stack.enter_context(patch("release_controller.trusted_json",
                                      side_effect=lambda path: backup if path.name == "latest-success.json" else plan))
        stack.enter_context(patch("release_controller.payment_aware", return_value=aware))
        stack.enter_context(patch("release_controller.rollback_gate", return_value=block))
        stack.enter_context(patch.object(DockerBackend, "image_for", side_effect=lambda sha: "sha256:" + sha[:1]*64))
        return stack

    async def test_busy_switch_does_not_hold_traffic_or_stop_a_slot(self):
        previous, candidate, plan, backend = self.release()
        with self.operation(plan, backend):
            result = await operate("switch", candidate["sha"])
        self.assertEqual(result["state"], "active-work")
        backend.replace.assert_not_called()

    async def test_plan_must_state_the_rollback_policy_that_matches_the_previous_release(self):
        previous, candidate, plan, backend = self.release(policy="payment-aware")
        with self.operation(plan, backend, aware=False):
            with self.assertRaisesRegex(RuntimeError, "rollback policy"):
                await operate("preflight", candidate["sha"])
        with self.operation(plan, backend, aware=True):
            result = await operate("preflight", candidate["sha"])
        self.assertEqual(result["rollbackPolicy"], "payment-aware")
        previous, candidate, plan, backend = self.release(policy="pre-paid-window")
        with self.operation(plan, backend, aware=True):
            with self.assertRaisesRegex(RuntimeError, "rollback policy"):
                await operate("preflight", candidate["sha"])

    async def test_plan_without_the_post_migration_hash_is_refused(self):
        previous, candidate, plan, backend = self.release()
        del plan["migratedSchemaSha256"]
        with self.operation(plan, backend):
            with self.assertRaisesRegex(RuntimeError, "after the candidate has migrated"):
                await operate("preflight", candidate["sha"])

    async def test_a_previous_build_that_is_not_payment_aware_needs_a_recorded_exception(self):
        previous, candidate, plan, backend = self.release()
        for missing in ("rollbackException",):
            broken = {key: value for key, value in plan.items() if key != missing}
            with self.operation(broken, backend):
                with self.assertRaisesRegex(RuntimeError, "rollbackException"):
                    await operate("preflight", candidate["sha"])
        blank = {**plan, "rollbackException": "  "}
        with self.operation(blank, backend):
            with self.assertRaisesRegex(RuntimeError, "rollbackException"):
                await operate("preflight", candidate["sha"])

    async def test_paid_job_finishing_after_the_early_checks_stops_the_switch(self):
        previous, candidate, plan, backend = self.release(policy="payment-aware")
        # The early checks pass; after the relay is held and drained the volume holds a paid report.
        verdicts = iter([None, None, None, None, "paid records on the volume", None])
        seen = {}

        class Capture:
            def __init__(self, *_args, **_kwargs):
                pass
            async def switch(self, _candidate, ready_to_switch=None):
                seen["ready"] = await ready_to_switch()
                return {"state": "active-work"}

        with self.operation(plan, backend, aware=True, ready=True), patch("release_controller.ReleaseSwitch", Capture), \
                patch("release_controller.retention_block", side_effect=lambda _sha: next(verdicts, None)):
            await operate("switch", candidate["sha"])
        self.assertFalse(seen["ready"])

    async def test_release_is_refused_when_the_previous_build_cannot_keep_paid_reports(self):
        previous, candidate, plan, backend = self.release()
        with self.operation(plan, backend, aware=False, block="2 paid record(s) at risk"):
            with self.assertRaisesRegex(RuntimeError, "not a safe rollback target"):
                await operate("switch", candidate["sha"])
        backend.replace.assert_not_called()

    async def test_candidate_that_cannot_keep_paid_reports_is_refused(self):
        previous, candidate, plan, backend = self.release(policy="payment-aware")
        verdicts = {previous["sha"]: None, candidate["sha"]: "paid records on the volume"}
        with self.operation(plan, backend, aware=True), \
                patch("release_controller.retention_block", side_effect=lambda sha: verdicts[sha]):
            with self.assertRaisesRegex(RuntimeError, "candidate cannot be started"):
                await operate("switch", candidate["sha"])
        backend.replace.assert_not_called()

    async def test_rollback_is_blocked_only_for_the_release_that_is_serving(self):
        previous, candidate, plan, backend = self.release()
        journal = {"previous": previous, "candidate": candidate, "state": "switched", "owner": "a"*32}
        backend.current.return_value = candidate
        for requested, serving in ((candidate["sha"], previous), ("c"*40, candidate)):
            backend.current.return_value = serving
            with self.operation(plan, backend, port=3404 if serving is candidate else 3402, block="paid records"), \
                    patch("release_controller.ReleaseSwitch.rollback", new_callable=AsyncMock,
                          return_value={"state": "rollback-deferred"}) as rollback, \
                    patch("pathlib.Path.read_text", return_value=json.dumps(journal)):
                result = await operate("rollback", requested)
            self.assertEqual(result["state"], "rollback-deferred")
            rollback.assert_awaited_once()

    async def test_a_rollback_after_migration_accepts_the_migrated_schema_hash(self):
        previous, candidate, plan, backend = self.release(policy="payment-aware")
        seen = {}

        class Capture:
            def __init__(self, *_args, can_restore=None, **_kwargs):
                seen["can_restore"] = can_restore
            async def switch(self, *_args, **_kwargs):
                return {"state": "switched"}

        for hashed, accepted in (("c"*64, True), ("e"*64, True), ("f"*64, False)):
            with self.operation(plan, backend, aware=True, ready=True), patch("release_controller.ReleaseSwitch", Capture), \
                    patch("release_controller.database_ready", side_effect=[(True, "c"*64), (True, hashed)]):
                await operate("switch", candidate["sha"])
                self.assertEqual(await seen["can_restore"](previous, candidate), accepted, hashed)

    async def test_rollback_to_an_unsafe_build_is_blocked_before_traffic_is_held(self):
        previous, candidate, plan, backend = self.release()
        journal = {"previous": previous, "candidate": candidate, "state": "switched", "owner": "a"*32}
        backend.current.return_value = candidate
        with self.operation(plan, backend, port=3404, block="paid records on the volume"):
            with patch("release_controller.ReleaseSwitch.rollback", new_callable=AsyncMock) as rollback, \
                    patch("pathlib.Path.read_text", return_value=json.dumps(journal)):
                result = await operate("rollback", candidate["sha"])
        self.assertEqual(result["state"], "rollback-blocked")
        self.assertEqual(result["reason"], "paid records on the volume")
        rollback.assert_not_called()
        self.assertEqual(outcome_exit_code("rollback", result), 1)

    async def test_a_restore_after_a_failed_cutover_also_respects_the_gate(self):
        previous, candidate, plan, backend = self.release()
        aware_plan = {**plan, "rollbackPolicy": "payment-aware"}
        backend.current.return_value = previous
        seen = {}

        class Capture:
            def __init__(self, *_args, can_restore=None, **_kwargs):
                seen["can_restore"] = can_restore
            async def switch(self, *_args, **_kwargs):
                return {"state": "switched"}

        with self.operation(aware_plan, backend, ready=True, aware=True), patch("release_controller.ReleaseSwitch", Capture):
            await operate("switch", candidate["sha"])
            self.assertTrue(await seen["can_restore"](previous, candidate))
        with self.operation(plan, backend, ready=True) as _, patch("release_controller.ReleaseSwitch", Capture):
            with patch("release_controller.retention_block", return_value=None):
                await operate("switch", candidate["sha"])
            with patch("release_controller.retention_block", return_value="paid records on the volume"):
                self.assertFalse(await seen["can_restore"](previous, candidate))

    def test_switch_only_reports_success_if_the_candidate_is_serving(self):
        self.assertEqual(outcome_exit_code("switch", {"state": "switched"}), 0)
        self.assertEqual(outcome_exit_code("switch", {"state": "rolled-back"}), 1)
        self.assertEqual(outcome_exit_code("switch", {"state": "active-work"}), 75)
        self.assertEqual(outcome_exit_code("switch", {"state": "drain-timed-out"}), 75)
        self.assertEqual(outcome_exit_code("preflight", {"ready": False}), 75)
        self.assertEqual(outcome_exit_code("rollback", {"state": "rolled-back"}), 0)
        self.assertEqual(outcome_exit_code("rollback", {"state": "rollback-deferred"}), 75)

    def test_recovery_only_checks_persisted_unfinished_work(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            journal, marker = root / "switch.json", root / "held"
            self.assertFalse(recovery_needed(journal, marker))
            journal.write_text('{"state":"switching","owner":"fixture"}')
            self.assertTrue(recovery_needed(journal, marker))
            journal.write_text('{"state":"switched","owner":"fixture"}')
            self.assertFalse(recovery_needed(journal, marker))
            journal.write_text('{"state":"switched","owner":"fixture","trafficConfirmed":false}')
            self.assertTrue(recovery_needed(journal, marker))
            journal.write_text('{"state":"switched","owner":"fixture","trafficConfirmed":true}')
            marker.write_text("operator")
            self.assertFalse(recovery_needed(journal, marker))
            marker.write_text("fixture")
            self.assertTrue(recovery_needed(journal, marker))

    def test_invalid_recovery_state_is_never_silently_skipped(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            journal, marker = root / "switch.json", root / "held"
            for content in ("[]", "null", "{", '{"state":[]}'):
                journal.write_text(content)
                self.assertTrue(recovery_needed(journal, marker))
            journal.write_text('{"state":"switched","owner":"fixture"}')
            marker.mkdir()
            self.assertTrue(recovery_needed(journal, marker))

    def test_running_jobs_or_settling_payments_prevent_a_switch(self):
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory) / "fixture.sqlite"
            self.assertEqual(database_ready(path), (False, None))
            database = sqlite3.connect(path)
            try:
                database.execute("CREATE TABLE jobs (status TEXT, settlement_state TEXT)")
                clean = database_ready(path)
                self.assertTrue(clean[0])
                self.assertEqual(len(clean[1]), 64)
                for status, settlement in (("queued", None), ("running", None), ("retryable", None),
                                           ("payment_pending", "settling"), ("payment_pending", "unknown"),
                                           ("payment_pending", None)):
                    database.execute("INSERT INTO jobs VALUES (?,?)", (status, settlement))
                    database.commit()
                    self.assertEqual(database_ready(path), (False, clean[1]))
                    database.execute("DELETE FROM jobs")
                    database.commit()
            finally:
                database.close()

    async def test_rollback_tag_uses_only_the_locked_artifact(self):
        expected = "sha256:" + "a" * 64
        source = "b" * 40
        release = {"sha": source, "image": expected}
        backend = DockerBackend()
        with patch("release_controller.run", side_effect=[expected + " " + source, ""]) as operation:
            await backend.pin_selected(release)
            self.assertEqual(operation.call_args.args, ("docker", "tag", expected, IMAGE))
        with patch("release_controller.run", return_value="sha256:" + "c" * 64 + " " + source) as operation:
            with self.assertRaisesRegex(RuntimeError, "pinned release artifact"):
                await backend.pin_selected(release)
            self.assertEqual(operation.call_count, 1)


if __name__ == "__main__":
    unittest.main()
