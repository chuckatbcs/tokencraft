"""Verify scoped evaluation provenance on a completed synthetic chat batch."""

import argparse
from copy import deepcopy
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_account_usage import project_fixture_database
from smoke_cell_faults import serve
from smoke_chat_synthesis import CANDIDATES
from smoke_connector_recovery import wait_for_status
from smoke_evaluation_suites import CASES, EXPECTED, SLUG
from smoke_stream_failover import CHAT, configure_chat
from smoke_workflow_contract import ComputeFixture, HOST, assert_private_response, call, ready, rehearse, service


class Provider(ComputeFixture):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and not body["stream"]
        assert EXPECTED not in json.dumps(body) and "evaluation_suite" not in body
        assert body["model"] in CANDIDATES and body["max_tokens"] == 64
        self.server.requests.append((body["model"], body["messages"][0]["content"]))
        self.json_reply(200, {
            "id": "evaluation-fixture-response", "model": body["model"],
            "choices": [{"message": {"content": "Synthetic candidate reply."}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 30, "completion_tokens": 5},
        })


def verify(gateway, directory, settings, session, account, project):
    port = int(settings["API_GATEWAY_PORT"])
    project_path = f"/v1/projects/{project}"
    query = f"?account_id={account}"
    suites = f"{project_path}/evaluation-suites"
    batches = "/v1/chat/batches"
    admin = session | {"X-TokenCraft-Client-Ref": "evaluation-client"}
    suite = {"slug": SLUG, "revision": 1}
    requests = [{"custom_id": f"case-{case_index}-model-{model_index}", "body": {
        "model": model, "max_completion_tokens": 64,
        "messages": [{"role": "user", "content": case["prompt"]}],
    }} for case_index, case in enumerate(CASES) for model_index, model in enumerate(CANDIDATES)]
    original = {"evaluation_suite": suite, "requests": requests}

    def key(client):
        grant, _ = call(port, f"{project_path}/service-principals{query}", 201, method="POST", headers=session,
                        body={"name": client or "Unbound evaluation key", "client_ref": client,
                              "scopes": ["requests:submit", "requests:read"]})
        return {"Authorization": "Bearer " + grant["token"]}

    def submit(credential, idempotency, body, expected):
        return call(port, batches, expected, method="POST", body=body,
                    headers=credential | {"Idempotency-Key": idempotency})

    with serve(ThreadingHTTPServer((HOST, 0), Provider)) as upstream:
        upstream.requests = []
        env = dict(settings, **configure_chat(directory, upstream.server_port), TOKENCRAFT_PROCESS_ROLE="combined")
        catalog_path = Path(env["TOKENCRAFT_CORE_CATALOG"])
        catalog = json.loads(catalog_path.read_text())
        template, = catalog["offers"]
        template["pricing"].update(usd_nanos_per_1000_input_tokens=1000, usd_nanos_per_1000_output_tokens=1000)
        catalog["offers"] = [{**template, "id": model, "model": model, "upstream_model": model} for model in CANDIDATES]
        catalog_path.write_text(json.dumps(catalog))
        with service("evaluation-run", [gateway], directory, env, lambda: ready(port)):
            auth, sibling, unbound = key("evaluation-client"), key("evaluation-sibling"), key(None)
            call(port, suites + query, 201, method="POST", headers=admin, body={"slug": SLUG, "cases": CASES})
            submit(sibling, "wrong-client", original, 404)
            submit(unbound, "wrong-namespace", original, 404)
            altered = deepcopy(original)
            altered["requests"][0]["body"]["messages"][0]["content"] += " altered"
            submit(auth, "verified-evaluation", altered, 400)
            altered = deepcopy(original)
            altered["requests"][2]["body"]["max_completion_tokens"] = 63
            submit(auth, "mixed-output-limits", altered, 400)
            altered = deepcopy(original)
            altered["requests"][0]["body"]["temperature"] = 0.8
            submit(auth, "unexpected-options", altered, 400)
            assert call(port, batches, 200, headers=auth)[0]["batches"] == []
            assert upstream.requests == []

            batch, headers = submit(auth, "verified-evaluation", original, 202)
            assert_private_response(headers)
            assert batch["evaluation_suite"] == suite and headers["Location"] == batch["status_url"]
            for item in batch["items"]:
                wait_for_status(port, item, auth, "succeeded", 12)
            assert sorted(upstream.requests) == sorted((model, case["prompt"]) for model in CANDIDATES for case in CASES)
            address = f"{batches}/{batch['id']}"
            completed, _ = call(port, address, 200, headers=auth)
            assert completed["progress"]["succeeded"] == 4 and completed["evaluation_suite"] == suite
            assert call(port, batches, 200, headers=auth)[0]["batches"][0]["evaluation_suite"] == suite
            call(port, f"{suites}/{SLUG}{query}", 200, method="PUT", headers=admin,
                 body={"expected_revision": 1, "cases": [dict(CASES[0], prompt="New synthetic revision.")]})
            assert submit(auth, "verified-evaluation", original, 200)[0] == completed
            altered = {**original, "evaluation_suite": {**suite, "revision": 2}}
            submit(auth, "verified-evaluation", altered, 409)
            submit(auth, "mismatched-revision", altered, 400)
            assert len(upstream.requests) == 4

            call(port, address, 404, headers=sibling)
            assert "evaluation_suite" not in call(port, address, 200, headers=unbound)[0]
            assert "evaluation_suite" not in call(port, batches, 200, headers=unbound)[0]["batches"][0]
            selected_client = unbound | {"X-TokenCraft-Client-Ref": "evaluation-client"}
            assert call(port, address, 200, headers=selected_client)[0]["evaluation_suite"] == suite

            sql, _, _ = project_fixture_database(directory, settings)
            assert sql("""SELECT NOT has_table_privilege(current_user, 'gateway_evaluation_batch_bindings', 'UPDATE, DELETE')""") == "t"
    print("PASS evaluation runs prove exact scope, ordered immutable prompts, completion, and replay after revision changes")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-evaluation-batch-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)


if __name__ == "__main__":
    main()
