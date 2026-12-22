#!/usr/bin/env python3
"""Run: python3 operations/test_error_watch.py"""
import os, sys, tempfile, unittest
from unittest import mock
sys.path.insert(0, os.path.dirname(__file__))
import error_watch as w

OK_PROBES = {r: (402, 3633) for r in w.PAID_ROUTES}


class FindProblems(unittest.TestCase):
    def test_all_clear(self):
        self.assertEqual(w.find_problems('healthy', [], OK_PROBES), [])

    def test_unhealthy_errors_and_bad_routes(self):
        probes = dict(OK_PROBES, verify=(500, 100), compare=(402, 4000), extract=(0, 0))
        keys = [k for k, _ in w.find_problems('unhealthy', ['TypeError: boom'], probes)]
        self.assertEqual(keys, ['health', 'logs', 'route-verify', 'header-compare', 'route-extract'])

    def test_error_pattern(self):
        self.assertTrue(w.ERROR_LINE.search('Unhandled rejection'))
        self.assertFalse(w.ERROR_LINE.search('[payment] 0 unresolved payment(s)'))
        self.assertFalse(w.ERROR_LINE.search('errorless terrors'))

    def test_launch_check_incidents_reach_the_existing_error_watch(self):
        lines = [
            '[launch-check] error: owner browser unavailable; queued scans expire and restore credits',
            '[launch-check] error: payment requires reconciliation evt_fixture unmatched_checkout',
            '[launch-check] error: refund needs reconciliation fixture-order',
        ]
        with mock.patch.object(w, 'run', return_value=w.subprocess.CompletedProcess([], 0, '', '\n'.join(lines))):
            self.assertEqual(w.new_error_lines('0', w.CONTAINER), lines)
        self.assertEqual([key for key, _ in w.find_problems('healthy', lines, OK_PROBES)], ['logs'])

    def test_header_bytes_matches_raw_response(self):
        raw = 'HTTP/1.1 402 Payment Required\r\na: 1\r\nbb: 22\r\n\r\n'
        self.assertEqual(w.header_bytes(402, 'Payment Required', [('a', '1'), ('bb', '22')]), len(raw))

    def test_all_paid_probes_are_labeled_as_monitoring_without_payment(self):
        for route in w.PAID_ROUTES:
            rejected = w.urllib.error.HTTPError('https://example.invalid', 402, 'Payment Required', {}, None)
            with mock.patch.object(w.urllib.request, 'urlopen', side_effect=rejected) as transport:
                self.assertEqual(w.probe_route(route)[0], 402)
                request = transport.call_args.args[0]
                self.assertEqual(request.get_header('X-viewportwitness-source'), 'monitor')
                self.assertEqual(request.get_method(), 'POST')
                self.assertEqual(request.data, b'{"url":"https://example.com"}')
                self.assertIsNone(request.get_header('Payment-signature'))


class DockerTimeout(unittest.TestCase):
    def test_timeouts_become_problems(self):
        boom = mock.patch.object(w.subprocess, 'run', side_effect=w.subprocess.TimeoutExpired('docker', 60))
        with boom:
            self.assertEqual(w.container_health(), 'unknown (docker timed out)')
            self.assertEqual(len(w.new_error_lines('0')), 1)


class ActiveSlot(unittest.TestCase):
    def test_managed_watch_follows_the_sole_running_slot(self):
        primary, standby = w.CONTAINER, 'viewport-witness-next'
        for rows, expected in (
            ([primary], primary), ([standby], standby),
            ([], None), ([primary, standby], None),
            ([primary, f'{standby}-old'], primary),
            ([f'{primary}-backup'], None),
        ):
            out = w.subprocess.CompletedProcess([], 0, '\n'.join(rows), '')
            with mock.patch.object(w, 'STANDBY_CONTAINER', standby), mock.patch.object(w, 'run', return_value=out) as docker:
                self.assertEqual(w.active_container(), expected)
                docker.assert_called_once_with(['docker', 'ps', '--format', '{{.Names}}'])

    def test_partial_or_failed_docker_read_leaves_the_slot_unknown(self):
        for code in (1, 124):
            out = w.subprocess.CompletedProcess([], code, w.CONTAINER, 'unavailable')
            with mock.patch.object(w, 'STANDBY_CONTAINER', 'viewport-witness-next'), mock.patch.object(w, 'run', return_value=out):
                self.assertIsNone(w.active_container())


class Main(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.TemporaryDirectory()
        self.state = os.path.join(self.dir.name, 'state.json')
        self.patches = [mock.patch.object(w, 'STATE_PATH', self.state),
                        mock.patch.object(w, 'probe_route', return_value=(402, 3633)),
                        mock.patch.object(w, 'new_error_lines', return_value=[])]
        for p in self.patches:
            p.start()

    def tearDown(self):
        for p in self.patches:
            p.stop()
        self.dir.cleanup()

    def test_alerts_once_then_mutes_then_realerts_after_recovery(self):
        with mock.patch.object(w, 'container_health', return_value='unhealthy'), \
             mock.patch.object(w, 'report') as report:
            w.main(now=1000)
            w.main(now=1300)
            self.assertEqual(report.call_count, 1)
        with mock.patch.object(w, 'container_health', return_value='healthy'), \
             mock.patch.object(w, 'report') as report:
            w.main(now=1600)
            report.assert_not_called()
        with mock.patch.object(w, 'container_health', return_value='unhealthy'), \
             mock.patch.object(w, 'report') as report:
            w.main(now=1900)
            self.assertEqual(report.call_count, 1)

    def test_quiet_when_ok(self):
        with mock.patch.object(w, 'container_health', return_value='healthy'), \
             mock.patch.object(w, 'report') as report:
            w.main(now=1000)
            report.assert_not_called()


if __name__ == '__main__':
    unittest.main()
