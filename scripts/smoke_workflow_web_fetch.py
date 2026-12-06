"""Exercise an exact cached-page workflow and downstream chat on loopback PostgreSQL."""

import argparse
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from secrets import token_hex
import subprocess
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_provider_throttle import database_fixture
from smoke_web_fetch import EXCERPT, KEY, MISSING, MODEL, OFFER, PAGE, PLUGIN, RATE, ExaContents
from smoke_workflow_contract import HOST, call, loopback_port, ready, rehearse, service, wait_for_run
from smoke_workflow_web_search import CHAT_MODEL, CHAT_OUTPUT, Chat, fixed


def verify(gateway, directory, settings, session, account, project):
    _, _, sql = database_fixture(directory, settings)
    token = token_hex(32)
    port, plugin_port, worker_port = int(settings["API_GATEWAY_PORT"]), loopback_port(), loopback_port()
    project_path = f"/v1/projects/{project}"
    query = f"?account_id={account}"
    with ExitStack() as stack:
        vendor = stack.enter_context(serve(ThreadingHTTPServer((HOST, 0), ExaContents)))
        chat = stack.enter_context(serve(ThreadingHTTPServer((HOST, 0), Chat)))
        vendor.requests, chat.requests = [], []
        today = datetime.now(timezone.utc).date()
        handling = {"processing_regions": ["us-east"], "assurance": {
            "reviewed_on": today.isoformat(), "expires_on": (today + timedelta(days=10)).isoformat(),
            "reviewed_fields": ["processing_regions"], "evidence_url": "https://www.example.org/review",
        }}
        fetch_offer, = json.loads((PLUGIN / "fetch.catalog.example.json").read_text())["offers"]
        fetch_offer.update(data_handling=handling, pricing={**fetch_offer["pricing"], "usd_nanos_per_unit": RATE})
        chat_offer = {"id": "workflow-chat-reviewed", "model": CHAT_MODEL, "provider": "self_hosted",
                      "adapter": "openai_compatible_chat", "local_binding": "workflow-chat",
                      "upstream_model": CHAT_MODEL, "data_handling": handling, "pricing": {"kind": "text",
                      "usd_nanos_per_1000_input_tokens": 1000, "usd_nanos_per_1000_output_tokens": 1000}}
        alternate = {**fetch_offer, "id": "alternate-reviewed-fetch"}
        catalog = directory / "workflow-fetch-catalog.json"
        catalog.write_text(json.dumps({"version": 1, "offers": [fetch_offer, alternate, chat_offer]}))
        bindings = json.loads((PLUGIN / "fetch.bindings.example.json").read_text())
        bindings["bindings"][0]["origin"] = f"http://{HOST}:{plugin_port}/"
        binding = directory / "workflow-fetch-bindings.json"
        binding.write_text(json.dumps(bindings))
        chat_binding = directory / "workflow-fetch-chat.json"
        chat_binding.write_text(json.dumps({"version": 1, "bindings": [{"name": "workflow-chat",
            "endpoint": f"http://{HOST}:{chat.server_port}/v1/chat/completions"}]}))
        env = dict(settings, TOKENCRAFT_CONNECTOR_TOKEN_EXA_FETCH=token, TOKENCRAFT_CORE_CATALOG=str(catalog),
                   TOKENCRAFT_CONNECTORS=str(binding), TOKENCRAFT_LOCAL_CHAT_BINDINGS=str(chat_binding))
        plugin_env = dict(PATH=settings["PATH"], PORT=str(plugin_port), TOKENCRAFT_EXA_OPERATION="web_fetch",
                          TOKENCRAFT_CONNECTOR_TOKEN_EXA_FETCH=token, TOKENCRAFT_EXA_FETCH_STATE=str(directory / "fetch-state"),
                          TOKENCRAFT_EXA_FETCH_STATE_KEY=token_hex(32), TOKENCRAFT_EXA_FETCH_DOMAINS="www.example.org",
                          EXA_API_KEY=KEY, TOKENCRAFT_EXA_FETCH_API_ORIGIN=f"http://{HOST}:{vendor.server_port}")
        stack.enter_context(service("workflow-fetch-plugin", ["node", PLUGIN / "index.mjs"], directory, plugin_env,
            lambda: call(plugin_port, "/v1/jobs/by-request/req_" + "1" * 26, 404,
                         headers={"Authorization": "Bearer " + token})))
        stack.enter_context(service("workflow-fetch-api", [gateway], directory, dict(env, TOKENCRAFT_PROCESS_ROLE="api"),
                                    lambda: ready(port)))

        policy_path = "/v1/routing-policy" + query + f"&project_id={project}"
        policy, _ = call(port, policy_path, 200, headers=session)
        call(port, policy_path, 200, headers=session, method="PUT", body={"expected_revision": policy["revision"],
            "policy": {"data_requirements": {"allowed_regions": ["us-east"], "require_current_assurance": True}}})
        capabilities, _ = call(port, f"/v1/workflows/capabilities{query}&project_id={project}", 200, headers=session)
        assert next(row for row in capabilities["primitives"] if row["kind"] == "web_fetch")["settings"][0]["name"] == "url"
        assert OFFER in next(row for row in capabilities["models"] if row["id"] == MODEL)["fetch_offer_ids"]
        node = {"id": "page", "title": "Get the source", "kind": "web_fetch", "model": MODEL, "pinned_offer_id": OFFER,
                "max_usd_nanos": RATE, "settings": {"url": fixed(PAGE)}}
        graph = {"schema": 1, "title": "Read a reviewed page", "max_usd_nanos": RATE + 8_000, "inputs": {},
                 "nodes": [node, {"id": "answer", "title": "Answer", "kind": "text", "model": CHAT_MODEL,
                     "max_usd_nanos": 8_000, "settings": {"prompt": {"source": "template", "text": "Summarize:\n{{step.page}}"},
                                                         "max_output_tokens": fixed(32)}}],
                 "outputs": {"source": "page", "answer": "answer"}}
        create_path = project_path + "/workflows" + query

        def draft_run(definition, expected=202):
            draft, _ = call(port, create_path, 201, method="POST", headers=session, body=definition)
            manage = project_path + f"/workflows/{draft['id']}"
            invocation = {**session, "Idempotency-Key": token_hex(12)}
            path = manage + "/test-runs" + query
            body = {"revision": draft["revision"], "inputs": {}}
            run, _ = call(port, path, expected, method="POST", body=body, headers=invocation)
            return draft, manage, run, path, body, invocation

        for invalid, cap in [(dict(node, pinned_offer_id=None), graph["max_usd_nanos"]),
                             (dict(node, settings={"url": {"source": "template", "text": PAGE}}), graph["max_usd_nanos"]),
                             (dict(node, settings={"url": fixed(PAGE + "?query=x")}), graph["max_usd_nanos"]),
                             (dict(node, max_usd_nanos=RATE - 1), graph["max_usd_nanos"]),
                             (node, graph["max_usd_nanos"] - 1)]:
            draft_run({**graph, "max_usd_nanos": cap, "nodes": [invalid, graph["nodes"][1]]}, expected=400)
        draft, manage, trial, path, body, invocation = draft_run(graph)
        assert not vendor.requests and not chat.requests
        removed = directory / "catalog-without-exact-fetch.json"
        removed.write_text(json.dumps({"version": 1, "offers": [alternate, chat_offer]}))
        report = subprocess.run([gateway, "catalog", "check-drain", "--catalog", removed], cwd=directory, env=env,
                                capture_output=True, text=True, timeout=10)
        assert report.returncode == 1, (report.stdout, report.stderr)
        assert json.loads(report.stdout)["workflow_generation_blockers"] == [
            {"model": MODEL, "kind": "web_fetch", "pinned_offer_id": OFFER, "first_frame": False,
             "references": 1, "reason": "generation_route_unavailable"}]
        stack.enter_context(service("workflow-fetch-worker", [gateway], directory,
            dict(env, API_GATEWAY_PORT=str(worker_port), TOKENCRAFT_PROCESS_ROLE="worker"), lambda: ready(worker_port)))
        completed, headers = wait_for_run(port, trial, session)
        source = completed["outputs"]["source"]
        assert headers["Cache-Control"] == "private, no-store"
        assert source["type"] == "web_fetch" and source["request_id"] == completed["steps"][0]["request"]
        assert source["page"]["url"] == PAGE and source["page"]["source"] == "cached"
        assert source["page"]["truncated"] and source["page"]["text"].startswith(EXCERPT)
        assert source["text"].startswith("Untrusted cached page excerpt.") and len(source["text"].encode()) <= 3800
        assert completed["outputs"]["answer"] == {"type": "text", "text": CHAT_OUTPUT}
        assert chat.requests[0]["messages"][-1]["content"] == "Summarize:\n" + source["text"]
        child, _ = call(port, f"/v1/requests/{source['request_id']}{query}&project_id={project}", 200, headers=session)
        assert child["quote"]["selected_offer_id"] == OFFER
        assert child["quote"]["candidates"][0]["estimated_usd_nanos"] == RATE
        sql("UPDATE gateway_provider_runs SET result_expires_at = clock_timestamp() - interval '1 second' "
            "WHERE request_id = :'request'", request=source["request_id"])
        expired, _ = call(port, trial["status_url"], 200, headers={**session, "If-None-Match": '"old"'})
        assert set(expired["outputs"]) == {"answer"}
        replay, _ = call(port, path, 200, method="POST", headers=invocation, body=body)
        assert replay["id"] == trial["id"] and replay["replayed"] is True
        assert vendor.requests == [PAGE] and len(chat.requests) == 1

        call(port, manage + "/versions" + query, 200, method="POST", headers=session,
             body={"revision": draft["revision"], "active_version": None})
        endpoint = project_path + f"/workflow-endpoints/{draft['id']}"
        app, _ = call(port, manage + "/apps" + query, 201, headers=session, method="POST",
            body={"name": "Cached page fixture", "days": 1, "scopes": ["runs:submit", "runs:read"]})
        app_auth = {"Authorization": "Bearer " + app["secret"], "Idempotency-Key": token_hex(12)}
        contract, _ = call(port, endpoint + "/openapi.json", 200, headers=app_auth)
        assert contract["x-workflow-output-types"] == {"source": "web_fetch", "answer": "text"}
        assert "page" in contract["components"]["schemas"]["WorkflowFetchOutput"]["required"]
        published, _ = call(port, endpoint + "/runs", 202, headers=app_auth, method="POST", body={"inputs": {}})
        without_output, _ = wait_for_run(port, published, app_auth)
        assert "outputs" not in without_output
        call(port, trial["status_url"], 404, headers=app_auth)

        _, _, missed, _, _, _ = draft_run({**graph, "nodes": [
            {**node, "settings": {"url": fixed(MISSING)}}, graph["nodes"][1]]})
        miss, _ = wait_for_run(port, missed, session)
        assert miss["outputs"]["source"]["page"] is None
        assert chat.requests[-1]["messages"][-1]["content"] == "Summarize:\nNo cached text was available for this page."
        assert vendor.requests == [PAGE, PAGE, MISSING] and len(chat.requests) == 3
    print("PASS reviewed exact fetch workflow, cap and rollout fences, downstream text, replay, scope, source expiry and cached miss")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-workflow-fetch-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
