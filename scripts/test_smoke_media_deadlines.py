import unittest
from unittest.mock import patch

import smoke_connector_recovery as fixture


class DeadlineTests(unittest.TestCase):
    def wait(self, state, elapsed):
        with patch.object(fixture, "call", return_value=(state, {})), \
             patch.object(fixture, "monotonic", side_effect=[0, 0, elapsed, elapsed]):
            return fixture.wait_for_status(1, {"status_url": "private-url"}, {}, "succeeded", 20,
                                           phase="asset animation")

    def test_returns_original_receipt_before_deadline(self):
        state = {"status": "succeeded"}
        self.assertIs(self.wait(state, 19.99), state)

    def test_late_success_fails_and_does_not_leak_payload(self):
        for status in ("succeeded", "private-state", "running", "awaiting_reconciliation"):
            with self.subTest(status=status), self.assertRaises(AssertionError) as raised:
                self.wait({"status": status, "body": "private-body"}, 20.01)
            message = str(raised.exception)
            self.assertIn("asset animation", message)
            self.assertIn("polls=1 longest_read=20.010s", message)
            bucket = "other" if status == "private-state" else status
            self.assertIn(f"counts={{'{bucket}': 1}}", message)
            self.assertNotIn("private", message)

    def test_terminal_failure_stops_polling(self):
        with self.assertRaisesRegex(AssertionError, "failed"):
            self.wait({"status": "failed"}, 0.1)
