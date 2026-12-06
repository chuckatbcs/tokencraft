"""Exercise scoped tool-call observation and routing on a synthetic provider."""

import argparse
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory
from time import sleep

from smoke_cell_faults import serve
from smoke_multimodal_chat import Fixture, USAGE
from smoke_provider_throttle import database_fixture
from smoke_stream_failover import CHAT, MODEL, RESPONSES
from smoke_workflow_contract import HOST, call, command, ready, rehearse, service


PROVIDERS = {"cheap": "self_hosted", "careful": "openrouter"}
SORT = {"sort": "tool_quality"}


def tool(property_name="bin", field=None):
    return {
        "type": "function", "function": {"name": "sort_parcel", "parameters": {
            "type": "object", "properties": {property_name: field or {"type": "integer"}},
            "required": [property_name], "additionalProperties": False,
        }},
    }


class QualityFixture(Fixture):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and request["model"] == MODEL
        mode = self.server.mode
        self.server.calls += 1
        if mode == "plain":
            return self.buffered("The parcel is ready.")

        arguments = {"malformed": "{", "schema": '{"bin":"short"}'}.get(mode, '{"bin":3}')
        name = "unlisted_tool" if mode == "unknown" else "sort_parcel"
        tool_call = {"id": "call_parcel", "type": "function", "function": {"name": name, "arguments": arguments}}
        if not request["stream"]:
            body = json.dumps({
                "id": "quality-reply", "model": MODEL, "usage": USAGE,
                "choices": [{"index": 0, "finish_reason": "tool_calls",
                             "message": {"role": "assistant", "content": None, "tool_calls": [tool_call]}}],
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.frame({"tool_calls": [{**tool_call, "index": 0}]})
        if mode != "partial":
            self.frame({}, "tool_calls")
            self.frame(None, usage=USAGE)
            self.wfile.write(b"data: [DONE]\n\n")
            self.wfile.flush()


def seed(directory, psql, pg_env, cheap, careful):
    sql = directory / "quality-samples.sql"
    sql.write_text("""
        WITH samples AS MATERIALIZED (
            SELECT 'req_3' || lpad((donor.sequence_offset + n)::text, 25, '0') AS id,
                   r.account_id, r.project_id, r.actor_id, r.client_ref, r.model, r.offer_id, r.provider,
                   r.quote, r.adapter, r.estimated_usd_nanos, p.binding_digest, p.upstream_model,
                   p.tool_quality_cohort, p.tool_quality_outcome, statement_timestamp() - interval '3 seconds' AS sent
            FROM (VALUES (0, :'cheap'), (20, :'careful')) AS donor(sequence_offset, id)
            JOIN gateway_requests r ON r.id = donor.id
            JOIN gateway_provider_runs p ON p.request_id = r.id
            CROSS JOIN generate_series(1, 20) n
        ), added AS (
            INSERT INTO gateway_requests (
                id, account_id, project_id, actor_id, idempotency_digest, intent_digest, client_ref,
                model, offer_id, provider, quote, adapter, estimated_usd_nanos, created_at,
                dispatched_at, provider_submit_started_at, succeeded_at
            )
            SELECT id, account_id, project_id, actor_id, lpad(id, 64, '0'), repeat('9', 64), client_ref,
                   model, offer_id, provider, quote, adapter, estimated_usd_nanos, sent - interval '1 second',
                   sent, sent, sent + interval '1 second'
            FROM samples RETURNING id
        )
        INSERT INTO gateway_provider_runs (
            request_id, binding_digest, upstream_model, upstream_handle, tool_quality_cohort, tool_quality_outcome
        )
        SELECT id, binding_digest, upstream_model, 'quality-' || id, tool_quality_cohort, tool_quality_outcome
        FROM added JOIN samples USING (id);
    """, encoding="utf-8")
    command(*psql, "-v", f"cheap={cheap}", "-v", f"careful={careful}", "-f", sql, cwd=directory, env=pg_env)


def verify(gateway, directory, settings, session, account, project):
    psql, pg_env, _ = database_fixture(directory, settings)
    with ExitStack() as services:
        suppliers, offers, bindings = {}, [], []
        for i, (label, provider) in enumerate(PROVIDERS.items(), start=1):
            supplier = services.enter_context(serve(ThreadingHTTPServer((HOST, 0), QualityFixture)))
            supplier.mode = "valid"
            supplier.calls = 0
            suppliers[label] = supplier
            offer = f"quality-{label}"
            bindings.append({"name": offer, "endpoint": f"http://{HOST}:{supplier.server_port}{CHAT}"})
            offers.append({
                "id": offer, "provider": provider, "model": MODEL, "upstream_model": MODEL,
                "adapter": "openai_compatible_chat", "local_binding": offer,
                "capabilities": [{"kind": "chat", "features": ["text_output", "tool_calls"], "output": {"formats": ["json"]}}],
                "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": i * 1000, "usd_nanos_per_1000_output_tokens": i * 1000},
            })
        catalog, binding_file = directory / "quality-catalog.json", directory / "quality-bindings.json"
        catalog.write_text(json.dumps({"version": 1, "offers": offers}))
        binding_file.write_text(json.dumps({"version": 1, "bindings": bindings}))
        port = int(settings["API_GATEWAY_PORT"])
        env = dict(settings, TOKENCRAFT_PROCESS_ROLE="combined", TOKENCRAFT_CORE_CATALOG=str(catalog),
                   TOKENCRAFT_LOCAL_CHAT_BINDINGS=str(binding_file))
        services.enter_context(service("tool-quality", [gateway], directory, env, lambda: ready(port)))

        def credential(client):
            result, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}",
                             201, method="POST", headers=session, body={
                                 "name": client, "client_ref": client, "scopes": ["requests:read", "requests:submit"],
                             })
            return {"Authorization": "Bearer " + result["token"]}

        auth = credential("quality-client")
        sibling = credential("quality-sibling")

        def complete(provider, *, mode=None, expected=200, label="cheap", user=auth, idem=None, path=CHAT, **extra):
            if mode is not None:
                suppliers[label].mode = mode
            prompt = "Sort the synthetic parcel."
            body = {"model": MODEL, "provider": provider}
            if path == CHAT:
                body.update(tools=[tool()], max_completion_tokens=64, messages=[{"role": "user", "content": prompt}])
            else:
                body.update(tools=[{"type": "function", **tool()["function"]}], max_output_tokens=64, input=prompt)
            body.update(extra)
            headers = {**user, "Idempotency-Key": idem or token_hex(16)}
            for _ in range(4):
                output, response = call(port, path, (expected, 429), method="POST", body=body, headers=headers, timeout=12)
                error = output.get("error") if isinstance(output, dict) else None
                if error and error["code"] == "submission_rate_limit":
                    pause = int(response["Retry-After"])
                    assert 1 <= pause <= 5, output
                    sleep(pause)
                    continue
                break
            else:
                raise AssertionError("Fixture exceeded the bounded admission retry")
            status = call(port, response["Location"], 200, headers=user)[0] if response["Location"] else None
            return status, output

        def pin(label):
            return {"only": [PROVIDERS[label]], "allow_fallbacks": False}

        def observed(status):
            request_id = status["id"]
            return command(*psql, "-At", "-c", f"""
                SELECT coalesce(tool_quality_outcome, 'missing') FROM gateway_provider_runs
                WHERE request_id = '{request_id}'
            """, cwd=directory, env=pg_env)

        def scoped_history(label, user=auth):
            url = f"/v1/catalog/models/{MODEL}/offers/quality-{label}/performance?range=7d"
            report, _ = call(port, url, 200, headers=user)
            assert "sort_parcel" not in json.dumps(report) and "tool_quality_cohort" not in json.dumps(report)
            return [bucket["tool_quality"] for bucket in report["buckets"] if "tool_quality" in bucket]

        invalid, _ = complete(pin("cheap"), mode="malformed")
        valid, _ = complete(pin("careful"), mode="valid", label="careful")
        assert observed(invalid) == "malformed_arguments"
        assert observed(valid) == "valid"
        incomplete, _ = complete(pin("cheap"), mode="partial", stream=True)
        assert observed(incomplete) == "missing"
        unknown, _ = complete(pin("cheap"), mode="unknown", expected=502)
        assert observed(unknown) == "unknown_tool"
        wrong, _ = complete(pin("cheap"), mode="schema")
        assert observed(wrong) == "contract_violation"
        plain, _ = complete(pin("cheap"), mode="plain")
        assert observed(plain) == "missing"
        required, _ = complete(pin("cheap"), mode="plain", expected=502, tool_choice="required")
        assert observed(required) == "contract_violation"
        unsupported, _ = complete(pin("cheap"), mode="valid", tools=[tool(field={"type": "string", "pattern": "^test$"})])
        assert observed(unsupported) == "missing"
        finished, body = complete(pin("careful"), mode="valid", label="careful", stream=True)
        assert b"data: [DONE]" in body and observed(finished) == "valid"
        assert sum(bucket["unknown_tool"] for bucket in scoped_history("cheap")) == 1
        assert sum(bucket["contract_violation"] for bucket in scoped_history("cheap")) == 2
        assert scoped_history("cheap", sibling) == []
        sparse, _ = complete(SORT, mode="malformed", idem="quality-sparse")
        assert sparse["quote"]["selected_offer_id"] == "quality-cheap"
        assert sparse["quote"]["performance_window"]["applied"] is False

        seed(directory, psql, pg_env, invalid["id"], valid["id"])
        selected, _ = complete(SORT, idem="quality-ranked")
        assert selected["quote"]["selected_offer_id"] == "quality-careful"
        assert selected["quote"]["performance_window"]["applied"] is True
        assert selected["quote"]["input"]["fallback_offer_ids"] == ["quality-cheap"]
        good, bad = selected["quote"]["candidates"]
        assert good["tool_quality"]["valid_bps"] == 10_000
        assert bad["tool_quality"]["malformed_arguments"] >= 20
        assert bad["tool_quality"]["valid_bps"] < 10_000
        assert any(bucket["valid_bps"] == 10_000 for bucket in scoped_history("careful"))
        metadata, _ = call(port, f"/v1/generations/{selected['id']}", 200, headers=auth)
        assert metadata["route"]["requested_performance_sort"] == "tool_quality"
        assert metadata["route"]["performance_sort_applied"] is True
        trace, _ = call(port, f"/v1/requests/{selected['id']}/trace", 200, headers=auth)
        route, = [step for step in trace["evidence"]["steps"] if step["id"] == "routing"]
        assert {"label": "Ranking", "value": "Observed tool-call validity"} in route["attributes"]
        response, body = complete(SORT, path=RESPONSES, stream=True)
        assert response["quote"]["selected_offer_id"] == "quality-careful"
        assert b"event: response.completed" in body and observed(response) == "valid"
        ordinary, _ = complete(None)
        assert ordinary["quote"]["selected_offer_id"] == "quality-cheap"
        bound, _ = complete({**SORT, **pin("cheap")})
        assert bound["quote"]["selected_offer_id"] == "quality-cheap"
        for options in ({"user": sibling}, {"tools": [tool("box")]}):
            scoped, _ = complete(SORT, **options)
            assert scoped["quote"]["selected_offer_id"] == "quality-cheap"
            assert scoped["quote"]["performance_window"]["applied"] is False
        calls_before = sum(supplier.calls for supplier in suppliers.values())
        assert complete(SORT, idem="quality-sparse")[0]["id"] == sparse["id"]
        assert complete(SORT, idem="quality-ranked")[0]["id"] == selected["id"]
        conflict = complete({**SORT, "order": ["openrouter"]}, expected=400)[1]["error"]
        assert (conflict["code"], conflict["param"]) == ("conflicting_parameters", "provider.sort"), conflict
        assert complete(SORT, expected=400, tools=[])[1]["error"]["param"] == "provider.sort"
        assert sum(supplier.calls for supplier in suppliers.values()) == calls_before
    print("PASS scoped buffered and streamed tool-call evidence, sample floor, eligible ranking and replay")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-tool-quality-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
