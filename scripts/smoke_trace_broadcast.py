"""Exercise signed, metadata-only trace delivery with disposable services."""

import argparse
from base64 import b64decode, b64encode
from contextlib import ExitStack
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import hmac
import json
from pathlib import Path
from queue import Queue
from secrets import token_hex
import subprocess
from tempfile import TemporaryDirectory
from time import monotonic, sleep

from smoke_cell_faults import eventually, serve
from smoke_provider_throttle import database_fixture
from smoke_workflow_contract import CALLER_CONTEXT, HOST, call, loopback_port, ready, rehearse, service, setup_api


class Receiver(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        self.server.receipts.put((self.path, self.headers, raw))
        retry = self.path == "/v1/traces" and self.server.fail_once
        if retry:
            self.server.fail_once = False
        self.send_response(503 if retry else 204)
        if retry:
            self.send_header("Retry-After", "1")
        self.end_headers()


def assert_signed(headers, raw, secret):
    assert headers.get_content_type() == "application/json"
    data = f"{headers['webhook-id']}.{headers['webhook-timestamp']}.".encode() + raw
    key = b64decode(secret.removeprefix("whsec_"))
    assert headers["webhook-signature"] == "v1," + b64encode(hmac.digest(key, data, sha256)).decode()


def assert_trace(raw, request_id, status):
    [resource] = json.loads(raw)["resourceSpans"]
    [scope] = resource["scopeSpans"]
    root, *steps = scope["spans"]
    attrs = {entry["key"]: entry["value"] for entry in root["attributes"]}
    assert attrs["tokencraft.request.id"]["stringValue"] == request_id
    assert attrs["tokencraft.request.status"]["stringValue"] == status
    assert len(root["traceId"]) == 32 and len(root["spanId"]) == 16
    assert any(step["name"] == "Request outcome" for step in steps)
    assert all(step["parentSpanId"] == root["spanId"] for step in steps)
    assert all("Webhook" not in step["name"] for step in steps)
    return root


def bucket(subscription, account, project, client, kind, identifier):
    data = ["tokencraft-otlp-sampling-v1", subscription, account, project, client, kind, identifier]
    return int(sha256(json.dumps(data).encode()).hexdigest()[:15], 16) % 10_000


def verify_prior_binary(binary, directory, settings):
    port = loopback_port()
    env = dict(settings, API_GATEWAY_PORT=str(port), APP_BASE_URL=f"http://localhost:{port}",
               TOKENCRAFT_PROCESS_ROLE="api")
    with (directory / "prior-schema-gateway.log").open("w+") as log:
        child = subprocess.Popen([binary], cwd=directory, env=env, stdin=subprocess.DEVNULL,
                                 stdout=log, stderr=subprocess.STDOUT)
        try:
            deadline = monotonic() + 10
            while monotonic() < deadline:
                if child.poll() is not None:
                    log.seek(0)
                    output = log.read()
                    assert child.returncode != 0 and "apply the matching TokenCraft migrations" in output, output[-2000:]
                    break
                try:
                    response, _ = call(port, "/ready", 503)
                except OSError:
                    sleep(0.1)
                    continue
                assert response["ready"] is False
                break
            else:
                raise AssertionError("Prior schema gateway did not report the readiness fence.")
        finally:
            if child.poll() is None:
                child.terminate()
                child.wait(timeout=8)


def verify(gateway, directory, settings, session, account, project, prior_gateway=None):
    project_path = f"/v1/projects/{project}"
    query = f"?account_id={account}"
    trace_path = project_path + "/trace-destinations" + query
    destinations_path = project_path + "/webhook-destinations" + query

    with ExitStack() as stack:
        collector = stack.enter_context(serve(ThreadingHTTPServer((HOST, 0), Receiver)))
        collector.receipts = Queue()
        collector.fail_once = True
        root_url = f"http://{HOST}:{collector.server_port}"
        config = directory / "trace-broadcast.json"
        settings = dict(settings, TOKENCRAFT_DEMO_WEBHOOK_CONFIG=str(config), TOKENCRAFT_DEMO_WEBHOOK_KEY=token_hex(32))
        config.write_text(json.dumps({"trace_destinations": {"collector": root_url + "/v1/traces"}}))
        with setup_api(gateway, directory, settings) as (port, _):
            assert call(port, destinations_path, 200, headers=session)[0] == []
            assert call(port, trace_path, 200, headers=session)[0] == ["collector"]
            call(port, trace_path, 401)
        config.write_text(json.dumps({"trace_destinations": {
            "collector": root_url + "/v1/traces", "sampled": root_url + "/sampled",
            "second-sample": root_url + "/second-sample", "quiet": root_url + "/quiet",
        },
                                      "destinations": {"customer": root_url + "/events"}}))
        port, _ = stack.enter_context(setup_api(gateway, directory, settings))
        if prior_gateway:
            verify_prior_binary(prior_gateway, directory, settings)
        assert call(port, destinations_path, 200, headers=session)[0] == ["customer"]

        creation = project_path + "/webhooks/creations" + query
        body = {"name": "Automatic request timing", "destination_id": "collector", "format": "otlp"}
        key = {**session, "Idempotency-Key": token_hex(24)}
        trace, _ = call(port, creation, 201, method="POST", headers=key, body=body)
        assert trace["format"] == "otlp" and trace["sampling_basis_points"] == 10_000
        assert call(port, creation, 201, method="POST", headers=key, body=body)[0] == trace
        assert call(port, creation, 201, method="POST", headers=key,
                    body={**body, "sampling_basis_points": 10_000})[0] == trace
        call(port, creation, 409, method="POST", headers=key, body={**body, "sampling_basis_points": 0})
        call(port, creation, 409, method="POST", headers={**session, "Idempotency-Key": token_hex(24)}, body=body)
        client = "trace-fixture-client"
        filtered, _ = call(port, creation, 201, method="POST", headers={**session, "Idempotency-Key": token_hex(24)},
                           body={**body, "name": "Client request timing", "client_ref": client})
        standard, _ = call(port, project_path + "/webhooks" + query, 201, method="POST", headers=session,
                           body={"name": "Terminal event", "destination_id": "customer"})
        assert "format" not in standard and "sampling_basis_points" not in standard
        call(port, project_path + "/webhooks" + query, 400, method="POST", headers=session,
             body={"name": "Terminal event", "destination_id": "customer", "sampling_basis_points": 10_000})
        subscriptions, _ = call(port, project_path + "/webhooks" + query, 200, headers=session)
        assert {row["id"] for row in subscriptions["items"] if row.get("format") == "otlp"} == {trace["id"], filtered["id"]}

        principal, _ = call(port, project_path + "/service-principals" + query, 201, method="POST", headers=session,
                            body={"name": "Trace fixture caller", "scopes": ["requests:submit", "requests:cancel", "requests:read"]})
        auth = {"Authorization": "Bearer " + principal["token"]}
        quote, _ = call(port, "/v1/quotes/scoped", 200, method="POST", headers=auth,
                        body={"model": "runtime_image", "workload": {"kind": "image", "count": 1, "aspect_ratio": "4:3"}})
        submit = {"quote_id": quote["id"], "input": quote["input"]}
        call(port, "/v1/requests", 404, method="POST", headers={**auth, "Idempotency-Key": token_hex(16)},
             body={**submit, "delivery": {"webhook_subscription_id": trace["id"]}})
        accepted, _ = call(port, "/v1/requests", 202, method="POST", headers={**auth, "Idempotency-Key": token_hex(16)},
                           body={**submit, "delivery": {"webhook_subscription_id": standard["id"]}})
        request = accepted["id"]
        call(port, accepted["status_url"] + "/cancel", 200, method="POST", headers=auth, body={})

        def deliveries(request_id):
            listing, _ = call(port, project_path + "/webhook-deliveries" + query, 200, headers=session)
            return {entry["subscription_id"]: entry for entry in listing["items"] if entry.get("request_id") == request_id}

        canceled = deliveries(request)
        assert set(canceled) == {standard["id"], trace["id"]}
        assert canceled[trace["id"]]["format"] == "otlp"
        assert "format" not in canceled[standard["id"]]
        worker_port = loopback_port()
        worker = dict(settings, TOKENCRAFT_PROCESS_ROLE="worker", API_GATEWAY_PORT=str(worker_port))
        workers = stack.enter_context(ExitStack())
        workers.enter_context(service("trace-worker", [gateway], directory, worker, lambda: ready(worker_port)))

        retries = []
        for _ in range(3):
            path, headers, raw = collector.receipts.get(timeout=8)
            if path == "/events":
                assert_signed(headers, raw, standard["signing_secret"])
                assert json.loads(raw)["data"]["request_id"] == request
            else:
                assert_signed(headers, raw, trace["signing_secret"])
                assert_trace(raw, request, "canceled")
                retries.append((headers["webhook-id"], raw))
        assert len(retries) == 2 and retries[0] == retries[1]
        assert retries[0][0] == canceled[trace["id"]]["id"]
        eventually(lambda: deliveries(request)[trace["id"]]["state"] == "delivered", "trace acknowledgement")
        entry, _ = call(port, project_path + f"/webhook-deliveries/{retries[0][0]}" + query, 200, headers=session)
        assert {attempt["http_status"] for attempt in entry["attempts"]} == {503, 204}

        sentinel = "THIS PRIVATE FIXTURE PROMPT MUST STAY OUT OF OTLP"
        _, receipt = call(port, "/v1/chat/completions", 200, method="POST",
                          headers={**auth, **CALLER_CONTEXT, "X-TokenCraft-Client-Ref": client},
                          body={"model": "fixture-partner", "messages": [{"role": "user", "content": sentinel}]}, timeout=16)
        chat = receipt["TokenCraft-Request-Id"]
        chat_deliveries = deliveries(chat)
        assert set(chat_deliveries) == {trace["id"], filtered["id"]}
        secrets = {chat_deliveries[row["id"]]["id"]: row["signing_secret"] for row in (trace, filtered)}
        for _ in range(2):
            path, headers, raw = collector.receipts.get(timeout=8)
            assert path == "/v1/traces"
            assert_signed(headers, raw, secrets.pop(headers["webhook-id"]))
            root = assert_trace(raw, chat, "succeeded")
            _, caller_trace, caller_span, _ = CALLER_CONTEXT["traceparent"].split("-")
            assert root["links"] == [{"traceId": caller_trace, "spanId": caller_span}]
            for private in (sentinel, client, principal["token"], '"content"', '"client_ref"'):
                assert private.encode() not in raw

        _, _, sql = database_fixture(directory, settings)

        def subscription_path(subscription):
            return project_path + f"/webhooks/{subscription['id']}"

        call(port, subscription_path(filtered) + query, 204, method="DELETE", headers=session)

        def subscribe(destination, rate):
            payload = {"name": destination, "destination_id": destination, "format": "otlp",
                       "sampling_basis_points": rate}
            key = {**session, "Idempotency-Key": token_hex(24)}
            value, _ = call(port, creation, 201, method="POST", headers=key, body=payload)
            assert value["sampling_basis_points"] == rate
            assert call(port, creation, 201, method="POST", headers=key, body=payload)[0] == value
            call(port, creation, 409, method="POST", headers=key, body={**payload, "sampling_basis_points": rate + 1})
            metadata, _ = call(port, subscription_path(value) + query, 200, headers=session)
            assert metadata["sampling_basis_points"] == rate and "signing_secret" not in metadata
            return value

        for rate in (-1, 10_001):
            call(port, creation, 400, method="POST", headers={**session, "Idempotency-Key": token_hex(24)},
                 body={**body, "sampling_basis_points": rate})
        sampled, second, quiet = subscribe("sampled", 5000), subscribe("second-sample", 5000), subscribe("quiet", 0)
        samples = (sampled, second)

        def choices(kind, identifier, client_scope=client):
            return {row["id"] for row in samples if bucket(row["id"], account, project, client_scope, kind, identifier) < 5000}

        trace_ids = {}
        for index in range(1, 512):
            trace_id = f"{index:032x}"
            selected = choices("trace", trace_id)
            if len(selected) == 1:
                trace_ids.setdefault(next(iter(selected)), trace_id)
            if len(trace_ids) == 2:
                break
        assert set(trace_ids) == {sampled["id"], second["id"]}, trace_ids

        def chat_with(trace_id, session_id=None, span="0000000000000001"):
            content = {"model": "fixture-partner", "messages": [{"role": "user", "content": sentinel}]}
            if session_id:
                content["session_id"] = session_id
            _, response = call(port, "/v1/chat/completions", 200, method="POST", body=content, timeout=15,
                headers={**auth, "traceparent": f"00-{trace_id}-{span}-01", "X-TokenCraft-Client-Ref": client})
            return response["TokenCraft-Request-Id"]

        def assert_deliveries(request_id, selected):
            listing = deliveries(request_id)
            assert set(listing) == {trace["id"], *selected}, (request_id, listing, selected)
            return listing

        for row in samples:
            trace_id = trace_ids[row["id"]]
            for span in ("0000000000000001", "0000000000000002"):
                request_id = chat_with(trace_id, span=span)
                assert_deliveries(request_id, {row["id"]})

        private_session = "synthetic-broadcast-session"
        chat_requests = [chat_with(trace_id, private_session) for trace_id in trace_ids.values()]
        groups = [sql("SELECT chat_session_group_id FROM gateway_requests WHERE id = :'request'", request=request_id)
                  for request_id in chat_requests]
        assert groups[0].startswith("ses_") and groups[0] == groups[1]
        selected = choices("chat", groups[0])
        for request_id in chat_requests:
            assert_deliveries(request_id, selected)

        synthetic, _ = call(port, subscription_path(quiet) + "/tests" + query, 202, method="POST",
            headers={**session, "Idempotency-Key": token_hex(24)}, body={"expected_signing_version": 1})
        while True:
            path, headers, raw = collector.receipts.get(timeout=8)
            assert private_session.encode() not in raw and groups[0].encode() not in raw and sentinel.encode() not in raw
            if path == "/quiet":
                assert headers["webhook-id"] == synthetic["delivery_id"]
                assert_signed(headers, raw, quiet["signing_secret"])
                spans = json.loads(raw)["resourceSpans"][0]["scopeSpans"][0]["spans"]
                assert len(spans) == 1 and spans[0]["name"] == "tokencraft.webhook.test"
                break

        # Before new queue workers can claim these rows, use the old terminal
        # SQL shape and subscription defaults directly with the runtime grants.
        workers.close()
        call(port, subscription_path(second) + query, 204, method="DELETE", headers=session)
        legacy = "whs_" + "1" * 26
        assert sql("""INSERT INTO gateway_webhook_subscriptions
                (id, account_id, project_id, name, destination_id, destination_url, format)
            VALUES (:'subscription', :'account', :'project', 'Prior shape', 'second-sample', :'url', 'otlp')
            RETURNING sampling_basis_points""", subscription=legacy, account=account, project=project,
            url=root_url + "/second-sample") == "10000"
        for _ in range(2):
            receipt, _ = call(port, "/v1/requests", 202, method="POST",
                headers={**auth, "Idempotency-Key": token_hex(16)}, body=submit)
            request_id = receipt["id"]
            assert sql("""UPDATE gateway_requests SET canceled_at = clock_timestamp(), chat_submission_pending = false
                WHERE id = :'request' AND gateway_request_can_cancel(gateway_requests)
                RETURNING id""", request=request_id) == request_id
            expected = {legacy}
            if sampled["id"] in choices("receipt", request_id, None):
                expected.add(sampled["id"])
            assert_deliveries(request_id, expected)
        print("PASS signed redacted traces, stable retries, scoped deterministic chat/trace/receipt sampling, synthetic bypass and legacy terminal writes")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    parser.add_argument("--prior-gateway", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-trace-broadcast-") as directory:
        prior = args.prior_gateway.resolve(strict=True) if args.prior_gateway else None
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory),
                 verification=lambda *fixture: verify(*fixture, prior_gateway=prior))
