"""Exercise compatible inline routing metadata with a disposable provider and database."""

import argparse
import json
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import eventually, serve
from smoke_multimodal_chat import post_stream
from smoke_stream_failover import CHAT, MODEL, RESPONSES, InferenceRequest, configure_chat
from smoke_workflow_contract import HOST, assert_private_response, call, ready, rehearse, service


HEADER = "X-TokenCraft-Routing-Metadata"
FIELD = "tokencraft_metadata"
PROMPT = "Synthetic private prompt, excluded from route evidence."


class Provider(InferenceRequest):
    def do_POST(self):
        incoming = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.sends += 1
        assert FIELD not in incoming and HEADER not in self.headers
        if not incoming["stream"]:
            self.buffered()
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.frame("first")
        self.frame("second", "stop", {"prompt_tokens": 8, "completion_tokens": 2})
        self.wfile.write(b"data: [DONE]\n\n")


def verify(gateway, directory, settings, session, account, project):
    port = int(settings["API_GATEWAY_PORT"])
    project_path = f"/v1/projects/{project}"
    query = f"?account_id={account}"
    chat = {"model": MODEL, "messages": [{"role": "user", "content": PROMPT}], "max_completion_tokens": 32}
    responses = {"model": MODEL, "input": PROMPT, "max_output_tokens": 32}
    opt_in = {HEADER: "enabled"}

    with serve(ThreadingHTTPServer((HOST, 0), Provider)) as provider:
        provider.sends = 0
        env = dict(settings, **configure_chat(directory, provider.server_port), TOKENCRAFT_PROCESS_ROLE="combined")
        catalog_file = Path(env["TOKENCRAFT_CORE_CATALOG"])
        catalog = json.loads(catalog_file.read_text())
        offer, = catalog["offers"]
        offer["data_handling"] = {"retention_seconds": 0}
        offer["pricing"].update(usd_nanos_per_1000_input_tokens=1000000, usd_nanos_per_1000_output_tokens=1000000)
        catalog_file.write_text(json.dumps(catalog))

        with service("inline-routing", [gateway], directory, env, lambda: ready(port)):
            def issue(client, project_id=project, scopes=("requests:submit", "requests:read")):
                issued, _ = call(port, f"/v1/projects/{project_id}/service-principals{query}", 201, method="POST", headers=session,
                                 body={"name": "Inline fixture", "client_ref": client, "scopes": list(scopes), "attach": False})
                return issued["principal_id"], {"Authorization": "Bearer " + issued["token"]}

            principal, auth = issue("inline:client")
            _, other_client = issue("inline:other")
            _, no_submit = issue("inline:client", scopes=("requests:read",))
            sibling, _ = call(port, "/v1/projects" + query, 201, method="POST", headers=session, body={"name": "Inline sibling"})
            _, other_project = issue("inline:client", sibling["id"])
            guard = f"{project_path}/service-principals/{principal}/guardrail{query}"
            call(port, guard, 200, method="PUT", headers=session, body={"expected_revision": 0, "guardrail": {
                "allowed_models": [MODEL], "data_requirements": {"max_retention_seconds": 0},
            }})

            def post(path, body, key, expect=200, *, headers=None, caller=auth):
                value, result_headers = call(port, path, expect, method="POST", body=body,
                    headers={**caller, "Idempotency-Key": key, **(headers or {})}, timeout=12)
                assert_private_response(result_headers)
                return value, result_headers["TokenCraft-Request-Id"]

            def evidence(value, stage, *, estimate=False):
                metadata = value[FIELD]
                assert metadata["stage"] == stage and metadata["model_selection"] == "explicit"
                assert metadata["service_tier"] == "default"
                assert metadata["guardrails"] == {"principal_guardrail": True, "credential_guardrail": False,
                                                 "data_requirements": True, "estimate_cap": estimate}
                if stage == "admission":
                    assert "offer_switches" not in metadata and "same_offer_retries" not in metadata
                else:
                    assert metadata["offer_switches"] == 0 and metadata["same_offer_retries"] == 0
                raw = json.dumps(metadata)
                assert all(marker not in raw for marker in (PROMPT, MODEL, "upstream-fixture", account, project, principal, "inline:client"))
                return metadata

            standard, request_id = post(CHAT, chat, "inline-chat")
            assert FIELD not in standard
            sends = provider.sends
            enabled, replay = post(CHAT, chat, "inline-chat", headers=opt_in)
            assert replay == request_id and provider.sends == sends
            evidence(enabled, "terminal")
            assert {key: value for key, value in enabled.items() if key != FIELD} == standard
            disabled, replay = post(CHAT, chat, "inline-chat", headers={HEADER: "disabled"})
            assert disabled == standard and replay == request_id
            configured, _ = post(CHAT,
                {**chat, "provider": {"sort": "latency"}}, "inline-chat-target", headers={**opt_in, "X-TokenCraft-Max-Cost-Nanos": "1000000000"})
            route = evidence(configured, "terminal", estimate=True)
            assert route["requested_provider_sort"] == "latency" and route["performance_sort_applied"] is False

            result, _ = post(RESPONSES, responses, "inline-responses", headers=opt_in)
            evidence(result, "terminal")

            _, chat_events = post_stream(port, {**auth, **opt_in}, "inline-chat-stream", {**chat, "stream": True}, CHAT)
            assert chat_events[-1] == "[DONE]"
            [final_chat_event] = [event for event in chat_events if isinstance(event, dict) and FIELD in event]
            assert final_chat_event["choices"][0]["finish_reason"] == "stop"
            evidence(final_chat_event, "terminal")
            responses_id, events = post_stream(port, {**auth, **opt_in}, "inline-responses-stream", {**responses, "stream": True}, RESPONSES)
            [final] = [event["response"] for event in events if isinstance(event, dict) and FIELD in event.get("response", {})]
            assert final["status"] == "completed"
            evidence(final, "terminal")
            replay_id, legacy_events = post_stream(port, auth, "inline-responses-stream", {**responses, "stream": True}, RESPONSES)
            assert replay_id == responses_id and len(legacy_events) == len(events)
            assert all(FIELD not in event.get("response", {}) for event in legacy_events if isinstance(event, dict))

            queued, admitted = post(RESPONSES, {**responses, "background": True}, "inline-background", 202, headers=opt_in)
            evidence(queued, "admission")
            response_url = queued["response_url"]
            eventually(lambda: call(port, response_url, 200, headers=auth)[0]["status"] == "completed", "background result completes")
            plain, bare_headers = call(port, response_url, 200, headers=auth)
            enriched, enriched_headers = call(port, response_url, 200, headers={**auth, **opt_in})
            evidence(enriched, "terminal")
            assert FIELD not in plain and enriched_headers["ETag"] != bare_headers["ETag"]
            assert_private_response(enriched_headers)
            replayed, replay = post(RESPONSES, {**responses, "background": True}, "inline-background")
            assert replay == admitted and replayed["id"] == queued["id"] and FIELD not in replayed
            for stranger in (other_client, other_project):
                rejected, _ = call(port, response_url, (403, 404), headers={**stranger, **opt_in})
                assert FIELD not in rejected

            sends = provider.sends
            cap_headers = {"Idempotency-Key": "inline-denied", "X-TokenCraft-Max-Cost-Nanos": "0"}
            unadorned, _ = call(port, CHAT, 400, method="POST", body=chat, headers={**auth, **cap_headers})
            rejected, _ = call(port, CHAT, 400, method="POST", body=chat, headers={**auth, **cap_headers, **opt_in})
            assert rejected.pop(FIELD) == {"admission_rejection": "estimate_cap"} and rejected == unadorned
            for caller, status, tag in (({}, 401, "enabled"), (no_submit, 403, "enabled"), (auth, 400, "maybe")):
                denied, _ = call(port, CHAT, status, method="POST", body=chat, headers={**caller, HEADER: tag})
                assert FIELD not in denied
            assert provider.sends == sends
            _, cors = call(port, RESPONSES, 200, method="OPTIONS", headers={"Origin": "http://localhost:3000",
                "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": HEADER})
            assert HEADER.lower() in cors["Access-Control-Allow-Headers"].lower()

    print("PASS opt-in inline routes, terminal streams, scoped background reads, exact replay, CORS and bounded admission reasons")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-inline-routing-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify)
