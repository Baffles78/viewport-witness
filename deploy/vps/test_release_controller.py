import datetime
import hashlib
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, patch

from release_controller import (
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

    async def test_busy_switch_does_not_hold_traffic_or_stop_a_slot(self):
        previous = {"port": 3402, "container": "a"*64, "image": "sha256:"+"a"*64, "sha": "a"*40}
        candidate = {"port": 3404, "container": "b"*64, "image": "sha256:"+"b"*64, "sha": "b"*40}
        plan = {"previous": previous["sha"], "previousImage": previous["image"],
                "previousContainer": previous["container"], "candidate": candidate["sha"],
                "image": candidate["image"], "candidateContainer": candidate["container"],
                "independentReview": "test receipt", "schemaSha256": "c"*64,
                "backupCiphertextSha256": "d"*64}
        backup = {"ciphertext_sha256": "d"*64}
        backend = AsyncMock()
        backend.current.return_value = previous
        backend.candidate.return_value = candidate
        relay_status = {"held": False, "holder": None, "upstreamPort": 3402, "slots": [3402, 3404]}
        with (patch.object(SocketRelay, "request", return_value=relay_status) as relay,
              patch("release_controller.WarmSlots", return_value=backend),
              patch("release_controller.route_connected", return_value=True),
              patch("release_controller.database_ready", return_value=(False, "c"*64)),
              patch("release_controller.valid_backup", return_value=True),
              patch("release_controller.trusted_json", side_effect=[plan, backup]),
              patch.object(DockerBackend, "image_for", side_effect=lambda sha: "sha256:" + sha[:1]*64)):
            result = await operate("switch", candidate["sha"])
        self.assertEqual(result["state"], "active-work")
        self.assertTrue(all(call.args == ("status",) for call in relay.call_args_list))
        backend.replace.assert_not_called()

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
