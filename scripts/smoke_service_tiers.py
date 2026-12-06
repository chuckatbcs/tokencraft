"""Exercise operator-declared chat service tiers with disposable gateway workers."""

import argparse
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_chat_session_affinity import SessionProvider
from smoke_connector_recovery import wait_for_status
from smoke_stream_failover import CHAT, RESPONSES
from smoke_workflow_contract import HOST, call, loopback_port, ready, rehearse, service


MODEL = "fixture-service-tier"
PROMPT = "Synthetic service tier fixture."


def verify(gateway, directory, settings, session, account, project):
    declarations = {
        "standard": ("default", "self_hosted", 1_000),
        "flexible": ("flex", "self_hosted", 100),
        "priority-main": ("priority", "self_hosted", 5_000),
        "priority-spare": ("priority", "openrouter", 9_000),
        "ultrafast": ("ultrafast", "openrouter", 15_000),
    }
    catalog_path = directory / "service-tier-catalog.json"
    bindings_path = directory / "service-tier-bindings.json"
    query = f"?account_id={account}"

    with ExitStack() as services:
        offers, bindings, upstreams = [], [], {}
        for label, (tier, provider, rate) in declarations.items():
            upstream = services.enter_context(serve(ThreadingHTTPServer((HOST, 0), SessionProvider)))
            upstream.label, upstream.upstream, upstream.requests, upstream.throttled = label, MODEL, 0, False
            upstreams[label] = upstream
            offer = {"id": label, "model": MODEL, "provider": provider, "adapter": "openai_compatible_chat",
                     "local_binding": label, "upstream_model": upstream.upstream,
                     "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": rate,
                                 "usd_nanos_per_1000_output_tokens": rate}}
            if tier != "default":
                offer["service_tier"] = tier
            offers.append(offer)
            bindings.append({"name": label, "endpoint": f"http://{HOST}:{upstream.server_port}{CHAT}"})
        catalog_path.write_text(json.dumps({"version": 1, "offers": offers}))
        bindings_path.write_text(json.dumps({"version": 1, "bindings": bindings}))

        def gateway_service(name, port, role):
            env = dict(settings, API_GATEWAY_PORT=str(port), APP_BASE_URL=f"http://localhost:{port}",
                       TOKENCRAFT_PROCESS_ROLE=role, TOKENCRAFT_CORE_CATALOG=str(catalog_path),
                       TOKENCRAFT_LOCAL_CHAT_BINDINGS=str(bindings_path))
            return service(name, [gateway], directory, env, lambda: ready(port))

        port = loopback_port()
        with gateway_service("service-tier-compatible", port, "combined"):
            issued, _ = call(port, f"/v1/projects/{project}/service-principals{query}", 201, method="POST",
                            headers=session, body={"name": "Service tier fixture", "scopes": ["requests:submit", "requests:read"]})
            auth = {"Authorization": "Bearer " + issued["token"]}

            exposed, _ = call(port, f"/v1/catalog/models/{MODEL}/offers", 200, headers=auth)
            assert {offer["id"]: (offer["service_tier"], offer["pricing"]["usd_nanos_per_1000_output_tokens"])
                    for offer in exposed["offers"]} == {label: (tier, rate) for label, (tier, _, rate) in declarations.items()}

            def request(fields=None, *, path=CHAT, expected=200, headers=None):
                body = {"model": MODEL, **(fields or {})}
                if path == CHAT:
                    body.update(messages=[{"role": "user", "content": PROMPT}], max_completion_tokens=16)
                else:
                    body.update(input=PROMPT, max_output_tokens=16)
                return call(port, path, expected, method="POST", body=body, headers={**auth, **(headers or {})}, timeout=12)

            def result(label, tier, fields=None, *, path=CHAT, headers=None):
                payload, response = request(fields, path=path, headers=headers)
                text = payload["choices"][0]["message"]["content"] if path == CHAT else payload["output"][0]["content"][0]["text"]
                assert (text, payload["service_tier"]) == (label, tier)
                assert response["TokenCraft-Service-Tier"] == tier
                return response

            result("standard", "default")
            result("flexible", "flex", {"service_tier": "flex"})
            result("ultrafast", "ultrafast", {"service_tier": "ultrafast"}, path=RESPONSES)
            key = {"Idempotency-Key": token_hex(16)}
            priority = result("priority-main", "priority", {"service_tier": "fast"}, headers=key)
            replay = result("priority-main", "priority", {"service_tier": "priority"}, headers=key)
            assert priority["TokenCraft-Request-Id"] == replay["TokenCraft-Request-Id"]
            request({"service_tier": "flex"}, headers=key, expected=409)
            request({"service_tier": "priority"}, headers={"X-TokenCraft-Max-Cost-Nanos": "0"}, expected=400)

            cache_headers = {"X-TokenCraft-Cache": "true"}
            result("standard", "default", headers=cache_headers)
            before = upstreams["priority-main"].requests
            cached = result("priority-main", "priority", {"service_tier": "priority"}, headers=cache_headers)
            assert upstreams["priority-main"].requests == before + 1
            reused = result("priority-main", "priority", {"service_tier": "fast"}, headers=cache_headers)
            assert reused["TokenCraft-Request-Id"] == cached["TokenCraft-Request-Id"]
            assert upstreams["priority-main"].requests == before + 1

            affinity = {"session_id": "tier-isolated-fixture"}
            result("standard", "default", affinity)
            first = result("priority-main", "priority", dict(affinity, service_tier="priority"))
            warmed = result("priority-main", "priority", dict(affinity, service_tier="priority"))
            for response, expected in [(first, "no_recent_success"), (warmed, "applied")]:
                generation, _ = call(port, f"/v1/generations/{response['TokenCraft-Request-Id']}", 200, headers=auth)
                assert generation["route"]["session_affinity"] == expected
                assert generation["route"]["service_tier"] == "priority"

            before = {label: server.requests for label, server in upstreams.items()}
            upstreams["priority-main"].throttled = True
            switched = result("priority-spare", "priority", {"service_tier": "priority", "provider": {"allow_fallbacks": True}})
            upstreams["priority-main"].throttled = False
            assert {label: server.requests - before[label] for label, server in upstreams.items()} == {
                label: int(label in ("priority-main", "priority-spare")) for label in upstreams
            }
            stored, _ = call(port, switched["Location"], 200, headers=auth)
            assert stored["quote"]["input"]["service_tier"] == "priority"
            assert stored["quote"]["input"]["fallback_offer_ids"] == ["priority-spare"]
            generation, _ = call(port, f"/v1/generations/{stored['id']}", 200, headers=auth)
            assert generation["route"]["service_tier"] == "priority" and generation["route"]["offer_id"] == "priority-spare"

            stream_key = {"Idempotency-Key": token_hex(16)}
            before_stream = upstreams["flexible"].requests
            stream, first = request({"service_tier": "flex", "stream": True}, headers=stream_key)
            repeated, replay = request({"service_tier": "flex", "stream": True}, headers=stream_key)
            assert b'"content":"flexible"' in stream and b"data: [DONE]" in stream and repeated == stream
            assert first["TokenCraft-Service-Tier"] == replay["TokenCraft-Service-Tier"] == "flex"
            assert "tokencraft-service-tier" in first["Access-Control-Expose-Headers"].lower()
            assert first["TokenCraft-Request-Id"] == replay["TokenCraft-Request-Id"] and upstreams["flexible"].requests == before_stream + 1
            stream, headers = request({"service_tier": "ultrafast", "stream": True}, path=RESPONSES)
            assert b"event: response.completed" in stream and headers["TokenCraft-Service-Tier"] == "ultrafast"

        def native_quote(port, tier, *, pin=None, fallback=None, expected=200):
            body = {"model": MODEL, "service_tier": tier,
                    "workload": {"kind": "text", "max_input_tokens": 128, "max_output_tokens": 16}}
            if fallback:
                body["fallback_offer_ids"] = [fallback]
            path = "/v1/quotes/scoped" + (f"?pinned_offer_id={pin}" if pin else "")
            return call(port, path, expected, method="POST", headers=auth, body=body)[0]

        cold_port = loopback_port()
        with gateway_service("service-tier-queue", cold_port, "api"):
            native_quote(cold_port, "priority", pin="priority-main", fallback="flexible", expected=400)

            def queue(pin, fallback=None):
                quote = native_quote(cold_port, "fast", pin=pin, fallback=fallback)
                assert quote["selected_offer_id"] == pin and quote["input"]["service_tier"] == "priority"
                receipt, _ = call(cold_port, "/v1/requests", 202, method="POST",
                                  body={"quote_id": quote["id"], "input": quote["input"], "pinned_offer_id": pin,
                                        "messages": [{"role": "user", "content": PROMPT}]},
                                  headers={**auth, "Idempotency-Key": token_hex(16)})
                return receipt

            receipt = queue("priority-spare")
            pending_fallback = queue("priority-main", "priority-spare")
        for offer in offers:
            if offer["id"] == "priority-spare":
                offer["service_tier"] = "flex"
        catalog_path.write_text(json.dumps({"version": 1, "offers": offers}))
        before = upstreams["priority-spare"].requests
        upstreams["priority-main"].throttled = True
        updated_port = loopback_port()
        with gateway_service("service-tier-reconfigured", updated_port, "combined"):
            wait_for_status(updated_port, receipt, auth, "failed", 12)
            request_view, _ = call(updated_port, receipt["status_url"], 200, headers=auth)
            assert request_view["upstream"]["error_code"] == "provider_service_tier_unavailable"
            wait_for_status(updated_port, pending_fallback, auth, "failed", 12)
            assert upstreams["priority-spare"].requests == before

    print("PASS operator service tiers, distinct prices, native and compatible routing, cache and session isolation, strict fallback and dispatch fencing")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-service-tiers-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
