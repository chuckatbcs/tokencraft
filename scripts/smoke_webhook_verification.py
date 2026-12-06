"""Verify synthetic destinations through the real gateway and a loopback HTTP receiver."""

import argparse
from base64 import b64decode, b64encode
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import hmac
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from queue import Queue
from secrets import token_hex
from tempfile import TemporaryDirectory
from threading import Lock
from time import sleep

from smoke_cell_faults import eventually, serve
from smoke_workflow_contract import HOST, assert_private_response, call, loopback_port, provision, ready, rehearse, service, setup_api


class Receiver(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        packet = self.rfile.read(int(self.headers["Content-Length"]))
        with self.server.lock:
            self.server.sends[self.path] += 1
            attempt = self.server.sends[self.path]
        self.server.packets.put((self.path, self.headers, packet))
        if self.path == "/event" and attempt == 1:
            sleep(5.8)
            return
        if self.path == "/trace" and attempt == 1:
            self.send_response(503)
            self.send_header("Retry-After", "1")
        else:
            self.send_response(401 if self.path == "/budget" else 204)
        self.end_headers()


def signature(headers, packet, secret):
    signed = f"{headers['webhook-id']}.{headers['webhook-timestamp']}.".encode() + packet
    return "v1," + b64encode(hmac.digest(b64decode(secret.removeprefix("whsec_")), signed, sha256)).decode()


def verify(gateway, directory, settings, session, account, project):
    query = f"?account_id={account}"
    project_path = f"/v1/projects/{project}"
    subscriptions = project_path + "/webhooks"
    deliveries = project_path + "/webhook-deliveries"

    with serve(ThreadingHTTPServer((HOST, 0), Receiver)) as receiver:
        receiver.packets = Queue()
        receiver.sends = defaultdict(int)
        receiver.lock = Lock()
        origin = f"http://{HOST}:{receiver.server_port}"
        configuration = {
            "destinations": {name: f"{origin}/{name}" for name in (
                "event", "budget", "revoked", "rotated", "closed", "extra",
            )},
            "trace_destinations": {"trace": origin + "/trace"},
        }
        config = directory / "webhook-verification.json"
        config.write_text(json.dumps(configuration))
        env = dict(settings, TOKENCRAFT_DEMO_WEBHOOK_CONFIG=str(config), TOKENCRAFT_DEMO_WEBHOOK_KEY=token_hex(32))
        with setup_api(gateway, directory, env) as (port, _):
            def register(name, kind=None, client=None):
                body = {"name": name, "destination_id": name, "client_ref": client}
                if kind:
                    body["format"] = kind
                return call(port, subscriptions + "/creations" + query, 201, method="POST",
                            headers={**session, "Idempotency-Key": token_hex(24)}, body=body)[0]

            def target(subscription):
                return subscriptions + "/" + subscription["id"]

            def post_test(subscription, expected, *, version=1, key=None, scope=session, server=port, path=None):
                return call(server, (path or target(subscription)) + "/tests" + query, expected, method="POST",
                            headers={**scope, "Idempotency-Key": key or token_hex(24)},
                            body={"expected_signing_version": version})

            def rotate(subscription):
                return call(port, target(subscription) + "/rotations" + query, 200, method="POST",
                            headers={**session, "Idempotency-Key": token_hex(24)},
                            body={"expected_signing_version": 1})[0]

            event = register("event")
            trace = register("trace", "otlp", "private-trace-client")
            trace_current = rotate(trace)
            budget = register("budget", "budget", "private-budget-client")
            revoked, rotated, closed, extra = (register(name) for name in ("revoked", "rotated", "closed", "extra"))
            outsider, _, _ = provision(port)
            post_test(event, 401, scope={})
            post_test(event, 404, scope=outsider)
            other, _ = call(port, "/v1/projects" + query, 201, method="POST", headers=session, body={"name": "Other receiver project"})
            other_project = f"/v1/projects/{other['id']}"
            post_test(event, 404, path=f"{other_project}/webhooks/{event['id']}")
            post_test(trace, 409)

            def race(key):
                body, headers = post_test(event, (202, 429), key=key)
                return key, body, headers

            with ThreadPoolExecutor(max_workers=2) as workers:
                results = list(workers.map(race, [token_hex(24), token_hex(24)]))
            [(key, event_receipt, headers)] = [item for item in results if "delivery_id" in item[1]]
            [throttled] = [response for _, body, response in results if "error" in body]
            assert throttled["Retry-After"] == "60"
            assert_private_response(headers)
            assert post_test(event, 200, key=key)[0] == event_receipt
            post_test(event, 409, key=key, version=2)
            event_id = event_receipt["delivery_id"]
            assert event_id.startswith("whd_") and set(event_receipt) == {"delivery_id"}

            trace_id = post_test(trace_current, 202, version=2)[0]["delivery_id"]
            budget_id = post_test(budget, 202)[0]["delivery_id"]
            revoked_key = token_hex(24)
            revoked_receipt = post_test(revoked, 202, key=revoked_key)[0]
            rotated_id = post_test(rotated, 202)[0]["delivery_id"]
            closed_id = post_test(closed, 202)[0]["delivery_id"]
            post_test(extra, 429)
            call(port, target(closed) + query, 204, method="DELETE", headers=session)
            call(port, target(revoked) + query, 204, method="DELETE", headers=session)
            rotate(rotated)
            assert post_test(revoked, 200, key=revoked_key)[0] == revoked_receipt
            denied, _ = post_test(revoked, 409)
            assert "revoked" in denied["error"]["message"]
            config.write_text(json.dumps({**configuration, "destinations": {**configuration["destinations"],
                "extra": origin + "/unexpected-replacement"}}))
            with setup_api(gateway, directory, env) as (changed_port, _):
                unavailable, _ = post_test(extra, 409, server=changed_port)
                assert "unavailable" in unavailable["error"]["message"]
            config.write_text(json.dumps(configuration))

            entries = call(port, deliveries + query, 200, headers=session)[0]["items"]
            assert len(entries) == 6
            assert all(row["synthetic"] is True and row["event_type"] == "webhook.test"
                       and not {"request_id", "workflow_run_id", "budget_alert_id"}.intersection(row)
                       for row in entries)
            call(port, other_project + f"/webhook-deliveries/{event_id}" + query, 404, headers=session)
            assert receiver.packets.empty()
            worker_port = loopback_port()
            worker_env = dict(env, TOKENCRAFT_PROCESS_ROLE="worker", API_GATEWAY_PORT=str(worker_port))

            def detail(id):
                return call(port, deliveries + f"/{id}" + query, 200, headers=session)[0]

            with service("verification-worker", [gateway], directory, worker_env, lambda: ready(worker_port)):
                eventually(lambda: detail(event_id)["delivery"]["state"] == "delivered", "event retry after timeout")
                eventually(lambda: detail(trace_id)["delivery"]["state"] == "delivered", "OTLP retry after 503")
                eventually(lambda: detail(budget_id)["delivery"]["state"] == "dead", "rejected budget test")
                closed_states = {revoked_receipt["delivery_id"]: "subscription_revoked",
                                 closed_id: "subscription_revoked", rotated_id: "signing_version_changed"}
                for delivery_id, reason in closed_states.items():
                    eventually(lambda: detail(delivery_id)["delivery"]["last_error"] == reason, reason)
                    assert detail(delivery_id)["attempts"] == []
                for path in ("/redrive", "/redrives"):
                    call(port, deliveries + f"/{budget_id}" + path + query, 409, method="POST",
                         headers={**session, "Idempotency-Key": token_hex(24)}, body={"expected_version": 0})

            packets = defaultdict(list)
            while not receiver.packets.empty():
                path, headers, packet = receiver.packets.get_nowait()
                assert headers.get_content_type() == "application/json"
                packets[path].append((headers, packet))
                for private in (account, project, "private-trace-client", "private-budget-client", trace["signing_secret"]):
                    assert private.encode() not in packet
            assert {path: len(attempts) for path, attempts in packets.items()} == {"/budget": 1, "/event": 2, "/trace": 2}
            for path, receipt, current in (("/event", event_id, event), ("/trace", trace_id, trace_current), ("/budget", budget_id, budget)):
                assert len({packet for _, packet in packets[path]}) == 1
                for headers, packet in packets[path]:
                    assert headers["webhook-id"] == receipt
                    signatures = [signature(headers, packet, current["signing_secret"])]
                    if path == "/trace":
                        signatures.append(signature(headers, packet, trace["signing_secret"]))
                    assert headers["webhook-signature"].split() == signatures
                    data = json.loads(packet)
                    if path == "/trace":
                        [resource] = data["resourceSpans"]
                        [scope] = resource["scopeSpans"]
                        [span] = scope["spans"]
                        assert span["name"] == "tokencraft.webhook.test"
                        assert span["attributes"] == [{"key": "tokencraft.synthetic", "value": {"boolValue": True}}]
                        assert len(span["traceId"]) == 32 and len(span["spanId"]) == 16
                        assert int(span["startTimeUnixNano"]) > 0
                    else:
                        assert set(data) == {"id", "type", "schema_version", "occurred_at", "sequence", "data"}
                        assert data["type"] == "webhook.test" and data["data"] == {"synthetic": True}
                        assert data["id"] == receipt
            for id, version, overlap, outcomes in (
                (event_id, 1, False, [("delivered", 204), ("timeout", None)]),
                (trace_id, 2, True, [("delivered", 204), ("http_error", 503)]),
                (budget_id, 1, False, [("http_error", 401)]),
            ):
                evidence = detail(id)
                assert evidence["delivery"]["requested_signing_version"] == version
                assert [(attempt["outcome"], attempt["http_status"]) for attempt in evidence["attempts"]] == outcomes
                assert all(attempt["signing_version"] == version and attempt["signed_with_previous"] is overlap
                           for attempt in evidence["attempts"])

        print("PASS scoped synthetic event, budget and OTLP tests, receipts, rate limits, signatures, retries and receiver evidence")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-webhook-verification-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
