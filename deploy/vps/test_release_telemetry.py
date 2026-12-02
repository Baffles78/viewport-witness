import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from release_telemetry import request_metrics, sample


class TelemetryTests(unittest.TestCase):
    def setUp(self):
        self.scope = tempfile.TemporaryDirectory()
        self.addCleanup(self.scope.cleanup)
        self.log = Path(self.scope.name) / "metrics"

    def test_counts_only_current_release_and_reports_error_rate_and_p95(self):
        self.log.write_bytes(b"999.000 504 99.00\n1000.000 200 0.05\n1001.000 503 0.20\n1002.000 402 0.10\n")
        self.assertEqual(request_metrics(self.log, 999.9, 1002),
                         {"requests": 3, "errorRate": 1 / 3, "p95Ms": 200})

    def test_rejects_empty_or_malformed_measurements(self):
        self.log.write_bytes(b"1000.000 200 0.10\n")
        with self.assertRaisesRegex(RuntimeError, "No requests"):
            request_metrics(self.log, 1001, 1002)
        self.log.write_bytes(b"unexpected data\n")
        with self.assertRaisesRegex(RuntimeError, "configured format"):
            request_metrics(self.log, 1000, 1002)

    def test_rejects_a_change_of_exact_release_during_measurement(self):
        pinned = "a" * 40
        with patch("release_telemetry.deployed_identity", side_effect=[
                [pinned, "one", "1970-01-01T00:16:39Z"], [pinned, "two", "1970-01-01T00:16:39Z"]]), \
             patch("release_telemetry.readiness", return_value=True), \
             patch("release_telemetry.request_metrics", return_value={"requests": 2}), \
             patch("release_telemetry.docker", return_value="4.7% 16.5%"):
            with self.assertRaisesRegex(RuntimeError, "changed"):
                sample(pinned, 1000)

    def test_rejects_a_window_from_another_container_lifetime(self):
        pinned = "a" * 40
        identity = [pinned, "one", "1970-01-01T00:16:40Z"]
        with patch("release_telemetry.deployed_identity", return_value=identity), \
             patch("release_telemetry.time.time", return_value=1010):
            for activated_at in (999, 1011):
                with self.assertRaisesRegex(RuntimeError, "active container lifetime"):
                    sample(pinned, activated_at)

    def test_combines_rotated_log_and_excludes_traffic_from_before_the_switch(self):
        self.log.with_name(self.log.name + ".1").write_bytes(b"1001.000 503 3.00\n1002.000 200 0.10\n")
        self.log.write_bytes(b"1003.000 402 0.05\n")
        self.assertEqual(request_metrics(self.log, 1000, 1003), {"requests": 2, "errorRate": 0, "p95Ms": 100})

    def test_ignores_request_logged_after_sample_started(self):
        self.log.write_bytes(b"1001.000 200 0.01\n")
        with self.assertRaisesRegex(RuntimeError, "No requests"):
            request_metrics(self.log, 1000.0, 1000.5)


if __name__ == "__main__":
    unittest.main()
