"""Exercise the zero-rated virtual chat route with disposable supplier and PostgreSQL fixtures."""

import argparse
from contextlib import ExitStack
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_chat_session_affinity import ComputeFixture
from smoke_connector_recovery import wait_for_status
from smoke_multimodal_chat import TOOL
from smoke_stream_failover import CHAT, RESPONSES
from smoke_workflow_contract import HOST, call, loopback_port, ready, rehearse, service


ROUTER = "zero-rated"
PROMPT = "Synthetic zero-rated route fixture."
MODELS = {"a-zero": "fixture-zero-a", "b-zero": "fixture-zero-b",
          "ordinary-zero": "fixture-unmarked", "paid": "fixture-paid"}
TEXT = {"kind": "text", "max_input_tokens": 128, "max_output_tokens": 16}
MESSAGES = [{"role": "user", "content": PROMPT}]


class Upstream(ComputeFixture):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and body["model"] == self.server.model and body["model"] != ROUTER
        self.server.sends += 1
        if self.server.throttle:
            return self.json_reply(429, {"error": {"message": "Synthetic rate limit."}})
        identity = {"id": "zero-rated-fixture", "model": self.server.model}
        if not body["stream"]:
            return self.json_reply(200, {**identity, "choices": [{"message": {"content": self.server.model}, "finish_reason": "stop"}],
                                        "usage": {"prompt_tokens": 8, "completion_tokens": 2, "cost": 0.0000042}})
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        first = {**identity, "choices": [{"index": 0, "delta": {"content": self.server.model}, "finish_reason": None}]}
        self.wfile.write(b"data: " + json.dumps(first).encode() + b"\n\n")
        if self.server.interrupt:
            return
        last = {**identity, "choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]}
        self.wfile.write(b"data: " + json.dumps(last).encode() + b"\n\ndata: [DONE]\n\n")


def verify(gateway, directory, settings, session, account, project):
    catalog_path = directory / "zero-catalog.json"
    bindings_path = directory / "zero-bindings.json"
    scoped_connections = {}
    with ExitStack() as services:
        offers, bindings, suppliers = {}, [], {}
        provider_ids = {"a-zero": "self_hosted", "b-zero": "fixture_spare"}
        for label, model in MODELS.items():
            supplier = services.enter_context(serve(ThreadingHTTPServer((HOST, 0), Upstream)))
            supplier.model, supplier.sends, supplier.throttle, supplier.interrupt = model, 0, False, False
            suppliers[label] = supplier
            provider = provider_ids.get(label, "test_other")
            offer = {"id": label, "model": model, "provider": provider, "upstream_model": model,
                     "adapter": "openai_compatible_chat", "local_binding": label,
                     "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": int(label == "paid"),
                                 "usd_nanos_per_1000_output_tokens": 0}}
            if label in provider_ids:
                offer["zero_rated"] = True
                scoped_connections[f"{provider}/openai_compatible_chat/{label}"] = {"account": account, "projects": [project]}
            if label == "b-zero":
                offer["capabilities"] = [{"kind": "chat", "features": ["text_output", "tool_calls"], "output": {"formats": ["json"]}}]
            offers[label] = offer
            bindings.append({"name": label, "endpoint": f"http://{HOST}:{supplier.server_port}{CHAT}", "reports_billed_usd": True})
        offers["mock-zero"] = {"id": "mock-zero", "model": "fixture-mock-zero", "provider": "fixture_mock", "adapter": "mock",
                               "mock_latency_ms": 100, "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": 0,
                                                                    "usd_nanos_per_1000_output_tokens": 0}}

        def publish():
            catalog_path.write_text(json.dumps({"version": 1, "offers": list(offers.values()), "connection_access": scoped_connections}))
            bindings_path.write_text(json.dumps({"version": 1, "bindings": bindings}))

        prepared = {**settings, "TOKENCRAFT_CORE_CATALOG": str(catalog_path), "TOKENCRAFT_LOCAL_CHAT_BINDINGS": str(bindings_path),
                    "TOKENCRAFT_LOCAL_CHAT_KEY_ZERO_FIXTURE": "z" * 40}

        def preflight(fragment=None):
            result = subprocess.run([gateway, "catalog", "check-bindings", "--catalog", catalog_path],
                                    env={**os.environ, **prepared}, cwd=directory, capture_output=True, text=True, timeout=10)
            if fragment:
                assert result.returncode and fragment in result.stderr, result.stderr
            else:
                assert result.returncode == 0, result.stderr

        offers["paid"]["zero_rated"] = True
        publish()
        preflight("zero input and output rates")
        del offers["paid"]["zero_rated"]
        offers["mock-zero"]["zero_rated"] = True
        publish()
        preflight("zero input and output rates")
        del offers["mock-zero"]["zero_rated"]
        regular = bindings[0].copy()
        bindings[0].update(tenant_keys=True, reports_billed_usd=False, revision="fixture-tenant",
                           key_env="TOKENCRAFT_LOCAL_CHAT_KEY_ZERO_FIXTURE")
        publish()
        preflight("requires a direct operator-managed chat binding")
        bindings[0] = regular
        publish()
        preflight()

        def start(name, port, role):
            env = dict(prepared, API_GATEWAY_PORT=str(port), APP_BASE_URL=f"http://localhost:{port}", TOKENCRAFT_PROCESS_ROLE=role)
            return service(name, [gateway], directory, env, lambda: ready(port))

        def key(port, project_id, name):
            issued, _ = call(port, f"/v1/projects/{project_id}/service-principals?account_id={account}", 201,
                             method="POST", headers=session,
                             body={"name": name, "scopes": ["requests:submit", "requests:read", "usage:read"]})
            return issued["principal_id"], {"Authorization": "Bearer " + issued["token"]}

        chat = {"model": ROUTER, "messages": MESSAGES, "max_completion_tokens": 16}

        def send(port, idem, body=chat, status=200, *, path=CHAT, credential=None):
            return call(port, path, status, method="POST", body=body, timeout=15,
                        headers={**(credential or auth), "Idempotency-Key": idem})

        def scoped_quote(port, **fields):
            return call(port, "/v1/quotes/scoped", 200, method="POST", headers=auth, body={
                "model": ROUTER, "workload": TEXT, **fields,
            })[0]

        first = loopback_port()
        with start("zero-chat-original", first, "combined"):
            _, auth = key(first, project, "Zero-rated fixture")
            sibling, _ = call(first, f"/v1/projects?account_id={account}", 201, method="POST", headers=session,
                              body={"name": "Zero-rate sibling"})
            _, sibling_auth = key(first, sibling["id"], "Other project")
            compatible, _ = call(first, "/v1/models?q=zero-rated", 200, headers=auth)
            assert [item["id"] for item in compatible["data"]] == [ROUTER]
            incompatible, _ = call(first, "/v1/models?q=zero-rated", 200, headers=sibling_auth)
            assert not incompatible["data"]
            call(first, f"/v1/catalog/models/{ROUTER}/offers", 404, headers=sibling_auth)
            send(first, "zero-other-project", status=404, credential=sibling_auth)
            available, _ = call(first, f"/v1/catalog/models/{ROUTER}/offers", 200, headers=auth)
            assert {offer["id"]: offer["model"] for offer in available["offers"] if offer["zero_rated"]} == {
                label: MODELS[label] for label in ("a-zero", "b-zero")}

            quote = scoped_quote(first, max_total_usd_nanos=1000)
            assert quote["selected_offer_id"] == "a-zero" and quote["input"]["max_total_usd_nanos"] == 0
            assert {item["offer_id"] for item in quote["candidates"]} == {"a-zero", "b-zero"}
            assert all(item["estimated_usd_nanos"] == 0 for item in quote["candidates"])
            original, original_headers = send(first, "zero-original")
            assert original["model"] == MODELS["a-zero"]
            native, _ = call(first, original_headers["Location"], 200, headers=auth)
            assert native["active_model"] == MODELS["a-zero"] and native["quote"]["input"]["model"] == ROUTER
            generation, _ = call(first, f"/v1/generations/{native['id']}", 200, headers=auth)
            assert generation["route"]["model"] == MODELS["a-zero"] and generation["route"]["requested_model"] == ROUTER
            assert generation["costs"]["estimated_usd_nanos"] == "0" and generation["costs"]["provider_reported_usd_nanos"] == "4200"
            report, _ = call(first, "/v1/requests/router-activity?router=zero-rated", 200, headers=auth)
            route, = report["buckets"]
            assert route["requests"] == route["provider_cost_requests"] == route["succeeded"] == 1
            assert route["estimated_usd_nanos"] == "0" and route["provider_reported_usd_nanos"] == "4200"

            tool_result, _ = send(first, "zero-capability", {**chat, "tools": [TOOL]})
            assert tool_result["model"] == MODELS["b-zero"]
            responses = {"model": ROUTER, "input": PROMPT, "max_output_tokens": 16}
            response, _ = send(first, "zero-responses", responses, path=RESPONSES)
            assert response["model"] == MODELS["a-zero"]
            principal, restricted = key(first, project, "Pinned concrete models")
            policy_path = f"/v1/projects/{project}/service-principals/{principal}/guardrail?account_id={account}"
            policy, _ = call(first, policy_path, 200, headers=session)
            call(first, policy_path, 200, method="PUT", headers=session, body={
                "expected_revision": policy["revision"], "guardrail": {"allowed_models": [MODELS["b-zero"]]},
            })
            limited, _ = send(first, "zero-guardrail", credential=restricted)
            assert limited["model"] == MODELS["b-zero"]

            a, b = suppliers["a-zero"], suppliers["b-zero"]
            a.throttle = True
            before_b = b.sends
            disabled, _ = send(first, "zero-fallback-disabled", {**chat, "provider": {"allow_fallbacks": False}}, 502)
            assert disabled["error"]["code"] == "provider_failed" and b.sends == before_b
            stream, switched = send(first, "zero-fallback-stream", {**responses, "stream": True}, path=RESPONSES)
            assert b'"model":"fixture-zero-b"' in stream and b"event: response.completed" in stream
            fallback_view, _ = call(first, switched["Location"], 200, headers=auth)
            assert fallback_view["active_model"] == MODELS["b-zero"] and fallback_view["provider"] == "fixture_spare"
            assert fallback_view["quote"]["input"]["fallback_offer_ids"] == ["b-zero"]
            a.throttle, a.interrupt = False, True
            before_b = b.sends
            interrupted, _ = send(first, "zero-after-acceptance", {**chat, "stream": True})
            assert b'"content":"fixture-zero-a"' in interrupted and b.sends == before_b
            a.interrupt = False

        queued_port = loopback_port()
        with start("zero-chat-queue", queued_port, "api"):
            quote = scoped_quote(queued_port)
            native, _ = call(queued_port, "/v1/requests", 202, method="POST",
                             headers={**auth, "Idempotency-Key": "zero-queued-primary"},
                             body={"quote_id": quote["id"], "input": quote["input"], "messages": MESSAGES})
            # Streaming admission returns receipt headers while the API-only replica holds queued work.
            connection = HTTPConnection(HOST, queued_port, timeout=10)
            try:
                connection.request("POST", CHAT, json.dumps({**chat, "stream": True,
                    "provider": {"order": ["fixture_spare", "self_hosted"]}}),
                    {**auth, "Idempotency-Key": "zero-queued-alternate", "Content-Type": "application/json"})
                response = connection.getresponse()
                assert response.status == 200
                queued_fallback = {"status_url": response.getheader("Location")}
            finally:
                connection.close()
            queued_view, _ = call(queued_port, queued_fallback["status_url"], 200, headers=auth)
            assert queued_view["quote"]["selected_offer_id"] == "b-zero"
            assert queued_view["quote"]["input"]["fallback_offer_ids"] == ["a-zero"]

        del offers["a-zero"]["zero_rated"]
        offers["a-zero"]["pricing"]["usd_nanos_per_1000_input_tokens"] = 1
        publish()
        before_a, before_b = a.sends, b.sends
        b.throttle = True
        updated_port = loopback_port()
        with start("zero-chat-reconfigured", updated_port, "combined"):
            failure = wait_for_status(updated_port, native, auth, "failed", 12)
            assert failure["upstream"]["error_code"] == "provider_zero_rating_unavailable"
            wait_for_status(updated_port, queued_fallback, auth, "failed", 12)
            assert (a.sends, b.sends) == (before_a, before_b + 1)
            replayed, replay_headers = send(updated_port, "zero-original")
            assert replayed == original and replay_headers["Location"] == original_headers["Location"]
            assert (a.sends, b.sends) == (before_a, before_b + 1)
            current = scoped_quote(updated_port)
            assert [candidate["offer_id"] for candidate in current["candidates"]] == ["b-zero"]

    print("PASS zero-rated routing preserves exact prices, separate cost evidence, scope, and safe replay and fallback")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-zero-rated-chat-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
