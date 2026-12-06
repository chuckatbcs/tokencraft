"""Verify opt-in Responses conversation context with a disposable gateway and provider."""

import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import eventually, serve
from smoke_connector_recovery import wait_for_status
from smoke_multimodal_chat import post_stream
from smoke_stream_failover import MODEL, RESPONSES, InferenceRequest, configure_chat
from smoke_workflow_contract import HOST, call, command, postgres_bin, ready, rehearse, service


FIRST = "Synthetic conversation detail to retain."
POLICY_TEXT = "synthetic_blocked_parent"


class ContextProvider(InferenceRequest):
    def do_POST(self):
        incoming = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        self.server.requests.append(incoming)
        assert not {"previous_response_id", "store", "previous_response_context"}.intersection(incoming)
        if not incoming["stream"]:
            self.buffered()
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.frame("first")
        self.frame("second", "stop", {"prompt_tokens": 8, "completion_tokens": 2})
        self.wfile.write(b"data: [DONE]\n\n")


def verify(gateway, directory, settings, session, account, project, *, owner):
    provider = ThreadingHTTPServer((HOST, 0), ContextProvider)
    provider.requests = []
    port = int(settings["API_GATEWAY_PORT"])
    policy_path = f"/v1/routing-policy?account_id={account}&project_id={project}"
    control_path = f"/v1/operations/dispatch?account_id={account}"
    project_path = f"/v1/projects/{project}"
    scope = f"?account_id={account}&project_id={project}"
    role = ["requests:submit", "requests:read", "requests:cancel"]

    with serve(provider):
        env = dict(settings, **configure_chat(directory, provider.server_port), TOKENCRAFT_PROCESS_ROLE="combined")
        with service("responses-context", [gateway], directory, env, lambda: ready(port)):
            def issue(client, scopes=role, target=project):
                path = f"/v1/projects/{target}/service-principals?account_id={account}"
                key, _ = call(port, path, 201, method="POST", headers=session,
                              body={"name": f"Stateful fixture {client}", "client_ref": client, "scopes": scopes})
                return key, {"Authorization": "Bearer " + key["token"]}

            key, auth = issue("stateful:client")
            _, other_client = issue("stateful:other")
            _, other_actor = issue("stateful:client")
            _, submit_only = issue("stateful:client", ["requests:submit"])
            other_project, _ = call(port, f"/v1/projects?account_id={account}", 201, method="POST",
                                    headers=session, body={"name": "Independent context fixture"})
            _, foreign = issue("stateful:client", target=other_project["id"])
            sibling, _ = call(port, f"{project_path}/service-principals/{key['principal_id']}/keys?account_id={account}",
                              201, method="POST", headers=session, body={})
            sibling = {"Authorization": "Bearer " + sibling["token"]}
            base = {"model": MODEL, "max_output_tokens": 32}

            def post(key, text, *, expect=200, credential=auth, path=RESPONSES, **options):
                return call(port, path, expect, method="POST",
                            body={**base, "input": text, **options},
                            headers={**credential, "Idempotency-Key": key}, timeout=12)

            def remove(response):
                identifier = "req_" + response["id"][5:]
                call(port, f"{project_path}/requests/{identifier}/content?account_id={account}", 200,
                     method="DELETE", headers=session)
                return identifier

            def sql(statement, request):
                path = directory / "context-inspection.sql"
                path.write_text(statement)
                return command(postgres_bin() / "psql", "-XAtw", owner["DATABASE_URL"], "-v", "ON_ERROR_STOP=1",
                               "-v", f"id={request}", "-f", path, cwd=directory, env=owner)

            def set_dispatch(revision, paused):
                call(port, control_path, 200, method="PUT", headers=session, body={
                    "expected_revision": revision, "pause_all": paused, "paused_providers": [],
                })

            def set_rules(revision, rules):
                call(port, policy_path, 200, method="PUT", headers=session, body={
                    "expected_revision": revision, "policy": {"chat_content_rules": rules},
                })

            stateless, _ = post("context-stateless", "Plain stateless request")
            assert stateless["store"] is False and stateless["previous_response_id"] is None
            post("context-to-stateless", "No parent", previous_response_id=stateless["id"], expect=404)
            post("context-malformed-id", "Bad parent", previous_response_id="upstream-fixture", expect=400)
            post("context-toolset", "Unsupported tools", store=True, tool_choice="none", expect=400)
            first, first_headers = post("context-root", FIRST, store=True, instructions="First-only instructions.")
            first_id = first_headers["TokenCraft-Request-Id"]
            assert first["id"] == "resp_" + first_id[4:] and first["store"]
            assert sql("""SELECT position(convert_to('Synthetic conversation detail to retain.', 'UTF8') in input_payload) = 0
                          FROM gateway_response_context WHERE request_id = :'id'""", first_id) == "t"

            for index, wrong in enumerate((other_client, other_actor, sibling, foreign)):
                post(f"context-foreign-{index}", "Different owner", previous_response_id=first["id"], credential=wrong, expect=404)
            post("context-submit-only", "No read permission", previous_response_id=first["id"], credential=submit_only, expect=403)
            second, receipt = post("context-second", "New user turn", previous_response_id=first["id"],
                                   store=True, instructions="Second-only instructions.")
            assert second["previous_response_id"] == first["id"] and second["store"]
            assert provider.requests[-1]["messages"] == [
                {"role": "system", "content": "Second-only instructions."},
                {"role": "user", "content": FIRST},
                {"role": "assistant", "content": "buffered result"},
                {"role": "user", "content": "New user turn"},
            ]
            native, _ = call(port, receipt["Location"], 200, headers=auth)
            assert native["quote"]["input"]["workload"]["max_input_tokens"] > len(FIRST)
            assert FIRST not in json.dumps(native)
            post("context-second", "New user turn", previous_response_id=first["id"], store=True,
                 instructions="Second-only instructions.", credential=sibling, expect=409)

            _, events = post_stream(port, auth, "context-stream", {
                **base, "input": "Streamed follow-up", "stream": True, "store": True, "previous_response_id": second["id"],
            }, RESPONSES)
            terminal = events[-1]["response"]
            assert events[-1]["type"] == "response.completed" and terminal["previous_response_id"] == second["id"]
            assert all(event["response"]["store"] for event in events if "response" in event)
            third, _ = post("context-background", "Background follow-up", previous_response_id=terminal["id"],
                            background=True, expect=202)
            assert third["previous_response_id"] == terminal["id"]
            wait_for_status(port, {"id": third["request_id"], "status_url": third["status_url"]}, auth, "succeeded", 12)
            assert {"role": "assistant", "content": "firstsecond"} in provider.requests[-1]["messages"]
            post("context-no-third", "Unstored continuation", previous_response_id=third["id"], expect=404)

            retained, _ = post("context-policy-root", POLICY_TEXT, store=True)
            set_dispatch(0, True)
            pending, _ = post("context-policy-queued", "Admitted before policy", previous_response_id=retained["id"],
                              background=True, expect=202)
            removed, _ = post("context-erase-queued", "Admitted before erasure", previous_response_id=second["id"],
                              background=True, expect=202)
            canceled, _ = post("context-cancel-root", "Won't run", store=True, background=True, expect=202)
            path, query = canceled["response_url"].split("?", 1)
            call(port, f"{path}/cancel?{query}", 200, method="POST", headers=auth)
            post("context-parent-canceled", "Cannot continue", previous_response_id=canceled["id"], expect=404)
            sent = len(provider.requests)
            set_rules(0, [{"id": "fixture-denial", "pattern": POLICY_TEXT}])
            post("context-policy-admission", "Policy checks history", previous_response_id=retained["id"], expect=403)
            remove(first)
            assert sql("SELECT count(*) FROM gateway_response_context WHERE request_id = :'id'", first_id) == "0"
            post("context-erased-ancestor", "Erased history", previous_response_id=second["id"], expect=404)
            replay, _ = post("context-second", "New user turn", previous_response_id=first["id"],
                             store=True, instructions="Second-only instructions.")
            assert replay == second
            set_dispatch(1, False)
            for failed, reason in [(pending, "outbound_chat_text_blocked"), (removed, "provider_response_context_unavailable")]:
                status = wait_for_status(port, {"id": failed["request_id"], "status_url": failed["status_url"]}, auth, "failed", 12)
                assert status["upstream"]["error_code"] == reason and not status.get("provider_submit_started_at")
            assert len(provider.requests) == sent

            expired, headers = post("context-expiry-root", "Synthetic expiry", store=True)
            identifier = headers["TokenCraft-Request-Id"]
            sql("UPDATE gateway_response_context SET expires_at = clock_timestamp() - interval '1 second' WHERE request_id = :'id'",
                identifier)
            post("context-expiry-new", "Expired history", previous_response_id=expired["id"], expect=404)
            eventually(lambda: sql("SELECT count(*) FROM gateway_response_context WHERE request_id = :'id'", identifier) == "0",
                       "physical conversation input expiry")

            # Every path from a stored leaf remains bounded and uses an unbroken retained chain.
            leaf, _ = post("context-depth-root", "First short turn", store=True)
            for depth in range(1, 8):
                leaf, _ = post(f"context-depth-{depth}", "Next short turn", store=True, previous_response_id=leaf["id"])
            post("context-depth-beyond", "Beyond the depth limit", previous_response_id=leaf["id"], expect=404)
    print("PASS stateful Responses scope, retention, bounded context, exact replay, and streaming/background admission")
    print("PASS worker dispatch fences for inherited outbound policy, cancellation, and erased ancestors")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-response-context-") as volume:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(volume), verification=verify, with_owner=True)
