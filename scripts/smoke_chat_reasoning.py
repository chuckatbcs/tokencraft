"""Verify declared reasoning routing and usage against disposable chat providers."""

import argparse
from contextlib import ExitStack
import csv
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_chat_session_affinity import SessionProvider
from smoke_connector_recovery import wait_for_status
from smoke_multimodal_chat import post_stream
from smoke_stream_failover import CHAT, RESPONSES
from smoke_workflow_contract import HOST, call, command, loopback_port, ready, rehearse, service


MODEL = "reasoning-fixture"
HIDDEN = "provider-private-reasoning-marker"


class ReasoningProvider(SessionProvider):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and body["model"] == MODEL and "reasoning" not in body
        self.server.requests.append(body)
        effort = body.get("reasoning_effort")
        extra = body.get("extra_body")
        budget = None if extra is None else extra["google"]["thinking_config"]["thinking_budget"]
        assert effort is None or effort in self.server.efforts
        if budget is not None:
            assert effort is None and self.server.budget is not None
            assert self.server.budget[0] <= budget <= self.server.budget[1]
            assert extra == {"google": {"thinking_config": {"thinking_budget": budget, "include_thoughts": False}}}
        if effort is None:
            assert body["max_tokens"] == 32 and "max_completion_tokens" not in body
        else:
            assert body["max_completion_tokens"] == 32 and "max_tokens" not in body
        if self.server.throttled:
            return self.json_reply(429, {"error": {"message": "Synthetic capacity limit."}})
        prompt = body["messages"][-1]["content"]
        usage = {"prompt_tokens": 11, "completion_tokens": 5, "cost": 0.000000123}
        if effort is not None:
            count = 6 if prompt == "malformed" else 0 if effort == "none" else 3
            usage["completion_tokens_details"] = {"reasoning_tokens": count}
        if budget is not None:
            usage["completion_tokens_details"] = {"reasoning_tokens": 2}
        identity = {"id": "chat-reasoning-fixture", "model": MODEL}
        if not body["stream"]:
            choice = {"finish_reason": "stop", "message": {
                "content": self.server.label, "reasoning": HIDDEN, "reasoning_content": HIDDEN,
            }}
            return self.json_reply(200, {**identity, "choices": [choice], "usage": usage})
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        frames = [
            {"choices": [{"index": 0, "delta": {"reasoning": HIDDEN, "reasoning_content": HIDDEN}}]},
            {"choices": [{"index": 0, "delta": {"content": self.server.label}}]},
            {"choices": [{"index": 0, "delta": {}, "finish_reason": "stop"}]},
            {"choices": [], "usage": usage},
        ]
        for frame in frames:
            self.wfile.write(b"data: " + json.dumps({**identity, **frame}).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")


def verify(gateway, directory, settings, session, account, project):
    with ExitStack() as stack:
        offers, bindings, providers = [], [], {}
        budgets = {"primary": (4, 20), "secondary": (4, 24)}
        for name, provider, rate, efforts in [
            ("ordinary", "self_hosted", 1000, []),
            ("primary", "self_hosted", 2000, ["none", "low", "high"]),
            ("secondary", "openrouter", 4000, ["high"]),
        ]:
            upstream = stack.enter_context(serve(ThreadingHTTPServer((HOST, 0), ReasoningProvider)))
            upstream.label, upstream.efforts, upstream.requests, upstream.throttled = name, efforts, [], False
            upstream.budget = budgets.get(name)
            providers[name] = upstream
            offer = {"id": name, "provider": provider, "model": MODEL, "adapter": "openai_compatible_chat",
                     "local_binding": name, "upstream_model": MODEL,
                     "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": rate,
                                 "usd_nanos_per_1000_output_tokens": rate}}
            if efforts:
                offer["reasoning"] = {"supported_efforts": efforts}
            if upstream.budget:
                low, high = upstream.budget
                offer["reasoning"]["budget"] = {"dialect": "gemini_openai", "min_tokens": low, "max_tokens": high}
            offers.append(offer)
            bindings.append({"name": name, "endpoint": f"http://{HOST}:{upstream.server_port}{CHAT}",
                             "reports_billed_usd": True})
        catalog_path, bindings_path = directory / "reasoning-catalog.json", directory / "reasoning-bindings.json"
        catalog_path.write_text(json.dumps({"version": 1, "offers": offers}))
        bindings_path.write_text(json.dumps({"version": 1, "bindings": bindings}))
        env = dict(settings, TOKENCRAFT_CORE_CATALOG=str(catalog_path), TOKENCRAFT_LOCAL_CHAT_BINDINGS=str(bindings_path))
        preflight = json.loads(command(gateway, "catalog", "check-bindings", "--catalog", catalog_path,
                                       cwd=directory, env=env))
        assert {offer["offer_id"] for offer in preflight["offers"]} == set(providers)

        def gateway_service(port, role):
            role_env = dict(env, API_GATEWAY_PORT=str(port), TOKENCRAFT_PROCESS_ROLE=role)
            return service(f"reasoning-{role}", [gateway], directory, role_env, lambda: ready(port))

        def receipt(port, request_id, effort, count, budget=None):
            native, _ = call(port, f"/v1/requests/{request_id}", 200, headers=auth)
            generation, _ = call(port, f"/v1/generations/{request_id}", 200, headers=auth)
            assert native["quote"]["input"].get("reasoning_effort") == effort
            assert native["quote"]["input"].get("reasoning_max_tokens") == budget
            assert native["upstream"].get("reasoning_tokens") == count
            assert generation["route"].get("requested_reasoning_effort") == effort
            assert generation["route"].get("requested_reasoning_max_tokens") == budget
            assert generation["tokens"] == ({"input": 11, "output": 5, "reasoning": count}
                                            if count is not None else {"input": 11, "output": 5})
            assert HIDDEN not in json.dumps([native, generation])
            return native

        port = loopback_port()
        with gateway_service(port, "combined"):
            issued, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}",
                             201, headers=session, method="POST", body={
                                 "name": "Reasoning fixture", "client_ref": "reasoning-fixture",
                                 "scopes": ["requests:read", "requests:submit", "usage:read"],
                             })
            auth = {"Authorization": f"Bearer {issued['token']}"}
            visible, _ = call(port, f"/v1/catalog/models/{MODEL}/offers", 200, headers=auth)
            assert {offer["id"]: set(offer.get("reasoning", {}).get("supported_efforts", []))
                    for offer in visible["offers"]} == {name: set(upstream.efforts) for name, upstream in providers.items()}

            def chat_body(prompt):
                return {"model": MODEL, "messages": [{"role": "user", "content": prompt}], "max_tokens": 32}

            def send(prompt, fields=None, *, path=CHAT, key=None, headers=None, expected=200):
                body = chat_body(prompt) if path == CHAT else {"model": MODEL, "input": prompt, "max_output_tokens": 32}
                return call(port, path, expected, method="POST",
                            headers={**auth, **({"Idempotency-Key": key} if key else {}), **(headers or {})},
                            body={**body, **(fields or {})}, timeout=12)

            high = {"reasoning": {"effort": "high"}}
            shorthand = {"reasoning_effort": "high"}
            initial, headers = send("default")
            assert initial["choices"][0]["message"]["content"] == "ordinary"
            assert "completion_tokens_details" not in initial["usage"]
            assert "reasoning_effort" not in providers["ordinary"].requests[0]
            receipt(port, headers["TokenCraft-Request-Id"], None, None)

            result, headers = send("positive", high, key="reasoning-admit")
            request_id = headers["TokenCraft-Request-Id"]
            assert HIDDEN not in json.dumps(result)
            assert result["choices"][0]["message"]["content"] == "primary"
            assert result["usage"] == {"prompt_tokens": 11, "completion_tokens": 5, "total_tokens": 16,
                                       "completion_tokens_details": {"reasoning_tokens": 3}}
            assert providers["primary"].requests[-1]["reasoning_effort"] == "high"
            receipt(port, request_id, "high", 3)
            replay, headers = send("positive", shorthand, key="reasoning-admit")
            assert replay == result and headers["TokenCraft-Request-Id"] == request_id
            send("positive", {"reasoning_effort": "low"}, key="reasoning-admit", expected=409)
            send("positive", {**high, **shorthand}, expected=400)
            send("positive", {"reasoning_effort": "xhigh"}, expected=400)
            send("positive", {"reasoning": {"effort": "high", "max_tokens": 4}}, expected=400)
            assert [len(upstream.requests) for upstream in providers.values()] == [1, 1, 0]

            result, headers = send("zero", {"reasoning_effort": "none"}, path=RESPONSES)
            assert result["usage"]["output_tokens_details"] == {"reasoning_tokens": 0}
            receipt(port, headers["TokenCraft-Request-Id"], "none", 0)
            result, headers = send("malformed", high, path=RESPONSES)
            assert result["usage"]["output_tokens_details"] == {}
            receipt(port, headers["TokenCraft-Request-Id"], "high", None)

            stream = {**chat_body("stream"), **high, "stream": True, "stream_options": {"include_usage": True}}
            request_id, frames = post_stream(port, auth, "reasoning-chat-stream", stream)
            assert HIDDEN not in json.dumps(frames) and frames[-1] == "[DONE]"
            assert frames[-2]["usage"]["completion_tokens_details"] == {"reasoning_tokens": 3}
            receipt(port, request_id, "high", 3)
            stream = {"model": MODEL, "input": "stream", **shorthand, "stream": True, "max_output_tokens": 32}
            request_id, frames = post_stream(port, auth, "reasoning-responses-stream", stream, RESPONSES)
            assert HIDDEN not in json.dumps(frames) and frames[-1]["type"] == "response.completed"
            assert frames[-1]["response"]["usage"]["output_tokens_details"] == {"reasoning_tokens": 3}
            receipt(port, request_id, "high", 3)

            cached = {"X-TokenCraft-Cache": "true"}
            miss, miss_headers = send("cached", high, headers=cached)
            hit, hit_headers = send("cached", shorthand, headers=cached)
            assert miss_headers["TokenCraft-Cache-Status"] == "MISS" and hit_headers["TokenCraft-Cache-Status"] == "HIT"
            assert miss_headers["TokenCraft-Request-Id"] == hit_headers["TokenCraft-Request-Id"]
            assert miss["usage"]["completion_tokens_details"] == {"reasoning_tokens": 3}
            assert "completion_tokens_details" not in hit["usage"]
            _, low_headers = send("cached", {"reasoning_effort": "low"}, headers=cached)
            assert low_headers["TokenCraft-Cache-Status"] == "MISS"

            providers["primary"].throttled = True
            result, headers = send("fallback", {**high, "provider": {"allow_fallbacks": True}})
            providers["primary"].throttled = False
            assert result["choices"][0]["message"]["content"] == "secondary"
            assert len(providers["ordinary"].requests) == len(providers["secondary"].requests) == 1
            assert providers["secondary"].requests[0]["reasoning_effort"] == "high"
            stored = receipt(port, headers["TokenCraft-Request-Id"], "high", 3)
            assert stored["quote"]["input"]["fallback_offer_ids"] == ["secondary"]
            totals, _ = call(port, "/v1/usage", 200, headers=auth)
            assert totals["totals"]["provider_reasoning_tokens"] == 18
            assert totals["totals"]["provider_output_tokens"] == 45
            exported, _ = call(port, "/v1/usage.csv", 200, headers=auth)
            rows = csv.DictReader(exported.decode().splitlines())
            assert next(rows)["provider_reasoning_tokens"] == "18"

            compatible, _ = call(port, "/v1/models?supported_parameters=reasoning_max_tokens", 200, headers=auth)
            assert [item["id"] for item in compatible["data"]] == [MODEL]
            budgets_declared = {row["id"]: (row["reasoning"]["budget"]["min_tokens"], row["reasoning"]["budget"]["max_tokens"])
                                for row in visible["offers"] if row.get("reasoning", {}).get("budget")}
            assert budgets_declared == budgets
            bounded = {"reasoning": {"max_tokens": 12}}
            result, accepted = send("Bounded reasoning", bounded, key="reasoning-budget-admit")
            bounded_id = accepted["TokenCraft-Request-Id"]
            assert result["choices"][0]["message"]["content"] == "primary"
            assert result["usage"]["completion_tokens_details"]["reasoning_tokens"] == 2
            assert HIDDEN not in json.dumps(result)
            receipt(port, bounded_id, None, 2, 12)
            replay, headers = send("Bounded reasoning", bounded, key="reasoning-budget-admit")
            assert replay == result and headers["TokenCraft-Request-Id"] == bounded_id
            send("Bounded reasoning", {"reasoning": {"max_tokens": 13}}, key="reasoning-budget-admit", expected=409)
            for invalid in (0, 2, 1.5, 32, 33, 64_000):
                send("Invalid reasoning budget", {"reasoning": {"max_tokens": invalid}}, expected=400)
            send("Mixed reasoning controls", {**bounded, **shorthand}, expected=400)
            send("Undeclared reasoning budget", {**bounded, "provider": {"only": ["self_hosted"], "order": ["self_hosted"]},
                 "reasoning": {"max_tokens": 22}}, expected=400)
            secondary, _ = send("Range selected", {"reasoning": {"max_tokens": 22}})
            assert secondary["choices"][0]["message"]["content"] == "secondary"
            _, cache_reply = send("No reuse", bounded, headers={"X-TokenCraft-Cache": "true"})
            assert cache_reply["TokenCraft-Cache-Status"] == "BYPASS"

            providers["primary"].throttled = True
            fallback, headers = send("Budget preserved on fallback", {**bounded, "provider": {"allow_fallbacks": True}})
            providers["primary"].throttled = False
            assert fallback["choices"][0]["message"]["content"] == "secondary"
            receipt(port, headers["TokenCraft-Request-Id"], None, 2, 12)

            first, _ = send("First reasoning turn", {**bounded, "store": True}, path=RESPONSES)
            stream = {"model": MODEL, "input": "Continued reasoning", **bounded, "store": True,
                      "previous_response_id": first["id"], "stream": True, "max_output_tokens": 32}
            request_id, frames = post_stream(port, auth, "reasoning-budget-stream", stream, RESPONSES)
            assert HIDDEN not in json.dumps(frames) and frames[-1]["type"] == "response.completed"
            assert frames[-1]["response"]["usage"]["output_tokens_details"] == {"reasoning_tokens": 2}
            assert frames[-1]["response"]["previous_response_id"] == first["id"]
            receipt(port, request_id, None, 2, 12)
            background, _ = send("Background reasoning continuation", {
                **bounded, "previous_response_id": frames[-1]["response"]["id"], "background": True,
            }, path=RESPONSES, key="reasoning-budget-background", expected=202)
            wait_for_status(port, background, auth, "succeeded", 12)
            receipt(port, background["request_id"], None, 2, 12)
            assert all("extra_body" not in request for request in providers["ordinary"].requests)
            previous_secondary_requests = len(providers["secondary"].requests)

        api_port = loopback_port()
        with gateway_service(api_port, "api"):
            quote, _ = call(api_port, "/v1/quotes/scoped?pinned_offer_id=secondary", 200,
                            method="POST", headers=auth, body={
                                "model": MODEL, **shorthand,
                                "workload": {"kind": "text", "max_input_tokens": 128, "max_output_tokens": 32},
                            })
            pending, _ = call(api_port, "/v1/requests", 202, method="POST", headers={
                **auth, "Idempotency-Key": "reasoning-worker-cutover",
            }, body={
                "quote_id": quote["id"], "input": quote["input"], "pinned_offer_id": "secondary",
                "messages": [{"role": "user", "content": "queued"}],
            })
            budget_quote, _ = call(api_port, "/v1/quotes/scoped?pinned_offer_id=secondary", 200,
                                   method="POST", headers=auth, body={
                                       "model": MODEL, "reasoning_max_tokens": 12,
                                       "workload": {"kind": "text", "max_input_tokens": 128, "max_output_tokens": 32},
                                   })
            pending_budget, _ = call(api_port, "/v1/requests", 202, method="POST", headers={
                **auth, "Idempotency-Key": "reasoning-budget-worker-cutover",
            }, body={
                "quote_id": budget_quote["id"], "input": budget_quote["input"], "pinned_offer_id": "secondary",
                "messages": [{"role": "user", "content": "Queued budget"}],
            })
        offers[-1]["reasoning"] = {"supported_efforts": ["low"]}
        catalog_path.write_text(json.dumps({"version": 1, "offers": offers}))
        fresh_port = loopback_port()
        with gateway_service(fresh_port, "combined"):
            wait_for_status(fresh_port, pending, auth, "failed", 12)
            stored, _ = call(fresh_port, pending["status_url"], 200, headers=auth)
            assert stored["upstream"]["error_code"] == "provider_reasoning_effort_unavailable"
            stored = wait_for_status(fresh_port, pending_budget, auth, "failed", 12)
            assert stored["upstream"]["error_code"] == "provider_reasoning_budget_unavailable"
            assert len(providers["secondary"].requests) == previous_secondary_requests

    print("PASS native reasoning effort and budget, compatible streaming, provider token evidence, replay, cache, and safe fallback")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-reasoning-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
