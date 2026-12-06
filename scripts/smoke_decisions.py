"""Verify bounded decisions, scoped reads, durable replays, and provider billing."""

import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic, sleep

from smoke_cell_faults import serve
from smoke_stream_failover import CHAT, MODEL, configure_chat
from smoke_workflow_contract import ComputeFixture, HOST, call, loopback_port, ready, rehearse, service


DECISIONS = "/v1/decisions"
PRIVATE_INPUT = "Private synthetic context. Assess the requested question."


class DecisionProvider(ComputeFixture):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and body["model"] == MODEL and not body["stream"]
        assert "decision" not in body and "tools" not in body and "response_healing" not in body
        self.server.requests.append(body)
        reason = "stop"
        if "response_format" not in body:
            text = "Ordinary fixture response."
        else:
            fmt = body["response_format"]
            assert fmt["type"] == "json_schema" and fmt["json_schema"]["strict"] is True
            schema = fmt["json_schema"]["schema"]
            assert schema["required"] == ["answer"] and schema["additionalProperties"] is False
            data = json.loads(body["messages"][-1]["content"])
            assert data["input"] == PRIVATE_INPUT
            question = data["question"]
            rule = schema["properties"]["answer"]
            if question == "Boolean fixture?":
                assert rule == {"type": "boolean"}
                text = '{"answer":false}'
            elif question.startswith("Score"):
                assert rule == {"type": "integer", "minimum": -2, "maximum": 2}
                text = '{"answer":3}' if question == "Score outside?" else '{"answer":-2}'
            else:
                assert rule == {"type": "string", "enum": ["keep", "review"]}
                text = {"Choose fixture?": '{"answer":"review"}',
                        "Wrong fixture?": '{"answer":"send"}',
                        "Broken fixture?": '{"answer":"review"',
                        "Truncated fixture?": '{"answer":"review"}'}[question]
                if question == "Truncated fixture?":
                    reason = "length"
        self.json_reply(200, {
            "id": "provider-decision-fixture", "model": MODEL,
            "choices": [{"message": {"content": text}, "finish_reason": reason}],
            "usage": {"prompt_tokens": 20, "completion_tokens": 6, "cost": 0.000000123},
        })


def verify(gateway, directory, settings, session, account, project):
    with serve(ThreadingHTTPServer((HOST, 0), DecisionProvider)) as provider:
        provider.requests = []
        config = configure_chat(directory, provider.server_port)
        catalog_path, binding_path = [Path(config[name]) for name in ("TOKENCRAFT_CORE_CATALOG", "TOKENCRAFT_LOCAL_CHAT_BINDINGS")]
        catalog, bindings = json.loads(catalog_path.read_text()), json.loads(binding_path.read_text())
        offer, = catalog["offers"]
        offer["pricing"].update(usd_nanos_per_1000_input_tokens=1000, usd_nanos_per_1000_output_tokens=1000)
        catalog["offers"].append({**offer, "id": "plain-only", "model": "plain-only"})
        offer["capabilities"] = [{"kind": "chat", "features": ["text_output", "structured_output"],
                                  "output": {"formats": ["json"]}}]
        bindings["bindings"][0]["reports_billed_usd"] = True
        catalog_path.write_text(json.dumps(catalog))
        binding_path.write_text(json.dumps(bindings))
        archive = directory / "decision-archive"
        archive.mkdir(mode=0o700)
        port = loopback_port()
        env = dict(settings, **config, API_GATEWAY_PORT=str(port), TOKENCRAFT_PROCESS_ROLE="combined",
                   TOKENCRAFT_CHAT_ARCHIVE_DIR=str(archive))
        with service("decisions", [gateway], directory, env, lambda: ready(port)):
            def key(client, scopes):
                grant, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                                method="POST", headers=session,
                                body={"name": client, "client_ref": client, "scopes": scopes})
                return {"Authorization": f"Bearer {grant['token']}"}

            auth = key("decision-client", ["requests:submit", "requests:read", "usage:read"])
            sibling = key("decision-sibling", ["requests:read"])
            submit_only = key("decision-writer", ["requests:submit"])
            body = {"model": MODEL, "input": PRIVATE_INPUT, "question": "Choose fixture?",
                    "answer": {"type": "choice", "options": ["keep", "review"]}, "app_ref": "decisions-fixture"}

            def send(payload, idem, status=202, *, headers=auth):
                return call(port, DECISIONS, status, method="POST", body=payload,
                            headers={**headers, "Idempotency-Key": idem})

            def read(receipt, status):
                deadline = monotonic() + 12
                while monotonic() < deadline:
                    value, _ = call(port, receipt["decision_url"], 200, headers=auth)
                    if value["status"] in {"failed", "succeeded", "awaiting_reconciliation", "canceled"}:
                        break
                    assert "answer" not in value
                    sleep(0.1)
                assert value["status"] == status, value
                assert value["provider_reported_usd_nanos"] == "123" and value["cost_state"] == "provider_reported"
                assert value["usage"] == {"input_tokens": 20, "output_tokens": 6}
                assert int(value["estimated_usd_nanos"]) > 0
                return value

            first, headers = send(body, "decision-unchanged-intent")
            assert headers["Location"] == first["decision_url"] and headers["TokenCraft-Request-Id"] == first["id"]
            success = read(first, "succeeded")
            assert success["answer"] == {"type": "choice", "value": "review"}
            assert success["answer_spec"] == body["answer"] and success["model"] == MODEL
            assert send(body, "decision-unchanged-intent", 200)[0] == first
            send(dict(body, question="Wrong fixture?"), "decision-unchanged-intent", 409)
            recovered, _ = call(port, "/v1/requests/receipt", 200,
                                headers={**auth, "Idempotency-Key": "decision-unchanged-intent"})
            assert recovered["id"] == first["id"] and len(provider.requests) == 1
            call(port, first["decision_url"], 404, headers=sibling)
            call(port, first["decision_url"], 403, headers=submit_only)
            call(port, first["decision_url"] + "?client_ref=decision-sibling", 404, headers=auth)
            receipt, _ = call(port, first["status_url"], 200, headers=auth)
            assert receipt["quote"]["decision"] == body["answer"] and PRIVATE_INPUT not in json.dumps(receipt)
            history, _ = call(port, first["status_url"] + "/content", 200, headers=auth)
            assert json.loads(history["input"]["messages"][-1]["content"])["input"] == PRIVATE_INPUT

            boolean = {**body, "question": "Boolean fixture?", "answer": {"type": "boolean"}}
            score = {**body, "question": "Score fixture?", "answer": {"type": "score", "min": -2, "max": 2}}
            assert read(send(boolean, "decision-boolean")[0], "succeeded")["answer"] == {"type": "boolean", "value": False}
            assert read(send(score, "decision-score")[0], "succeeded")["answer"] == {"type": "score", "value": -2}

            failures = [dict(body, question=question) for question in ("Wrong fixture?", "Broken fixture?", "Truncated fixture?")]
            failures.append(dict(score, question="Score outside?"))
            for index, payload in enumerate(failures):
                key_name = f"decision-rejected-{index}"
                rejected, _ = send(payload, key_name)
                result = read(rejected, "failed")
                assert "answer" not in result and result["error_code"] == "provider_decision_invalid"
                assert send(payload, key_name, 200)[0] == rejected
                call(port, rejected["status_url"] + "/result", 404, headers=auth)

            send(dict(body, max_total_usd_nanos=0), "decision-price-cap", 400)
            send(dict(body, model="plain-only"), "decision-capability", 400)
            send(dict(body, answer={"type": "choice", "options": ["keep", "keep"]}), "decision-duplicate-options", 400)
            send(dict(body, input="x" * 4097), "decision-input-bound", 400)
            assert len(provider.requests) == 7

            ordinary, _ = call(port, CHAT, 200, method="POST", headers=auth,
                               body={"model": MODEL, "messages": [{"role": "user", "content": "Ordinary request."}]})
            call(port, f"{DECISIONS}/{ordinary['id']}", 404, headers=auth)
            call(port, f"/v1/projects/{project}/requests/{first['id']}/content?account_id={account}",
                 200, method="DELETE", headers=session)
            expired, _ = call(port, first["decision_url"], 410, headers=auth)
            assert expired["error"]["code"] == "decision_result_unavailable"
            assert read(send(boolean, "decision-boolean", 200)[0], "succeeded")["answer"]["value"] is False
            totals, _ = call(port, "/v1/usage", 200, headers=auth)
            assert totals["totals"]["requests"] == len(provider.requests) == 8
            assert totals["totals"]["provider_reported_usd_nanos"] == "984"
            print("PASS strictly validated choices, booleans and scores, scoped reads, durable replay, and original billing", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-decisions-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify)
