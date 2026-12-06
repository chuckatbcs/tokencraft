"""Exercise reviewed Search → Rerank → Text workflow composition on PostgreSQL and loopback suppliers."""

import argparse
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from secrets import token_hex
import subprocess
from tempfile import TemporaryDirectory
from threading import Event
from time import monotonic, sleep

from smoke_cell_faults import serve
from smoke_plugin_inference import Fixture, config
from smoke_provider_throttle import database_fixture
from smoke_web_search import MODEL as SEARCH_MODEL, OFFER as SEARCH_OFFER, PLUGIN, QUERY as SEARCH_QUERY
from smoke_workflow_contract import HOST, call, loopback_port, ready, rehearse, service, wait_for_run
from smoke_workflow_web_search import CHAT_MODEL, CHAT_OUTPUT, Chat, fixed


QUERY = "Find sources for the synthetic archive."
NOTE = "This supporting note belongs to the workflow request."
EXCLUDED = "This fixed candidate should never enter the downstream prompt."
CITATION = "https://www.example.org/synthetic-archive"
HIGHLIGHT = "The archive contains synthetic reading material."
INVALID = "Return duplicate or out-of-range ranks."
ERASE_SOURCE = "Wait to return ranks while the source expires."


class RetrievalConnector(Fixture):
    def do_GET(self):
        if not self.authorize():
            return
        parts = self.path.split("/")
        request_id = parts[3] if len(parts) > 3 else ""
        operation = self.server.jobs.get(request_id)
        if operation is None:
            return self.respond(404, {"error": "unknown job"})
        name = operation["type"]
        if len(parts) == 4:
            return self.respond(200, {"version": 1, "handle": request_id, "status": "succeeded",
                "provider_charge": {"unit": "documents" if name == "rerank" else "search_requests",
                                    "quantity": "3" if name == "rerank" else "1"}})
        assert parts[4:] == ["artifacts", "0"]
        if name == "web_search":
            assert operation["query"] == SEARCH_QUERY
            return self.respond(200, {"type": "web_search",
                "results": [{"url": CITATION, "title": "Synthetic archive", "highlights": [HIGHLIGHT]}]})
        assert name == "rerank" and operation["top_n"] == 2
        first, source, third = operation["documents"]
        assert first == EXCLUDED and third == NOTE
        assert source.startswith("Untrusted web search excerpts.") and CITATION in source and HIGHLIGHT in source
        query = operation["query"]
        if query == ERASE_SOURCE:
            self.server.waiting.set()
            assert self.server.release.wait(timeout=12)
        assert query in {QUERY, INVALID, ERASE_SOURCE}
        order = [{"index": 1, "score": 0.96}, {"index": 2 if query != INVALID else 1, "score": 0.01}]
        return self.respond(200, {"type": "rerank", "ranking": order})


def verify(gateway, directory, settings, session, account, project):
    _, _, sql = database_fixture(directory, settings)
    port, worker_port = int(settings["API_GATEWAY_PORT"]), loopback_port()
    project_path, query = f"/v1/projects/{project}", f"?account_id={account}"
    with ExitStack() as stack:
        supplier = stack.enter_context(serve(ThreadingHTTPServer((HOST, 0), RetrievalConnector)))
        chat = stack.enter_context(serve(ThreadingHTTPServer((HOST, 0), Chat)))
        supplier.jobs, supplier.waiting, supplier.release = {}, Event(), Event()
        chat.requests = []
        env = config(directory, supplier.server_port, settings)
        catalog_path = Path(env["TOKENCRAFT_CORE_CATALOG"])
        catalog = json.loads(catalog_path.read_text())
        rerank = next(offer for offer in catalog["offers"] if offer["id"] == "rerank")
        rerank["data_handling"] = {"processing_regions": ["us-east"]}
        alternate = {**rerank, "id": "unselected-rerank", "pricing": {**rerank["pricing"], "usd_nanos_per_unit": 1}}
        search, = json.loads((PLUGIN / "catalog.example.json").read_text())["offers"]
        search.update(local_binding="inference", upstream_model="web_search", data_handling=rerank["data_handling"],
                      pricing={**search["pricing"], "usd_nanos_per_unit": 200})
        generator = {"id": "workflow-rerank-chat", "model": CHAT_MODEL, "provider": "self_hosted",
            "adapter": "openai_compatible_chat", "local_binding": "ranking-chat", "upstream_model": CHAT_MODEL,
            "data_handling": rerank["data_handling"],
            "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": 1000, "usd_nanos_per_1000_output_tokens": 1000}}
        catalog_path.write_text(json.dumps({"version": 1, "offers": [rerank, alternate, search, generator]}))
        local_chat = directory / "ranking-chat.json"
        local_chat.write_text(json.dumps({"version": 1, "bindings": [{"name": "ranking-chat",
            "endpoint": f"http://{HOST}:{chat.server_port}/v1/chat/completions"}]}))
        env = dict(env, TOKENCRAFT_LOCAL_CHAT_BINDINGS=str(local_chat))
        stack.enter_context(service("workflow-rerank-api", [gateway], directory, dict(env, TOKENCRAFT_PROCESS_ROLE="api"),
                                    lambda: ready(port)))
        policy_path = "/v1/routing-policy" + query + f"&project_id={project}"
        policy, _ = call(port, policy_path, 200, headers=session)
        call(port, policy_path, 200, headers=session, method="PUT", body={"expected_revision": policy["revision"],
            "policy": {"data_requirements": {"allowed_regions": ["us-east"]}}})
        capabilities, _ = call(port, f"/v1/workflows/capabilities{query}&project_id={project}", 200, headers=session)
        assert next(row for row in capabilities["primitives"] if row["kind"] == "rerank")["output"] == "text"
        assert set(next(row for row in capabilities["models"] if row["id"] == "rerank")["rerank_offer_ids"]) == {
            "rerank", "unselected-rerank"}

        rank_node = {"id": "rank", "title": "Rank the candidates", "kind": "rerank", "model": "rerank",
            "pinned_offer_id": "rerank", "max_usd_nanos": 300, "settings": {
                "query": {"source": "request", "field": "query"},
                "document_1": fixed(EXCLUDED), "document_2": {"source": "step", "step": "search"},
                "document_3": {"source": "request", "field": "note"}, "top_n": fixed(2),
            }}
        graph = {"schema": 1, "title": "Search then rank", "max_usd_nanos": 8500,
            "inputs": {"note": {"kind": "text", "title": "Candidate note"}, "query": {"kind": "text", "title": "Ranking query"}},
            "nodes": [
                {"id": "search", "title": "Find sources", "kind": "web_search", "model": SEARCH_MODEL,
                 "pinned_offer_id": SEARCH_OFFER, "max_usd_nanos": 200,
                 "settings": {"query": fixed(SEARCH_QUERY), "max_results": fixed(1)}},
                rank_node,
                {"id": "answer", "title": "Answer from ranked sources", "kind": "text", "model": CHAT_MODEL,
                 "max_usd_nanos": 8000, "settings": {"prompt": {"source": "template", "text": "Summarize:\n{{step.rank}}"},
                                                      "max_output_tokens": fixed(32)}},
            ],
            "outputs": {"ranking": "rank", "answer": "answer"}}
        create = project_path + "/workflows" + query

        def draft_run(definition, expected=202):
            draft, _ = call(port, create, 201, method="POST", headers=session, body=definition)
            manage = project_path + f"/workflows/{draft['id']}"
            path = manage + "/test-runs" + query
            invocation = {**session, "Idempotency-Key": token_hex(12)}
            payload = {"revision": draft["revision"], "inputs": {"query": QUERY, "note": NOTE}, "client_ref": "rank:fixture"}
            result, _ = call(port, path, expected, method="POST", body=payload, headers=invocation)
            return draft, manage, result, path, invocation, payload

        for invalid in (
            {**rank_node, "pinned_offer_id": None}, {**rank_node, "max_usd_nanos": 299},
            {**rank_node, "settings": {**rank_node["settings"], "top_n": fixed(4)}},
            {**rank_node, "settings": {key: value for key, value in rank_node["settings"].items() if key != "document_2"}},
        ):
            draft_run({**graph, "nodes": [graph["nodes"][0], invalid, graph["nodes"][2]]}, expected=400)
        draft, manage, trial, path, invocation, payload = draft_run(graph)
        assert not supplier.jobs and not chat.requests
        changed = directory / "catalog-without-approved-rerank.json"
        changed.write_text(json.dumps({"version": 1, "offers": [alternate, search, generator]}))
        check = subprocess.run([gateway, "catalog", "check-drain", "--catalog", changed], cwd=directory, env=env,
                               capture_output=True, text=True, timeout=10)
        assert check.returncode == 1, (check.stdout, check.stderr)
        assert json.loads(check.stdout)["workflow_generation_blockers"] == [
            {"model": "rerank", "kind": "rerank", "pinned_offer_id": "rerank", "first_frame": False,
             "references": 1, "reason": "generation_route_unavailable"}]
        stack.enter_context(service("workflow-rerank-worker", [gateway], directory,
            dict(env, API_GATEWAY_PORT=str(worker_port), TOKENCRAFT_PROCESS_ROLE="worker"), lambda: ready(worker_port)))
        result, headers = wait_for_run(port, trial, session)
        evidence = result["outputs"]["ranking"]
        assert headers["Cache-Control"] == "private, no-store"
        assert evidence["type"] == "rerank" and evidence["request_id"] == result["steps"][1]["request"]
        assert evidence["ranking"] == [{"index": 1, "score": 0.96}, {"index": 2, "score": 0.01}]
        assert set(evidence) == {"type", "request_id", "expires_at", "ranking"}
        assert result["outputs"]["answer"] == {"type": "text", "text": CHAT_OUTPUT}
        prompt = chat.requests[0]["messages"][-1]["content"]
        assert prompt.startswith("Summarize:\nUntrusted ranked document excerpts.") and len(prompt.encode()) <= 3811
        excerpts = json.loads(prompt.split("\n", 2)[2])
        assert [row["index"] for row in excerpts] == [1, 2] and excerpts[1]["text"] == NOTE
        assert CITATION in excerpts[0]["text"] and EXCLUDED not in prompt
        request_path = f"/v1/requests/{evidence['request_id']}{query}&project_id={project}"
        child, _ = call(port, request_path, 200, headers=session)
        assert child["client_ref"] == "rank:fixture" and child["quote"]["selected_offer_id"] == "rerank"
        assert child["quote"]["candidates"][0]["estimated_usd_nanos"] == 300
        replay, _ = call(port, path, 200, method="POST", headers=invocation, body=payload)
        assert replay["id"] == trial["id"] and replay["replayed"] is True
        assert len(supplier.jobs) == 2 and len(chat.requests) == 1
        sql("UPDATE gateway_provider_runs SET result_expires_at = clock_timestamp() - interval '1 second' WHERE request_id = :'request'",
            request=evidence["request_id"])
        expired, _ = call(port, trial["status_url"], 200, headers={**session, "If-None-Match": '"stale"'})
        assert set(expired["outputs"]) == {"answer"}
        assert call(port, path, 200, method="POST", headers=invocation, body=payload)[0]["id"] == trial["id"]

        def submit_case(text):
            return call(port, path, 202, method="POST", headers={**session, "Idempotency-Key": token_hex(12)},
                body={**payload, "inputs": {"query": text, "note": NOTE}})[0]

        def failed(receipt):
            deadline = monotonic() + 18
            while monotonic() < deadline:
                value, _ = call(port, receipt["status_url"], 200, headers=session)
                if value["status"] == "failed":
                    return value
                sleep(0.1)
            raise AssertionError(f"Expected the workflow to fail, received {value['status']}")

        rejected = failed(submit_case(INVALID))
        assert rejected["error"] == "model_request_failed" and len(rejected["steps"]) == 2
        assert len(chat.requests) == 1
        blocked = submit_case(ERASE_SOURCE)
        assert supplier.waiting.wait(timeout=12)
        source = [request for request, operation in supplier.jobs.items() if operation["type"] == "web_search"][-1]
        sql("UPDATE gateway_provider_runs SET result_expires_at = clock_timestamp() - interval '1 second' WHERE request_id = :'request'",
            request=source)
        supplier.release.set()
        blocked_state = failed(blocked)
        assert blocked_state["error"] == "step_configuration_or_policy_rejected" and len(chat.requests) == 1

        call(port, manage + "/versions" + query, 200, method="POST", headers=session,
             body={"revision": draft["revision"], "active_version": None})
        endpoint = project_path + f"/workflow-endpoints/{draft['id']}"
        application, _ = call(port, manage + "/apps" + query, 201, method="POST", headers=session,
            body={"name": "Rerank without output access", "days": 1, "scopes": ["runs:submit", "runs:read"]})
        auth = {"Authorization": "Bearer " + application["secret"], "Idempotency-Key": token_hex(12)}
        contract, _ = call(port, endpoint + "/openapi.json", 200, headers=auth)
        assert contract["x-workflow-output-types"] == {"answer": "text", "ranking": "rerank"}
        published, _ = call(port, endpoint + "/runs", 202, method="POST", headers=auth, body={"inputs": payload["inputs"]})
        protected, _ = wait_for_run(port, published, auth)
        assert "outputs" not in protected
        call(port, trial["status_url"], 404, headers=auth)
    print("PASS exact Rerank workflow costs, Search composition, ranked excerpts, original ordinals, replay, expiry and scope")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-workflow-rerank-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
