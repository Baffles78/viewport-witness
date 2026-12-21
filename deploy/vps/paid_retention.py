"""Decide whether an image is a safe rollback target for the paid reports on the data volume.

A rollback target must (1) apply the current charge rule, (2) understand the stored payment
records (`settlement_state` including `waived`, `report_digest`), and (3) keep payment-aware
retention and the settlement checks on the artifact routes. All three arrived together with
the charge-on-success change, so a target qualifies when its source contains that commit.
An older build evicts or serves paid records it does not understand, so it may only run
while the volume holds none that it could harm.
"""

import sqlite3
import subprocess
import time
from pathlib import Path

# Merge commit of PR #148 (charge on success). A rollback target must contain it.
PAYMENT_AWARE_COMMIT = "981dd78ea972645ef1c43faee7791d2d330fd619"

# Payment may still be collected: an older build deletes these once expires_at passes, and
# some of them never expire in a payment-aware build.
UNRESOLVED_STATES = ("authorized", "settling", "unknown")
# Delivered or not-charged records an older build serves without a settlement check or evicts
# early, until they expire.
KEPT_UNTIL_EXPIRY = ("settled", "waived", "released", "rejected")
# Guard for src/types.ts drift: every state the application can store.
KNOWN_STATES = frozenset(UNRESOLVED_STATES + KEPT_UNTIL_EXPIRY)

# What a managed release plan must say about its rollback target (`rollbackPolicy`).
POLICY_AWARE = "payment-aware"
POLICY_PRE_PAID = "pre-paid-window"


def payment_aware(sha, repo, run=subprocess.run):
    """True only if the source revision contains the charge-on-success commit."""
    try:
        done = run(("git", "-C", str(repo), "merge-base", "--is-ancestor", PAYMENT_AWARE_COMMIT, sha),
                   capture_output=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return False
    return done.returncode == 0


def required_policy(target_is_aware):
    return POLICY_AWARE if target_is_aware else POLICY_PRE_PAID


def paid_records_at_risk(path, now=None):
    """Count paid records a non-payment-aware build could harm; None means the volume is unreadable."""
    now_ms = int((time.time() if now is None else now) * 1000)
    try:
        database = sqlite3.connect(Path(path).as_uri() + "?mode=ro", uri=True, timeout=1)
        try:
            columns = {row[1] for row in database.execute("PRAGMA table_info(jobs)")}
            if not columns:
                return None
            if "payment_id" not in columns or "expires_at" not in columns:
                return None
            # Legacy paid reports (a payment id and no settlement state) are kept until they expire,
            # exactly as src/db/settlement.ts protectedFromEviction() keeps them.
            legacy = "(payment_id IS NOT NULL AND expires_at > ?)"
            if "settlement_state" not in columns:
                return database.execute(f"SELECT COUNT(*) FROM jobs WHERE {legacy}", (now_ms,)).fetchone()[0]
            unresolved = ",".join("?" * len(UNRESOLVED_STATES))
            kept = ",".join("?" * len(KEPT_UNTIL_EXPIRY))
            return database.execute(
                f"SELECT COUNT(*) FROM jobs WHERE settlement_state IN ({unresolved}) "
                f"OR (settlement_state IN ({kept}) AND expires_at > ?) "
                f"OR (settlement_state IS NULL AND {legacy})",
                (*UNRESOLVED_STATES, *KEPT_UNTIL_EXPIRY, now_ms, now_ms),
            ).fetchone()[0]
        finally:
            database.close()
    except (OSError, sqlite3.Error):
        return None


def rollback_gate(target_is_aware, path, now=None):
    """Return None when the rollback may proceed, otherwise the reason it is blocked."""
    if target_is_aware:
        return None
    count = paid_records_at_risk(path, now)
    if count is None:
        return "The data volume could not be read, so paid-report retention is unverified."
    if count:
        return (f"{count} paid record(s) on the volume would be unsafe under a build without "
                "payment-aware retention. They clear when they expire (RETENTION_DAYS) and resolve.")
    return None
