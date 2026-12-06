"""Exercise reviewed Boolean workflow decisions, branches, replay and native result retention."""

import argparse
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from secrets import token_hex
import subprocess
from tempfile import TemporaryDirectory
from time import monotonic, sleep

from smoke_cell_faults import serve
from smoke_stream_failover import CHAT, MODEL, configure_chat
from smoke_workflow_contract import ComputeFixture, HOST, call, loopback_port, ready, rehearse, service, wait_for_run
from smoke_workflow_web_search import fixed


QUESTION = "Does this synthetic note instruct us to continue?"
ACCEPT = "The synthetic note says to continue."
REJECT = "The synthetic note says to stop."
INVALID = "Emit a deliberately invalid answer in the fixture."
KEEP = "Continue branch"
STOP = "Stop branch"


class DecisionFixture(ComputeFixture):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and body["model"] == MODEL and not body["stream"]
        assert "tools" not in body and "decision" not in body
        self.server.requests.append(body)
        if "response_format" in body:
            schema = body["response_format"]["json_schema"]
            provider_schema = schema["schema"]
            assert schema["strict"] is True and provider_schema["required"] == ["answer"]
            assert provider_schema["additionalProperties"] is False and set(provider_schema["properties"]) == {"answer"}
            data = json.loads(body["messages"][-1]["content"])
            assert data["question"] == QUESTION and data["input"] in (ACCEPT, REJECT, INVALID)
            answer = provider_schema["properties"]["answer"]
            if answer["type"] == "string":
                assert answer["enum"] == ["continue", "review"]
                value = {INVALID: "unlisted", ACCEPT: "continue", REJECT: "review"}[data["input"]]
            elif answer["type"] == "integer":
                assert answer["minimum"] == -2 and answer["maximum"] == 2
                value = {INVALID: 3, ACCEPT: 0, REJECT: -2}[data["input"]]
            else:
                assert answer == {"type": "boolean"}
                value = "false" if data["input"] == INVALID else data["input"] == ACCEPT
            text = json.dumps({"answer": value})
        else:
            text = body["messages"][-1]["content"]
            assert text in (KEEP, STOP, f"{KEEP}: continue")
        self.json_reply(200, {"id": "synthetic-flow", "model": MODEL,
            "choices": [{"message": {"content": text}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 20, "completion_tokens": 6, "cost": 0.000000123}})


def verify(gateway, directory, settings, session, account, project):
    project_path, query = f"/v1/projects/{project}", f"?account_id={account}"
    with ExitStack() as stack:
        provider = stack.enter_context(serve(ThreadingHTTPServer((HOST, 0), DecisionFixture)))
        provider.requests = []
        configured = configure_chat(directory, provider.server_port)
        catalog = Path(configured["TOKENCRAFT_CORE_CATALOG"])
        bindings = Path(configured["TOKENCRAFT_LOCAL_CHAT_BINDINGS"])
        file = json.loads(catalog.read_text())
        offer, = file["offers"]
        offer.update(data_handling={"processing_regions": ["us-east"]},
                     capabilities=[{"kind": "chat", "features": ["text_output", "structured_output"], "output": {"formats": ["json"]}}])
        offer["pricing"].update(usd_nanos_per_1000_input_tokens=1000, usd_nanos_per_1000_output_tokens=1000)
        alternate = {**offer, "id": "alternate-review", "provider": "openrouter"}
        plain = {**offer, "id": "plain-unsupported", "provider": "anthropic",
                 "capabilities": [{"kind": "chat", "features": ["text_output"], "output": {"formats": ["json"]}}]}
        file["offers"].extend((alternate, plain))
        catalog.write_text(json.dumps(file))
        bindings_doc = json.loads(bindings.read_text())
        bindings_doc["bindings"][0]["reports_billed_usd"] = True
        bindings.write_text(json.dumps(bindings_doc))
        env = dict(settings, **configured)
        port, worker_port = loopback_port(), loopback_port()
        stack.enter_context(service("workflow-decision-api", [gateway], directory,
            dict(env, API_GATEWAY_PORT=str(port), TOKENCRAFT_PROCESS_ROLE="api"), lambda: ready(port)))
        policy_path = "/v1/routing-policy" + query + f"&project_id={project}"
        policy, _ = call(port, policy_path, 200, headers=session)
        call(port, policy_path, 200, method="PUT", headers=session, body={"expected_revision": policy["revision"],
            "policy": {"data_requirements": {"allowed_regions": ["us-east"]}}})
        capabilities, _ = call(port, f"/v1/workflows/capabilities{query}&project_id={project}", 200, headers=session)
        assert next(row for row in capabilities["primitives"] if row["kind"] == "decision")["output"] == "boolean"
        model = next(row for row in capabilities["models"] if row["id"] == MODEL and row["kind"] == "decision")
        assert set(model["decision_offer_ids"]) == {offer["id"], alternate["id"]}
        step = {"id": "assessment", "kind": "decision", "title": "Assess note", "model": MODEL,
                "pinned_offer_id": offer["id"], "max_usd_nanos": 8_000,
                "settings": {"input": {"source": "request", "field": "note"}, "question": fixed(QUESTION)}}
        condition = {"id": "route", "kind": "condition", "title": "Route by assessment", "model": "",
                     "max_usd_nanos": 0, "condition": "is_true",
                     "settings": {"left": {"source": "step", "step": "assessment"}}}

        def branch(step_id, prompt, outcome):
            return {"id": step_id, "kind": "text", "title": prompt, "model": MODEL, "max_usd_nanos": 1000,
                    "when": {"condition": "route", "outcome": outcome},
                    "settings": {"prompt": fixed(prompt), "max_output_tokens": fixed(16)}}

        select = {"id": "answer", "kind": "select", "title": "Choose branch output", "model": "", "max_usd_nanos": 0,
                  "select_type": "text", "settings": {"condition": {"source": "step", "step": "route"},
                    "on_true": {"source": "step", "step": "continue"}, "on_false": {"source": "step", "step": "stop"}}}
        graph = {"schema": 1, "title": "Branch on a typed verdict", "max_usd_nanos": 10_000,
                 "inputs": {"note": {"kind": "text", "title": "Note"}},
                 "nodes": [step, condition, branch("continue", KEEP, True), branch("stop", STOP, False), select],
                 "outputs": {"decision": "assessment", "branch": "answer"}}
        create = project_path + "/workflows" + query

        def draft_run(definition, expected=202):
            draft, _ = call(port, create, 201, method="POST", headers=session, body=definition)
            manage = project_path + f"/workflows/{draft['id']}"
            path = manage + "/test-runs" + query
            auth = {**session, "Idempotency-Key": token_hex(16)}
            payload = {"inputs": {"note": ACCEPT}, "revision": draft["revision"], "client_ref": "decision:fixture"}
            receipt, _ = call(port, path, expected, method="POST", headers=auth, body=payload)
            return draft, manage, receipt, path, auth, payload

        for invalid in (dict(step, pinned_offer_id=None), dict(step, pinned_offer_id=plain["id"]),
                        dict(step, max_usd_nanos=0),
                        dict(step, settings={**step["settings"], "question": {"source": "request", "field": "note"}})):
            draft_run({**graph, "nodes": [invalid, *graph["nodes"][1:]]}, expected=400)

        draft, manage, receipt, path, auth, payload = draft_run(graph)
        assert not provider.requests
        changed = directory / "workflow-decision-pin-removed.json"
        changed.write_text(json.dumps({**file, "offers": [alternate, plain]}))
        rollout = subprocess.run([gateway, "catalog", "check-drain", "--catalog", changed], cwd=directory, env=env,
                                 capture_output=True, text=True, timeout=10)
        assert rollout.returncode == 1, (rollout.stdout, rollout.stderr)
        assert json.loads(rollout.stdout)["workflow_generation_blockers"] == [
            {"model": MODEL, "kind": "decision", "pinned_offer_id": offer["id"], "first_frame": False,
             "references": 1, "reason": "generation_route_unavailable"}]
        stack.enter_context(service("workflow-decision-worker", [gateway], directory,
            dict(env, API_GATEWAY_PORT=str(worker_port), TOKENCRAFT_PROCESS_ROLE="worker"), lambda: ready(worker_port)))
        accepted, headers = wait_for_run(port, receipt, session)
        answer = accepted["outputs"]["decision"]
        assert answer["type"] == "decision" and answer["value"] is True and answer["expires_at"]
        assert answer["request_id"] == accepted["steps"][0]["request"]
        assert accepted["outputs"]["branch"] == {"type": "text", "text": KEEP}
        assert accepted["skipped_steps"] == ["stop"] and headers["Cache-Control"] == "private, no-store"
        child, _ = call(port, f"/v1/requests/{answer['request_id']}{query}&project_id={project}", 200, headers=session)
        assert child["client_ref"] == "decision:fixture"
        assert child["quote"]["selected_offer_id"] == offer["id"] and child["quote"]["decision"] == {"type": "boolean"}
        decision_path = f"/v1/decisions/{answer['request_id']}{query}&project_id={project}"
        native, _ = call(port, decision_path + "&client_ref=decision:fixture", 200, headers=session)
        call(port, decision_path + "&client_ref=decision:foreign", 404, headers=session)
        assert native["answer"] == {"type": "boolean", "value": True} and native["provider_reported_usd_nanos"] == "123"
        assert ACCEPT not in json.dumps(accepted) and QUESTION not in json.dumps(child)
        assert len(provider.requests) == 2
        replay, _ = call(port, path, 200, method="POST", headers=auth, body=payload)
        assert replay["id"] == receipt["id"] and replay["replayed"] is True
        call(port, path, 409, method="POST", headers=auth, body={**payload, "inputs": {"note": REJECT}})

        def trial(text, context):
            return call(port, path, 202, method="POST", headers={**auth, "Idempotency-Key": token_hex(16)},
                body={**payload, "inputs": {"note": text}, "client_ref": context})[0]

        false_receipt = trial(REJECT, "decision:fixture")
        rejected, _ = wait_for_run(port, false_receipt, session)
        assert rejected["outputs"]["decision"]["value"] is False
        assert rejected["outputs"]["branch"] == {"type": "text", "text": STOP}
        assert rejected["skipped_steps"] == ["continue"] and len(provider.requests) == 4
        invalid = trial(INVALID, "decision:fixture")
        deadline = monotonic() + 15
        while monotonic() < deadline:
            failed, _ = call(port, invalid["status_url"], 200, headers=session)
            if failed["status"] == "failed":
                break
            sleep(0.1)
        assert failed["status"] == "failed" and len(failed["steps"]) == 1 and failed["error"] == "model_request_failed"
        assert "outputs" not in failed and len(provider.requests) == 5

        erased_path = project_path + f"/requests/{answer['request_id']}/content" + query
        call(port, erased_path, 200, method="DELETE", headers=session)
        call(port, decision_path + "&client_ref=decision:fixture", 410, headers=session)
        erased, headers = call(port, receipt["status_url"], 200, headers={**session, "If-None-Match": '"stale-evidence"'})
        assert "decision" not in erased["outputs"] and erased["outputs"]["branch"]["text"] == KEEP
        assert headers["Cache-Control"] == "private, no-store"
        assert call(port, path, 200, method="POST", headers=auth, body=payload)[0]["id"] == receipt["id"]
        assert len(provider.requests) == 5

        call(port, manage + "/versions" + query, 200, method="POST", headers=session,
             body={"revision": draft["revision"], "active_version": None})
        endpoint = project_path + f"/workflow-endpoints/{draft['id']}"
        app, _ = call(port, manage + "/apps" + query, 201, method="POST", headers=session,
            body={"name": "Decision without output reads", "days": 1, "scopes": ["runs:submit", "runs:read"]})
        actor = {"Authorization": "Bearer " + app["secret"], "Idempotency-Key": token_hex(16)}
        spec, _ = call(port, endpoint + "/openapi.json", 200, headers=actor)
        assert spec["x-workflow-output-types"] == {"decision": "decision", "branch": "text"}
        assert spec["components"]["schemas"]["WorkflowDecisionOutput"]["properties"]["value"]["type"] == "boolean"
        published, _ = call(port, endpoint + "/runs", 202, headers=actor, method="POST", body={"inputs": {"note": REJECT}})
        guarded, _ = wait_for_run(port, published, actor)
        assert "outputs" not in guarded

        for mode, answer_spec, operator, threshold, values in (
            ("choice", {"type": "choice", "options": ["continue", "review"]}, "text_equals", "continue", ("continue", "review")),
            ("score", {"type": "score", "min": -2, "max": 2}, "integer_greater_than", -1, (0, -2)),
        ):
            tested = json.loads(json.dumps(graph))
            tested["nodes"][0]["decision_answer"] = answer_spec
            tested["nodes"][1]["condition"] = operator
            tested["nodes"][1]["settings"]["right"] = fixed(threshold)
            if mode == "choice":
                tested["nodes"][2]["settings"]["prompt"] = {"source": "template", "text": KEEP + ": {{step.assessment}}"}
            else:
                tested["outputs"]["score"] = "score"
                tested["nodes"].append({
                    "id": "score", "kind": "select", "title": "Select integer", "model": "",
                    "max_usd_nanos": 0, "select_type": "integer",
                    "settings": {"condition": {"source": "step", "step": "route"},
                        "on_true": fixed(0), "on_false": {"source": "step", "step": "assessment"}},
                })
            invalid_graph = json.loads(json.dumps(tested))
            invalid_graph["nodes"][0]["decision_answer"] = ({"type": "choice", "options": ["review", "review"]}
                if mode == "choice" else {"type": "score", "min": 0, "max": 0})
            draft_run(invalid_graph, expected=400)

            original_count = len(provider.requests)
            typed_draft, manage_typed, accepted_run, typed_path, typed_auth, typed_payload = draft_run(tested)
            first, _ = wait_for_run(port, accepted_run, session)
            positive = first["outputs"]["decision"]
            assert positive["type"] == f"decision_{mode}" and positive["value"] == values[0]
            assert type(positive["value"]) is type(values[0]) and positive["request_id"] == first["steps"][0]["request"]
            assert first["outputs"]["branch"]["text"] == (f"{KEEP}: continue" if mode == "choice" else KEEP)
            assert first["skipped_steps"] == ["stop"]
            if mode == "score":
                assert first["outputs"]["score"] == {"type": "integer", "value": 0}
            typed_child = f"/v1/decisions/{positive['request_id']}{query}&project_id={project}&client_ref=decision:fixture"
            native, _ = call(port, typed_child, 200, headers=session)
            assert native["answer_spec"] == answer_spec and native["answer"] == {"type": mode, "value": values[0]}
            assert len(provider.requests) == original_count + 2
            assert call(port, typed_path, 200, method="POST", headers=typed_auth, body=typed_payload)[0]["id"] == accepted_run["id"]

            def changed_input(text):
                return call(port, typed_path, 202, method="POST", headers={**typed_auth, "Idempotency-Key": token_hex(16)},
                    body={**typed_payload, "inputs": {"note": text}})[0]

            second, _ = wait_for_run(port, changed_input(REJECT), session)
            negative = second["outputs"]["decision"]
            assert negative["value"] == values[1] and second["outputs"]["branch"]["text"] == STOP
            assert second["skipped_steps"] == ["continue"]
            if mode == "score":
                assert second["outputs"]["score"] == {"type": "integer", "value": -2}

            malformed = changed_input(INVALID)
            deadline = monotonic() + 15
            while monotonic() < deadline:
                failure, _ = call(port, malformed["status_url"], 200, headers=session)
                if failure["status"] == "failed":
                    break
                sleep(0.1)
            assert failure["status"] == "failed" and failure["error"] == "model_request_failed"
            assert "outputs" not in failure and len(failure["steps"]) == 1
            assert len(provider.requests) == original_count + 5

            erase_path = project_path + f"/requests/{positive['request_id']}/content" + query
            call(port, erase_path, 200, method="DELETE", headers=session)
            call(port, typed_child, 410, headers=session)
            erased, _ = call(port, accepted_run["status_url"], 200, headers={**session, "If-None-Match": '"older"'})
            assert "decision" not in erased["outputs"] and "branch" in erased["outputs"]
            call(port, manage_typed + "/versions" + query, 200, method="POST", headers=session,
                 body={"revision": typed_draft["revision"], "active_version": None})
            app, _ = call(port, manage_typed + "/apps" + query, 201, method="POST", headers=session,
                body={"name": f"{mode} contract", "days": 1, "scopes": ["runs:submit", "runs:read", "outputs:read"]})
            actor = {"Authorization": "Bearer " + app["secret"]}
            spec, _ = call(port, project_path + f"/workflow-endpoints/{typed_draft['id']}/openapi.json", 200, headers=actor)
            output_types = spec["x-workflow-output-types"]
            assert output_types["decision"] == f"decision_{mode}"
            assert not any(path.endswith("/outputs/{name}") for path in spec["paths"])
            if mode == "score":
                assert output_types["score"] == "integer"
    print("PASS workflow Boolean, choice and score decisions, pinned costs, validated branches, replay, erasure and scopes")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-workflow-decision-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
