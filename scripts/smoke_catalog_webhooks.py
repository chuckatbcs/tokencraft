"""Verify signed project catalog notifications against a local PostgreSQL and a loopback receiver."""

import argparse
from contextlib import ExitStack
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from queue import Queue
from secrets import token_hex
from tempfile import TemporaryDirectory
from threading import Lock

from smoke_cell_faults import eventually, serve
from smoke_provider_throttle import database_fixture
from smoke_trace_broadcast import assert_signed
from smoke_workflow_contract import HOST, call, loopback_port, provision, ready, rehearse, service


CHANNEL = "catalog-webhook-fixture"


class Receiver(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        with self.server.lock:
            fail = self.server.fail_once and self.path == "/main"
            if fail:
                self.server.fail_once = False
            status = 503 if fail else 204
        self.server.receipts.put((self.path, self.headers, raw, status))
        self.send_response(status)
        if fail:
            self.send_header("Retry-After", "2")
        self.end_headers()


def verify(gateway, directory, settings, session, account, project):
    _, _, sql = database_fixture(directory, settings)
    original = json.loads(Path(settings["TOKENCRAFT_CORE_CATALOG"]).read_text())
    public_offer = next(row for row in original["offers"] if row["id"] == "fixture-chat")
    private_offer = next(row for row in original["offers"] if row["id"] == "fixture-partner")

    with serve(ThreadingHTTPServer((HOST, 0), Receiver)) as receiver, ExitStack() as services:
        receiver.receipts = Queue()
        receiver.lock = Lock()
        receiver.fail_once = True
        config = directory / "catalog-receivers.json"
        config.write_text(json.dumps({"destinations": {
            name: f"http://{HOST}:{receiver.server_port}/{name}" for name in ["main", "blocked", "revoked"]
        }}))
        env = dict(settings, TOKENCRAFT_DEMO_WEBHOOK_CONFIG=str(config), TOKENCRAFT_DEMO_WEBHOOK_KEY=token_hex(32))

        def start(sequence, role="api"):
            port = loopback_port()
            current = json.loads(Path(env["TOKENCRAFT_CORE_CATALOG"]).read_text())
            changed = ["fixture-alpha"] if sequence == 10 else ["fixture-beta"]
            if sequence >= 12:
                changed.append("fixture-gamma")
            if sequence >= 13:
                changed.append("fixture-delta")
            current.update(offers=[
                *[{**public_offer, "id": model, "model": model} for model in changed],
                {**private_offer, "provider": "restricted_release", "model": f"fixture-hidden-{sequence}"},
            ], model_aliases={"fixture-stable": changed[0]}, public_release={"channel": CHANNEL, "sequence": sequence},
                connection_access={"restricted_release/openai_compatible_chat/fixture-partner": {
                    "account": account, "projects": [project],
                }})
            path = directory / f"catalog-{sequence}-{role}.json"
            path.write_text(json.dumps(current))
            configured = dict(env, API_GATEWAY_PORT=str(port), TOKENCRAFT_CORE_CATALOG=str(path),
                              TOKENCRAFT_PROCESS_ROLE=role)
            return port, service(f"catalog-{sequence}-{role}-{port}", [gateway], directory, configured, lambda: ready(port))

        def observe(sequence):
            port, running = start(sequence)
            services.enter_context(running)
            eventually(lambda: (call(port, "/v1/catalog/releases", 200)[0]["latest"] or {}).get("sequence") == sequence,
                       f"publication {sequence}", timeout=15)
            return port

        query = f"?account_id={account}"

        def create(port, target, destination, expected=201, *, headers=None, **extra):
            body = {"format": "catalog", "name": destination, "destination_id": destination, **extra}
            key = {**(session if headers is None else headers), "Idempotency-Key": token_hex(24)}
            path = f"/v1/projects/{target}/webhooks/creations{query}"
            issued = call(port, path, expected, method="POST", headers=key, body=body)[0]
            if expected == 201:
                assert call(port, path, expected, method="POST", headers=key, body=body)[0] == issued
                assert issued["format"] == "catalog" and issued["client_ref"] is None
            return issued

        def deliveries(port, target=project, item=""):
            path = f"/v1/projects/{target}/webhook-deliveries{item}{query}"
            return call(port, path, 200, headers=session)[0]

        first = observe(10)
        blocked = call(first, f"/v1/projects{query}", 201, method="POST", headers=session, body={"name": "Hidden release"})[0]["id"]
        call(first, f"/v1/routing-policy{query}&project_id={blocked}", 200, method="PUT", headers=session,
             body={"expected_revision": 0, "policy": {"allowed_providers": []}})
        main = create(first, project, "main")
        blocked_sink = create(first, blocked, "blocked")
        revoked = create(first, project, "revoked")
        create(first, project, "main", 409)
        create(first, project, "blocked", 400, client_ref="no-project-filter")
        create(first, project, "blocked", 400, sampling_basis_points=9000)
        outsider, _, _ = provision(first)
        create(first, project, "main", 404, headers=outsider)
        call(first, f"/v1/projects/{project}/webhooks/{revoked['id']}{query}", 204, method="DELETE", headers=session)
        assert deliveries(first)["items"] == []

        second = observe(11)
        _, process = start(11, "worker")
        with process:
            path, headers, raw, status = receiver.receipts.get(timeout=15)
            assert path == "/main" and status == 503
            assert_signed(headers, raw, main["signing_secret"])
            event = json.loads(raw)
            assert event["id"] == headers["webhook-id"] and event["sequence"] == 11
            assert event["type"] == "catalog.release" and event["schema_version"] == 1
            assert event["data"] == {
                "project_id": project, "channel": CHANNEL, "added_models": ["fixture-beta"],
                "alias_promotions": [{"alias": "fixture-stable", "model": "fixture-beta"}], "omitted_entries": 0,
            }
            assert not any(value in raw for value in (b"fixture-hidden", b"fixture-alpha", b"restricted_release", b"previous_model", b"http:"))
            delivery_path = "/" + event["id"]
            eventually(lambda: deliveries(second, item=delivery_path)["delivery"]["state"] == "pending",
                       "record first failed attempt", timeout=8)
        third = observe(12)
        assert [row["catalog_sequence"] for row in deliveries(third)["items"]] == [11]

        _, stale = start(11, "worker")
        with stale:
            eventually(lambda: sql("SELECT available_at <= clock_timestamp() FROM gateway_webhook_deliveries WHERE id = :'id'",
                                   id=event["id"]) == "t", "make release eligible for another claim", timeout=10)
            test = call(third, f"/v1/projects/{project}/webhooks/{main['id']}/tests{query}", 202, method="POST",
                        headers={**session, "Idempotency-Key": token_hex(24)}, body={"expected_signing_version": 1})[0]
            path, headers, raw_test, status = receiver.receipts.get(timeout=10)
            assert path == "/main" and status == 204 and headers["webhook-id"] == test["delivery_id"]
            assert_signed(headers, raw_test, main["signing_secret"])
            assert json.loads(raw_test)["type"] == "webhook.test"
            delayed = deliveries(third, item=delivery_path)["delivery"]
            assert delayed["state"] == "pending" and delayed["attempt_count"] == 1

        _, left = start(12, "worker")
        _, right = start(12, "worker")
        with left, right:
            path, headers, retried, status = receiver.receipts.get(timeout=15)
            assert path == "/main" and status == 204 and retried == raw
            assert_signed(headers, retried, main["signing_secret"])
            path, headers, latest, status = receiver.receipts.get(timeout=15)
            next_event = json.loads(latest)
            assert path == "/main" and status == 204 and next_event["sequence"] == 12
            assert_signed(headers, latest, main["signing_secret"])
            assert next_event["data"]["added_models"] == ["fixture-gamma"] and next_event["data"]["alias_promotions"] == []
            eventually(lambda: all(row["state"] == "delivered" for row in deliveries(third)["items"]),
                       "record delivered releases", timeout=8)
            eventually(lambda: sql("SELECT catalog_cursor FROM gateway_webhook_subscriptions WHERE id = :'id'",
                                   id=blocked_sink["id"]) == "12", "advance past hidden publications", timeout=8)
            assert deliveries(third, blocked)["items"] == [] and receiver.receipts.empty()
            detail = deliveries(third, item=delivery_path)
            assert detail["delivery"]["catalog_sequence"] == 11
            assert [row["http_status"] for row in detail["attempts"]] == [204, 503]
            call(third, f"/v1/projects/{blocked}/webhook-deliveries{delivery_path}{query}", 404, headers=session)

        fourth = observe(13)
        with receiver.lock:
            receiver.fail_once = True
        _, attempt = start(13, "worker")
        with attempt:
            path, headers, withdrawn, status = receiver.receipts.get(timeout=15)
            assert path == "/main" and status == 503
            assert_signed(headers, withdrawn, main["signing_secret"])
            final_event = json.loads(withdrawn)
            assert final_event["sequence"] == 13 and final_event["data"]["added_models"] == ["fixture-delta"]
            final_path = "/" + final_event["id"]
            eventually(lambda: deliveries(fourth, item=final_path)["delivery"]["state"] == "pending",
                       "record failed attempt before project policy changes", timeout=8)
        call(fourth, f"/v1/routing-policy{query}&project_id={project}", 200, method="PUT", headers=session,
             body={"expected_revision": 0, "policy": {"allowed_providers": []}})
        _, recheck = start(13, "worker")
        with recheck:
            eventually(lambda: deliveries(fourth, item=final_path)["delivery"]["last_error"] == "catalog_visibility_changed",
                       "prevent retry after a project policy change", timeout=10)
            assert deliveries(fourth, item=final_path)["delivery"]["state"] == "dead"
            assert receiver.receipts.empty()
    print("PASS catalog subscriptions are scoped, signed, ordered and replay-safe across worker restarts")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-catalog-webhooks-") as temp:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(temp), verification=verify)
