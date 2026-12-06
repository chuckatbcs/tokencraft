"""Verify effective cache-cost selection and its independent spending ceilings with loopback chat."""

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
from smoke_provider_throttle import database_fixture
from smoke_workflow_contract import HOST, call, loopback_port, ready, rehearse, service


MODEL = "fixture-cache-effective"
LIST = "fixture-list-price"
WARM = "fixture-reviewed-cache"
LIST_PROVIDER = "self_hosted"
WARM_PROVIDER = "openrouter"
PROMPT = "Review this synthetic cache routing input with a consistent size across every request."
CHAT = "/v1/chat/completions"


class Chat(SessionProvider):
    def do_POST(self):
        assert self.path == CHAT
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert body["model"] == MODEL
        self.server.requests.append(body)
        return self.json_reply(200, {
            "id": "synthetic-chat-" + self.server.offer, "model": MODEL,
            "choices": [{"finish_reason": "stop", "message": {"content": self.server.offer}}],
            "usage": {"prompt_tokens": 40, "completion_tokens": 8, "prompt_tokens_details": {
                "cached_tokens": 38 if self.server.offer == WARM else 0, "cache_write_tokens": 0,
            }},
        })


def verify(gateway, directory, settings, session, account, project):
    _, _, sql = database_fixture(directory, settings)
    port = int(settings["API_GATEWAY_PORT"])

    def offering(id_, provider, base, read, write):
        return {"id": id_, "model": MODEL, "provider": provider, "adapter": "openai_compatible_chat", "local_binding": id_,
                "upstream_model": MODEL, "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": base,
                "usd_nanos_per_1000_output_tokens": 500}, "prompt_cache_rates": {
                    "usd_nanos_per_1000_input_tokens": base, "usd_nanos_per_1000_cached_input_tokens": read,
                    "usd_nanos_per_1000_cache_write_tokens": write,
                }}

    catalog = {"version": 1, "offers": [offering(LIST, LIST_PROVIDER, 1000, 600, 1000), offering(WARM, WARM_PROVIDER, 1500, 100, 3000)]}
    catalog_path = directory / "effective-catalog.json"
    catalog_path.write_text(json.dumps(catalog))
    bindings_path = directory / "effective-bindings.json"
    with ExitStack() as stack:
        providers = {}
        for offer in [LIST, WARM]:
            upstream = stack.enter_context(serve(ThreadingHTTPServer((HOST, 0), Chat)))
            upstream.offer, upstream.requests = offer, []
            providers[offer] = upstream
        bindings_path.write_text(json.dumps({"version": 1, "bindings": [
            {"name": name, "endpoint": f"http://{HOST}:{upstream.server_port}{CHAT}"}
            for name, upstream in providers.items()]}))
        env = dict(settings, TOKENCRAFT_CORE_CATALOG=str(catalog_path), TOKENCRAFT_LOCAL_CHAT_BINDINGS=str(bindings_path))

        def launch(role, api_port=port, candidate=None):
            return service("effective-" + role, [gateway], directory, dict(env, API_GATEWAY_PORT=str(api_port),
                TOKENCRAFT_PROCESS_ROLE=role, TOKENCRAFT_CORE_CATALOG=str(candidate or catalog_path)), lambda: ready(api_port))

        def issue(project_id=project, client="cache-cohort"):
            value, _ = call(port, f"/v1/projects/{project_id}/service-principals?account_id={account}", 201,
                            method="POST", headers=session, body={"name": client, "client_ref": client,
                            "scopes": ["requests:submit", "requests:read"]})
            return {"Authorization": "Bearer " + value["token"]}

        body = {"model": MODEL, "messages": [{"role": "user", "content": PROMPT}], "max_completion_tokens": 8}

        def submit(auth, routing=None, cap=None, key=None):
            headers = {**auth, "Idempotency-Key": key or token_hex(12), "X-TokenCraft-Routing-Metadata": "enabled"}
            if cap is not None:
                headers["X-TokenCraft-Max-Cost-Nanos"] = str(cap)
            value, response = call(port, CHAT, 200, headers=headers, method="POST",
                body=body if routing is None else {**body, "provider": routing}, timeout=12)
            id_ = response["TokenCraft-Request-Id"]
            native, _ = call(port, "/v1/requests/" + id_, 200, headers=auth)
            return value, native

        def seed(template, first, last, cached, *, write=0, variation="normal"):
            sql("""WITH specimens AS MATERIALIZED (
                SELECT 'req_6' || lpad(n::text, 25, '0') AS id, r.account_id, r.project_id, r.actor_id, r.client_ref,
                       r.model, r.offer_id, r.provider, r.adapter, r.quote, r.estimated_usd_nanos, p.binding_digest, p.upstream_model,
                       clock_timestamp() - interval '1 hour' + n * interval '1 millisecond' AS sent
                FROM gateway_requests r JOIN gateway_provider_runs p ON p.request_id = r.id
                CROSS JOIN generate_series(:'first'::int, :'last'::int) n WHERE r.id = :'template'
             ), requests AS (
                INSERT INTO gateway_requests (id, account_id, project_id, actor_id, idempotency_digest, intent_digest, client_ref,
                    model, offer_id, provider, adapter, quote, estimated_usd_nanos, created_at, dispatched_at, provider_submit_started_at, succeeded_at)
                SELECT id, account_id, project_id, actor_id, lpad(id, 64, '3'), repeat('a', 64), client_ref, model,
                    CASE WHEN :'variation' = 'winning_fallback' THEN :'list' ELSE offer_id END, provider, adapter,
                    CASE WHEN :'variation' = 'wrong_tariff' THEN jsonb_set(quote, '{candidates,0,prompt_cache_rates,usd_nanos_per_1000_cached_input_tokens}', '1')
                         WHEN :'variation' = 'wrong_workload' THEN jsonb_set(quote, '{input,workload,max_output_tokens}', '9') ELSE quote END,
                    estimated_usd_nanos, sent, sent, sent, sent + interval '100 milliseconds' FROM specimens RETURNING id
             ), records AS (
                INSERT INTO gateway_provider_runs (request_id, binding_digest, upstream_model, upstream_handle, route_retries)
                SELECT id, CASE WHEN :'variation' = 'wrong_binding' THEN repeat('f', 64) ELSE binding_digest END,
                    upstream_model, 'synthetic-' || id,
                    CASE WHEN :'variation' = 'winning_fallback' THEN jsonb_build_array(jsonb_build_object('decision', jsonb_build_object('next_offer_id', offer_id)))
                         ELSE '[]'::jsonb END FROM specimens JOIN requests USING (id) RETURNING request_id
             )
             INSERT INTO gateway_usage_observations (account_id, request_id, attempt_number, source, output_count, reported_at,
                    input_tokens, output_tokens, cached_input_tokens, cache_write_input_tokens)
             SELECT account_id, id, 1, 'local_chat_report', 1, sent + interval '110 milliseconds', 40, 8, :'cached'::int,
                 nullif(:'written', 'unknown')::int FROM specimens JOIN records ON request_id = id""",
                template=template, first=first, last=last, cached=cached, written=write, variation=variation, list=LIST)

        sort = {"sort": "effective_cost", "allow_fallbacks": False}
        with launch("combined"):
            auth = issue()
            sibling = issue(client="another-client")
            other, _ = call(port, f"/v1/projects?account_id={account}", 201, method="POST", headers=session, body={"name": "Other project"})
            other_project = issue(other["id"])
            _, a = submit(auth, {"only": [LIST_PROVIDER], "allow_fallbacks": False})
            _, b = submit(auth, {"only": [WARM_PROVIDER], "allow_fallbacks": False})
            seed(a["id"], 1, 19, 0)
            seed(b["id"], 21, 38, 38)
            seed(b["id"], 39, 39, 38, write="unknown")
            for index, variation in enumerate(("wrong_binding", "wrong_tariff", "wrong_workload"), 40):
                seed(b["id"], index, index, 38, variation=variation)
            _, cold = submit(auth, sort)
            assert cold["quote"]["selected_offer_id"] == LIST
            assert cold["quote"]["performance_window"]["effective_cost_fallback"] == "insufficient_usage_evidence", cold["quote"]
            assert cold["quote"]["candidates"][1]["effective_cost"]["samples"] == 19
            generation, _ = call(port, "/v1/generations/" + cold["id"], 200, headers=auth)
            assert generation["route"]["effective_cost_fallback"] == "insufficient_usage_evidence"

            seed(b["id"], 43, 43, 38, variation="winning_fallback")
            admitted, warm = submit(auth, sort, key="effective-stable-replay")
            quote = warm["quote"]
            assert admitted["tokencraft_metadata"]["requested_provider_sort"] == "effective_cost"
            assert admitted["tokencraft_metadata"]["performance_sort_applied"] is True
            assert quote["selected_offer_id"] == WARM and quote["performance_window"]["applied"]
            winner, fallback = quote["candidates"]
            evidence = winner["effective_cost"]
            assert evidence["samples"] == 20 and evidence["p90_estimated_usd_nanos"] < fallback["effective_cost"]["p90_estimated_usd_nanos"]
            assert winner["estimated_usd_nanos"] > evidence["list_estimate_usd_nanos"] > evidence["p90_estimated_usd_nanos"]
            generation, _ = call(port, "/v1/generations/" + warm["id"], 200, headers=auth)
            assert generation["route"]["effective_cost"] == evidence and generation["route"]["performance_sort_applied"] is True
            preview_path = f"/v1/requests/{warm['id']}/route-preview"
            current, _ = call(port, preview_path, 200, headers=auth, method="POST", body={})
            assert current["current"]["selected_offer_id"] == WARM and current["current"]["performance_window"]["applied"], current
            for order in [[], [LIST_PROVIDER, WARM_PROVIDER]]:
                ordered, _ = call(port, preview_path, 200, headers=auth, method="POST", body={"preferred_providers": order})
                assert ordered["current"]["selected_offer_id"] == LIST
                assert ordered["recorded"]["provider_routing"]["sort"] == "effective_cost"
            attempts = len(providers[WARM].requests)
            replay, same = submit(auth, sort, key="effective-stable-replay")
            assert same["id"] == warm["id"] and replay["choices"] == admitted["choices"] and len(providers[WARM].requests) == attempts
            for caller in [sibling, other_project]:
                _, isolated = submit(caller, sort)
                assert isolated["quote"]["selected_offer_id"] == LIST
                assert isolated["quote"]["performance_window"]["effective_cost_fallback"] == "insufficient_usage_evidence"
            _, capped = submit(auth, sort, cap=winner["estimated_usd_nanos"] - 1)
            assert capped["quote"]["selected_offer_id"] == LIST and capped["quote"]["candidates"][1]["reason"] == "above_cost_cap"
            _, ceiling = submit(auth, {**sort, "max_price": {"prompt": "0.002"}})
            assert ceiling["quote"]["selected_offer_id"] == LIST and ceiling["quote"]["candidates"][1]["reason"] == "provider_unit_price_exceeded"
            _, ordinary = submit(auth)
            assert ordinary["quote"]["selected_offer_id"] == LIST and "effective_cost" not in ordinary["quote"]["candidates"][0]
            seed(b["id"], 44, 46, 0, write=40)
            _, tail = submit(auth, sort)
            assert tail["quote"]["selected_offer_id"] == LIST and tail["quote"]["performance_window"]["applied"]

        revised_path = directory / "effective-higher-premium.json"
        catalog["offers"][1]["prompt_cache_rates"]["usd_nanos_per_1000_cache_write_tokens"] = 9000
        revised_path.write_text(json.dumps(catalog))
        with launch("api"):
            queued, _ = call(port, "/v1/responses", 202, method="POST", headers={**auth, "Idempotency-Key": "effective-premium-increase"}, body={
                "model": MODEL, "input": PROMPT, "max_output_tokens": 8, "background": True,
                "provider": {**sort, "only": [WARM_PROVIDER]},
            })
            count = len(providers[WARM].requests)
            with launch("worker", loopback_port(), revised_path):
                rejected = wait_for_status(port, queued, auth, "failed", timeout=15)
                assert len(providers[WARM].requests) == count, rejected
                assert rejected["upstream"]["error_code"] == "provider_effective_cost_unavailable", rejected
    print("PASS complete scoped cache evidence, winning fallback attribution, conservative ranking, replay, total and unit caps, and live premium fence")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-effective-cost-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
