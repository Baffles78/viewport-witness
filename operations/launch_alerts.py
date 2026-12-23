"""Fixed, private operator notices for the card lane."""
from contextlib import closing
import datetime
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess

from launch_backup import DATABASE, ROOT, SNAPSHOT, recovery


ACCESS = Path('/var/log/nginx/access.log')
MESSAGES = {
    'webhook': 'Launch Check could not accept a Stripe notification. Check delivery and signature verification.',
    'payment': 'Launch Check has an unmatched payment. Reconcile it before granting credits.',
    'refund': 'A Launch Check refund needs review. Verify its status before retrying.',
    'ledger': 'Launch Check could not open its order ledger. Keep checkout closed and check recovery.',
    'backup': 'Launch Check ledger backup failed or is missing. Check the protected recovery copy.',
}
ERRORS = {
    'payment requires reconciliation': 'payment',
    'refund needs reconciliation': 'refund',
    'live ledger is unavailable': 'ledger',
    'startup failed; the card lane is paused': 'ledger',
}
# Match only the configured Stripe destination in the host's combined access log.
# User agent is a delivery hint, never authorization or evidence of payment.
DELIVERY = re.compile(
    rb'^[^ ]+ - [^ ]+ \[([^\]]+)\] "POST /launch-check/stripe/webhook HTTP/[0-9.]+" '
    rb'[345][0-9]{2} [0-9]+ "[^"]*" "Stripe/[^"]*" host="qa\.honeygate\.app" server="qa\.honeygate\.app" '
)


def notify(kind):
    subprocess.run(['/usr/local/bin/apex-error', 'viewport-witness-launch-check', 'critical',
                    MESSAGES[kind], 'source=viewport-witness-launch-check'],
                   env={**os.environ, 'APEX_ERROR_STRICT': '1'}, check=True, timeout=10,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def failed_delivery(since, access):
    for path in (access, access.with_suffix('.log.1')):
        try:
            if path.stat().st_mtime < since:
                continue
            with path.open('rb') as stream:
                stream.seek(max(0, os.fstat(stream.fileno()).st_size - 32 * 1024**2))
                for line in stream:
                    if b'/launch-check/stripe/webhook' not in line:
                        continue
                    match = DELIVERY.match(line)
                    if match:
                        when = datetime.datetime.strptime(match[1].decode('ascii'), '%d/%b/%Y:%H:%M:%S %z')
                        if when.timestamp() >= since:
                            return True
        except FileNotFoundError:
            if path == access:
                raise
    return False


def backup_ok(root, now):
    try:
        record = json.loads((root / 'latest-success.json').read_text())
        stamp = datetime.datetime.fromisoformat(record['completed_at']).timestamp()
        if not SNAPSHOT.fullmatch(record['file']):
            return False
        path = root / record['file']
        return (record['schema'] == 'launch-check-local/v1' and record['authenticated_decryption'] is True
                and record['online_sqlite_backup'] is True and record['restored_integrity'] == 'ok'
                and 0 <= now - stamp <= 26*3600 and not path.is_symlink() and path.is_file()
                and 0 < path.stat().st_size == record['bytes'] <= recovery.LIMIT + 36
                and recovery.digest(path) == record['ciphertext_sha256'])
    except (OSError, KeyError, ValueError, TypeError, OverflowError):
        return False


def incidents(lines, since, now, database=DATABASE, root=ROOT, access=ACCESS):
    found = set()
    for line in lines:
        for prefix, kind in ERRORS.items():
            if line.startswith('[launch-check] error: ' + prefix):
                found.add(kind)
    try:
        if database.resolve() != database or not database.is_file() or not database.stat().st_size:
            found.add('ledger')
        else:
            # One-time log lines can disappear when the serving slot changes.
            # Only read existence flags, never return order or payment data.
            with closing(sqlite3.connect(database.as_uri() + '?mode=ro', uri=True, timeout=2)) as db:
                db.execute('PRAGMA trusted_schema=OFF')
                if db.execute('SELECT 1 FROM launch_payment_holds WHERE resolved_at IS NULL LIMIT 1').fetchone():
                    found.add('payment')
                if db.execute("SELECT 1 FROM launch_refunds WHERE status='needs_review' LIMIT 1").fetchone():
                    found.add('refund')
    except (OSError, sqlite3.Error):
        found.add('ledger')
    if not backup_ok(root, now):
        found.add('backup')
    try:
        if failed_delivery(since, access):
            found.add('webhook')
    except (OSError, ValueError):
        found.add('webhook')
    return found
