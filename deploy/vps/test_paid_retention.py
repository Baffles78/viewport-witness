import re
import sqlite3
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from paid_retention import (
    KEPT_UNTIL_EXPIRY, KNOWN_STATES, PAYMENT_AWARE_COMMIT, POLICY_AWARE, POLICY_PRE_PAID, UNRESOLVED_STATES,
    paid_records_at_risk, payment_aware, required_policy, rollback_gate,
)

ROOT = Path(__file__).resolve().parents[2]
NOW = 1_800_000_000
FUTURE, PAST = (NOW + 3600) * 1000, (NOW - 3600) * 1000


def volume(directory, rows, with_settlement=True):
    path = Path(directory) / "vw.db"
    database = sqlite3.connect(path)
    columns = "id TEXT, expires_at INTEGER, payment_id TEXT" + (", settlement_state TEXT" if with_settlement else "")
    database.execute(f"CREATE TABLE jobs ({columns})")
    for row in rows:
        # Rows are (id, expires_at, settlement_state); a payment id is present for every paid row.
        state = row[2] if len(row) > 2 else None
        paid = "p-" + row[0] if state or (len(row) > 3 and row[3]) else None
        values = (row[0], row[1], paid, *((state,) if with_settlement else ()))
        database.execute(f"INSERT INTO jobs VALUES ({','.join('?' * len(values))})", values)
    database.commit()
    database.close()
    return path


class RollbackTargetContract(unittest.TestCase):
    def test_states_match_what_the_application_can_store(self):
        declared = re.search(r"settlementState\?:(.*?)\| null", (ROOT / "src/types.ts").read_text(), re.S).group(1)
        self.assertEqual(set(re.findall(r"'(\w+)'", declared)), set(KNOWN_STATES))
        self.assertIn("waived", KEPT_UNTIL_EXPIRY)
        self.assertEqual(set(UNRESOLVED_STATES) & set(KEPT_UNTIL_EXPIRY), set())

    def test_the_payment_aware_commit_is_the_charge_on_success_merge(self):
        self.assertRegex(PAYMENT_AWARE_COMMIT, r"^[a-f0-9]{40}$")
        self.assertEqual(required_policy(True), POLICY_AWARE)
        self.assertEqual(required_policy(False), POLICY_PRE_PAID)

    def test_only_a_source_containing_the_commit_is_payment_aware(self):
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)

            def git(*arguments):
                return subprocess.run(("git", "-C", directory, "-c", "user.name=t", "-c", "user.email=t@t", *arguments),
                                      check=True, capture_output=True, text=True).stdout.strip()

            git("init", "-q")
            git("commit", "--allow-empty", "-qm", "before")
            before = git("rev-parse", "HEAD")
            git("commit", "--allow-empty", "-qm", "charge on success")
            marker = git("rev-parse", "HEAD")
            git("commit", "--allow-empty", "-qm", "after")
            after = git("rev-parse", "HEAD")
            with patch("paid_retention.PAYMENT_AWARE_COMMIT", marker):
                self.assertFalse(payment_aware(before, repo))
                self.assertTrue(payment_aware(marker, repo))
                self.assertTrue(payment_aware(after, repo))
                self.assertFalse(payment_aware("f" * 40, repo))
            self.assertFalse(payment_aware(after, repo))  # the real commit is not in this repository
            self.assertFalse(payment_aware(after, repo / "missing"))


class RetentionGate(unittest.TestCase):
    def check(self, rows, **options):
        with tempfile.TemporaryDirectory() as directory:
            return paid_records_at_risk(volume(directory, rows, **options), NOW)

    def test_each_state_that_an_older_build_could_harm_is_counted(self):
        for state in UNRESOLVED_STATES:
            self.assertEqual(self.check([("a", PAST, state)]), 1, state)  # even when expired: it never expires safely
        for state in KEPT_UNTIL_EXPIRY:
            self.assertEqual(self.check([("a", FUTURE, state)]), 1, state)
            self.assertEqual(self.check([("a", PAST, state)]), 0, state)

    def test_free_and_empty_volumes_hold_nothing_at_risk(self):
        self.assertEqual(self.check([("a", FUTURE, None), ("b", PAST, None)]), 0)
        self.assertEqual(self.check([("a", FUTURE)], with_settlement=False), 0)
        self.assertEqual(self.check([]), 0)

    def test_unexpired_legacy_paid_reports_count_in_both_schema_shapes(self):
        # A payment id with no settlement state is what a build before charge-on-success stored.
        legacy = [("old-paid", FUTURE, None, True), ("expired-paid", PAST, None, True), ("free", FUTURE, None)]
        self.assertEqual(self.check(legacy), 1)
        self.assertEqual(self.check(legacy, with_settlement=False), 1)
        self.assertEqual(self.check([("expired-paid", PAST, None, True)], with_settlement=False), 0)

    def test_an_unreadable_volume_fails_closed(self):
        with tempfile.TemporaryDirectory() as directory:
            self.assertIsNone(paid_records_at_risk(Path(directory) / "missing.db", NOW))
            empty = Path(directory) / "empty.db"
            sqlite3.connect(empty).close()
            self.assertIsNone(paid_records_at_risk(empty, NOW))
            odd = Path(directory) / "odd.db"
            database = sqlite3.connect(odd)
            database.execute("CREATE TABLE jobs (id TEXT)")
            database.close()
            self.assertIsNone(paid_records_at_risk(odd, NOW))
            self.assertIn("unverified", rollback_gate(False, empty, NOW))

    def test_a_payment_aware_target_is_never_blocked_by_paid_records(self):
        with tempfile.TemporaryDirectory() as directory:
            path = volume(directory, [("a", FUTURE, "waived"), ("b", PAST, "unknown")])
            self.assertIsNone(rollback_gate(True, path, NOW))
            self.assertIn("2 paid record", rollback_gate(False, path, NOW))
        with tempfile.TemporaryDirectory() as directory:
            self.assertIsNone(rollback_gate(False, volume(directory, []), NOW))


if __name__ == "__main__":
    unittest.main()
