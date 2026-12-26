"""Local, encrypted Launch Check recovery. Never publish to the main release receipt."""
import datetime
import json
import os
from pathlib import Path
import re
import shutil
import sys
import tempfile

import backup_sqlite as recovery


DATABASE = recovery.DATABASE.parent / 'launch-check-live' / 'orders.db'
ROOT = recovery.WORK_ROOT / 'launch-check'
SNAPSHOT = re.compile(r'vw-([0-9]{8}T[0-9]{12}Z)\.db\.apexenc')
STAMP = '%Y%m%dT%H%M%S%fZ'
TABLES = {'launch_orders', 'launch_refunds', 'launch_payment_holds', 'launch_pilot_sales', 'launch_scans'}


def durable_copy(source, target):
    with open(source, 'rb') as src, open(target, 'xb') as dst:
        shutil.copyfileobj(src, dst)
        dst.flush()
        os.fsync(dst.fileno())


def snapshot(database=DATABASE, root=ROOT, key=recovery.KEY):
    os.umask(0o077)
    if database.resolve() != database or root.resolve() != root:
        raise ValueError('Unexpected backup path')
    root.mkdir(mode=0o700, exist_ok=True)
    if root.stat().st_uid != os.geteuid() or root.stat().st_mode & 0o077:
        raise ValueError('Private recovery directory required')
    # The shared helper takes an online snapshot, checks integrity, encrypts,
    # reads the ciphertext back, decrypts and compares restored bytes and rows.
    # Keep its offsite-specific receipt entirely inside the temporary workspace.
    # PrivateTmp also clears plaintext on a systemd timeout. Only encrypted
    # bytes and the local receipt enter the persistent recovery directory.
    with tempfile.TemporaryDirectory() as scratch, tempfile.TemporaryDirectory(dir=root) as stage:
        work = Path(stage)
        record = recovery.backup(database, Path(scratch).resolve(), key, stage + '/', durable_copy)
        saved = Path(record['object'])
        if not TABLES.issubset(record['row_counts']) or not SNAPSHOT.fullmatch(saved.name):
            raise ValueError('Unexpected ledger snapshot')
        receipt = {k: record[k] for k in ('completed_at', 'ciphertext_sha256', 'bytes',
                                          'authenticated_decryption', 'online_sqlite_backup', 'restored_integrity')}
        receipt.update(schema='launch-check-local/v1', file=saved.name)
        with (work / 'receipt').open('x') as out:
            json.dump(receipt, out)
            out.flush()
            os.fsync(out.fileno())
        os.link(saved, root / saved.name)
        os.replace(work / 'receipt', root / 'latest-success.json')
        fd = os.open(root, os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
    cutoff = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=89)
    for path in root.iterdir():
        match = SNAPSHOT.fullmatch(path.name)
        if match and path.name != saved.name and not path.is_symlink() and path.is_file():
            created = datetime.datetime.strptime(match[1], STAMP).replace(tzinfo=datetime.timezone.utc)
            if created <= cutoff:
                path.unlink()
    return receipt


if __name__ == '__main__':
    try:
        if sys.argv[1:] == ['--report-failure']:
            if os.environ.get('SERVICE_RESULT') != 'success':
                from launch_alerts import notify
                notify('backup')
        elif not sys.argv[1:]:
            snapshot()
            print('Launch Check recovery verified')
        else:
            raise ValueError('Unknown operation')
    except Exception:
        print('Launch Check recovery operation failed')
        raise SystemExit(1)
