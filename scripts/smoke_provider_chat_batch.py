"""Route a durable provider-native chat batch through the OpenAI plugin and a loopback vendor."""

import argparse
from email.parser import BytesParser
from email.policy import default
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory
from threading import Event

from inference_fixture import inference_offer
from postgres_tools import postgres_bin
from smoke_cell_faults import eventually, serve
from smoke_connector_recovery import wait_for_status
from smoke_workflow_contract import HOST, ROOT, assert_private_response, call, command, loopback_port, ready, rehearse, service

PLUGIN = ROOT / "plugins/providers/inference/openai-batch"
MODEL = "fixture-model-pinned"
ROUTE = "fixture-native-batch"
KEY = "synthetic-openai-batch-key"
ROWS = [
    {"custom_id": "expired-first", "prompt": "Synthetic private naïve prompt.", "max_output_tokens": 47},
    {"custom_id": "success-second", "prompt": "Synthetic second prompt.", "max_output_tokens": 31},
]
RATE = 17
UNITS = sum(len(row["prompt"].encode()) + row["max_output_tokens"] + 8 for row in ROWS)


class Vendor(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, body, status=200):
        raw = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        assert self.headers["Authorization"] == "Bearer " + KEY
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        if self.path == "/v1/files":
            mime = ("Content-Type: " + self.headers["Content-Type"] + "\r\n\r\n").encode()
            form = {part.get_param("name", header="Content-Disposition"): part.get_payload(decode=True)
                    for part in BytesParser(policy=default).parsebytes(mime + raw).iter_parts()}
            assert form["purpose"] == b"batch"
            assert [json.loads(line) for line in form["file"].splitlines()] == [
                {"custom_id": row["custom_id"], "method": "POST", "url": "/v1/chat/completions", "body": {
                    "model": MODEL, "messages": [{"role": "user", "content": row["prompt"]}],
                    "max_completion_tokens": row["max_output_tokens"], "store": False,
                }} for row in ROWS
            ]
            self.server.uploads += 1
            return self.reply({"id": "file-input", "purpose": "batch"})
        if self.path == "/v1/batches":
            job = json.loads(raw)
            assert job["input_file_id"] == "file-input" and job["completion_window"] == "24h"
            assert job["endpoint"] == "/v1/chat/completions"
            assert set(job["metadata"]) == {"tokencraft_request_id"}
            self.server.creates += 1
            self.server.batch = {
                **job, "status": "in_progress", "id": "batch_fixture",
                "output_file_id": "file-output", "error_file_id": "file-errors",
            }
            return self.reply(self.server.batch)
        return self.reply({}, 404)

    def do_GET(self):
        assert self.headers["Authorization"] == "Bearer " + KEY
        if self.path == "/v1/batches/batch_fixture":
            batch = self.server.batch
            return self.reply(dict(batch, status="completed") if self.server.finish.is_set() else batch)
        if self.path == "/v1/files/file-output/content":
            row = {"custom_id": ROWS[1]["custom_id"], "response": {"status_code": 200, "body": {
                "model": MODEL, "choices": [{"message": {"role": "assistant", "content": "Café answer."},
                                             "finish_reason": "stop"}],
            }}}
            return self.reply((json.dumps(row) + "\n").encode())
        if self.path == "/v1/files/file-errors/content":
            row = {"custom_id": ROWS[0]["custom_id"], "error": {
                "code": "batch_expired", "message": "Synthetic private supplier detail",
            }}
            return self.reply((json.dumps(row) + "\n").encode())
        return self.reply({}, 404)


def configure(directory, settings, plugin_port, token):
    catalog = json.loads(Path(settings["TOKENCRAFT_CORE_CATALOG"]).read_bytes())
    offer = inference_offer(ROUTE, "openai", "openai-batch", MODEL, "chat_batch", "token_budget", RATE,
                            max_units=131072)
    catalog["offers"].append(offer)
    (directory / "batch-catalog.json").write_text(json.dumps(catalog))
    bindings = json.loads((PLUGIN / "bindings.example.json").read_text())
    binding, = bindings["bindings"]
    binding["origin"] = f"http://{HOST}:{plugin_port}/"
    (directory / "batch-bindings.json").write_text(json.dumps(bindings))
    return dict(settings, TOKENCRAFT_PROCESS_ROLE="combined",
                TOKENCRAFT_CORE_CATALOG=str(directory / "batch-catalog.json"),
                TOKENCRAFT_CONNECTORS=str(directory / "batch-bindings.json"),
                TOKENCRAFT_CONNECTOR_TOKEN_OPENAI_BATCH=token)


def verify(gateway, directory, settings, session, account, project, *, owner):
    vendor = ThreadingHTTPServer((HOST, 0), Vendor)
    vendor.uploads = vendor.creates = 0
    vendor.finish = Event()
    plugin_port, port, token = loopback_port(), int(settings["API_GATEWAY_PORT"]), token_hex(32)
    state = directory / "openai-batch-state"
    plugin = {
        "PATH": settings["PATH"], "PORT": str(plugin_port), "TOKENCRAFT_OPENAI_BATCH_TOKEN": token,
        "TOKENCRAFT_OPENAI_BATCH_STATE": str(state), "OPENAI_BATCH_API_KEY": KEY, "OPENAI_BATCH_MODELS": MODEL,
        "OPENAI_BATCH_API_ORIGIN": f"http://{HOST}:{vendor.server_port}",
    }
    env = configure(directory, settings, plugin_port, token)
    lookup = "/v1/jobs/by-request/req_" + "1" * 26
    with (serve(vendor), service("openai-batch", ["node", PLUGIN / "index.mjs"], directory, plugin,
                               lambda: call(plugin_port, lookup, 404, headers={"Authorization": "Bearer " + token})),
          service("provider-chat-batch-api", [gateway], directory, env, lambda: ready(port))):
        def credential(client):
            key, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                          method="POST", headers=session, body={
                              "name": client, "client_ref": client, "scopes": ["requests:submit", "requests:read"],
                          })
            return {"Authorization": "Bearer " + key["token"]}

        auth, sibling = credential("batch-studio"), credential("batch-sibling")
        body = {"model": ROUTE, "input": {"type": "chat_batch", "rows": ROWS},
                "max_total_usd_nanos": UNITS * RATE}

        def post(payload, key, expected):
            return call(port, "/v1/inference", expected, method="POST", body=payload,
                        headers={**auth, "Idempotency-Key": key})

        post(dict(body, input={"type": "chat_batch", "rows": [ROWS[0]] * 2}), "duplicate-row", 400)
        post(dict(body, max_total_usd_nanos=UNITS * RATE - 1), "too-expensive", (400, 422))
        post(dict(body, model="auto"), "unsupported-router", 400)
        assert (vendor.uploads, vendor.creates) == (0, 0)
        identifiers = [row["custom_id"].encode("ascii") for row in ROWS]
        digest = sha256(b"".join(bytes([len(value)]) + value for value in identifiers)).hexdigest()
        quote, _ = call(port, "/v1/quotes/scoped", 200, method="POST", headers=auth, body={
            "model": ROUTE, "operation": {"kind": "chat_batch", "output": {"format": "json"}},
            "max_total_usd_nanos": UNITS * RATE, "workload": {
                "kind": "inference", "operation": "chat_batch", "units": UNITS, "results": len(ROWS),
                "batch_order_sha256": digest,
            },
        })
        assert not vendor.uploads and not vendor.creates
        signed = dict(body, quote_id=quote["id"])
        receipt, headers = post(signed, "native-chat-batch", 202)
        assert_private_response(headers)
        replay, _ = post(signed, "native-chat-batch", 200)
        assert replay["id"] == receipt["id"]
        changed = dict(signed, input={"type": "chat_batch", "rows": ROWS[::-1]})
        post(changed, "native-chat-batch", 409)

        def queue_observed():
            status, _ = call(port, receipt["status_url"], 200, headers=auth)
            return (status.get("upstream") or {}).get("queue_state") == "in_progress"

        eventually(queue_observed, "supplier in-progress state")
        query = """
            SELECT poll_deadline > clock_timestamp() + interval '24 hours'
               AND poll_after > clock_timestamp() + interval '20 seconds'
              FROM gateway_provider_runs WHERE request_id = :'request_id';
        """
        psql = (postgres_bin() / "psql", "-XqAtw", owner["DATABASE_URL"], "-v", "ON_ERROR_STOP=1",
                "-v", f"request_id={receipt['id']}")
        assert command(*psql, cwd=directory, env=owner, stdin=query).strip() == "t"
        vendor.finish.set()
        command(*psql, cwd=directory, env=owner, stdin="""
            UPDATE gateway_provider_runs SET poll_after = clock_timestamp() WHERE request_id = :'request_id';
        """)

        state_view = wait_for_status(port, receipt, auth, "succeeded", 12)
        chosen, = [row for row in state_view["quote"]["candidates"] if row["offer_id"] == ROUTE]
        assert chosen["estimated_usd_nanos"] == UNITS * RATE
        assert state_view["upstream"]["reported_usd_nanos"] is None
        result_url = receipt["status_url"] + "/result"
        response, headers = call(port, result_url, 200, headers=auth)
        assert_private_response(headers)
        assert response["result"]["inference"] == {"type": "chat_batch", "rows": [
            {"custom_id": ROWS[0]["custom_id"], "status": "expired"},
            {"custom_id": ROWS[1]["custom_id"], "status": "succeeded",
             "text": "Café answer.", "finish_reason": "stop"},
        ]}
        assert response["expires_at"]
        call(port, result_url, 404, headers=sibling)
        assert vendor.batch["metadata"]["tokencraft_request_id"] == receipt["id"]
        assert (vendor.uploads, vendor.creates) == (1, 1)
        policy, _ = call(port, f"/v1/routing-policy?account_id={account}&project_id={project}", 200, headers=session)
        call(port, f"/v1/routing-policy?account_id={account}&project_id={project}", 200, method="PUT", headers=session,
             body={"expected_revision": policy["revision"], "policy": {"chat_content_rules": [
                 {"id": "batch-rule", "pattern": "naïve"},
             ]}})
        post(body, "blocked-batch", 403)
        assert (vendor.uploads, vendor.creates) == (1, 1)
        assert all(secret not in path.read_text() for path in state.iterdir() if path.is_file()
                   for secret in (ROWS[0]["prompt"], ROWS[1]["prompt"], KEY))
        print("PASS native batch reserves the exact estimate, retains a 24-hour supplier polling window, "
              "survives replay, preserves ordered outcomes, and enforces policy and scope around one supplier submission")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-native-batch-") as temporary:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(temporary), verification=verify, with_owner=True)


if __name__ == "__main__":
    main()
