"""Verify durable workflow reviews with PostgreSQL and one loopback supplier."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory

from smoke_cell_faults import eventually, serve
from smoke_provider_throttle import database_fixture
from smoke_stream_failover import MODEL, configure_chat
from smoke_workflow_contract import ComputeFixture, HOST, call, loopback_port, provision, ready, rehearse, service, wait_for_run


def fixed(value):
    return {"source": "fixed", "value": value}


def step(node):
    return {"source": "step", "step": node}


REVIEW = {"id": "review", "title": "Check whether to send", "kind": "approval", "model": "", "max_usd_nanos": 0, "settings": {}}
GRAPH = {"schema": 1, "title": "Review before sending", "inputs": {}, "max_usd_nanos": 100_000,
         "nodes": [
             REVIEW,
             {"id": "route", "title": "Apply the review", "kind": "condition", "model": "", "max_usd_nanos": 0,
              "condition": "is_true", "settings": {"left": step("review")}},
             {"id": "send", "title": "Approved generation", "kind": "text", "model": MODEL, "max_usd_nanos": 100_000,
              "when": {"condition": "route", "outcome": True},
              "settings": {"prompt": fixed("Approved fixture send"), "max_output_tokens": fixed(16)}},
             {"id": "result", "title": "Return the outcome", "kind": "select", "select_type": "text", "model": "",
              "max_usd_nanos": 0, "settings": {"condition": step("route"), "on_true": step("send"), "on_false": fixed("Declined")}},
         ], "outputs": {"approved": "review", "result": "result"}}


def verify(gateway, directory, settings, session, account, project):
    _, _, db = database_fixture(directory, settings)
    used = f"?account_id={account}"
    port, worker_port = loopback_port(), loopback_port()
    with ExitStack() as stack:
        provider = stack.enter_context(serve(ThreadingHTTPServer((HOST, 0), ComputeFixture)))
        provider.model, provider.label, provider.requests = MODEL, "Sent after review", 0
        provider.throttled, provider.rejects, provider.trace_headers = False, False, []
        config = dict(settings, **configure_chat(directory, provider.server_port))

        def start(role, service_port):
            return service(f"workflow-review-{role}-{service_port}", [gateway], directory,
                           dict(config, TOKENCRAFT_PROCESS_ROLE=role, API_GATEWAY_PORT=str(service_port)), lambda: ready(service_port))

        stack.enter_context(start("api", port))
        schema, _ = call(port, "/openapi.json", 200, max_bytes=4 * 1024 * 1024)
        action = schema["paths"]["/v1/projects/{project}/workflows/{workflow}/runs/{run}/reviews/{node}"]["post"]
        assert action["operationId"] == "decideWorkflowRunReview" and action["security"] == [{"session_cookie": []}]
        assert {"200", "409", "default"} <= action["responses"].keys()
        project_path = f"/v1/projects/{project}"
        draft, _ = call(port, project_path + "/workflows" + used, 201, method="POST", headers=session, body=GRAPH)
        workflow = draft["id"]
        manage = project_path + "/workflows/" + workflow
        endpoint = project_path + "/workflow-endpoints/" + workflow
        draft_input = {"revision": draft["revision"], "inputs": {}}

        def new_test(key):
            return call(port, manage + "/test-runs" + used, 202, method="POST", body=draft_input,
                        headers={**session, "Idempotency-Key": key})[0]

        def review_path(receipt, node="review"):
            return f"{manage}/runs/{receipt['id']}/reviews/{node}{used}"

        def decide(receipt, approved, expected=200, auth=None):
            return call(port, review_path(receipt), expected, method="POST", body={"approved": approved},
                        headers=session if auth is None else auth)

        def read(receipt, headers=None, execution=False):
            path = receipt["status_url"] + ("&include_execution=true" if execution else "")
            return call(port, path, 200, headers=session if headers is None else headers)[0]

        def wait_status(receipt, status, headers=None):
            eventually(lambda: read(receipt, headers)["status"] == status, f"workflow {status}", timeout=18)
            return read(receipt, headers)

        with start("worker", worker_port):
            receipt = new_test("workflow-review-draft")
            wait_status(receipt, "awaiting_review")
            before = read(receipt, execution=True)
            assert before["steps"] == [] and provider.requests == 0
            assert before["execution"]["nodes"][0]["status"] == "awaiting_review"
            requested, = before["reviews"]
            assert requested["node_id"] == "review" and "approved" not in requested and "decided_at" not in requested
            assert db("SELECT (next_at = deadline) FROM workflow_runs WHERE id = :'run'", run=receipt["id"]) == "t"

        with start("worker", worker_port):
            assert read(receipt)["reviews"] == [requested] and provider.requests == 0
            listed, _ = call(port, manage + "/runs" + used, 200, headers=session)
            assert listed[0]["id"] == receipt["id"] and listed[0]["status"] == "awaiting_review"
            call(port, review_path(receipt), 413, method="POST", body=b'{"approved":true}' + b" " * 1024,
                 headers={**session, "Content-Type": "application/json"})
            call(port, review_path(receipt, "send"), 404, method="POST", body={"approved": True}, headers=session)
            sibling, _ = call(port, "/v1/projects" + used, 201, method="POST", headers=session, body={"name": "Review sibling"})
            call(port, review_path(receipt).replace(project, sibling["id"], 1), 404,
                 method="POST", body={"approved": True}, headers=session)

            invitee_email = f"review-{token_hex(8)}@example.test"
            developer, _, _ = provision(port, email=invitee_email)
            invite, _ = call(port, f"/v1/accounts/{account}/invitations", 200, method="POST", headers=session,
                             body={"email": invitee_email, "role": "member"})
            call(port, f"/v1/invitations/{invite['invitation_id']}/accept", 200, method="POST", headers=developer,
                 body={"invitation": invite["code"]})
            identity, _ = call(port, "/v1/auth/me", 200, headers=developer)
            call(port, f"{project_path}/grants/{identity['user']['id']}{used}", 204, method="PUT", headers=session, body={"role": "developer"})
            assert read(receipt, developer)["status"] == "awaiting_review"
            decide(receipt, True, 403, developer)

            with ThreadPoolExecutor(max_workers=2) as pool:
                results = [pool.submit(decide, receipt, True) for _ in range(2)]
                first, replay = [result.result(timeout=10)[0] for result in results]
            assert first == replay and first["approved"] is True and first["decided_at"]
            assert "reviewed_by" not in first
            decide(receipt, False, 409)
            completed, _ = wait_for_run(port, receipt, session)
            assert completed["outputs"] == {"approved": {"type": "boolean", "value": True},
                                             "result": {"type": "text", "text": provider.label}}
            assert provider.requests == 1 and len(completed["steps"]) == 1 and completed["reviews"] == [first]
            replay_run, _ = call(port, manage + "/test-runs" + used, 200, method="POST", body=draft_input,
                                 headers={**session, "Idempotency-Key": "workflow-review-draft"})
            assert replay_run["id"] == receipt["id"]
            assert db("SELECT count(*) FROM workflow_run_review_decisions WHERE run_id = :'run'", run=receipt["id"]) == "1"
            call(port, manage + "/test-runs" + used, 409, method="POST", headers={**session, "Idempotency-Key": "workflow-review-reuse"},
                 body={**draft_input, "reuse_run_id": receipt["id"]})

            call(port, manage + "/versions" + used, 200, method="POST", headers=session,
                 body={"revision": draft["revision"], "active_version": None})
            app, _ = call(port, manage + "/apps" + used, 201, method="POST", headers=session,
                          body={"name": "Review consumer", "days": 1, "scopes": ["runs:submit", "runs:read", "outputs:read"]})
            app_key = {"Authorization": f"Bearer {app['secret']}"}
            contract, _ = call(port, endpoint + "/openapi.json", 200, headers=app_key)
            assert "awaiting_review" in contract["components"]["schemas"]["WorkflowRun"]["properties"]["status"]["enum"]
            published, _ = call(port, endpoint + "/runs", 202, method="POST", body={"inputs": {}},
                                headers={**app_key, "Idempotency-Key": "workflow-review-app"})
            wait_status(published, "awaiting_review", app_key)
            decide(published, True, 401, app_key)
            decide(published, False)
            declined, _ = wait_for_run(port, published, app_key)
            assert declined["outputs"] == {"approved": {"type": "boolean", "value": False},
                                            "result": {"type": "text", "text": "Declined"}}
            assert declined["skipped_steps"] == ["send"] and provider.requests == 1

            canceled, expired, policy_check = [new_test("workflow-review-" + name) for name in ("cancel", "expire", "policy")]
            for pending in (canceled, expired, policy_check):
                wait_status(pending, "awaiting_review")
            path, query = canceled["status_url"].split("?", 1)
            call(port, path + "/cancel?" + query, 204, method="POST", headers=session)
            decide(canceled, True, 409)
            db("UPDATE workflow_runs SET deadline = clock_timestamp() - interval '1 second' WHERE id = :'run'", run=expired["id"])
            wait_status(expired, "expired")
            decide(expired, True, 409)
            policy = f"/v1/routing-policy{used}&project_id={project}"
            current, _ = call(port, policy, 200, headers=session)
            call(port, policy, 200, method="PUT", headers=session, body={"expected_revision": current["revision"],
                 "policy": {**current["policy"], "allowed_providers": ["openrouter"]}})
            decide(policy_check, True)
            result = wait_status(policy_check, "failed")
            assert result["error"] == "step_configuration_or_policy_rejected" and provider.requests == 1
            assert db("SELECT count(*) FROM workflow_run_review_decisions") == "3"
            print("PASS parked workflows released the worker, survived restart, and kept one immutable review per step under a concurrent vote.")
            print("PASS scoped admins could review, workflow keys and developers could not decide, and cancellation, deadline, and current provider policy blocked dispatch.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tc-workflow-review-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify)
