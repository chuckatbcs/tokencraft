"""Exercise durable response healing against synthetic structured-output providers."""

import argparse
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_stream_failover import CHAT, MODEL, RESPONSES, configure_chat
from smoke_workflow_contract import ComputeFixture, HOST, call, loopback_port, ready, rehearse, service


SCHEMA = {"name": "fixture", "strict": True, "schema": {
    "type": "object", "properties": {"x": {"type": "integer"}},
    "required": ["x"], "additionalProperties": False,
}}
FENCED = '```json\n{"x":1,}\n```'
HEALED = '{"x":1}'
VALID = ' { "x" : 1 } \n'


class HealingProvider(ComputeFixture):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and body["model"] == MODEL and not body["stream"]
        assert "response_healing" not in body
        assert body["response_format"] in ({"type": "json_object"}, {"type": "json_schema", "json_schema": SCHEMA})
        self.server.requests.append(body)
        text, reason = {
            "malformed": (FENCED, "stop"),
            "valid": (VALID, "stop"),
            "wrong-schema": ('```json\n{"x":"1",}\n```', "stop"),
            "truncated": ('{"x":', "length"),
        }[body["messages"][-1]["content"]]
        self.json_reply(200, {
            "id": "provider-healing-fixture", "model": MODEL,
            "choices": [{"message": {"content": text}, "finish_reason": reason}],
            "usage": {"prompt_tokens": 20, "completion_tokens": 6, "cost": 0.000000123},
        })


def verify(gateway, directory, settings, session, account, project):
    with ExitStack() as stack:
        primary, alternate = [stack.enter_context(serve(ThreadingHTTPServer((HOST, 0), HealingProvider))) for _ in range(2)]
        primary.requests, alternate.requests = [], []
        config = configure_chat(directory, primary.server_port)
        catalog_path, bindings_path = [Path(config[name]) for name in ("TOKENCRAFT_CORE_CATALOG", "TOKENCRAFT_LOCAL_CHAT_BINDINGS")]
        catalog, bindings = json.loads(catalog_path.read_text()), json.loads(bindings_path.read_text())
        offer, = catalog["offers"]
        offer["capabilities"] = [{"kind": "chat", "features": ["text_output", "structured_output"],
                                  "output": {"formats": ["json"]}}]
        catalog["offers"].append({**offer, "id": "alternate", "provider": "openrouter", "local_binding": "alternate",
                                  "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": 10_000,
                                              "usd_nanos_per_1000_output_tokens": 10_000}})
        catalog["offers"].append({**offer, "id": "plain-only", "model": "plain-only", "capabilities": []})
        bindings["bindings"][0]["reports_billed_usd"] = True
        bindings["bindings"].append({"name": "alternate", "endpoint": f"http://{HOST}:{alternate.server_port}{CHAT}"})
        catalog_path.write_text(json.dumps(catalog))
        bindings_path.write_text(json.dumps(bindings))

        port = loopback_port()
        env = dict(settings, **config, API_GATEWAY_PORT=str(port), TOKENCRAFT_PROCESS_ROLE="combined")
        stack.enter_context(service("response-healing", [gateway], directory, env, lambda: ready(port)))
        keys = f"/v1/projects/{project}/service-principals?account_id={account}"
        grant, _ = call(port, keys, 201, method="POST", headers=session, body={
            "name": "Response healing fixture", "scopes": ["requests:submit", "requests:read", "usage:read"],
        })
        auth = {"Authorization": f"Bearer {grant['token']}"}

        def chat_body(prompt):
            return {"model": MODEL, "messages": [{"role": "user", "content": prompt}],
                    "response_format": {"type": "json_object"}, "response_healing": True}

        def response_body(prompt):
            return {"model": MODEL, "input": prompt, "text": {"format": {"type": "json_schema", **SCHEMA}},
                    "response_healing": True}

        def send(body, key, status=200, *, path=CHAT, extra_headers=None):
            return call(port, path, status, method="POST", body=body, timeout=12,
                        headers={**auth, "Idempotency-Key": key, **(extra_headers or {})})

        def receipt(headers, outcome):
            result, _ = call(port, headers["Location"], 200, headers=auth)
            assert result["upstream"].get("response_healing") == outcome, result["upstream"]
            assert "```json" not in json.dumps(result)
            return result

        def generation(request, outcome):
            result, _ = call(port, f"/v1/generations/{request['id']}", 200, headers=auth)
            assert result["response_healing"] == outcome
            assert "```json" not in json.dumps(result)

        body = chat_body("malformed")
        healed, headers = send(body, "healing-durable")
        assert headers["TokenCraft-Response-Healing"] == "repaired"
        assert healed["choices"][0]["message"]["content"] == HEALED
        assert healed["choices"][0]["finish_reason"] == "stop" and healed["usage"]["total_tokens"] == 26
        repaired_request = receipt(headers, "repaired")
        assert repaired_request["upstream"]["reported_usd_nanos"] == "123"
        generation(repaired_request, "repaired")
        durable, _ = call(port, headers["Location"] + "/result", 200, headers=auth)
        assert durable["result"]["text"] == HEALED
        replay, replay_headers = send(body, "healing-durable")
        assert replay == healed and replay_headers["TokenCraft-Response-Healing"] == "repaired"
        assert replay_headers["TokenCraft-Request-Id"] == headers["TokenCraft-Request-Id"]
        send(dict(body, response_healing=False), "healing-durable", 409)
        assert len(primary.requests) == 1 and not alternate.requests

        failed, disabled = send(dict(body, response_healing=False), "healing-disabled", 502)
        assert failed["error"]["code"] == "provider_outcome_unconfirmed"
        assert "TokenCraft-Response-Healing" not in disabled
        receipt(disabled, None)
        omitted = {key: value for key, value in body.items() if key != "response_healing"}
        _, replay_disabled = send(omitted, "healing-disabled", 502)
        assert replay_disabled["TokenCraft-Request-Id"] == disabled["TokenCraft-Request-Id"]

        valid, valid_headers = send(chat_body("valid"), "healing-unchanged")
        assert valid["choices"][0]["message"]["content"] == VALID
        assert valid_headers["TokenCraft-Response-Healing"] == "unchanged"
        receipt(valid_headers, "unchanged")

        response, response_headers = send(response_body("malformed"), "healing-responses", path=RESPONSES)
        assert response["output"][0]["content"][0]["text"] == HEALED
        assert response["text"]["format"] == {"type": "json_schema", **SCHEMA}
        assert response_headers["TokenCraft-Response-Healing"] == "repaired"

        rejected = {**response_body("wrong-schema"), "provider": {"allow_fallbacks": True}}
        _, failed_headers = send(rejected, "healing-schema-invalid", 502, path=RESPONSES)
        request = receipt(failed_headers, "unrepairable")
        assert request["status"] == "failed" and request["upstream"]["error_code"] == "provider_structured_output_invalid"
        assert request["quote"]["input"]["fallback_offer_ids"] == ["alternate"]
        assert request["upstream"]["reported_usd_nanos"] == "123"
        assert request["upstream"]["input_tokens"] == 20 and request["upstream"]["output_tokens"] == 6
        generation(request, "unrepairable")

        incomplete, incomplete_headers = send(response_body("truncated"), "healing-no-truncation", path=RESPONSES)
        assert incomplete["status"] == "incomplete" and incomplete["incomplete_details"]["reason"] == "max_output_tokens"
        assert incomplete["output"][0]["content"][0]["text"] == '{"x":'
        assert incomplete_headers["TokenCraft-Response-Healing"] == "skipped"
        receipt(incomplete_headers, "skipped")

        cached, cache_headers = call(port, CHAT, 200, method="POST", body=body, timeout=12,
                                    headers={**auth, "X-TokenCraft-Cache": "true"})
        assert cached["choices"][0]["message"]["content"] == HEALED
        assert cache_headers["TokenCraft-Cache-Status"] == "BYPASS"
        assert cache_headers["TokenCraft-Request-Id"] != headers["TokenCraft-Request-Id"]

        send(dict(body, stream=True), "healing-reject-stream", 400)
        send(dict(body, response_format={"type": "text"}), "healing-reject-text", 400)
        send(dict(body, model="plain-only"), "healing-native-capability", 400)
        assert len(primary.requests) == 7 and not alternate.requests
        usage, _ = call(port, "/v1/usage", 200, headers=auth)
        assert usage["totals"]["requests"] == 7
        assert usage["totals"]["provider_reported_usd_nanos"] == "738"
        print("PASS durable opt-in repair, validation, unmodified/truncated output, billing and no provider retry", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-response-healing-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify)
