"""Exercise scoped Auto Code selection with disposable chat providers and PostgreSQL."""

import argparse
from contextlib import ExitStack
from datetime import UTC, datetime, timedelta
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
from urllib.parse import urlencode

from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_stream_failover import CHAT, RESPONSES
from smoke_workflow_contract import ComputeFixture, HOST, call, loopback_port, ready, rehearse, service


ROUTER = "auto-code"
PRIMARY, LEAN = "fixture-code-main", "fixture-code-lean"
PROMPT = "Describe a synthetic test case."
MESSAGES = [{"role": "user", "content": PROMPT}]
WORKLOAD = {"kind": "text", "max_input_tokens": 128, "max_output_tokens": 16}
CAP_HEADER = "X-TokenCraft-Max-Cost-Nanos"
BENCHMARK = "synthetic-code"
SCORE_FLOOR = {"series_id": BENCHMARK, "min_score_bps": 7800}


class CodingProvider(ComputeFixture):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and body["model"] == self.server.model
        self.server.sends += 1
        if self.server.throttle:
            return self.json_reply(429, {"error": {"message": "Synthetic capacity limit."}})
        identity = {"id": "coding-fixture", "model": self.server.model}
        if not body["stream"]:
            return self.json_reply(200, {**identity, "choices": [{
                "message": {"content": self.server.model}, "finish_reason": "stop",
            }], "usage": {"prompt_tokens": 8, "completion_tokens": 2, "cost": 0.0000042}})
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for choice in (
            {"index": 0, "delta": {"content": self.server.model}, "finish_reason": None},
            {"index": 0, "delta": {}, "finish_reason": "stop"},
        ):
            self.wfile.write(b"data: " + json.dumps({**identity, "choices": [choice]}).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")


def verify(gateway, directory, settings, session, account, project):
    catalog_path, bindings_path = directory / "coding-catalog.json", directory / "coding-bindings.json"
    offers, suppliers, bindings, scopes = {}, {}, [], {}
    rows = (
        ("reviewed", PRIMARY, "self_hosted", 1, 15_000, 60),
        ("lean", LEAN, "fixture_spare", 30, 500, 0),
        # Another binding exposes the same model, with cheaper rates and no review declaration.
        ("unreviewed", PRIMARY, "test_other", None, 0, 0),
    )
    with ExitStack() as services:
        for label, model, provider, priority, rate, retention in rows:
            upstream = services.enter_context(serve(ThreadingHTTPServer((HOST, 0), CodingProvider)))
            upstream.model, upstream.sends, upstream.throttle = f"upstream-{label}", 0, False
            suppliers[label] = upstream
            offers[label] = {
                "id": label, "model": model, "provider": provider, "adapter": "openai_compatible_chat",
                "local_binding": label, "upstream_model": upstream.model,
                "data_handling": {"retention_seconds": retention},
                "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": rate,
                            "usd_nanos_per_1000_output_tokens": rate},
            }
            if priority is not None:
                offers[label]["coding_priority"] = priority
                scopes[f"{provider}/openai_compatible_chat/{label}"] = {"account": account, "projects": [project]}
            bindings.append({"name": label, "endpoint": f"http://{HOST}:{upstream.server_port}{CHAT}",
                             "reports_billed_usd": True})

        today = datetime.now(UTC).date()
        coding = {"id": BENCHMARK, "source": "Synthetic evidence", "task": "Fixture code",
                  "metric": "Passed cases", "unit": "percent", "direction": "higher_is_better",
                  "as_of": today.isoformat(), "minimum": 0, "maximum": 100, "coding_quality": True,
                  "citation_url": "https://example.invalid/coding-fixture",
                  "scores": [{"model": PRIMARY, "value": 92}, {"model": LEAN, "value": 78.25}]}
        aged = {**coding, "id": "aged-code", "as_of": (today - timedelta(days=91)).isoformat()}
        unmarked = {**coding, "id": "general-evidence", "coding_quality": False}

        def publish():
            catalog_path.write_text(json.dumps({
                "version": 1, "offers": list(offers.values()), "connection_access": scopes,
                "benchmark_snapshot": {"version": 1, "series": [coding, aged, unmarked]},
            }))
            bindings_path.write_text(json.dumps({"version": 1, "bindings": bindings}))

        prepared = {**settings, "TOKENCRAFT_CORE_CATALOG": str(catalog_path),
                    "TOKENCRAFT_LOCAL_CHAT_BINDINGS": str(bindings_path)}

        def preflight(reason=None):
            result = subprocess.run([gateway, "catalog", "check-bindings", "--catalog", catalog_path],
                                    env={**os.environ, **prepared}, cwd=directory, capture_output=True, text=True, timeout=10)
            if reason:
                assert result.returncode and reason in result.stderr, result.stderr
            else:
                assert result.returncode == 0, result.stderr

        offers["lean"]["coding_priority"] = 101
        publish()
        preflight("coding_priority")
        offers["lean"]["coding_priority"] = 30
        offers["unreviewed"]["model"] = ROUTER
        publish()
        preflight("invalid or repeated offer ID or model")
        offers["unreviewed"]["model"] = PRIMARY
        coding["direction"] = "lower_is_better"
        publish()
        preflight("coding benchmark series")
        coding["direction"] = "higher_is_better"
        publish()
        preflight()

        def start(name, port, role):
            env = dict(prepared, API_GATEWAY_PORT=str(port), APP_BASE_URL=f"http://localhost:{port}", TOKENCRAFT_PROCESS_ROLE=role)
            return service(name, [gateway], directory, env, lambda: ready(port))

        def key(port, project_id, name, client=None):
            body = {"name": name, "scopes": ["requests:submit", "requests:read"]}
            if client is not None:
                body["client_ref"] = client
            issued, _ = call(port, f"/v1/projects/{project_id}/service-principals?account_id={account}", 201,
                             method="POST", headers=session, body=body)
            return issued["principal_id"], {"Authorization": "Bearer " + issued["token"]}

        chat = {"model": ROUTER, "messages": MESSAGES, "max_completion_tokens": 16}

        def send(port, idem, body=chat, *, status=200, path=CHAT, cap=3_000, credential=None):
            headers = {**(credential or auth), "Idempotency-Key": idem}
            if cap is not None:
                headers[CAP_HEADER] = str(cap)
            return call(port, path, status, method="POST", body=body, headers=headers, timeout=15)

        def quote(port, *, status=200, **fields):
            return call(port, "/v1/quotes/scoped", status, method="POST", headers=auth, body={
                "model": ROUTER, "workload": WORKLOAD, "max_total_usd_nanos": 3_000, **fields,
            })[0]

        first = loopback_port()
        with start("auto-code-original", first, "combined"):
            _, auth = key(first, project, "Coding route fixture")
            sibling, _ = call(first, f"/v1/projects?account_id={account}", 201, method="POST", headers=session,
                              body={"name": "Other project"})
            _, other = key(first, sibling["id"], "Unreviewed catalog only")
            visible, _ = call(first, "/v1/models?q=auto-code", 200, headers=auth)
            assert [model["id"] for model in visible["data"]] == [ROUTER]
            invisible, _ = call(first, "/v1/models?q=auto-code", 200, headers=other)
            assert not invisible["data"]
            public, _ = call(first, "/v1/catalog/models", 200)
            assert ROUTER not in {model["id"] for model in public["models"]}
            offers_url = f"/v1/catalog/models/{ROUTER}/offers"
            scoped, _ = call(first, offers_url, 200, headers=auth)
            assert {offer["id"]: (offer["model"], offer["coding_priority"]) for offer in scoped["offers"]} == {
                "reviewed": (PRIMARY, 1), "lean": (LEAN, 30),
            }
            call(first, offers_url, 404, headers=other)
            send(first, "private-coding-route", status=404, credential=other)

            required, _ = send(first, "coding-missing-cap", status=400, cap=None)
            assert required["error"]["param"].lower() == CAP_HEADER.lower()
            quote(first, status=400, max_total_usd_nanos=None)
            send(first, "coding-too-expensive", status=400, cap=0)
            send(first, "coding-invalid-session", {**chat, "session_id": "fixture with spaces"}, status=400)
            send(first, "coding-unsupported-chain", {"models": [ROUTER, PRIMARY], "messages": MESSAGES}, status=400)
            priced = quote(first)
            assert priced["selected_offer_id"] == "reviewed"
            assert [(item["offer_id"], item["coding_priority"]) for item in priced["candidates"]] == [("reviewed", 1), ("lean", 30)]
            compared, _ = call(first, "/v1/catalog/quotes/scoped", 200, method="POST", headers=auth,
                               body={"model": ROUTER, "workload": WORKLOAD, "max_total_usd_nanos": 3_000})
            selected = next(candidate for candidate in compared["candidates"] if candidate["selected"])
            assert selected["coding_priority"] == 1 and "offer_id" not in selected and "provider" not in selected
            affordable = quote(first, max_total_usd_nanos=125)
            assert affordable["selected_offer_id"] == "lean"
            assert next(item["reason"] for item in affordable["candidates"] if item["offer_id"] == "reviewed") == "above_cost_cap"

            original, original_headers = send(first, "coding-original")
            assert original["model"] == PRIMARY
            request, _ = call(first, original_headers["Location"], 200, headers=auth)
            assert request["active_model"] == PRIMARY and request["quote"]["input"]["model"] == ROUTER
            trace, _ = call(first, f"/v1/requests/{request['id']}/trace", 200, headers=auth)
            assert "coding priority 1" in json.dumps(trace)
            generation, _ = call(first, f"/v1/generations/{request['id']}", 200, headers=auth)
            assert generation["route"]["model"] == PRIMARY and generation["route"]["requested_model"] == ROUTER
            assert generation["route"]["coding_priority"] == 1
            assert generation["costs"]["provider_reported_usd_nanos"] == "4200"
            assert 125 < int(generation["costs"]["estimated_usd_nanos"]) <= 3_000
            capped, _ = send(first, "coding-cap-prefers-lean", cap=125)
            assert capped["model"] == LEAN
            zero_retention, _ = send(first, "coding-zero-retention", {**chat, "provider": {"zdr": True}})
            assert zero_retention["model"] == LEAN
            preferred, _ = send(first, "coding-provider-priority", {**chat, "provider": {"order": ["fixture_spare"]}})
            assert preferred["model"] == LEAN
            balanced, _ = send(first, "coding-balanced", {**chat, "provider": {"sort": "balanced"}})
            assert balanced["model"] == PRIMARY
            principal, restricted = key(first, project, "Lean model restriction")
            policy_path = f"/v1/projects/{project}/service-principals/{principal}/guardrail?account_id={account}"
            policy, _ = call(first, policy_path, 200, headers=session)
            call(first, policy_path, 200, method="PUT", headers=session, body={
                "expected_revision": policy["revision"], "guardrail": {"allowed_models": [LEAN]},
            })
            allowed, _ = send(first, "coding-model-guardrail", credential=restricted)
            assert allowed["model"] == LEAN

            specific, lean = suppliers["reviewed"], suppliers["lean"]
            specific.throttle = True
            before_lean = lean.sends
            send(first, "coding-fallback-disabled", {**chat, "provider": {"allow_fallbacks": False}}, status=502)
            assert lean.sends == before_lean
            responses = {"model": ROUTER, "input": PROMPT, "max_output_tokens": 16, "stream": True}
            streamed, switched = send(first, "coding-fallback-stream", responses, path=RESPONSES)
            assert b'"model":"fixture-code-lean"' in streamed and b"event: response.completed" in streamed
            receipt, _ = call(first, switched["Location"], 200, headers=auth)
            assert receipt["active_model"] == LEAN and receipt["provider"] == "fixture_spare"
            assert receipt["quote"]["input"]["fallback_offer_ids"] == ["lean"]
            switched_generation, _ = call(first, f"/v1/generations/{receipt['id']}", 200, headers=auth)
            assert switched_generation["route"]["coding_priority"] == 30 and switched_generation["route"]["offer_switches"] == 1
            assert suppliers["unreviewed"].sends == 0
            specific.throttle = False

            now = datetime.now(UTC)
            evidence_filters = {
                "account_id": account, "project_id": project,
                "from": (now - timedelta(minutes=15)).isoformat(),
                "to": (now + timedelta(minutes=1)).isoformat(),
            }

            def impact(port, status=200, credential=session, **filters):
                path = "/v1/operations/provider-impact?" + urlencode({**evidence_filters, **filters})
                return call(port, path, status, headers=credential)

            impact(first, 401, auth, provider="self_hosted")
            impact(first, 403, {**session, **auth}, provider="self_hosted")
            impact(first, 400, provider="self_hosted", before="fictional")
            other_impact, _ = impact(first, provider="self_hosted", project_id=sibling["id"])
            assert not other_impact["authorizations"]
            primary_evidence, headers = impact(first, provider="self_hosted", model=PRIMARY, offer_id="reviewed")
            assert headers["Cache-Control"] == "private, no-store"
            assert datetime.fromisoformat(primary_evidence["coverage_started_at"]) < now
            previous = next(row for row in primary_evidence["authorizations"] if row["request_id"] == receipt["id"])
            backup, _ = impact(first, provider="fixture_spare", model=LEAN, offer_id="lean")
            fallback_evidence = next(row for row in backup["authorizations"] if row["request_id"] == receipt["id"])
            assert previous["id"] != fallback_evidence["id"]
            assert previous["authorized_at"] < fallback_evidence["authorized_at"]
            assert fallback_evidence["offer_id"] == "lean" and fallback_evidence["project_id"] == project
            wrong_offer, _ = impact(first, provider="fixture_spare", offer_id="reviewed")
            assert not wrong_offer["authorizations"]
            first_page, _ = impact(first, provider="fixture_spare", limit=1)
            first_row, = first_page["authorizations"]
            second_page, _ = impact(first, provider="fixture_spare", limit=1, before=first_page["next_before"])
            next_row, = second_page["authorizations"]
            assert first_row["id"] != next_row["id"]
            upper_bound, _ = impact(first, provider="fixture_spare", to=fallback_evidence["authorized_at"])
            assert all(row["id"] != fallback_evidence["id"] for row in upper_bound["authorizations"])
            print("PASS provider impact tracks exact fallback authorizations, scoped filters, paging, and UTC boundaries")

            activity = "/v1/requests/router-activity?router=auto-code"
            report, _ = call(first, activity, 200, headers=auth)
            assert report["project_id"] == project and report["client_ref"] is None
            totals = {row["model"]: row for row in report["buckets"]}
            assert set(totals) == {PRIMARY, LEAN}
            assert totals[PRIMARY]["requests"] == 3 and totals[PRIMARY]["succeeded"] == 2
            assert totals[PRIMARY]["failed"] == 1 and totals[PRIMARY]["provider_reported_usd_nanos"] == "8400"
            assert totals[LEAN]["requests"] == 5 and totals[LEAN]["fell_back"] == 1
            assert totals[LEAN]["latest_request_id"] == receipt["id"]
            assert call(first, activity, 200, headers=other)[0]["buckets"] == []
            assert call(first, activity + "&client_ref=unattributed-other", 200, headers=auth)[0]["buckets"] == []
            assert call(first, "/v1/requests/router-activity?router=zero-rated", 200, headers=auth)[0]["buckets"] == []
            call(first, activity + "&from=2026-01-01", 400, headers=auth)
            call(first, activity + f"&project_id={sibling['id']}", 404, headers=auth)
            _, client_auth = key(first, project, "Private router client", client="coding:client")
            _, client_headers = send(first, "coding-bound-client", credential=client_auth)
            bound, _ = call(first, activity, 200, headers=client_auth)
            assert bound["client_ref"] == "coding:client"
            only, = bound["buckets"]
            assert only["requests"] == 1 and only["latest_request_id"] == client_headers["TokenCraft-Request-Id"]
            client_impact, _ = impact(first, provider="self_hosted", client_ref="coding:client")
            client_row, = client_impact["authorizations"]
            assert client_row["request_id"] == only["latest_request_id"] and client_row["client_ref"] == "coding:client"
            call(first, activity + "&client_ref=coding:other", 404, headers=client_auth)
            print("PASS router activity reports exact resolved routes, fallback, observed USD and visibility")

            scored = quote(first, coding_benchmark=SCORE_FLOOR)
            assert scored["selected_offer_id"] == "lean", scored
            assert scored["candidates"][0]["coding_benchmark"] == {
                "series_id": BENCHMARK, "score_bps": 7825, "as_of": today.isoformat(),
            }
            assert quote(first, coding_benchmark={**SCORE_FLOOR, "min_score_bps": 7826})["selected_offer_id"] == "reviewed"
            assert quote(first, coding_benchmark={**SCORE_FLOOR, "min_score_bps": 10001}, status=400)
            for series in ("aged-code", "general-evidence", "unlisted"):
                missing = quote(first, coding_benchmark={**SCORE_FLOOR, "series_id": series})
                assert missing["selected_offer_id"] is None
                assert {item["reason"] for item in missing["candidates"]} == {"coding_benchmark_unavailable"}
            send(first, "coding-floor-scoped", {**chat, "coding_benchmark": SCORE_FLOOR}, credential=other, status=404)
            send(first, "coding-floor-concrete", {**chat, "model": PRIMARY, "coding_benchmark": SCORE_FLOOR}, status=400)
            scored_body = {**chat, "coding_benchmark": SCORE_FLOOR}
            scored_chat, scored_headers = send(first, "coding-floor", scored_body)
            assert scored_chat["model"] == LEAN
            scored_id = scored_headers["TokenCraft-Request-Id"]
            metadata, _ = call(first, f"/v1/generations/{scored_id}", 200, headers=auth)
            assert metadata["route"]["coding_benchmark"] == scored["candidates"][0]["coding_benchmark"]
            lean.throttle = True
            switched, switched_headers = send(first, "coding-floor-fallback", scored_body)
            assert switched["model"] == PRIMARY
            switched_id = switched_headers["TokenCraft-Request-Id"]
            metadata, _ = call(first, f"/v1/generations/{switched_id}", 200, headers=auth)
            assert metadata["route"]["offer_switches"] == 1
            assert metadata["route"]["coding_benchmark"]["score_bps"] == 9200
            lean.throttle = False
            above_lean = {**responses, "coding_benchmark": {**SCORE_FLOOR, "min_score_bps": 9000}}
            stream, _ = send(first, "coding-floor-responses", above_lean, path=RESPONSES)
            assert b'"model":"fixture-code-main"' in stream and b"event: response.completed" in stream
            specific.throttle = True
            before_lean = lean.sends
            send(first, "coding-floor-no-fallback", {**chat, "coding_benchmark": above_lean["coding_benchmark"]}, status=502)
            assert lean.sends == before_lean
            specific.throttle = False

        queued_port = loopback_port()
        queued = []
        with start("auto-code-queue", queued_port, "api"):
            for offer, provider in (("reviewed", "self_hosted"), ("lean", "fixture_spare")):
                signed = quote(queued_port, provider=provider)
                assert signed["selected_offer_id"] == offer
                receipt, _ = call(queued_port, "/v1/requests", 202, method="POST",
                                  headers={**auth, "Idempotency-Key": f"coding-queued-{offer}"},
                                  body={"quote_id": signed["id"], "input": signed["input"], "messages": MESSAGES})
                queued.append(receipt)
            signed = quote(queued_port, coding_benchmark=SCORE_FLOOR, provider="fixture_spare")
            assert signed["selected_offer_id"] == "lean"
            receipt, _ = call(queued_port, "/v1/requests", 202, method="POST",
                              headers={**auth, "Idempotency-Key": "coding-queued-floor"},
                              body={"quote_id": signed["id"], "input": signed["input"], "messages": MESSAGES})
            queued.append(receipt)

        # Changes occur with the API-only replica stopped, before any worker can claim.
        del offers["reviewed"]["coding_priority"]
        offers["lean"]["pricing"]["usd_nanos_per_1000_input_tokens"] = 20_000
        coding["scores"][1]["value"] = 77
        publish()
        counts = {label: upstream.sends for label, upstream in suppliers.items()}
        updated = loopback_port()
        with start("auto-code-reconfigured", updated, "combined"):
            for receipt, error in zip(queued, ("provider_auto_code_offer_unavailable", "provider_auto_code_estimate_changed",
                                               "provider_auto_code_coding_benchmark_changed"), strict=True):
                failed = wait_for_status(updated, receipt, auth, "failed", 12)
                assert failed["upstream"]["error_code"] == error, failed
            replayed, replay_headers = send(updated, "coding-original")
            assert replayed == original and replay_headers["Location"] == original_headers["Location"]
            replayed, replay_headers = send(updated, "coding-floor", scored_body)
            assert replayed == scored_chat and replay_headers["Location"] == scored_headers["Location"]
            assert {label: upstream.sends for label, upstream in suppliers.items()} == counts
            for provider in ("self_hosted", "fixture_spare"):
                after_fence, _ = impact(updated, provider=provider)
                assert {row["request_id"] for row in after_fence["authorizations"]}.isdisjoint(
                    {request["id"] for request in queued}
                )

    print("PASS Auto Code scopes reviewed bindings, respects caps and policy, and preserves safe fallback and replay")
    print("PASS Auto Code filters by fresh coding scores, chooses by estimate, and fences queued sends after score withdrawal")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-auto-code-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
