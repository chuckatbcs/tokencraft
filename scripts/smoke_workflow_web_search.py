"""Exercise a durable workflow search and downstream chat on PostgreSQL and two loopback suppliers."""

import argparse
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from secrets import token_hex
import subprocess
from tempfile import TemporaryDirectory
from time import monotonic, sleep

from smoke_cell_faults import serve
from smoke_chat_session_affinity import SessionProvider
from smoke_provider_throttle import database_fixture
from smoke_web_search import Exa, KEY, MODEL, OFFER, PLUGIN, QUERY, RATE
from smoke_workflow_contract import HOST, call, loopback_port, ready, rehearse, service, wait_for_run


CHAT_MODEL = "workflow-source-chat"
CHAT_OUTPUT = "A synthetic answer grounded in the reviewed source."
CITATION = "https://www.example.org/evidence"


class Chat(SessionProvider):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == "/v1/chat/completions" and body["model"] == CHAT_MODEL
        self.server.requests.append(body)
        return self.json_reply(200, {
            "id": "chat-workflow-search", "model": CHAT_MODEL,
            "choices": [{"finish_reason": "stop", "message": {"content": CHAT_OUTPUT}}],
            "usage": {"prompt_tokens": 40, "completion_tokens": 14},
        })


def fixed(value):
    return {"source": "fixed", "value": value}


def verify(gateway, directory, settings, session, account, project):
    _, _, sql = database_fixture(directory, settings)
    binding_token = token_hex(32)
    port, plugin_port, worker_port = int(settings["API_GATEWAY_PORT"]), loopback_port(), loopback_port()
    project_path = f"/v1/projects/{project}"
    query = f"?account_id={account}"
    with ExitStack() as stack:
        vendor = stack.enter_context(serve(ThreadingHTTPServer((HOST, 0), Exa)))
        chat = stack.enter_context(serve(ThreadingHTTPServer((HOST, 0), Chat)))
        vendor.requests, chat.requests = [], []
        today = datetime.now(timezone.utc).date()
        handling = {"processing_regions": ["us-east"], "assurance": {
            "reviewed_on": today.isoformat(), "expires_on": (today + timedelta(days=15)).isoformat(),
            "reviewed_fields": ["processing_regions"], "evidence_url": "https://www.example.org/review",
        }}
        search_offer, = json.loads((PLUGIN / "catalog.example.json").read_text())["offers"]
        search_offer.update(data_handling=handling, pricing={**search_offer["pricing"], "usd_nanos_per_unit": RATE})
        chat_offer = {
            "id": "workflow-chat-reviewed", "model": CHAT_MODEL, "provider": "self_hosted", "adapter": "openai_compatible_chat",
            "local_binding": "workflow-chat", "upstream_model": CHAT_MODEL, "data_handling": handling,
            "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": 1_000, "usd_nanos_per_1000_output_tokens": 1_000},
        }
        alternate = {**search_offer, "id": "different-search-offer", "pricing": {**search_offer["pricing"], "usd_nanos_per_unit": 1}}
        unreviewed = {**alternate, "id": "unreviewed-search-offer", "data_handling": {"processing_regions": ["us-east"]}}
        catalog = {"version": 1, "offers": [search_offer, alternate, unreviewed, chat_offer]}
        catalog_path = directory / "workflow-search-catalog.json"
        catalog_path.write_text(json.dumps(catalog))
        bindings = json.loads((PLUGIN / "bindings.example.json").read_text())
        bindings["bindings"][0]["origin"] = f"http://{HOST}:{plugin_port}/"
        bindings_path = directory / "workflow-search-bindings.json"
        bindings_path.write_text(json.dumps(bindings))
        chat_path = directory / "workflow-search-chat.json"
        chat_path.write_text(json.dumps({"version": 1, "bindings": [{"name": "workflow-chat",
            "endpoint": f"http://{HOST}:{chat.server_port}/v1/chat/completions"}]}))
        env = dict(settings, TOKENCRAFT_CONNECTOR_TOKEN_EXA_SEARCH=binding_token,
                   TOKENCRAFT_CORE_CATALOG=str(catalog_path), TOKENCRAFT_CONNECTORS=str(bindings_path),
                   TOKENCRAFT_LOCAL_CHAT_BINDINGS=str(chat_path))
        plugin_env = dict(PATH=settings["PATH"], PORT=str(plugin_port), TOKENCRAFT_CONNECTOR_TOKEN_EXA_SEARCH=binding_token,
                          TOKENCRAFT_EXA_SEARCH_STATE=str(directory / "search-state"), TOKENCRAFT_EXA_SEARCH_STATE_KEY=token_hex(32),
                          TOKENCRAFT_EXA_SEARCH_DOMAINS="www.example.org", EXA_API_KEY=KEY,
                          TOKENCRAFT_EXA_SEARCH_API_ORIGIN=f"http://{HOST}:{vendor.server_port}")
        stack.enter_context(service("workflow-search-plugin", ["node", PLUGIN / "index.mjs"], directory, plugin_env,
            lambda: call(plugin_port, "/v1/jobs/by-request/req_" + "1" * 26, 404,
                         headers={"Authorization": "Bearer " + binding_token})))
        stack.enter_context(service("workflow-search-api", [gateway], directory, dict(env, TOKENCRAFT_PROCESS_ROLE="api"), lambda: ready(port)))

        def worker(name):
            return service(name, [gateway], directory,
                           dict(env, API_GATEWAY_PORT=str(worker_port), TOKENCRAFT_PROCESS_ROLE="worker"), lambda: ready(worker_port))

        policy_path = "/v1/routing-policy" + query + f"&project_id={project}"
        policy, _ = call(port, policy_path, 200, headers=session)
        call(port, policy_path, 200, headers=session, method="PUT", body={
            "expected_revision": policy["revision"],
            "policy": {"data_requirements": {"allowed_regions": ["us-east"], "require_current_assurance": True}},
        })
        capabilities, _ = call(port, f"/v1/workflows/capabilities{query}&project_id={project}", 200, headers=session)
        assert any(primitive["kind"] == "web_search" for primitive in capabilities["primitives"])
        visible = next(model for model in capabilities["models"] if model["id"] == MODEL)
        assert OFFER in visible["search_offer_ids"]

        node = {"id": "search", "title": "Research", "kind": "web_search", "model": MODEL, "pinned_offer_id": OFFER,
                "max_usd_nanos": RATE, "settings": {"query": {"source": "request", "field": "brief"}, "max_results": fixed(5)}}
        graph = {"schema": 1, "title": "Search and answer", "max_usd_nanos": RATE + 8_000,
                 "inputs": {"brief": {"kind": "text", "title": "Research topic"}},
                 "nodes": [node, {"id": "answer", "title": "Answer", "kind": "text", "model": CHAT_MODEL,
                     "max_usd_nanos": 8_000, "settings": {"prompt": {"source": "template", "text": "Summarize:\n{{step.search}}"},
                     "max_output_tokens": fixed(32)}},
                     {"id": "route", "title": "Choose source text", "kind": "condition", "model": "", "max_usd_nanos": 0,
                      "condition": "is_true", "settings": {"left": fixed(True)}},
                     {"id": "selected", "title": "Selected text", "kind": "select", "model": "", "max_usd_nanos": 0,
                      "select_type": "text", "settings": {"condition": {"source": "step", "step": "route"},
                          "on_true": {"source": "step", "step": "search"}, "on_false": fixed("Fallback text")}}],
                 "outputs": {"sources": "search", "answer": "answer", "selected": "selected"}}
        create = project_path + "/workflows" + query
        body = {"inputs": {"brief": QUERY}}

        for altered, cap in [(dict(node, pinned_offer_id=None), graph["max_usd_nanos"]),
                             (dict(node, pinned_offer_id=unreviewed["id"]), graph["max_usd_nanos"]),
                             (dict(node, max_usd_nanos=RATE - 1), graph["max_usd_nanos"]),
                             (node, graph["max_usd_nanos"] - 1)]:
            invalid, _ = call(port, create, 201, method="POST", headers=session,
                              body={**graph, "max_usd_nanos": cap, "nodes": [altered, *graph["nodes"][1:]]})
            path = project_path + f"/workflows/{invalid['id']}/test-runs" + query
            call(port, path, 400, method="POST", headers={**session, "Idempotency-Key": token_hex(12)},
                 body={**body, "revision": invalid["revision"]})

        draft, _ = call(port, create, 201, method="POST", headers=session, body=graph)
        manage = project_path + f"/workflows/{draft['id']}"
        test_path = manage + "/test-runs" + query
        test_body = {**body, "revision": draft["revision"]}
        canceled, _ = call(port, test_path, 202, method="POST", headers={**session, "Idempotency-Key": token_hex(12)}, body=test_body)
        cancel_path, cancellation_query = canceled["status_url"].split("?", 1)
        call(port, f"{cancel_path}/cancel?{cancellation_query}", 204, method="POST", headers=session, body={})
        test_headers = {**session, "Idempotency-Key": token_hex(12)}
        trial, _ = call(port, test_path, 202, method="POST", headers=test_headers, body=test_body)
        assert not vendor.requests and not chat.requests
        sql("UPDATE workflow_runs SET next_at = clock_timestamp() + interval '1 minute' WHERE id = :'run'", run=trial["id"])

        removed_path = directory / "workflow-search-without-exact-offer.json"
        removed_path.write_text(json.dumps({**catalog, "offers": [alternate, unreviewed, chat_offer]}))
        check = subprocess.run([gateway, "catalog", "check-drain", "--catalog", removed_path], cwd=directory, env=env,
                               capture_output=True, text=True, timeout=10)
        assert check.returncode == 1, (check.stdout, check.stderr)
        assert json.loads(check.stdout)["workflow_generation_blockers"] == [
            {"model": MODEL, "kind": "web_search", "pinned_offer_id": OFFER, "first_frame": False,
             "references": 1, "reason": "generation_route_unavailable"},
        ]

        with worker("workflow-search-first-worker"):
            sql("UPDATE workflow_runs SET next_at = clock_timestamp() WHERE id = :'run'", run=trial["id"])
            deadline = monotonic() + 12
            while monotonic() < deadline:
                interrupted, _ = call(port, trial["status_url"], 200, headers=session)
                if interrupted["steps"]:
                    assert interrupted["steps"][0]["node"] == "search"
                    break
                sleep(0.03)
            else:
                raise AssertionError(f"The search step was never checkpointed: {interrupted}")

        with worker("workflow-search-restarted-worker"):
            state, status_headers = wait_for_run(port, trial, session)
            sources = state["outputs"]["sources"]
            assert status_headers["Cache-Control"] == "private, no-store"
            assert sources["type"] == "web_search" and sources["request_id"] == state["steps"][0]["request"]
            assert sources["results"] == [{"url": CITATION, "title": "Synthetic citation", "highlights": ["private synthetic highlight", "é" * 256]}]
            assert sources["text"].startswith("Untrusted web search excerpts.") and len(sources["text"].encode()) <= 3800
            assert state["outputs"]["answer"] == {"type": "text", "text": CHAT_OUTPUT}
            assert state["outputs"]["selected"] == {"type": "text", "text": sources["text"]}
            assert chat.requests[0]["messages"][-1]["content"] == "Summarize:\n" + sources["text"]
            replay, _ = call(port, test_path, 200, method="POST", headers=test_headers, body=test_body)
            assert replay["id"] == trial["id"] and replay["replayed"] is True
            assert len(vendor.requests) == len(chat.requests) == 1
            child, _ = call(port, f"/v1/requests/{sources['request_id']}?account_id={account}&project_id={project}", 200, headers=session)
            assert child["quote"]["selected_offer_id"] == OFFER
            assert child["quote"]["candidates"][0]["estimated_usd_nanos"] == RATE

            call(port, manage + "/versions" + query, 200, method="POST", headers=session,
                 body={"revision": draft["revision"], "active_version": None})
            endpoint = project_path + f"/workflow-endpoints/{draft['id']}"

            def app(scopes):
                value, _ = call(port, manage + "/apps" + query, 201, headers=session, method="POST",
                                body={"name": "Search fixture app", "days": 1, "scopes": scopes})
                return {"Authorization": "Bearer " + value["secret"], "Idempotency-Key": token_hex(12)}

            readable = app(["runs:submit", "runs:read", "outputs:read"])
            denied = app(["runs:submit", "runs:read"])
            contract, _ = call(port, endpoint + "/openapi.json", 200, headers=readable)
            assert contract["x-workflow-output-types"] == {"sources": "web_search", "answer": "text", "selected": "text"}
            assert "WorkflowSearchOutput" in contract["components"]["schemas"]
            original, _ = call(port, endpoint + "/runs", 202, method="POST", headers=readable, body=body)
            published, _ = wait_for_run(port, original, readable)
            call(port, original["status_url"], 404, headers=denied)
            assert published["outputs"]["sources"]["results"] == sources["results"]
            assert len(vendor.requests) == len(chat.requests) == 2
            sql("UPDATE gateway_provider_runs SET result_expires_at = clock_timestamp() - interval '1 second' "
                "WHERE request_id = :'request'", request=published["outputs"]["sources"]["request_id"])
            expired, headers = call(port, original["status_url"], 200, headers={**readable, "If-None-Match": '"old"'})
            assert set(expired["outputs"]) == {"answer"}
            assert headers["Cache-Control"] == "private, no-store"
    print("PASS exact offer rollout, assurance and caps, queued cancellation, search receipt replay/restart, downstream text, scoped sources and native expiry")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-workflow-search-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
