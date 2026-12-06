"""Exercise scoped performance sorting on buffered and streaming compatible chat."""

import argparse
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory
from time import sleep

from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_multimodal_chat import Fixture, USAGE
from smoke_provider_throttle import database_fixture
from smoke_stream_failover import CHAT, MODEL, RESPONSES, configure_chat
from smoke_workflow_contract import HOST, call, command, loopback_port, ready, rehearse, service


PROVIDERS = {"cheap": "self_hosted", "early": "openrouter", "bulk": "fixture_throughput"}
PROMPT = "Synthetic performance routing fixture."
BACKUP = "fixture-sort-backup"
LITERAL = f"{BACKUP}:floor"
PRIORITY_MODEL = "fixture-sort-priority"
LONG_ALIAS = "x" * 64


class SortFixture(Fixture):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and request["model"] == MODEL
        self.server.calls += 1
        if not request["stream"]:
            return self.buffered(self.server.label)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.frame({"content": self.server.label})
        self.frame({}, "stop")
        self.frame(None, usage=USAGE)
        self.wfile.write(b"data: [DONE]\n\n")


def seed(directory, psql, env, donors):
    script = directory / "chat-performance-sorting.sql"
    script.write_text("""
        WITH timings(sample_offset, donor, first_ms, completion_ms, tokens) AS (
            VALUES (0, :'cheap', 660, 1000, 10), (20, :'early', 40, 1500, 12),
                   (40, :'bulk', 260, 500, 20)
        ), samples AS MATERIALIZED (
            SELECT CASE WHEN t.sample_offset = 40 AND n <= 16 THEN 20 ELSE first_ms END AS first_ms,
                   completion_ms, CASE WHEN t.sample_offset = 20 AND n > 4 THEN 30 ELSE tokens END AS tokens,
                   r.account_id, r.project_id, r.actor_id, r.client_ref,
                   r.model, r.offer_id, r.provider, r.quote, r.adapter, r.estimated_usd_nanos,
                   p.binding_digest, p.upstream_model, 'req_' || lpad((t.sample_offset + n)::text, 26, '0') AS id,
                   statement_timestamp() - interval '1 hour' + n * interval '1 second' AS sent
            FROM timings t JOIN gateway_requests r ON r.id = t.donor
            JOIN gateway_provider_runs p ON p.request_id = r.id
            CROSS JOIN generate_series(1, 20) AS specimen(n)
        ), inserted AS (
            INSERT INTO gateway_requests (
                id, account_id, project_id, actor_id, idempotency_digest, intent_digest, client_ref,
                model, offer_id, provider, quote, adapter, estimated_usd_nanos, created_at,
                dispatched_at, provider_submit_started_at, succeeded_at
            )
            SELECT id, account_id, project_id, actor_id, lpad(id, 64, '0'), repeat('9', 64), client_ref,
                   model, offer_id, provider, quote, adapter, estimated_usd_nanos, sent - interval '1 second',
                   sent, sent, sent + completion_ms * interval '1 millisecond'
            FROM samples RETURNING id, account_id, succeeded_at
        ), runs AS (
            INSERT INTO gateway_provider_runs (request_id, binding_digest, upstream_model, upstream_handle, stream_started_at)
            SELECT i.id, binding_digest, upstream_model, 'fixture-' || i.id,
                   CASE WHEN i.id <> 'req_' || lpad('1', 26, '0') THEN sent + first_ms * interval '1 millisecond' END
            FROM inserted i JOIN samples USING (id)
        )
        INSERT INTO gateway_usage_observations (account_id, request_id, attempt_number, source,
                                                output_count, reported_at, input_tokens, output_tokens)
        SELECT i.account_id, i.id, 1, 'local_chat_report', 1, i.succeeded_at, 8, s.tokens
        FROM inserted i JOIN samples s USING (id);
    """, encoding="utf-8")
    variables = [argument for label, request in donors.items() for argument in ("-v", f"{label}={request}")]
    command(*psql, *variables, "-f", script, cwd=directory, env=env)


def verify(gateway, directory, settings, session, account, project):
    psql, pg_env, _ = database_fixture(directory, settings)
    with ExitStack() as services:
        servers = {}
        for label in PROVIDERS:
            upstream = services.enter_context(serve(ThreadingHTTPServer((HOST, 0), SortFixture)))
            upstream.label = label
            upstream.calls = 0
            servers[label] = upstream
        priority_upstream = services.enter_context(serve(ThreadingHTTPServer((HOST, 0), SortFixture)))
        priority_upstream.label, priority_upstream.calls = "priority", 0
        servers["priority"] = priority_upstream
        config = configure_chat(directory, servers["cheap"].server_port)
        catalog = Path(config["TOKENCRAFT_CORE_CATALOG"])
        offer, = json.loads(catalog.read_text())["offers"]
        catalog_data = {"version": 1, "model_aliases": {LONG_ALIAS: MODEL}, "offers": [
            dict(offer, id=f"sort-{label}", local_binding=f"sort-{label}", provider=provider,
                 quantization="fp8" if label == "cheap" else "bf16", pricing={
                "kind": "text", "usd_nanos_per_1000_input_tokens": index * 1000,
                "usd_nanos_per_1000_output_tokens": index * 1000,
            }) for index, (label, provider) in enumerate(PROVIDERS.items(), start=1)
        ] + [
            dict(offer, id="sort-backup", model=BACKUP, local_binding="sort-cheap", quantization="fp8"),
            dict(offer, id="sort-literal", model=LITERAL, local_binding="sort-early",
                 provider=PROVIDERS["early"], quantization="bf16", pricing={
                     "kind": "text", "usd_nanos_per_1000_input_tokens": 2000,
                     "usd_nanos_per_1000_output_tokens": 2000,
                 }),
            dict(offer, id="sort-priority", model=PRIORITY_MODEL, local_binding="sort-priority",
                 service_tier="priority", quantization="fp8"),
        ]}
        catalog.write_text(json.dumps(catalog_data))
        Path(config["TOKENCRAFT_LOCAL_CHAT_BINDINGS"]).write_text(json.dumps({"version": 1, "bindings": [
            {"name": f"sort-{label}", "endpoint": f"http://{HOST}:{upstream.server_port}{CHAT}"}
            for label, upstream in servers.items()
        ]}))
        port = int(settings["API_GATEWAY_PORT"])
        env = dict(settings, **config, TOKENCRAFT_PROCESS_ROLE="combined")
        services.enter_context(service("chat-performance-sort", [gateway], directory, env, lambda: ready(port)))

        def key(client):
            path = f"/v1/projects/{project}/service-principals?account_id={account}"
            credential, _ = call(port, path, 201, method="POST", headers=session, body={
                "name": client, "client_ref": client, "scopes": ["requests:read", "requests:submit"],
            })
            return {"Authorization": "Bearer " + credential["token"]}

        auth = key("performance-sort")
        sibling = key("performance-sibling")

        def submit(path, expected, *, body, headers):
            statuses = (expected,) if isinstance(expected, int) else expected
            if all(status >= 400 for status in statuses):
                return call(port, path, expected, method="POST", body=body, timeout=12, headers=headers)
            # Extended coverage can briefly use the ordinary organization burst.
            for _ in range(4):
                result, response = call(port, path, (*statuses, 429), method="POST", body=body, timeout=12, headers=headers)
                error = result.get("error") if isinstance(result, dict) else None
                if error is None:
                    return result, response
                assert error["code"] == "submission_rate_limit", result
                pause = int(response["Retry-After"])
                assert 1 <= pause <= 5, result
                sleep(pause)
            raise AssertionError("Synthetic routing submissions exhausted the bounded rate-limit retry")

        def complete(provider, label=None, *, path=CHAT, stream=False, credential=auth, idem=None,
                     expected=200, affinity=None, model=MODEL, resolved=None, offer_id=None, tier=None, **extra):
            body = {"model": model, "provider": provider, "stream": stream}
            if tier:
                body["service_tier"] = tier
            if path == CHAT:
                body.update(messages=[{"role": "user", "content": PROMPT}], max_completion_tokens=32)
            else:
                body.update(input=PROMPT, max_output_tokens=32)
            if affinity:
                body["session_id"] = affinity
            result, headers = submit(path, expected, body=body,
                                     headers={**credential, "Idempotency-Key": idem or token_hex(16), **extra})
            if expected != 200:
                return result
            if stream:
                assert label.encode() in result
                marker = b"data: [DONE]" if path == CHAT else b"event: response.completed"
                assert marker in result
            elif path == CHAT:
                assert result["choices"][0]["message"]["content"] == label
            else:
                assert result["output"][0]["content"][0]["text"] == label
            if not stream and resolved:
                assert result["model"] == resolved, result
            if tier:
                assert headers["TokenCraft-Service-Tier"] == tier
                assert result["service_tier"] == tier
            status, _ = call(port, headers["Location"], 200, headers=credential)
            assert status["quote"]["selected_offer_id"] == (offer_id or f"sort-{label}")
            return status

        donors = {label: complete({"order": [provider], "allow_fallbacks": False}, label)["id"]
                  for label, provider in PROVIDERS.items()}
        seed(directory, psql, pg_env, donors)

        latent = {"sort": "latency"}
        fast = {"sort": "throughput"}
        balanced = {"sort": "balanced"}
        balanced_label = "Balanced price and performance"

        def decision(status, applied, ranking, *, credential=auth):
            assert status["quote"]["performance_window"]["applied"] is applied
            metadata, _ = call(port, f"/v1/generations/{status['id']}", 200, headers=credential)
            assert metadata["route"]["performance_sort_applied"] is applied
            assert metadata["route"]["requested_performance_sort"] == status["quote"]["provider_routing"]["sort"]
            trace, _ = call(port, f"/v1/requests/{status['id']}/trace", 200, headers=credential)
            routing, = [step for step in trace["evidence"]["steps"] if step["id"] == "routing"]
            evidence = {attribute["label"]: attribute["value"] for attribute in routing["attributes"]}
            assert evidence["Ranking"] == ranking
            if shortcut := status["quote"].get("chat_routing_shortcut"):
                assert evidence["Model routing shortcut"] == f":{shortcut}"
            if not applied:
                assert "Ranking fallback" in evidence and "Requested ranking" in evidence

        decision(complete(latent, "cheap"), False, "Estimated cost")
        completion_balanced = complete(balanced, "cheap")
        decision(completion_balanced, True, balanced_label)
        assert completion_balanced["quote"]["candidates"][0]["performance"]["balanced"]["latency_metric"] == "completion_p90"
        command(*psql, "-c", """
            UPDATE gateway_provider_runs p SET stream_started_at = r.provider_submit_started_at + interval '660 milliseconds'
            FROM gateway_requests r WHERE p.request_id = r.id AND r.id = 'req_' || lpad('1', 26, '0');
        """, cwd=directory, env=pg_env)
        decision(complete(latent, "cheap", credential=sibling), False, "Estimated cost", credential=sibling)
        sparse = complete(balanced, "cheap", credential=sibling)
        decision(sparse, False, "Estimated cost", credential=sibling)
        assert all("balanced" not in candidate.get("performance", {}) for candidate in sparse["quote"]["candidates"])

        buffered = complete(balanced, "early", idem="balanced-sort-replay")
        decision(buffered, True, balanced_label)
        candidates = buffered["quote"]["candidates"]
        scores = [candidate["performance"]["balanced"] for candidate in candidates]
        assert [score["score_bps"] for score in scores] == sorted(score["score_bps"] for score in scores)
        assert all(score["latency_metric"] == "first_output_p90" and score["reliability_penalty_bps"] == 0 for score in scores)
        assert scores[0]["price_penalty_bps"] > scores[1]["price_penalty_bps"]
        assert buffered["quote"]["input"]["fallback_offer_ids"] == [candidate["offer_id"] for candidate in candidates[1:]]
        assert complete(balanced, "early", idem="balanced-sort-replay")["id"] == buffered["id"]
        decision(complete(balanced, "early", path=RESPONSES, stream=True), True, balanced_label)
        complete({**balanced, "order": [PROVIDERS["cheap"]]}, expected=400)

        latency = "Recent first-output latency (p90)"
        throughput = "Recent output throughput (p10)"
        idempotency = token_hex(16)
        first = complete(latent, "early", idem=idempotency)
        decision(first, True, latency)
        assert first["quote"]["input"]["fallback_offer_ids"] == ["sort-bulk", "sort-cheap"]
        assert complete(latent, "early", idem=idempotency)["id"] == first["id"]
        complete(fast, idem=idempotency, expected=409)
        decision(complete(latent, "early", stream=True), True, latency)
        decision(complete(fast, "bulk", path=RESPONSES), True, throughput)
        decision(complete(fast, "bulk", path=RESPONSES, stream=True), True, throughput)
        shortcut_key = "fixture-floor-replay"
        floor = complete(None, "cheap", model=f"{MODEL}:floor", resolved=MODEL, idem=shortcut_key)
        assert floor["quote"]["chat_routing_shortcut"] == "floor"
        assert floor["quote"]["provider_routing"]["sort"] == "price"
        assert complete(None, "cheap", model=f"{LONG_ALIAS}:floor", resolved=MODEL)["quote"]["resolved_model"] == MODEL
        nitro = complete(fast, "bulk", model=f"{MODEL}:nitro", resolved=MODEL, path=RESPONSES)
        decision(nitro, True, throughput)
        decision(complete(None, "bulk", model=f"{MODEL}:nitro", stream=True), True, throughput)
        decision(complete(None, "cheap", model=f"{MODEL}:nitro", credential=sibling), False, "Estimated cost",
                 credential=sibling)
        literal = complete(latent, "early", model=LITERAL, resolved=LITERAL, offer_id="sort-literal")
        assert "chat_routing_shortcut" not in literal["quote"]
        complete(None, model=LITERAL, expected=400, **{"X-TokenCraft-Max-Cost-Nanos": "0"})
        nested = complete(None, "early", model=f"{LITERAL}:nitro", resolved=LITERAL, offer_id="sort-literal")
        assert nested["quote"]["chat_routing_shortcut"] == "nitro"
        assert nested["quote"]["input"]["model"] == LITERAL
        priority = complete(None, "priority", model=f"{PRIORITY_MODEL}:nitro", tier="priority",
                            resolved=PRIORITY_MODEL, offer_id="sort-priority")
        assert priority["quote"]["input"]["service_tier"] == "priority"
        complete({"sort": "latency"}, model=f"{MODEL}:floor", expected=400)
        complete({"order": [PROVIDERS["cheap"]]}, model=f"{MODEL}:nitro", expected=400)
        complete(None, model=f"{MODEL}:nitro", expected=400, **{"X-TokenCraft-Preferred-Providers": "cheapest"})
        for invalid in ([f"{MODEL}:nitro", f"{BACKUP}:nitro:floor"], [MODEL, f"{MODEL}:nitro"]):
            submit(CHAT, 400, headers={**auth, "Idempotency-Key": token_hex(16)},
                   body={"models": invalid, "messages": [{"role": "user", "content": PROMPT}]})
        affordable = complete({"quantizations": ["fp8"], "max_price": {"prompt": "0.001"}}, "cheap", model=f"{MODEL}:nitro")
        assert affordable["quote"]["provider_routing"]["quantizations"] == ["fp8"]
        assert affordable["quote"]["provider_routing"]["max_price"] == {"prompt": "0.001"}
        complete({"sort": "price"}, "cheap")
        complete({"order": [PROVIDERS["cheap"]]}, "cheap")
        complete({**latent, "only": [PROVIDERS["cheap"]]}, "cheap")
        complete({**latent, "order": [PROVIDERS["cheap"]]}, expected=400)

        targets = {"max_first_output_p90_ms": 300, "min_throughput_p10_tokens_per_second": 25}

        def target_decision(status, controls, outcome, *, credential=auth):
            assert status["quote"]["performance_window"]["targets_outcome"] == outcome
            generation, _ = call(port, f"/v1/generations/{status['id']}", 200, headers=credential)
            assert generation["route"]["requested_performance_targets"] == controls
            assert generation["route"]["performance_targets_outcome"] == outcome

        match = complete({"sort": "price", "performance_targets": targets}, "bulk")
        target_decision(match, targets, "met")
        assert match["quote"]["input"]["fallback_offer_ids"] == ["sort-cheap", "sort-early"]
        target_decision(complete({**latent, "performance_targets": targets}, "bulk", path=RESPONSES), targets, "met")
        singleton = {"only": [PROVIDERS["bulk"]], "performance_targets": targets}
        target_decision(complete(singleton, "bulk", stream=True), targets, "met")
        target_decision(complete({"performance_targets": targets}, "cheap", credential=sibling),
                        targets, "insufficient_evidence", credential=sibling)
        unreachable = {"min_throughput_p10_tokens_per_second": 9999}
        target_decision(complete({"performance_targets": unreachable}, "cheap"), unreachable, "no_match")
        target_decision(complete({"order": [PROVIDERS["cheap"]], "performance_targets": targets}, "cheap"),
                        targets, "no_match")
        complete({"performance_targets": {"max_first_output_p90_ms": 0}}, expected=400)

        cap = str(complete({"sort": "price"}, "cheap")["quote"]["candidates"][0]["estimated_usd_nanos"])
        decision(complete(balanced, "cheap", **{"X-TokenCraft-Max-Cost-Nanos": cap}), False, "Estimated cost")
        complete(fast, "cheap", **{"X-TokenCraft-Max-Cost-Nanos": cap})
        capped = complete({"performance_targets": targets}, "cheap", **{"X-TokenCraft-Max-Cost-Nanos": cap})
        target_decision(capped, targets, "no_match")
        assert not capped["quote"]["input"].get("fallback_offer_ids")
        call(port, f"/v1/routing-policy?account_id={account}&project_id={project}", 200,
             method="PUT", headers=session, body={
                 "expected_revision": 0, "policy": {"allowed_providers": [PROVIDERS["cheap"], PROVIDERS["early"]]},
             })
        policy_filtered = complete(fast, "cheap")
        assert policy_filtered["quote"]["input"]["fallback_offer_ids"] == ["sort-early"]
        assert policy_filtered["quote"]["performance_window"]["applied"]
        assert any(candidate["offer_id"] == "sort-bulk" and candidate["reason"] == "provider_policy_excluded"
                   for candidate in policy_filtered["quote"]["candidates"])

        def project_sort_revision(revision, sort=None, enforce=False):
            policy = {} if sort is None else {"chat_provider_routing": {"sort": sort, "enforce": enforce}}
            updated, _ = call(port, f"/v1/routing-policy?account_id={account}&project_id={project}", 200,
                              method="PUT", headers=session, body={"expected_revision": revision, "policy": policy})
            assert updated["revision"] == revision + 1
            assert updated["policy"].get("chat_provider_routing") == policy.get("chat_provider_routing")

        call(port, f"/v1/routing-policy?account_id={account}", 400, method="PUT", headers=session,
             body={"expected_revision": 0, "policy": {"chat_provider_routing": {"sort": "throughput"}}})
        project_sort_revision(1, "throughput")

        def project_evidence(status, source, sort="throughput", credential=auth):
            evidence = {"source": source, "sort": sort}
            assert status["quote"]["routing"]["chat_provider_sort"] == evidence
            metadata, _ = call(port, f"/v1/generations/{status['id']}", 200, headers=credential)
            assert metadata["route"]["project_chat_sort"] == evidence
            return metadata["route"]

        inherited = complete(None, "bulk", path=RESPONSES)
        assert project_evidence(inherited, "project_default")["performance_sort_applied"]
        assert "provider_routing" not in inherited["quote"]
        assert not inherited["quote"]["input"].get("fallback_offer_ids")
        project_evidence(complete(None, "cheap", credential=sibling), "project_default", credential=sibling)
        project_evidence(complete(None, "cheap", **{"X-TokenCraft-Preferred-Providers": "cheapest"}), "request_preference")
        project_evidence(complete({"order": [PROVIDERS["cheap"]]}, "cheap"), "request_preference")
        affinity = "routing-default-affinity"
        sticky = complete(None, "cheap", affinity=affinity)
        project_evidence(sticky, "request_preference")
        assert sticky["quote"]["session_affinity"] == "no_recent_success"
        assert complete(None, "cheap", affinity=affinity)["quote"]["session_affinity"] == "applied"
        replay_key = token_hex(16)
        explicit = complete({"sort": "price"}, "cheap", idem=replay_key)
        project_evidence(explicit, "request_preference")
        project_evidence(complete({"performance_targets": targets}, "bulk"), "request_preference")

        project_sort_revision(2, "throughput", True)
        assert complete(None, "cheap", model=f"{MODEL}:floor", idem=shortcut_key)["id"] == floor["id"]
        complete(None, model=f"{MODEL}:floor", expected=403)
        project_evidence(complete(None, "bulk", model=f"{MODEL}:nitro"), "project_requirement")
        assert complete({"sort": "price"}, "cheap", idem=replay_key)["id"] == explicit["id"]
        complete({"sort": "price"}, expected=403)
        complete({"order": [PROVIDERS["bulk"]]}, expected=403)
        complete({"performance_targets": targets}, expected=403)
        complete(None, expected=403, **{"X-TokenCraft-Preferred-Providers": "cheapest"})
        required = complete(None, "bulk")
        project_evidence(required, "project_requirement")
        assert complete(None, "bulk", affinity=affinity)["quote"]["session_affinity"] == "routing_override"
        project_evidence(complete({"sort": "throughput", "only": [PROVIDERS["cheap"]]}, "cheap"), "project_requirement")

        fallback, headers = submit(CHAT, 200, headers={**auth, "Idempotency-Key": token_hex(16)},
                                   body={"models": [f"{MODEL}:nitro", f"{BACKUP}:nitro"], "messages": [{"role": "user", "content": PROMPT}],
                                         "max_completion_tokens": 32})
        assert fallback["choices"][0]["message"]["content"] == "bulk"
        fallback_status, _ = call(port, headers["Location"], 200, headers=auth)
        project_evidence(fallback_status, "project_requirement")
        assert fallback_status["quote"]["model_order"] == [MODEL, BACKUP]
        assert fallback_status["quote"]["chat_routing_shortcut"] == "nitro"
        assert "sort-backup" in fallback_status["quote"]["input"]["fallback_offer_ids"]

        batch_input = {"model": MODEL, "messages": [{"role": "user", "content": PROMPT}], "max_completion_tokens": 32}
        batch, _ = submit("/v1/chat/batches", (202, 200),
                          headers={**auth, "Idempotency-Key": token_hex(16)}, body={"requests": [
                              {"custom_id": "project-sort", "body": {**batch_input, "model": f"{MODEL}:nitro"}},
                              {"custom_id": "conflicting-sort", "body": {**batch_input, "model": f"{MODEL}:floor"}},
                          ]})
        accepted_row, blocked_row = batch["items"]
        assert blocked_row["error_code"] == "forbidden" and blocked_row["request_id"] is None
        wait_for_status(port, accepted_row, auth, "succeeded", 12)
        batch_status, _ = call(port, accepted_row["status_url"], 200, headers=auth)
        project_evidence(batch_status, "project_requirement")
        assert batch_status["quote"]["selected_offer_id"] == "sort-bulk"
        assert batch_status["quote"]["chat_routing_shortcut"] == "nitro"

        project_sort_revision(3, "price")
        preview, _ = call(port, f"/v1/requests/{inherited['id']}/route-preview", 200, headers=auth, method="POST", body={})
        assert preview["recorded"]["routing"]["chat_provider_sort"]["sort"] == "throughput"
        assert preview["current"]["routing"]["chat_provider_sort"] == {"sort": "price", "source": "project_default"}
        assert preview["current"]["selected_offer_id"] == "sort-cheap"
        project_sort_revision(4)
        assert "chat_provider_sort" not in complete(None, "cheap")["quote"]["routing"]
        # A newly visible exact model must not reinterpret an already admitted suffix request.
        catalog_data["offers"].append(dict(offer, id="sort-new-literal", model=f"{MODEL}:floor",
            local_binding="sort-early", provider=PROVIDERS["early"], quantization="bf16"))
        catalog.write_text(json.dumps(catalog_data))
        replay_port = loopback_port()
        before = {label: upstream.calls for label, upstream in servers.items()}
        with service("replay-routing-shortcut", [gateway], directory,
                     dict(env, API_GATEWAY_PORT=str(replay_port), TOKENCRAFT_PROCESS_ROLE="api"), lambda: ready(replay_port)):
            replayed, response_headers = call(replay_port, CHAT, 200, method="POST",
                headers={**auth, "Idempotency-Key": shortcut_key}, body={**batch_input, "model": f"{MODEL}:floor"})
            assert replayed["model"] == MODEL and replayed["id"] == floor["id"]
            assert response_headers["Location"] == f"/v1/requests/{floor['id']}"
        assert before == {label: upstream.calls for label, upstream in servers.items()}
    print("PASS scoped routing shortcuts, performance sorting, project policy, fallback, batches and replay across catalog changes")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-chat-performance-sort-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
