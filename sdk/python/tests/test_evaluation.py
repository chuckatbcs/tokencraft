"""Exercise the installed CLI through project-scoped loopback gateway routes."""

from contextlib import contextmanager
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from threading import Thread
import unittest

from tokencraft._evaluation import matches


ULID = "01m881w0c8np13xfvetqsbk8m0"
ACCOUNT, PROJECT, BATCH = (f"{kind}_{ULID}" for kind in ("acct", "proj", "batch"))
REQUESTS = [f"req_{index:026d}" for index in range(1, 5)]
SCOPE = f"?account_id={ACCOUNT}&project_id={PROJECT}"
CLIENT = "ci:fixture"
KEY = "tc_project_" + "a" * 64
PROMPT = "A local synthetic prompt must stay out of CI logs."
EXPECTED = "EXPECTED_PRIVATE_VALUE"
MODELS = ["fixture-a", "fixture-b"]
CASES = [
    {"name": "Private case name", "prompt": PROMPT, "check": {"exact": EXPECTED}},
    {"name": "Pointer", "prompt": "Produce the test JSON structure.", "check": {"pointer": "/items/0", "equals": True}},
]


class Gateway(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def reply(self, body, status=200, **headers):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        for key, value in headers.items():
            self.send_header(key.replace("_", "-"), value)
        self.end_headers()
        self.wfile.write(data)

    def batch(self, status=200):
        rows = self.server.writes[0][1]["requests"]
        items = [{
            "ordinal": index, "custom_id": row["custom_id"], "request_id": REQUESTS[index],
            "status_url": f"/v1/requests/{REQUESTS[index]}{SCOPE}",
            "status": "succeeded" if self.server.completed else "running",
        } for index, row in enumerate(rows)]
        path = f"/v1/chat/batches/{BATCH}{SCOPE}"
        self.reply({"id": BATCH, "item_count": len(rows), "items": items, "status_url": path,
                    "status": "completed" if self.server.completed else "in_progress"}, status, Location=path)

    def dispatch(self):
        assert self.headers["Authorization"] == f"Bearer {KEY}"
        if self.path == "/v1/key":
            return self.reply({"data": {"kind": "project", "account_id": ACCOUNT,
                              "project_id": self.server.project, "client_ref": CLIENT,
                              "scopes": ["requests:read", "requests:submit"]}})
        assert self.headers["X-TokenCraft-Client-Ref"] == CLIENT and self.headers["Cache-Control"] == "no-store"
        if self.path.startswith("/v1/catalog/models/"):
            model = self.path.split("/")[-2]
            offers = {"model": model, "offers": [{"fixture": False, "capabilities": [
                {"kind": "chat", "features": ["text_output"]},
            ]}]}
            if self.server.alias:
                offers["resolved_model"] = "rolling-target"
            return self.reply(offers)
        if self.path == "/v1/chat/batches" and self.command == "POST":
            body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            assert self.headers["X-TokenCraft-App-Ref"] == "evaluation-python"
            assert self.headers["X-TokenCraft-Max-Cost-Nanos"] == "10"
            assert EXPECTED not in json.dumps(body) and "check" not in json.dumps(body)
            self.server.writes.append((self.headers["Idempotency-Key"], body))
            if len(self.server.writes) == 1:
                return self.reply({"error": {"code": "database_busy", "message": PROMPT}}, 503)
            return self.batch()
        if self.path == f"/v1/chat/batches/{BATCH}":
            return self.batch()
        if self.path.startswith("/v1/generations/"):
            identifier = self.path.rsplit("/", 1)[1]
            index = REQUESTS.index(identifier)
            model = MODELS[index % len(MODELS)]
            return self.reply({"id": identifier, "account_id": ACCOUNT, "project_id": PROJECT,
                               "client_ref": CLIENT, "app_ref": "evaluation-python", "status": "succeeded",
                               "route": {"model": model, "requested_model": model},
                               "timing": {} if self.server.missing_timing == index else {"end_to_end_ms": 15 + index},
                               "costs": {"provider_reported_usd_nanos": str(index)}})
        if self.path.startswith("/v1/requests/") and self.path.endswith("/result"):
            identifier = self.path.split("/")[-2]
            index = REQUESTS.index(identifier)
            text = EXPECTED if index < 2 else '{"items":[true]}'
            if self.server.expired == index:
                return self.reply({"error": {"code": "result_expired", "message": text}}, 410)
            if index == self.server.failed:
                text = "Private provider failure answer"
            return self.reply({"expires_at": "2099-01-01T00:00:00Z", "result": {"text": text, "finish_reason": "stop"}})
        self.fail("Unexpected endpoint")

    def fail(self, reason):
        self.server.errors.append(reason)
        self.reply({"error": {"code": "fixture", "message": PROMPT}}, 500)

    def do_GET(self):
        try:
            self.dispatch()
        except (ValueError, AssertionError, KeyError):
            self.fail("Unexpected gateway request")

    do_POST = do_GET


@contextmanager
def server():
    with ThreadingHTTPServer(("127.0.0.1", 0), Gateway) as http:
        http.writes, http.errors = [], []
        http.completed, http.alias = False, False
        http.project = PROJECT
        http.failed = http.expired = http.missing_timing = None
        worker = Thread(target=http.serve_forever, daemon=True)
        worker.start()
        try:
            yield http
        finally:
            http.shutdown()
            worker.join(timeout=2)


class EvaluationTests(unittest.TestCase):
    def test_browser_check_semantics(self):
        self.assertTrue(matches("\ufeff  yes\u00a0", {"exact": "yes"}))
        self.assertFalse(matches("yes", {"contains": " yes"}))
        self.assertTrue(matches('{"a/b":{"~key":[0]}}', {"pointer": "/a~1b/~0key/0", "equals": 0}))
        self.assertFalse(matches("[0]", {"pointer": "/00", "equals": 0}))
        self.assertFalse(matches("true", {"pointer": "", "equals": 1}))
        self.assertTrue(matches("1.0", {"pointer": "", "equals": 1}))
        self.assertFalse(matches("NaN", {"pointer": "", "equals": None}))
        self.assertFalse(matches("{}", {"pointer": "/missing", "equals": None}))

    def test_review_submit_replay_and_ci_gates(self):
        with server() as http, TemporaryDirectory(prefix="tc-python-eval-") as tmp:
            suite, plan, baseline = (Path(tmp) / file for file in ("cases.json", "plan.json", "baseline.json"))
            source = json.dumps(CASES)
            suite.write_text(source)
            common = ["--cases", str(suite), "--plan", str(plan)]
            location = f"http://127.0.0.1:{http.server_port}"
            env = {**os.environ, "TOKENCRAFT_GATEWAY": location, "TOKENCRAFT_API_KEY": KEY}

            def run(command, *args, expected=0):
                result = subprocess.run([sys.executable, "-B", "-m", "tokencraft.evaluation", command, *common, *args],
                                        env=env, capture_output=True, text=True, timeout=8)
                self.assertEqual(result.returncode, expected, result.stderr)
                for private in (PROMPT, EXPECTED, "Private case name", "Private provider failure answer", KEY):
                    self.assertNotIn(private, result.stdout + result.stderr)
                return json.loads(result.stdout) if result.stdout else None

            args = ["--account", ACCOUNT, "--project", PROJECT, "--client", CLIENT,
                    "--model", MODELS[0], "--model", MODELS[1], "--max-cost-nanos", "10"]
            run("plan", *args, "--max-total-cost-nanos", "39", expected=3)
            self.assertFalse(plan.exists())
            review = run("plan", *args, "--max-total-cost-nanos", "40")
            self.assertEqual(review["combined_row_caps_nanos"], 40)
            self.assertNotIn(EXPECTED, plan.read_text())
            self.assertNotIn(PROMPT, plan.read_text())
            self.assertFalse(http.writes)

            approval = ["--approve", review["approval_sha256"]]
            run("submit", "--approve", "x", expected=3)
            suite.write_text(source + "\n")
            run("submit", *approval, expected=3)
            suite.write_text(source)
            http.project = "proj_" + "2" * 26
            run("submit", *approval, expected=2)
            http.project = PROJECT
            http.alias = True
            run("submit", *approval, expected=3)
            http.alias = False
            self.assertFalse(http.writes)

            run("submit", *approval, expected=2)
            admitted = run("submit", *approval)
            self.assertEqual(admitted["batch_id"], BATCH)
            self.assertEqual(http.writes[0], http.writes[1])
            self.assertEqual([row["body"]["model"] for row in http.writes[0][1]["requests"]], MODELS * 2)
            self.assertEqual(len(http.writes), 2)

            grade = ["--batch", BATCH]
            pending = run("grade", *grade, expected=2)
            self.assertEqual(pending["status"], "in_progress")
            http.completed = True
            first = run("grade", *grade, "--max-p90-ms", "18", "--max-reported-cost-nanos", "6")
            self.assertEqual(first["gates"], {"quality": "passed", "latency": "passed", "reported_cost": "passed"})
            self.assertEqual(first["results"][0]["reported_usd_nanos"], "0")
            baseline.write_text(json.dumps(first))
            self.assertEqual(run("grade", *grade, "--max-p90-ms", "17", expected=1)["gates"]["latency"], "failed")
            self.assertEqual(run("grade", *grade, "--max-reported-cost-nanos", "5", expected=1)
                             ["gates"]["reported_cost"], "failed")
            http.missing_timing = 0
            missing = run("grade", *grade, "--max-p90-ms", "40", expected=2)
            self.assertEqual(missing["gates"], {"quality": "passed", "latency": "unavailable"})
            http.missing_timing = None
            http.expired = 0
            report = run("grade", *grade, expected=2)
            self.assertEqual(report["results"][0]["reason"], "output_unavailable")
            http.expired = None
            http.failed = 1
            regression = run("grade", *grade, "--baseline", str(baseline), "--reference-model", MODELS[0], expected=1)
            self.assertEqual(regression["regressions"], [{"case": 1, "model": MODELS[1]}])
            baseline.write_text(json.dumps({**first, "suite_sha256": "0" * 64}))
            run("grade", *grade, "--baseline", str(baseline), expected=3)
            self.assertEqual(http.errors, [])


if __name__ == "__main__":
    unittest.main()
