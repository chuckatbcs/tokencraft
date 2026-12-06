"""Check project endpoint histories, comparable chat evidence, and scoped admission."""

import argparse
from datetime import datetime, timedelta
import json
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory

from smoke_connector_recovery import connector_server, wait_for_status
from smoke_provider_throttle import database_fixture
from smoke_workflow_contract import ROOT, call, command, provision, ready, rehearse, service


PRIMARY, ALTERNATE = "fixture-chat", "fixture-partner"
WORKLOAD = {"kind": "text", "max_input_tokens": 64, "max_output_tokens": 8}
OPERATION = {"kind": "chat", "features": ["tool_calls", "text_output"]}
DEFINITION = {"model": PRIMARY, "workload": WORKLOAD, "operation": OPERATION}
BASIS = "provider_send_to_completion"


def seed(directory, psql, env, donors, account, project, sibling_project, unrelated):
    script = directory / "chat-route-samples.sql"
    script.write_text("""
        WITH specimens(n, variant) AS (
            SELECT n, CASE WHEN n <= 15 THEN 'success' WHEN n <= 18 THEN 'tool_missing'
                           WHEN n <= 20 THEN 'interrupted' ELSE 'success' END
            FROM generate_series(1, 40) n
            UNION ALL
            VALUES (41, 'other_client'), (42, 'other_project'), (43, 'other_account'),
                   (44, 'wrong_binding'), (45, 'wrong_upstream'), (46, 'wrong_workload'),
                   (47, 'wrong_features'), (48, 'wrong_asset_role'), (49, 'wrong_output'),
                   (50, 'no_send'), (51, 'no_handle'), (52, 'rejected'), (53, 'gateway_failure'),
                   (54, 'different_adapter'), (55, 'too_old'), (56, 'wrong_route'), (57, 'wrong_provider')
        ), fixtures AS MATERIALIZED (
            SELECT n, variant, r.account_id, r.project_id, r.actor_id, r.model, r.offer_id, r.provider,
                   r.adapter, r.quote, r.estimated_usd_nanos, p.binding_digest, p.upstream_model,
                   date_trunc('hour', statement_timestamp(), 'UTC') - CASE WHEN variant = 'too_old' THEN interval '8 days'
                       ELSE interval '1 hour' END + n * interval '1 second' AS created,
                   CASE WHEN n BETWEEN 36 AND 40 THEN interval '1800 milliseconds'
                        WHEN n BETWEEN 21 AND 35 THEN interval '900 milliseconds'
                        ELSE interval '300 milliseconds' END AS duration
            FROM specimens
            JOIN gateway_requests r ON r.id = CASE WHEN n BETWEEN 21 AND 40 THEN :'alternate' ELSE :'primary' END
            JOIN gateway_provider_runs p ON p.request_id = r.id
        ), inserted AS (
            INSERT INTO gateway_requests (
                id, account_id, project_id, actor_id, idempotency_digest, intent_digest, client_ref,
                model, offer_id, provider, adapter, quote, estimated_usd_nanos,
                created_at, dispatched_at, provider_submit_started_at, succeeded_at, failed_at, uncertain_at
            )
            SELECT 'req_' || lpad(n::text, 26, '0'),
                   CASE WHEN variant = 'other_account' THEN :'other_account' ELSE account_id END,
                   CASE variant WHEN 'other_project' THEN :'sibling_project'
                                WHEN 'other_account' THEN :'other_project' ELSE project_id END,
                   actor_id, lpad(n::text, 64, 'b'), repeat('c', 64),
                   CASE WHEN variant = 'other_client' THEN 'chat-sibling' ELSE 'chat-evidence' END,
                   model, CASE WHEN n = 21 THEN 'fixture-chat' ELSE offer_id END,
                   CASE WHEN variant = 'wrong_provider' THEN 'unexpected-provider' ELSE provider END,
                   CASE WHEN variant = 'different_adapter' THEN 'connector_queue' ELSE adapter END,
                   CASE variant
                       WHEN 'wrong_workload' THEN jsonb_set(quote, '{input,workload,max_output_tokens}', '9')
                       WHEN 'wrong_features' THEN jsonb_set(quote, '{input,operation,features}', '["text_output"]')
                       WHEN 'wrong_asset_role' THEN jsonb_set(quote, '{input,operation,assets}', '[{"kind":"reference_image"}]')
                       WHEN 'wrong_output' THEN jsonb_set(quote, '{candidates,0,applied_output}', '{"format":"png"}')
                       ELSE quote
                   END,
                   estimated_usd_nanos, created, created + interval '50 milliseconds',
                   CASE WHEN variant <> 'no_send' THEN created + interval '200 milliseconds' END,
                   CASE WHEN variant NOT IN ('tool_missing', 'rejected', 'interrupted', 'gateway_failure')
                        THEN created + interval '200 milliseconds' + duration END,
                   CASE WHEN variant IN ('tool_missing', 'rejected') THEN created + interval '1 second' END,
                   CASE WHEN variant IN ('interrupted', 'gateway_failure') THEN created + interval '1 second' END
            FROM fixtures ORDER BY n RETURNING id
        )
        INSERT INTO gateway_provider_runs (request_id, binding_digest, upstream_model, upstream_handle, error_code, route_retries, stream_started_at)
        SELECT i.id, CASE WHEN variant = 'wrong_binding' THEN repeat('d', 64) ELSE binding_digest END,
               CASE WHEN variant = 'wrong_upstream' THEN 'unexpected-upstream' ELSE upstream_model END,
               CASE WHEN variant NOT IN ('no_handle', 'rejected') THEN 'chat-handle-' || n END,
               CASE variant WHEN 'tool_missing' THEN 'provider_required_tool_missing'
                            WHEN 'rejected' THEN 'provider_rate_limited'
                            WHEN 'interrupted' THEN 'provider_stream_interrupted'
                            WHEN 'gateway_failure' THEN 'provider_result_unavailable' END,
               CASE WHEN n = 21 THEN '[{"kind":"offer_fallback","decision":{"next_offer_id":"fixture-partner"}}]'::jsonb
                    WHEN variant = 'wrong_route' THEN '[{"kind":"offer_fallback","decision":{"next_offer_id":"other"}}]'::jsonb
                    ELSE '[]'::jsonb END,
               CASE WHEN n BETWEEN 1 AND 13 THEN created + interval '300 milliseconds'
                    WHEN n = 14 THEN created + interval '30 milliseconds'
                    WHEN n BETWEEN 21 AND 35 THEN created + interval '290 milliseconds'
                    WHEN n BETWEEN 36 AND 40 THEN created + interval '400 milliseconds' END
        FROM inserted i JOIN fixtures f ON substring(i.id FROM 5)::integer = f.n;

        WITH usage(n, attempt, source, tokens, stale) AS (
            SELECT n, 1, 'local_chat_report', CASE WHEN n = 1 OR n >= 36 THEN 0
                       WHEN n < 21 THEN 30 ELSE 90 END, n = 14
            FROM generate_series(1, 40) n WHERE n <= 14 OR n >= 21
            UNION ALL VALUES (15, 1, 'local_chat_report', NULL, false),
                             (15, 1, 'local_chat_stream_partial', 6000, false),
                             (1, 2, 'local_chat_report', 6000, false)
        )
        INSERT INTO gateway_usage_observations (account_id, request_id, attempt_number, source,
            amount_usd_nanos, output_count, reported_at, input_tokens, output_tokens)
        SELECT r.account_id, r.id, usage.attempt, usage.source, 0,
            CASE WHEN usage.source = 'local_chat_report' THEN 1 ELSE 0 END,
            CASE WHEN usage.stale THEN r.created_at ELSE r.succeeded_at END,
            10, usage.tokens
        FROM usage JOIN gateway_requests r ON r.id = 'req_' || lpad(usage.n::text, 26, '0');
    """, encoding="utf-8")
    other_account, other_project = unrelated
    values = {"primary": donors[PRIMARY], "alternate": donors[ALTERNATE], "sibling_project": sibling_project,
              "other_account": other_account, "other_project": other_project}
    variables = [arg for key, value in values.items() for arg in ("-v", f"{key}={value}")]
    command(*psql, *variables, "-f", script, cwd=directory, env=env)

    query = (ROOT / "crates/db-queries/src/gateway_requests/chat_route_performance.sql").read_text()
    probe = directory / "chat-route-probe.sql"
    probe.write_text(rf"""
        SELECT jsonb_agg(jsonb_build_object('id', r.offer_id, 'provider', r.provider, 'binding_digest', p.binding_digest,
            'upstream_model', p.upstream_model, 'applied_output', r.quote #> '{{candidates,0,applied_output}}'))
        AS targets FROM gateway_requests r JOIN gateway_provider_runs p ON p.request_id = r.id
        WHERE r.id IN (:'primary', :'alternate') \gset
        PREPARE chat_outcomes(text,text,text,jsonb,jsonb,int,bigint,jsonb,boolean) AS
        {query};
        EXECUTE chat_outcomes(:'account', :'project', 'chat-evidence', :'workload', :'targets', 7, 100, :'cohort', true);
    """, encoding="utf-8")
    values.update(account=account, project=project, workload=json.dumps(WORKLOAD),
                  cohort=json.dumps({**OPERATION, "asset_roles": {}}))
    variables = [arg for key, value in values.items() for arg in ("-v", f"{key}={value}")]
    rows = command(*psql, *variables, "-f", probe, cwd=directory, env=env).splitlines()
    assert set(rows) == {
        f"{PRIMARY}|20|15|2|300|0||15|300|13|100|13|100|100",
        f"{ALTERNATE}|20|20|0|900|0||20|1800|20|200|20|0|100",
    }, rows
    print("PASS direct chat SQL matches scope, persisted send, acceptance, active route, binding, workload, role and output",
          flush=True)


def history_path(model, offer):
    return f"/v1/catalog/models/{model}/offers/{offer}/performance"


def verify_endpoint_history(port, session, account, project, donor, seed_history):
    base = f"account_id={account}&project_id={project}"
    inventory = f"/v1/catalog/performance/endpoints?{base}"
    principal_path = f"/v1/projects/{project}/service-principals?account_id={account}"
    credentials, principals = {}, {}
    for client, scopes in (("chat-evidence", ["requests:read"]), ("chat-sibling", ["requests:read"]),
                           ("chat-donor", ["requests:read"]), ("chat-submitter", ["requests:submit"])):
        issued, _ = call(port, principal_path, 201, method="POST", headers=session,
                         body={"name": "History " + client, "client_ref": client, "scopes": scopes})
        credentials[client] = {"Authorization": "Bearer " + issued["token"]}
        principals[client] = issued["principal_id"]
    read = credentials["chat-evidence"]
    listed, headers = call(port, inventory, 200, headers=read)
    assert headers.get_all("Cache-Control") == ["private, no-store"]
    assert {row["offer_id"] for row in listed["endpoints"]} == {PRIMARY, ALTERNATE}
    assert all(row["model"] == PRIMARY and row["latency_basis"] == BASIS for row in listed["endpoints"])
    call(port, inventory, 403, headers=credentials["chat-submitter"])
    call(port, inventory + "&client_ref=chat-sibling", 404, headers=read)

    def read_history(offer=PRIMARY, *, model=PRIMARY, range_="7d", who=read, extra=""):
        path = f"{history_path(model, offer)}?{base}&range={range_}{extra}"
        history, headers = call(port, path, 200, headers=who)
        assert headers.get_all("Cache-Control") == ["private, no-store"]
        assert history["model"] == model and history["offer_id"] == offer
        assert history["latency_basis"] == BASIS and history["range"] == range_
        buckets = history["buckets"]
        assert len(buckets) == {"24h": 24, "7d": 7, "30d": 30}[range_]
        assert history["from"] == buckets[0]["start"] and history["to"] == buckets[-1]["end"] == history["observed_at"]
        assert all(before["end"] == after["start"] for before, after in zip(buckets, buckets[1:]))
        first = datetime.fromisoformat(buckets[0]["start"].replace("Z", "+00:00"))
        assert first.utcoffset() == timedelta() and first.minute == first.second == 0
        if history["interval"] == "day":
            assert first.hour == 0
        return history, [row for row in buckets if row["samples"]]

    primary, (measured,) = read_history(range_="24h")
    assert primary["interval"] == "hour" and primary["minimum_tail_samples"] == 20
    assert (measured["samples"], measured["succeeded"], measured["failed"], measured["unconfirmed"]) == (24, 19, 3, 2)
    assert measured["completion"] == {"samples": 19, "p50_ms": 300, "p90_ms": None}
    assert measured["first_output"] == {"samples": 13, "p50_ms": 100, "p90_ms": None}
    assert measured["throughput"] == {"samples": 13, "p10_tokens_per_second": None, "p50_tokens_per_second": 100}
    _, (alternate,) = read_history(ALTERNATE)
    assert alternate["samples"] == alternate["succeeded"] == 20
    assert alternate["completion"] == {"samples": 20, "p50_ms": 900, "p90_ms": 1800}
    assert alternate["first_output"] == {"samples": 20, "p50_ms": 90, "p90_ms": 200}
    assert alternate["throughput"] == {"samples": 20, "p10_tokens_per_second": 0, "p50_tokens_per_second": 100}
    alias, (same,) = read_history(model="fixture-history-release", range_="24h")
    assert alias["resolved_model"] == PRIMARY and same == measured
    _, (old, recent) = read_history(range_="30d")
    assert old["samples"] == 1 and recent["samples"] == 24
    _, (live,) = read_history(who=credentials["chat-donor"])
    assert live["samples"] == live["succeeded"] == live["completion"]["samples"] == 1
    _, (sibling,) = read_history(who=credentials["chat-sibling"])
    assert sibling["samples"] == 1
    _, (project_filtered,) = read_history(who=session, extra="&client_ref=chat-sibling")
    assert project_filtered["samples"] == 1
    path = history_path(PRIMARY, PRIMARY) + "?" + base
    call(port, path + "&client_ref=chat-sibling", 404, headers=read)
    call(port, path, 403, headers=credentials["chat-submitter"])
    call(port, history_path(ALTERNATE, PRIMARY) + "?" + base, 404, headers=read)

    seed_history("""
        WITH templates AS MATERIALIZED (
            SELECT 'req_8' || lpad(n::text, 25, '0') AS id, r.account_id, r.project_id, r.actor_id,
                   r.model, r.offer_id, r.provider, r.adapter, r.quote, r.estimated_usd_nanos,
                   p.binding_digest, p.upstream_model,
                   date_trunc('day', statement_timestamp(), 'UTC') - interval '2 days' + n * interval '1 second' AS sent
            FROM gateway_requests r JOIN gateway_provider_runs p ON p.request_id = r.id
            CROSS JOIN generate_series(1, 501) AS samples(n)
            WHERE r.id = :'donor'
        ), inserted AS (
            INSERT INTO gateway_requests (
                id, account_id, project_id, actor_id, idempotency_digest, intent_digest, client_ref,
                model, offer_id, provider, adapter, quote, estimated_usd_nanos, created_at,
                dispatched_at, provider_submit_started_at, succeeded_at
            )
            SELECT id, account_id, project_id, actor_id, lpad(id, 64, '2'), repeat('1', 64), 'history-overflow',
                   model, offer_id, provider, adapter, quote, estimated_usd_nanos, sent, sent, sent, sent + interval '100 milliseconds'
            FROM templates RETURNING id
        )
        INSERT INTO gateway_provider_runs (request_id, binding_digest, upstream_model, upstream_handle)
        SELECT i.id, t.binding_digest, t.upstream_model, 'history-' || i.id
        FROM inserted i JOIN templates t USING (id)
    """, donor=donor)
    dataset, (truncated,) = read_history(who=session, extra="&client_ref=history-overflow")
    assert dataset["sample_limit_per_bucket"] == truncated["samples"] == truncated["succeeded"] == 500
    assert truncated["truncated"] and truncated["completion"]["p90_ms"] == 100
    assert truncated["throughput"]["samples"] == 0
    policy_path = f"/v1/projects/{project}/service-principals/{principals['chat-evidence']}/guardrail?account_id={account}"
    policy, _ = call(port, policy_path, 200, headers=session)
    call(port, policy_path, 200, method="PUT", headers=session, body={
        "expected_revision": policy["revision"], "guardrail": {"allowed_providers": [primary["provider"]]},
    })
    listed, _ = call(port, inventory, 200, headers=read)
    assert [row["offer_id"] for row in listed["endpoints"]] == [PRIMARY]
    call(port, history_path(PRIMARY, ALTERNATE) + "?" + base, 404, headers=read)
    print("PASS provider history reports UTC intervals, counts, duration and throughput coverage, and capped current bindings")


def verify_queue_history(gateway, directory, settings, session, account, project):
    token = token_hex(32)
    port = int(settings["API_GATEWAY_PORT"])
    with connector_server(token) as connector:
        bindings = directory / "history-queue-bindings.json"
        bindings.write_text(json.dumps({"version": 1, "bindings": [{
            "name": "example", "revision": "history-v1", "origin": f"http://127.0.0.1:{connector.server_port}/",
            "token_env": "TOKENCRAFT_CONNECTOR_TOKEN_EXAMPLE",
        }]}))
        queue = dict(settings, TOKENCRAFT_CORE_CATALOG=str(ROOT / "examples/connector/catalog.json"),
                     TOKENCRAFT_CONNECTORS=str(bindings), TOKENCRAFT_CONNECTOR_TOKEN_EXAMPLE=token,
                     TOKENCRAFT_PROCESS_ROLE="combined")
        queue.pop("TOKENCRAFT_LOCAL_CHAT_BINDINGS", None)
        with service("queue-endpoint-history", [gateway], directory, queue, lambda: ready(port)):
            scope = f"account_id={account}&project_id={project}"
            issued, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                             method="POST", headers=session,
                             body={"name": "Queue history", "scopes": ["requests:submit", "requests:read"]})
            auth = {"Authorization": "Bearer " + issued["token"]}
            offers, _ = call(port, f"/v1/catalog/performance/endpoints?{scope}", 200, headers=auth)
            endpoint, = offers["endpoints"]
            assert endpoint["latency_basis"] == "provider_acceptance_to_completion"
            accepted, _ = call(port, "/v1/image", (200, 202), method="POST",
                               headers={**auth, "Idempotency-Key": "endpoint-history-queued"},
                               body={"model": endpoint["model"], "task": "text_to_image", "prompt": "first",
                                     "count": 1, "aspect_ratio": "1:1"})
            wait_for_status(port, accepted, auth, "succeeded", 12)
            trace, _ = call(port, f"/v1/requests/{accepted['id']}/trace?{scope}", 200, headers=auth)
            attempt = trace["provider_path"]["attempts"][-1]
            assert (attempt["catalog_model"], attempt["offer_id"]) == (endpoint["model"], endpoint["offer_id"])
            path = f"{history_path(endpoint['model'], endpoint['offer_id'])}?{scope}"
            view, _ = call(port, path, 200, headers=auth)
            (bucket,) = [row for row in view["buckets"] if row["samples"]]
            assert bucket["samples"] == bucket["succeeded"] == bucket["completion"]["samples"] == 1
            assert bucket["completion"]["p50_ms"] >= 0
            assert bucket["first_output"] == {"samples": 0, "p50_ms": None, "p90_ms": None}
            assert bucket["throughput"] == {"samples": 0, "p10_tokens_per_second": None, "p50_tokens_per_second": None}
    print("PASS a live accepted queue attempt uses acceptance-to-completion and leaves chat measurements absent")


def verify(gateway, directory, settings, session, account, project, *, sql_only=False):
    port = int(settings["API_GATEWAY_PORT"])
    psql, pg_env, sql = database_fixture(directory, settings)
    catalog = json.loads(Path(settings["TOKENCRAFT_CORE_CATALOG"]).read_text())
    for offer in catalog["offers"]:
        if offer["id"] in (PRIMARY, ALTERNATE):
            offer["model"] = PRIMARY
            offer["capabilities"] = [{**OPERATION, "output": {"formats": ["json"]}}]
            price = 1000 if offer["id"] == PRIMARY else 2000
            offer["pricing"].update(usd_nanos_per_1000_input_tokens=price, usd_nanos_per_1000_output_tokens=price)
    catalog_path = directory / "chat-rank-catalog.json"
    catalog["model_aliases"] = {"fixture-history-release": PRIMARY}
    catalog_path.write_text(json.dumps(catalog))
    config = dict(settings, TOKENCRAFT_CORE_CATALOG=str(catalog_path), TOKENCRAFT_PROCESS_ROLE="combined")

    def key(client, read=True):
        scopes = ["requests:submit", "requests:read"] if read else ["requests:submit"]
        value, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                        method="POST", headers=session, body={"name": client, "client_ref": client, "scopes": scopes})
        return {"Authorization": "Bearer " + value["token"]}

    def quote(auth, expected=200, *, pin=None, **hints):
        path = "/v1/quotes/scoped" + (f"?pinned_offer_id={pin}" if pin else "")
        return call(port, path, expected, method="POST", headers=auth, body={**DEFINITION, **hints})[0]

    def submit(auth, estimate, *, expected=202, pin=None):
        body = {"quote_id": estimate["id"], "input": estimate["input"],
                "messages": [{"role": "user", "content": "Chat route smoke fixture."}]}
        if pin:
            body["pinned_offer_id"] = pin
        return call(port, "/v1/requests", expected, method="POST",
                    headers={**auth, "Idempotency-Key": token_hex(16)}, body=body)[0]

    with service("chat-route-evidence", [gateway], directory, config, lambda: ready(port)):
        donor_key = key("chat-donor")
        donors = {}
        for offer in (PRIMARY, ALTERNATE):
            accepted = submit(donor_key, quote(donor_key, pin=offer), pin=offer)
            wait_for_status(port, accepted, donor_key, "succeeded", 10)
            donors[offer] = accepted["id"]
        project_row, _ = call(port, f"/v1/projects?account_id={account}", 201, method="POST", headers=session,
                              body={"name": "Other chat evidence project"})
        _, other_account, other_project = provision(port)
        seed(directory, psql, pg_env, donors, account, project, project_row["id"], (other_account, other_project))
        if sql_only:
            return

        auth = key("chat-evidence")
        compared = quote(auth)
        assert compared["selected_offer_id"] == PRIMARY
        evidence = {row["offer_id"]: row["performance"] for row in compared["candidates"]}
        assert evidence == {
            PRIMARY: {"samples": 20, "succeeded": 15, "unconfirmed": 2, "median_ms": 300, "latency_basis": BASIS, "chat": {
                "completion": {"samples": 15, "p90_ms": None}, "first_output": {"samples": 13, "p90_ms": None},
                "throughput": {"samples": 13, "p10_tokens_per_second": None, "p50_tokens_per_second": None},
            }},
            ALTERNATE: {"samples": 20, "succeeded": 20, "unconfirmed": 0, "median_ms": 900, "latency_basis": BASIS, "chat": {
                "completion": {"samples": 20, "p90_ms": 1800}, "first_output": {"samples": 20, "p90_ms": 200},
                "throughput": {"samples": 20, "p10_tokens_per_second": 0, "p50_tokens_per_second": 100},
            }},
        }
        verify_endpoint_history(port, session, account, project, donors[PRIMARY], sql)
        success = {"min_success_rate_bps": 9_000}
        reliable = quote(auth, offer_thresholds=success)
        assert reliable["selected_offer_id"] == ALTERNATE
        assert any(row["offer_id"] == PRIMARY and row["reason"] == "below_offer_success_rate"
                   for row in reliable["candidates"])
        assert quote(auth, offer_thresholds={"max_median_latency_ms": 500})["selected_offer_id"] == PRIMARY
        assert quote(auth, offer_thresholds={**success, "max_median_latency_ms": 500})["selected_offer_id"] is None
        assert quote(key("chat-sibling"), offer_thresholds=success)["selected_offer_id"] is None
        quote(key("chat-evidence", read=False), 403, offer_thresholds=success)
        accepted = submit(auth, reliable)
        wait_for_status(port, accepted, auth, "succeeded", 10)

        path = f"/v1/routing-policy?account_id={account}"
        policy, _ = call(port, path, 200, headers=session)
        next_policy, _ = call(port, path, 200, method="PUT", headers=session,
                              body={"expected_revision": policy["revision"], "policy": {"route_ranking": "recent_reliability"}})
        ranked = quote(auth)
        assert ranked["selected_offer_id"] == ALTERNATE and ranked["performance_window"]["applied"]
        call(port, path, 200, method="PUT", headers=session, body={
            "expected_revision": next_policy["revision"], "policy": {"route_ranking": "cost_per_completion"},
        })
        priced = quote(auth)
        assert priced["selected_offer_id"] == PRIMARY and not priced["performance_window"]["applied"]
        assert all("cost" not in row["performance"] for row in priced["candidates"])
    print("PASS direct chat scoped quotes apply success and latency thresholds and preserve the separate settled-cost rule",
          flush=True)
    verify_queue_history(gateway, directory, settings, session, account, project)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-chat-route-performance-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)


if __name__ == "__main__":
    main()
