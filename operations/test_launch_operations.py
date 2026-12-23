"""Use the host's Python with cryptography. No network or actual notifications."""
from contextlib import closing
import datetime
import json
import os
from pathlib import Path
import runpy
import sqlite3
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from cryptography.hazmat.primitives.ciphers.aead import AESGCM

import error_watch as watch
import launch_alerts as alerts
import launch_backup as backup


class LaunchOperations(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name).resolve()
        self.key = self.base / 'key'
        self.key.write_bytes(os.urandom(32))
        self.key.chmod(0o600)
        self.db = self.base / 'orders.db'
        self.live = sqlite3.connect(self.db)
        self.addCleanup(self.live.close)
        self.live.execute('PRAGMA journal_mode=WAL')
        for table in backup.TABLES:
            self.live.execute(f'CREATE TABLE {table}(id TEXT)')
        self.live.execute('ALTER TABLE launch_payment_holds ADD COLUMN resolved_at INTEGER')
        self.live.execute('ALTER TABLE launch_refunds ADD COLUMN status TEXT')
        self.live.execute("INSERT INTO launch_orders VALUES ('fixture-order')")
        self.live.commit()
        self.root = self.base / 'launch-check'
        self.access = self.base / 'access.log'
        self.access.touch()
        self.addCleanup(os.umask, os.umask(0o077))

    def save(self):
        return backup.snapshot(self.db, self.root, self.key)

    def test_restore_committed_wal_and_separate_receipt(self):
        main = self.base / 'latest-success.json'
        main.write_text('original')
        record = self.save()
        self.assertEqual(main.read_text(), 'original')
        self.assertNotIn('full_r2_readback', record)
        self.assertTrue(alerts.backup_ok(self.root, time.time()))
        self.assertFalse(alerts.backup_ok(self.root, time.time() + 27*3600))
        file = self.root / record['file']
        self.assertEqual(file.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.root.stat().st_mode & 0o777, 0o700)
        envelope = file.read_bytes()
        self.assertNotIn(b'fixture-order', envelope)
        restored = self.base / 'restored.db'
        restored.write_bytes(AESGCM(self.key.read_bytes()).decrypt(envelope[8:20], envelope[20:], b'APEXREC1'))
        with closing(sqlite3.connect(restored)) as db:
            self.assertEqual(db.execute('PRAGMA integrity_check').fetchone(), ('ok',))
            self.assertEqual(db.execute('SELECT id FROM launch_orders').fetchone(), ('fixture-order',))
        file.write_bytes(envelope[:-1])
        self.assertFalse(alerts.backup_ok(self.root, time.time()))
        file.unlink()
        self.assertFalse(alerts.backup_ok(self.root, time.time()))

    def test_failed_copy_keeps_previous_backup_and_prunes_only_after_success(self):
        first = self.save()
        old = self.root / 'vw-20000101T000000000000Z.db.apexenc'
        other = self.root / 'other.db.apexenc'
        old.touch()
        other.touch()
        with patch.object(backup, 'durable_copy', side_effect=OSError), self.assertRaises(OSError):
            self.save()
        self.assertTrue(old.exists())
        self.assertEqual(json.loads((self.root / 'latest-success.json').read_text()), first)
        self.save()
        self.assertFalse(old.exists())
        self.assertTrue(other.exists())
        self.assertTrue((self.root / first['file']).exists())
        self.live.execute('DROP TABLE launch_orders')
        with self.assertRaises(ValueError):
            self.save()

    def test_failed_hook_and_missing_ledger(self):
        with patch.dict(os.environ, SERVICE_RESULT='timeout'), patch.object(alerts, 'notify') as notify, \
                patch.object(sys, 'argv', ['launch_backup.py', '--report-failure']):
            runpy.run_path(backup.__file__, run_name='__main__')
            notify.assert_called_once_with('backup')
        self.assertEqual(alerts.incidents([], 0, time.time(), self.base/'missing', self.root, self.access),
                         {'backup', 'ledger'})

    def test_persistent_incidents_survive_log_loss(self):
        self.save()
        def check():
            return alerts.incidents([], 0, time.time(), self.db, self.root, self.access)
        self.assertEqual(check(), set())
        self.live.execute("INSERT INTO launch_payment_holds VALUES ('fixture', NULL)")
        self.live.execute("INSERT INTO launch_refunds VALUES ('fixture', 'needs_review')")
        self.live.commit()
        self.assertEqual(check(), {'payment', 'refund'})
        self.live.execute('UPDATE launch_payment_holds SET resolved_at=123')
        self.live.execute("UPDATE launch_refunds SET status='succeeded'")
        self.live.commit()
        self.assertEqual(check(), set())
        self.live.execute('DROP TABLE launch_refunds')
        self.assertEqual(check(), {'ledger'})

    def test_quiet_poll_does_not_reset_card_cooldown(self):
        with patch.dict(os.environ, WATCH_LAUNCH_CHECK='1'), patch.object(watch, 'STATE_PATH', str(self.base/'state')), \
             patch.object(watch, 'active_container', return_value='fixture'), \
             patch.object(watch, 'container_health', return_value='healthy'), \
             patch.object(watch, 'probe_route', return_value=(402, 1800)), \
             patch.object(watch, 'new_error_lines', return_value=[]), patch.object(watch, 'REPEAT_SECONDS', 3600), \
             patch.object(alerts, 'incidents', side_effect=[{'webhook'}, set(), {'webhook'}, {'webhook'}]), \
             patch.object(alerts, 'notify') as notify:
            for now in (1000, 1300, 1600):
                watch.main(now=now)
            notify.assert_called_once_with('webhook')
            watch.main(now=4600)
            self.assertEqual(notify.call_count, 2)

    def test_webhook_host_status_time_and_rotation(self):
        line = ('host - - [23/Dec/2026:05:24:42 +0000] "POST /launch-check/stripe/webhook HTTP/2.0" '
                '400 12 "-" "Stripe/1.0 (+https://stripe.com/docs/webhooks)" host="qa.honeygate.app" '
                'server="qa.honeygate.app" purpose="-"\n')
        self.access.write_text(line.replace('400 ', '200 ') + line.replace('Stripe/', 'Other/')
                               + line.replace('qa.honeygate.app', 'other.example'))
        self.assertFalse(alerts.failed_delivery(0, self.access))
        rotated = self.base / 'access.log.1'
        rotated.write_text(line)
        self.assertTrue(alerts.failed_delivery(0, self.access))
        rotated.write_text(line.replace('400 ', '503 '))
        self.assertTrue(alerts.failed_delivery(0, self.access))
        self.assertFalse(alerts.failed_delivery(datetime.datetime(2027, 1, 1).timestamp(), self.access))

    def test_only_fixed_card_alerts_reach_owner_policy(self):
        entries = []
        lines = ['[launch-check] error: payment requires reconciliation evt_private unmatched_checkout',
                 '[launch-check] error: refund needs reconciliation fixture-order',
                 '[launch-check] error: live ledger is unavailable; checkout is paused',
                 '[launch-check] error: owner browser unavailable', 'other error: fixture-order']
        def collect(command, **kwargs):
            self.assertEqual(command[0], '/usr/local/bin/apex-error')
            entries.append(dict(project=command[1], severity=command[2], message=command[3], context=command[4]))
        def classify(errors, since, now):
            return classify_real(errors, since, now, self.db, self.root, self.access)
        classify_real = alerts.incidents
        with patch.dict(os.environ, WATCH_LAUNCH_CHECK='1'), patch.object(watch, 'STATE_PATH', str(self.base/'state')), \
             patch.object(watch, 'active_container', return_value='fixture'), \
             patch.object(watch, 'container_health', return_value='healthy'), \
             patch.object(watch, 'probe_route', return_value=(402, 1800)), \
             patch.object(watch, 'new_error_lines', return_value=lines), \
             patch.object(alerts, 'failed_delivery', return_value=True), \
             patch.object(alerts, 'incidents', side_effect=classify), patch.object(subprocess, 'run', side_effect=collect):
            watch.main(now=1000)
            watch.main(now=1300)
        self.assertEqual(len(entries), 6)
        self.assertEqual(entries[0]['severity'], 'error')
        self.assertCountEqual([e['message'] for e in entries[1:]], alerts.MESSAGES.values())
        self.assertTrue(all(e['severity'] == 'critical' for e in entries[1:]))
        self.assertNotIn('fixture-order', str(entries))
        self.assertNotIn('evt_private', str(entries))
        if os.environ.get('VW_TEST_OWNER_ROUTER') == '1':
            # Read the actual installed policy. Do not run the sender or load any credentials.
            subprocess.run(['node', '--input-type=module', '-e', """
                import { shouldNotifyOwner } from '/opt/apex-data/error-alerter.mjs';
                import { readFileSync } from 'node:fs';
                const [generic, ...card] = JSON.parse(readFileSync(0,'utf8'));
                if (shouldNotifyOwner(generic) || !card.every(shouldNotifyOwner)) process.exit(1);
                console.log('Installed owner policy accepted all five card classes only');
            """], input=json.dumps(entries), text=True, check=True)


if __name__ == '__main__':
    unittest.main()
