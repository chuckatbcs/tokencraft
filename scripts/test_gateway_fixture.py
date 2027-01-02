from contextlib import nullcontext
import unittest
from unittest.mock import patch

import smoke_workflow_contract as fixture


class WorkerListenerTests(unittest.TestCase):
    def worker(self):
        return fixture.setup_gateway_role("gateway", ".", {"TOKENCRAFT_CAPACITY_TOKEN": "fixture"},
                                          "worker", log_name="webhook-worker")

    def test_bind_race_chooses_new_port_before_yielding(self):
        with patch.object(fixture, "loopback_port", side_effect=[12000, 12001]), \
             patch.object(fixture, "service", side_effect=[fixture.StartupAddressInUse(), nullcontext()]) as service:
            with self.worker() as (port, env):
                self.assertEqual(port, 12001)
                self.assertEqual(env["TOKENCRAFT_PROCESS_ROLE"], "worker")
                self.assertEqual(env["API_GATEWAY_PORT"], str(port))
                self.assertEqual(service.call_args.args[0], "webhook-worker")
            self.assertEqual(service.call_count, 2)

    def test_bind_retries_are_bounded_and_other_failures_propagate(self):
        for failure, attempts in [(fixture.StartupAddressInUse, 3), (RuntimeError, 1)]:
            with self.subTest(failure=failure), patch.object(fixture, "service", side_effect=failure) as service:
                with self.assertRaises(failure), self.worker():
                    self.fail("yielded a worker that never became ready")
                self.assertEqual(service.call_count, attempts)

    def test_never_restarts_a_running_case(self):
        with patch.object(fixture, "service", return_value=nullcontext()) as service:
            with self.assertRaises(fixture.StartupAddressInUse), self.worker():
                raise fixture.StartupAddressInUse()
            self.assertEqual(service.call_count, 1)
