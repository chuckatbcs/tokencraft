"""Verify signed budget threshold delivery and scoping with a disposable receiver."""

import argparse
from collections import Counter
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from queue import Queue
from secrets import token_hex
from tempfile import TemporaryDirectory
from threading import Lock

from smoke_cell_faults import eventually, serve
from smoke_trace_broadcast import assert_signed
from smoke_workflow_contract import HOST, call, loopback_port, provision, ready, rehearse, service, setup_api


class Receiver(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        with self.server.delivery_lock:
            if self.path == "/all" and self.server.retry_once:
                self.server.retry_once = False
                status = 503
            elif self.path == "/client" and self.server.reject_once:
                self.server.reject_once = False
                status = 400
            else:
                status = 204
        self.server.receipts.put((self.path, self.headers, raw, status))
        self.send_response(status)
        if status == 503:
            self.send_header("Retry-After", "1")
        self.end_headers()


def verify(gateway, directory, settings, session, account, project):
    query = f"?account_id={account}"
    project_path = f"/v1/projects/{project}"
    creation = project_path + "/webhooks/creations" + query
    deliveries = project_path + "/webhook-deliveries" + query
    client = "budget-webhook-fixture"

    with serve(ThreadingHTTPServer((HOST, 0), Receiver)) as receiver:
        receiver.receipts = Queue()
        receiver.retry_once = True
        receiver.reject_once = True
        receiver.delivery_lock = Lock()
        config = directory / "webhook-config.json"
        config.write_text(json.dumps({"destinations": {name: f"http://{HOST}:{receiver.server_port}/{name}"
            for name in ("all", "client", "unrelated", "revoked")}}))
        env = dict(settings, TOKENCRAFT_DEMO_WEBHOOK_CONFIG=str(config), TOKENCRAFT_DEMO_WEBHOOK_KEY=token_hex(32))
        with setup_api(gateway, directory, env) as (port, _):
            def subscription(name, client_ref=None, expected=201, override=None, *, headers=session):
                body = {"name": name, "destination_id": name, "format": "budget", "client_ref": client_ref, **(override or {})}
                if override:
                    return call(port, creation, expected, method="POST", headers={**headers, "Idempotency-Key": token_hex(24)}, body=body)[0]
                scoped_key = {**headers, "Idempotency-Key": token_hex(24)}
                result, _ = call(port, creation, expected, method="POST", headers=scoped_key, body=body)
                if expected == 201:
                    assert call(port, creation, 201, method="POST", headers=scoped_key, body=body)[0] == result
                return result

            broad = subscription("all")
            scoped = subscription("client", client)
            unrelated = subscription("unrelated", "another-client")
            revoked = subscription("revoked")
            subscription("all", expected=409)
            subscription("all", expected=400, override={"workflow_app_id": "wfa_00000000000000000000000000"})
            outsider, _, _ = provision(port)
            subscription("all", expected=404, headers=outsider)
            assert all(row["format"] == "budget" for row in [broad, scoped, unrelated, revoked])

            principal, _ = call(port, project_path + "/service-principals" + query, 201, method="POST", headers=session,
                                body={"name": "Budget webhook fixture", "client_ref": client,
                                      "scopes": ["requests:submit", "requests:read", "requests:cancel"]})
            auth = {"Authorization": "Bearer " + principal["token"]}

            def quote():
                return call(port, "/v1/quotes/scoped", 200, method="POST", headers=auth, body={
                    "model": "runtime_image", "workload": {"kind": "image", "count": 1, "aspect_ratio": "4:3"},
                })[0]

            priced = quote()
            estimate, = [row["estimated_usd_nanos"] for row in priced["candidates"] if row["offer_id"] == priced["selected_offer_id"]]
            project_query = query + f"&project_id={project}"
            for target, period in ((query, "daily"), (project_query, "weekly")):
                call(port, "/v1/routing-policy" + target, 200, method="PUT", headers=session, body={
                    "expected_revision": 0, "policy": {"monthly_estimated_budget_usd_nanos": estimate,
                                                       "periodic_estimated_budgets_usd_nanos": {period: estimate}},
                })
            call(port, project_path + f"/client-budgets/{client}" + query, 200, method="PUT", headers=session,
                 body={"expected_revision": 0, "limit_usd_nanos": None, "daily_limit_usd_nanos": estimate})
            call(port, project_path + f"/service-principals/{principal['principal_id']}/budget" + query, 200,
                 method="PUT", headers=session, body={"expected_revision": 0, "limit_usd_nanos": estimate, "period": "lifetime"})
            priced = quote()
            body = {"quote_id": priced["id"], "input": priced["input"], "app_ref": "budget-fixture-private-app"}
            call(port, "/v1/requests", 404, method="POST", headers={**auth, "Idempotency-Key": token_hex(16)},
                 body={**body, "delivery": {"webhook_subscription_id": broad["id"]}})
            key = {**auth, "Idempotency-Key": token_hex(16)}
            receipt, _ = call(port, "/v1/requests", 202, method="POST", headers=key, body=body)
            assert call(port, "/v1/requests", 200, method="POST", headers=key, body=body)[0] == receipt
            call(port, "/v1/requests", 409, method="POST", headers={**auth, "Idempotency-Key": token_hex(16)}, body=body)

            def listed():
                return call(port, deliveries, 200, headers=session)[0]["items"]

            before = listed()
            assert Counter(row["subscription_id"] for row in before) == {broad["id"]: 8, scoped["id"]: 2, revoked["id"]: 8}
            assert all(row["format"] == "budget" and row["budget_alert_id"] and row["state"] == "pending" for row in before)
            assert receiver.receipts.empty()
            call(port, project_path + f"/webhooks/{revoked['id']}" + query, 204, method="DELETE", headers=session)

            worker_port = loopback_port()
            worker = dict(env, TOKENCRAFT_PROCESS_ROLE="worker", API_GATEWAY_PORT=str(worker_port))
            with service("budget-delivery-worker", [gateway], directory, worker, lambda: ready(worker_port)):
                seen = {}
                retry_ids = []
                rejected_ids = []
                periods = Counter()
                by_delivery = {row["id"]: row for row in before}
                for _ in range(11):
                    path, headers, raw, status = receiver.receipts.get(timeout=10)
                    assert path in ("/all", "/client")
                    assert_signed(headers, raw, (broad if path == "/all" else scoped)["signing_secret"])
                    event = json.loads(raw)
                    data = event["data"]
                    assert event["id"] == headers["webhook-id"] and event["type"] == "budget.threshold_reached"
                    assert event["schema_version"] == 1 and data["project_id"] == project
                    assert data["budget_alert_id"] == by_delivery[event["id"]]["budget_alert_id"]
                    assert data["limit_usd_nanos"] == data["reserved_usd_nanos"] == str(estimate)
                    assert data["scope"] in ("project", "client", "principal") and data["threshold_percent"] in (80, 100)
                    assert data["period"] in {"project": ("monthly", "weekly"), "client": ("daily",), "principal": ("lifetime",)}[data["scope"]]
                    assert (data["resets_at"] is None) == (data["period"] == "lifetime")
                    if path == "/client":
                        assert data["scope"] == "client" and data["subject_ref"] == client
                    if event["id"] in seen:
                        assert raw == seen[event["id"]]
                        retry_ids.append(event["id"])
                    else:
                        periods[(data["scope"], data["period"])] += 1
                    if status == 400:
                        rejected_ids.append(event["id"])
                    seen[event["id"]] = raw
                    assert b"budget-fixture-private-app" not in raw and principal["token"].encode() not in raw
                assert len(seen) == 10 and len(retry_ids) == 1
                assert periods == {("project", "monthly"): 2, ("project", "weekly"): 2,
                                   ("client", "daily"): 4, ("principal", "lifetime"): 2}
                rejected, = rejected_ids

                eventually(lambda: Counter(row["state"] for row in listed()) == {"delivered": 9, "dead": 9},
                           "permanent failure recorded")
                retry_path = project_path + f"/webhook-deliveries/{rejected}/redrives" + query
                retry_headers = {**session, "Idempotency-Key": token_hex(24)}
                for _ in range(2):
                    call(port, retry_path, 204, method="POST", headers=retry_headers, body={"expected_version": 0})
                path, headers, raw, status = receiver.receipts.get(timeout=10)
                assert path == "/client" and status == 204 and headers["webhook-id"] == rejected and raw == seen[rejected]
                assert_signed(headers, raw, scoped["signing_secret"])

                def complete():
                    return Counter(row["state"] for row in listed()) == {"delivered": 10, "dead": 8}

                eventually(complete, "budget deliveries and revoked destinations settle")
                assert receiver.receipts.empty()
                delivery, _ = call(port, project_path + f"/webhook-deliveries/{retry_ids[0]}" + query, 200, headers=session)
                assert {attempt["http_status"] for attempt in delivery["attempts"]} == {204, 503}
    print("PASS signed budget alerts, exact client scope, duplicate admission replay, stable retries, and revocation")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-budget-webhooks-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
