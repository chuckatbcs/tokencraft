"""Exercise scoped conversation routing across two gateway replicas."""

import argparse
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_multimodal_chat import post_stream
from smoke_provider_throttle import database_fixture
from smoke_stream_failover import CHAT, RESPONSES
from smoke_workflow_contract import ComputeFixture, HOST, call, loopback_port, ready, rehearse, service


MODEL = "fixture-sticky"
SECOND_MODEL = "fixture-sticky-second"
SESSION = "synthetic.route-identifier"
CHEAP, WARM = "self_hosted", "openrouter"
SESSIONS = "/v1/requests/sessions"


class SessionProvider(ComputeFixture):
    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        assert SESSION.encode() not in raw and self.path == CHAT
        body = json.loads(raw)
        assert "session_id" not in body and body["model"] == self.server.upstream
        self.server.requests += 1
        if self.server.throttled:
            return self.json_reply(429, {"error": {"message": "Synthetic capacity limit."}})
        if body["messages"][-1]["content"] == "Synthetic rejection.":
            return self.json_reply(400, {"error": {"message": "Synthetic rejection."}})
        identity = {"id": "provider-session-fixture", "model": self.server.upstream}
        if not body["stream"]:
            return self.json_reply(200, {**identity, "choices": [{
                "message": {"content": self.server.label}, "finish_reason": "stop",
            }], "usage": {"prompt_tokens": 9, "completion_tokens": 3, "total_tokens": 12,
                           "prompt_tokens_details": {"cached_tokens": 4 if self.server.label == WARM else 0},
                           "completion_tokens_details": {"reasoning_tokens": 1},
                           "cost": 0.000000123 if self.server.label == WARM else 0}})
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for choice in (
            {"index": 0, "delta": {"content": self.server.label}, "finish_reason": None},
            {"index": 0, "delta": {}, "finish_reason": "stop"},
        ):
            self.wfile.write(b"data: " + json.dumps({**identity, "choices": [choice]}).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")


def verify(gateway, directory, settings, session, account, project):
    with ExitStack() as stack:
        catalog, bindings, servers = [], [], {}
        for provider, price, retention in [(CHEAP, 0, 0), (WARM, 10_000_000, 60)]:
            server = stack.enter_context(serve(ThreadingHTTPServer((HOST, 0), SessionProvider)))
            server.label, server.upstream, server.requests, server.throttled = provider, f"upstream-{provider}", 0, False
            servers[provider] = server
            catalog.append({
                "id": provider, "model": MODEL, "provider": provider,
                "adapter": "openai_compatible_chat", "local_binding": provider,
                "upstream_model": server.upstream, "data_handling": {"retention_seconds": retention},
                "coding_priority": 1 if provider == CHEAP else 2, "zero_rated": price == 0,
                "capabilities": [{"kind": "chat", "features": ["text_output"], "output": {"formats": ["json"]}}],
                "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": price,
                            "usd_nanos_per_1000_output_tokens": price},
            })
            rate = price // 2
            catalog.append(dict(catalog[-1], id=f"{provider}-second", model=SECOND_MODEL,
                                coding_priority=2 if provider == CHEAP else 1,
                                pricing={"kind": "text", "usd_nanos_per_1000_input_tokens": rate,
                                         "usd_nanos_per_1000_output_tokens": rate}))
            bindings.append({"name": provider, "endpoint": f"http://{HOST}:{server.server_port}{CHAT}", "reports_billed_usd": True})
        catalog_path, bindings_path = directory / "session-catalog.json", directory / "session-bindings.json"
        catalog_path.write_text(json.dumps({"version": 1, "offers": catalog}))
        bindings_path.write_text(json.dumps({"version": 1, "bindings": bindings}))
        env = dict(settings, TOKENCRAFT_CORE_CATALOG=str(catalog_path), TOKENCRAFT_LOCAL_CHAT_BINDINGS=str(bindings_path))
        first, peer = loopback_port(), loopback_port()
        for port, role in [(first, "combined"), (peer, "api")]:
            stack.enter_context(service(f"session-affinity-{role}", [gateway], directory,
                dict(env, API_GATEWAY_PORT=str(port), TOKENCRAFT_PROCESS_ROLE=role), lambda: ready(port)))

        principal_path = f"/v1/projects/{project}/service-principals"
        query = f"?account_id={account}"
        issued, _ = call(first, principal_path + query, 201, method="POST", headers=session, body={
            "name": "Conversation fixture", "scopes": ["requests:read", "requests:submit"],
        })

        def auth(token=issued["token"], client="affinity-a"):
            return {"Authorization": f"Bearer {token}", "X-TokenCraft-Client-Ref": client}

        original = {"model": MODEL, "session_id": SESSION, "max_tokens": 8,
                    "messages": [{"role": "user", "content": "Synthetic conversation."}]}
        warm = {**original, "provider": {"order": [WARM], "allow_fallbacks": False}}

        def send(key, body=original, *, port=first, credential=None, status=200):
            return call(port, CHAT, status, method="POST", body=body, timeout=12,
                        headers={**(credential or auth()), "Idempotency-Key": key})

        def receipt(request_headers, provider, affinity, credential=None):
            request, _ = call(peer, request_headers["Location"], 200, headers=credential or auth())
            assert request["provider"] == provider, request
            assert request["quote"].get("session_affinity") == affinity, request
            assert SESSION not in json.dumps(request)
            return request

        _, seeded = send("affinity-seed-warm", warm)
        receipt(seeded, WARM, "routing_override")
        _, continued = send("affinity-cross-replica", port=peer)
        receipt(continued, WARM, "applied")

        streamed_id, events = post_stream(peer, auth(), "affinity-stream-responses", {
            "model": MODEL, "input": "Synthetic next turn.", "session_id": SESSION, "stream": True,
        }, RESPONSES)
        assert events[-1]["type"] == "response.completed"
        assert events[-1]["response"]["output"][0]["content"][0]["text"] == WARM
        receipt({"Location": f"/v1/requests/{streamed_id}"}, WARM, "applied")

        rotated, _ = call(first, f"{principal_path}/{issued['principal_id']}/keys{query}", 201,
                          method="POST", headers=session, body={})
        rotated_auth = auth(token=rotated["token"])
        _, replay = send("affinity-cross-replica", port=peer, credential=rotated_auth)
        assert replay["TokenCraft-Request-Id"] == continued["TokenCraft-Request-Id"]
        changed = {**original, "session_id": SESSION + "-new"}
        send("affinity-cross-replica", changed, credential=rotated_auth, status=409)
        _, rotated_fresh = send("affinity-rotated-fresh", credential=rotated_auth)
        receipt(rotated_fresh, CHEAP, "no_recent_success", rotated_auth)
        sibling = auth(client="affinity-b")
        _, other_client = send("affinity-client-isolated", credential=sibling)
        receipt(other_client, CHEAP, "no_recent_success", sibling)
        _, without_session = send("affinity-inactive", {key: value for key, value in original.items() if key != "session_id"})
        receipt(without_session, CHEAP, None)

        _, privacy = send("affinity-privacy", {**original, "provider": {"zdr": True}})
        receipt(privacy, CHEAP, "prior_route_unavailable")
        send("affinity-reseed-disallowed", warm)
        _, capped = send("affinity-cost-cap", credential={**auth(), "X-TokenCraft-Max-Cost-Nanos": "0"})
        receipt(capped, CHEAP, "prior_route_unavailable")
        send("affinity-reseed-sort", warm)
        _, explicit = send("affinity-explicit-sort", {**original, "provider": {"sort": "latency"}})
        receipt(explicit, CHEAP, "routing_override")

        failed_body = {**warm, "messages": [{"role": "user", "content": "Synthetic rejection."}]}
        send("affinity-does-not-train-on-error", failed_body, status=502)
        _, still_successful = send("affinity-uses-only-successes")
        receipt(still_successful, CHEAP, "applied")

        send("affinity-reseed-safe-fallback", warm)
        servers[WARM].throttled = True
        _, fallback = send("affinity-safe-fallback", {**original, "provider": {"allow_fallbacks": True}})
        fallback_receipt = receipt(fallback, CHEAP, "applied")
        assert fallback_receipt["quote"]["selected_offer_id"] == WARM
        generation, _ = call(peer, f"/v1/generations/{fallback_receipt['id']}", 200, headers=auth())
        assert generation["route"]["session_affinity"] == "applied"
        assert generation["route"]["initial_offer_id"] == WARM and generation["route"]["offer_id"] == CHEAP
        assert generation["route"]["provider"] == CHEAP and generation["route"]["offer_switches"] == 1
        assert SESSION not in json.dumps(generation)
        _, fallback_trained = send("affinity-updated-from-fallback")
        receipt(fallback_trained, CHEAP, "applied")

        _, _, sql = database_fixture(directory, settings)
        sql("UPDATE gateway_chat_session_routes SET expires_at = statement_timestamp() - interval '1 second'")
        _, expired = send("affinity-expiry")
        receipt(expired, CHEAP, "no_recent_success")
        send("affinity-invalid-id", {**original, "session_id": "spaces invalid"}, status=400)
        send("affinity-rejects-model-chain", {**original, "models": [SECOND_MODEL]}, status=400)
        print("PASS conversation affinity across replicas, SSE, scoped replay, overrides, fallback and expiry", flush=True)

        _, second_model = send("session-second-model", {**original, "model": SECOND_MODEL})
        receipt(second_model, CHEAP, "no_recent_success")
        call(peer, SESSIONS, 401)
        list_path = SESSIONS + "?client_ref=affinity-a&limit=1"
        page, response = call(peer, list_path, 200, headers=auth())
        assert response["Cache-Control"] == "private, no-store"
        assert page["requests"] == 16 and page["total_sessions"] == 2 and len(page["sessions"]) == 1, page
        main = page["sessions"][0]
        session_id = main["id"]
        assert session_id.startswith("ses_") and len(session_id) == 68 and main["requests"] == 15, main
        assert main["statuses"]["succeeded"] == 14 and main["statuses"]["failed"] == 1
        assert SESSION not in json.dumps(page) and "credential" not in json.dumps(page)

        window = "&".join(f"{key}={value.replace('+', '%2B')}" for key, value in page["window"].items())
        tail, _ = call(peer, list_path + f"&{window}&after={page['next_after']}", 200, headers=auth())
        assert tail["sessions"][0]["id"] != session_id and tail["sessions"][0]["requests"] == 1
        assert tail["next_after"] is None and tail["requests"] == 16
        call(peer, list_path + f"&after={page['next_after']}", 400, headers=auth())
        sibling_list, _ = call(peer, SESSIONS + "?client_ref=affinity-b", 200, headers=sibling)
        assert len(sibling_list["sessions"]) == 1 and sibling_list["sessions"][0]["id"] not in {session_id, tail["sessions"][0]["id"]}
        call(peer, f"{SESSIONS}/{session_id}?client_ref=affinity-b", 404, headers=sibling)
        unknown, _ = call(peer, f"{SESSIONS}/ses_{'0' * 64}?client_ref=affinity-b", 404, headers=sibling)
        missing, _ = call(peer, f"{SESSIONS}/{session_id}?client_ref=affinity-b", 404, headers=sibling)
        assert missing == unknown

        detail_path = f"{SESSIONS}/{session_id}?client_ref=affinity-a&{window}"
        small, _ = call(peer, detail_path + "&limit=1", 200, headers=auth())
        detail, _ = call(peer, detail_path, 200, headers=auth())
        assert small["session"] == detail["session"] == main
        assert small["next_after"] == detail["requests"][0]["id"] == second_model["TokenCraft-Request-Id"]
        next_receipt, _ = call(peer, detail_path + f"&limit=1&after={small['next_after']}", 200, headers=auth())
        assert next_receipt["requests"][0]["id"] == expired["TokenCraft-Request-Id"] and next_receipt["tokens"] == small["tokens"]
        assert detail["provider_reported_usd_nanos"] == "615" and detail["provider_reported_requests"] == 13, detail
        assert int(detail["estimated_usd_nanos"]) > int(detail["provider_reported_usd_nanos"])
        assert detail["tokens"] == {"reported_requests": 13, "input": 117, "output": 39, "reasoning": 13,
                                    "cached_input": 20, "cache_write_input": None}, detail["tokens"]
        providers = {item["provider"]: item["requests"] for item in detail["providers"]}
        assert providers == {CHEAP: 8, WARM: 7}, providers
        assert {item["model"] for item in detail["requests"]} == {MODEL, SECOND_MODEL}
        assert streamed_id in {item["id"] for item in detail["requests"]}
        assert SESSION not in json.dumps(detail) and "Synthetic conversation" not in json.dumps(detail)
        assert isinstance(detail["requests"][0]["provider_reported_usd_nanos"], str)
        before = (datetime.now(timezone.utc) - timedelta(days=8)).isoformat().replace("+00:00", "Z")
        call(peer, f"{SESSIONS}?from={before}", 400, headers=auth())
        foreign, _ = call(first, f"/v1/projects{query}", 201, method="POST", headers=session,
                          body={"name": "Conversation isolation fixture"})
        foreign_scope = f"{query}&project_id={foreign['id']}&client_ref=affinity-a"
        call(peer, f"{SESSIONS}/{session_id}{foreign_scope}", 404, headers=session)
        call(peer, f"{SESSIONS}{foreign_scope}", 200, headers=session)

        # Fill one disposable indexed cohort without dispatching synthetic requests.
        sql("""SET statement_timeout = '20s';
               INSERT INTO gateway_requests (id, account_id, project_id, actor_id, idempotency_digest, intent_digest,
                    client_ref, model, offer_id, provider, quote, adapter, estimated_usd_nanos, created_at, chat_session_group_id)
               SELECT 'req_' || lpad(number::text, 26, '0'), r.account_id, r.project_id, r.actor_id,
                      repeat(md5('session-window-fixture/' || number::text), 2), r.intent_digest, r.client_ref,
                      r.model, r.offer_id, r.provider, r.quote, r.adapter, r.estimated_usd_nanos, r.created_at, r.chat_session_group_id
               FROM gateway_requests r CROSS JOIN generate_series(1, 4986) AS number WHERE r.id = :'request'""",
            request=second_model["TokenCraft-Request-Id"])
        too_many, _ = call(peer, list_path + f"&{window}", 400, headers=auth())
        assert "5000 receipts" in too_many["error"]["message"]
        call(peer, detail_path, 400, headers=auth())
        isolated, _ = call(peer, SESSIONS + "?client_ref=affinity-b", 200, headers=sibling)
        assert isolated["requests"] == 1
        print("PASS private scoped session groups, exact receipt/token/cost totals, cross-model and SSE grouping, and stable keyset pages", flush=True)

        servers[WARM].throttled = False
        virtual_auth = auth(client="virtual-affinity")
        virtual_id = SESSION + "-router"
        model_headers = {**virtual_auth, "X-TokenCraft-Max-Cost-Nanos": "3000000"}
        prompt = {"messages": original["messages"], "max_tokens": 8}

        def virtual(router, mode, expected_model, provider, affinity, *, key=None, extra=None, port=peer, headers=model_headers):
            session_id = virtual_id if mode == "same" else f"{virtual_id}-{mode}" if mode else None
            body = {"model": router, **prompt, **(extra or {})}
            if session_id:
                body["session_id"] = session_id
            completion, returned = send(key or f"{router}-{mode}-{provider}-{affinity}", body, port=port, credential=headers)
            assert completion["model"] == expected_model, completion
            scoped = receipt(returned, provider, affinity, headers)
            quote = scoped["quote"]
            selected = next(candidate for candidate in quote["candidates"] if candidate["offer_id"] == quote["selected_offer_id"])
            assert selected["model"] == expected_model and quote["input"]["model"] == router, scoped
            return scoped

        def policy_change(path, field, value):
            current, _ = call(first, path, 200, headers=session)
            changed, _ = call(first, path, 200, method="PUT", headers=session,
                              body={"expected_revision": current["revision"], field: value})
            return changed

        def warm_controls():
            return {"provider": {"order": [WARM], "allow_fallbacks": False}}

        virtual("auto", None, MODEL, CHEAP, None)
        virtual("auto", "same", SECOND_MODEL, WARM, "routing_override", extra=warm_controls())
        sticky = virtual("auto", "same", SECOND_MODEL, WARM, "applied", key="auto-affinity-stable")
        assert sticky["quote"]["selected_offer_id"] == f"{WARM}-second"
        virtual("auto-code", "same", MODEL, CHEAP, "no_recent_success")
        virtual("auto-code", "same", SECOND_MODEL, WARM, "routing_override", extra=warm_controls())
        virtual("auto-code", "same", SECOND_MODEL, WARM, "applied")
        priced_out = virtual("auto-code", "same", SECOND_MODEL, CHEAP, "applied_model",
                             headers={**virtual_auth, "X-TokenCraft-Max-Cost-Nanos": "0"})
        assert priced_out["quote"]["selected_offer_id"] == f"{CHEAP}-second"
        for router in ("auto-code", "auto"):
            virtual(router, "fallback", SECOND_MODEL, WARM, "routing_override", extra=warm_controls())
            servers[WARM].throttled = True
            try:
                switched = virtual(router, "fallback", SECOND_MODEL, CHEAP, "applied",
                                   extra={"provider": {"allow_fallbacks": True}})
            finally:
                servers[WARM].throttled = False
            assert switched["quote"]["selected_offer_id"] == f"{WARM}-second"
            generation, _ = call(peer, f"/v1/generations/{switched['id']}", 200, headers=model_headers)
            assert generation["route"]["offer_id"] == f"{CHEAP}-second" and generation["route"]["offer_switches"] == 1
            virtual(router, "fallback", SECOND_MODEL, CHEAP, "applied", key=f"{router}-trained-on-served-fallback")
        virtual("auto", "same", MODEL, CHEAP, "no_recent_success", key="auto-other-client",
                headers={**model_headers, "X-TokenCraft-Client-Ref": "virtual-neighbor"})

        guard = f"{principal_path}/{issued['principal_id']}/guardrail{query}"
        policy_change(guard, "guardrail", {"allowed_models": [SECOND_MODEL]})
        virtual("auto", None, SECOND_MODEL, CHEAP, None, key="auto-ordinary-model-policy")
        policy_change(guard, "guardrail", {"allowed_models": [MODEL]})
        virtual("auto", "same", MODEL, CHEAP, "prior_route_unavailable", key="auto-virtual-model-policy")
        replay = virtual("auto", "same", SECOND_MODEL, WARM, "applied", key="auto-affinity-stable")
        assert replay["id"] == sticky["id"]
        policy_change(guard, "guardrail", {"allowed_models": [SECOND_MODEL]})
        virtual("zero-rated", "same", SECOND_MODEL, CHEAP, "no_recent_success")
        policy_change(guard, "guardrail", {})
        virtual("zero-rated", "same", SECOND_MODEL, CHEAP, "applied")

        policy = f"/v1/routing-policy{query}&project_id={project}"
        virtual("auto", "forced-sort", SECOND_MODEL, WARM, "routing_override", extra=warm_controls())
        policy_change(policy, "policy", {"chat_provider_routing": {"sort": "price", "enforce": True}})
        virtual("auto", "forced-sort", MODEL, CHEAP, "routing_override", key="auto-forced-project-sort")
        policy_change(policy, "policy", {})

        virtual("auto", "retarget", SECOND_MODEL, WARM, "routing_override", extra=warm_controls())
        catalog_change = [dict(offer, model="fixture-retargeted") if offer["id"] == f"{WARM}-second" else offer for offer in catalog]
        changed_catalog = directory / "session-retarget-catalog.json"
        changed_catalog.write_text(json.dumps({"version": 1, "offers": catalog_change}))
        redirected = loopback_port()
        with service("session-retarget-api", [gateway], directory, dict(env, API_GATEWAY_PORT=str(redirected),
                     TOKENCRAFT_PROCESS_ROLE="api", TOKENCRAFT_CORE_CATALOG=str(changed_catalog)), lambda: ready(redirected)):
            retargeted = virtual("auto", "retarget", SECOND_MODEL, CHEAP, "applied_model", port=redirected)
            assert retargeted["quote"]["selected_offer_id"] == f"{CHEAP}-second"

        virtual("auto-code", "higher-price", SECOND_MODEL, WARM, "routing_override", extra=warm_controls())
        new_price = {"kind": "text", "usd_nanos_per_1000_input_tokens": 1_000_000_000,
                     "usd_nanos_per_1000_output_tokens": 1_000_000_000}
        new_rates = [dict(offer, pricing=new_price) if offer["id"] == f"{WARM}-second" else offer for offer in catalog]
        revised_catalog = directory / "session-higher-price-catalog.json"
        revised_catalog.write_text(json.dumps({"version": 1, "offers": new_rates}))
        repriced = loopback_port()
        with service("session-repriced-api", [gateway], directory, dict(env, API_GATEWAY_PORT=str(repriced),
                     TOKENCRAFT_PROCESS_ROLE="api", TOKENCRAFT_CORE_CATALOG=str(revised_catalog)), lambda: ready(repriced)):
            changed = virtual("auto-code", "higher-price", SECOND_MODEL, CHEAP, "applied_model", port=repriced)
            assert next(option["reason"] for option in changed["quote"]["candidates"]
                        if option["offer_id"] == f"{WARM}-second") == "above_cost_cap"

        legacy = virtual("auto", "legacy-worker", SECOND_MODEL, WARM, "routing_override", extra=warm_controls())
        # A simulated older writer advanced the row's time without replacing its receipt pointer.
        sql("UPDATE gateway_chat_session_routes SET succeeded_at = succeeded_at + interval '1 microsecond' "
            "WHERE successful_request_id = :'request'", request=legacy["id"])
        virtual("auto", "legacy-worker", MODEL, CHEAP, "prior_route_unavailable")

        responses_body = {"model": "auto-code", "input": "Synthetic third turn.", "session_id": virtual_id,
                          "stream": True, "max_output_tokens": 8}
        response_id, events = post_stream(peer, model_headers, "virtual-auto-code-responses", responses_body, RESPONSES)
        assert events[-1]["type"] == "response.completed" and events[-1]["response"]["model"] == SECOND_MODEL
        receipt({"Location": f"/v1/requests/{response_id}"}, CHEAP, "applied", model_headers)
        print("PASS virtual chat affinity across routers, current model and price rules, policy overrides, replay, and exact receipt evidence", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-session-affinity-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify)
