import json
from pathlib import Path
import tempfile
import threading
import unittest
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, urlopen

import log_explorer
from monitor import Console


REQUEST = "req_" + "a" * 26
OTHER_REQUEST = "req_" + "b" * 26
TRACE = "c" * 32
STAMP = "2026-05-01T12:00:00.125Z"
AT = 1777636800125


def line(**fields):
    return json.dumps({"timestamp": STAMP, **fields}) + "\n"


class LogSearch(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.root = Path(folder)
        self.cells = {"lab": {"pg_service": "fixture", "scopes": {"team": {"account": "account", "project": "project"}}}}
        self.definitions = [
            {"cell": "lab", "service": "gateway", "instance": "api-a", "path": "gateway.log", "format": "gateway"},
            {"cell": "lab", "service": "fal", "instance": "plugin-a", "path": "connector.jsonl"},
            {"cell": "lab", "service": "worker", "instance": "worker-a", "path": "worker.jsonl"},
        ]
        self.sources = log_explorer.load_sources(self.root, self.definitions, self.cells)
        gateway = f"{STAMP} \x1b[34mDEBUG\x1b[0m api_gateway::gateway_demo::requests: request admitted request_id={REQUEST} trace_id={TRACE} span_id={'d' * 16}"
        (self.root / "gateway.log").write_text(gateway + "\n", encoding="utf-8")
        (self.root / "connector.jsonl").write_text(
            line(event="connector_request", trace_id=TRACE, operation="submit", http_status=503,
                 elapsed_ms=42, upstream_private="discard")
            + line(message="Retry suppressed", trace_id=TRACE, level="error", http_status=503)
            + line(message="Conflicting reference", request_id=OTHER_REQUEST, trace_id=TRACE)
            + line(message="Unrelated service message", level="INFO")
            + line(message="Partial write").rstrip(), encoding="utf-8")
        self.record = {"request_id": REQUEST, "trace_id": TRACE, "timing": {"admitted_at": AT / 1000}}

    def query(self, **conditions):
        return urlencode({"cell": "lab", "from": AT - 1000, "to": AT + 1000, **conditions})

    def search(self, record=None, **conditions):
        return log_explorer.search(self.sources["lab"], log_explorer.parse_query(self.query(**conditions)), record)

    def test_request_correlation_combines_conditions_and_reports_source_coverage(self):
        result = self.search(self.record, request_id=REQUEST)
        self.assertEqual([item["message"] for item in result["entries"]],
                         ["Retry suppressed", "Connector submit", "Request admitted"])
        self.assertEqual(result["milestones"], [{"at": AT, "label": "Admitted"}])
        self.assertEqual([item["state"] for item in result["coverage"]], ["available", "available", "unavailable"])
        precise = self.search(self.record, request_id=REQUEST, service="fal", instance="plugin-a", level="ERROR",
                              min_status=500, contains="SUBMIT", excludes="suppressed")
        self.assertEqual([item["message"] for item in precise["entries"]], ["Connector submit"])
        self.assertNotIn("upstream_private", precise["entries"][0])
        self.assertEqual([item["message"] for item in self.search(request_id=REQUEST)["entries"]], ["Request admitted"])
        self.assertEqual(len(self.search(trace_id=TRACE, event="connector_request")["entries"]), 1)
        self.assertEqual(len(self.search(service="fal")["entries"]), 4)

    def test_range_bound_cursor_and_truncated_line(self):
        path = self.root / "worker.jsonl"
        rows = "".join(line(message=f"Row {index}") for index in range(6))
        path.write_text("oversized prefix" * 50 + "\n" + rows, encoding="utf-8")
        with patch.multiple(log_explorer, PAGE_SIZE=3, SCAN_BYTES=len(rows)):
            first = self.search(service="worker")
            second = self.search(service="worker", before=first["next_before"])
        self.assertEqual(first["coverage"][0]["state"], "bounded")
        self.assertEqual(first["coverage"][0]["skipped"], 0)
        self.assertEqual([row["message"] for row in first["entries"] + second["entries"]],
                         [f"Row {index}" for index in range(5, -1, -1)])
        self.assertIsNone(second["next_before"])
        self.assertEqual(self.search(service="worker", **{"from": AT + 1})["entries"], [])
        with self.assertRaises(ValueError):
            log_explorer.parse_query(self.query(request_id=REQUEST, trace_id=TRACE))

    def test_reopened_request_keeps_recorded_timings_and_uses_its_original_window(self):
        done = AT + 620
        record = {**self.record, "status": "succeeded",
                  "timing": {"admitted_at": AT / 1000, "completed_at": done / 1000}}
        one_month_later = AT + 30 * 24 * 60 * 60 * 1000
        filters = log_explorer.parse_query(urlencode({"cell": "lab", "request_id": REQUEST}))
        with patch("log_explorer.time.time_ns", return_value=one_month_later * 1_000_000):
            reopened = log_explorer.search(self.sources["lab"], filters, record)
        self.assertEqual(reopened["window"], {"from": AT - 300_000, "to": done + 300_000, "limited": False})
        self.assertEqual(len(reopened["entries"]), 3)
        expected = [{"at": AT, "label": "Admitted"}, {"at": done, "label": "Completed"}]
        self.assertEqual(reopened["milestones"], expected)

        explicit = {**filters, "from": one_month_later - 60_000, "to": one_month_later}
        no_matches = log_explorer.search(self.sources["lab"], explicit, record)
        no_sources = log_explorer.search((), filters, record)
        for result in (no_matches, no_sources):
            self.assertEqual(result["entries"], [])
            self.assertEqual(result["milestones"], expected)

    def test_private_http_endpoint_checks_scoped_request_before_searching(self):
        with Console(("127.0.0.1", 0), "fixture", None, 15, self.cells, None, logs=self.sources) as server:
            listener = threading.Thread(target=server.serve_forever)
            listener.start()
            self.addCleanup(listener.join)
            self.addCleanup(server.shutdown)

            def call(code, credentials=True, **params):
                headers = {"Authorization": server.auth.decode()} if credentials else {}
                request = Request(f"http://127.0.0.1:{server.server_port}/api/logs?{self.query(**params)}", headers=headers)
                try:
                    with urlopen(request, timeout=3) as response:
                        self.assertEqual(response.status, code)
                        self.assertEqual(response.headers["Cache-Control"], "private, no-store")
                        return json.load(response)
                except HTTPError as error:
                    self.assertEqual(error.code, code)
                    error.close()

            with patch("monitor.inspect_request", return_value=self.record) as lookup:
                call(401, credentials=False, request_id=REQUEST)
                call(400, scope="team", trace_id=TRACE)
                call(404, scope="other", request_id=REQUEST)
                lookup.assert_not_called()
                response = call(200, scope="team", request_id=REQUEST)
                self.assertEqual(response["request_lookup"], "found")
                self.assertEqual(len(response["entries"]), 3)
                lookup.assert_called_once_with(None, self.cells["lab"], self.cells["lab"]["scopes"]["team"], REQUEST)
                lookup.return_value = None
                call(404, scope="team", request_id=REQUEST)
                lookup.side_effect = OSError()
                call(503, scope="team", request_id=REQUEST)
                self.assertEqual(call(200, request_id=REQUEST)["request_lookup"], "unavailable")
