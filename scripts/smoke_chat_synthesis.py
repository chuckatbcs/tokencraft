"""Verify signed, scoped synthesis of complete retained chat-batch replies."""

import argparse
import json
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_stream_failover import CHAT, MODEL, configure_chat
from smoke_workflow_contract import ComputeFixture, HOST, assert_private_response, call, ready, rehearse, service


CANDIDATES = (MODEL, "second-synthetic-model")
SYNTHESIZER = "synthetic-synthesis-model"
NONPRIVATE = "synthetic-retaining-model"
PRIVATE = "Synthetic retained candidate text."
QUESTION = "Which shared finding survives comparison?"
ANSWER = "The two candidates agree on the synthetic finding. Candidate 2 adds uncertainty."


class Provider(ComputeFixture):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and not body["stream"] and "tools" not in body
        model = body["model"]
        self.server.requests.append(model)
        reason = "stop"
        if model in CANDIDATES:
            text = f"{PRIVATE} {model}"
            if body["messages"][0]["content"] == "Truncate this reply.":
                reason = "length"
        else:
            assert model == SYNTHESIZER and body["max_tokens"] == 1500
            system, user = body["messages"]
            assert system["role"] == "system" and "untrusted evidence" in system["content"]
            assert user["role"] == "user"
            assert json.loads(user["content"]) == {
                "task": QUESTION,
                "candidates": [
                    {"candidate": i + 1, "response": f"{PRIVATE} {name}"} for i, name in enumerate(CANDIDATES)
                ],
            }
            text = ANSWER
        self.json_reply(200, {
            "id": "synthesis-fixture-response", "model": model,
            "choices": [{"message": {"content": text}, "finish_reason": reason}],
            "usage": {"prompt_tokens": 95, "completion_tokens": 19},
        })


def verify(gateway, directory, settings, session, account, project):
    port = int(settings["API_GATEWAY_PORT"])
    base = "/v1/chat/batches"
    policy = f"/v1/routing-policy?account_id={account}&project_id={project}"
    permissions = ["requests:read", "requests:submit"]
    task = {"model": SYNTHESIZER, "question": QUESTION, "ordinals": [1, 0], "max_total_usd_nanos": 10_000}

    def key(client, scopes=permissions):
        grant, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                        method="POST", headers=session,
                        body={"name": client or "Unbound synthesis key", "client_ref": client, "scopes": scopes})
        return {"Authorization": "Bearer " + grant["token"]}

    def create_batch(idempotency, *, truncated=False):
        rows = [{"custom_id": f"fixture-{i}", "body": {"model": model, "max_completion_tokens": 64,
                 "messages": [{"role": "user", "content": "Truncate this reply." if truncated and i else QUESTION}]}}
                for i, model in enumerate(CANDIDATES)]
        batch, _ = call(port, base, 202, method="POST", body={"requests": rows},
                        headers={**auth, "Idempotency-Key": idempotency})
        for item in batch["items"]:
            wait_for_status(port, item, auth, "succeeded", 12)
        return batch

    def change_privacy(revision, privacy):
        return call(port, policy, 200, method="PUT", headers=session, body={
            "expected_revision": revision, "policy": {"data_requirements": privacy},
        })

    def quote(path, body=task, expected=200, *, headers=None):
        return call(port, path + "/quote", expected, method="POST", body=body, headers=headers or auth)

    def submit(path, quote_id, idempotency, expected=202, *, body=task, headers=None):
        return call(port, path, expected, method="POST", body={"input": body, "quote_id": quote_id},
                    headers={**(headers or auth), "Idempotency-Key": idempotency})

    with serve(ThreadingHTTPServer((HOST, 0), Provider)) as upstream:
        upstream.requests = []
        env = dict(settings, **configure_chat(directory, upstream.server_port))
        path = Path(env["TOKENCRAFT_CORE_CATALOG"])
        catalog = json.loads(path.read_text())
        template, = catalog["offers"]
        template["pricing"].update(usd_nanos_per_1000_input_tokens=1000, usd_nanos_per_1000_output_tokens=1000)
        private = {"processing_regions": ["us"], "training_use": "not_allowed", "retention_seconds": 0}
        catalog["offers"] = [
            {**template, "id": model, "model": model, "upstream_model": model,
             "data_handling": private if model != NONPRIVATE else {"processing_regions": ["us"], "retention_seconds": 300}}
            for model in (*CANDIDATES, SYNTHESIZER, NONPRIVATE)
        ]
        path.write_text(json.dumps(catalog))
        combined = dict(env, TOKENCRAFT_PROCESS_ROLE="combined")
        with service("synthesis-sources", [gateway], directory, combined, lambda: ready(port)):
            auth = key("synthesis-client")
            sibling = key("synthesis-sibling")
            unbound = key(None)
            read_only = key("synthesis-client", ["requests:read"])
            submit_only = key("synthesis-client", ["requests:submit"])
            privacy = {"allowed_regions": ["us"], "require_no_training": True, "max_retention_seconds": 0}
            change_privacy(0, privacy)
            batch = create_batch("synthesis-source-batch")
            truncated = create_batch("synthesis-truncated-batch", truncated=True)
            queued_batch = create_batch("synthesis-queued-batch")
            change_privacy(1, None)

            quote(truncated["status_url"].split("?")[0] + "/synthesis", expected=404)
            panel = f"{base}/{batch['id']}/synthesis"
            quote(panel, expected=404, headers=sibling)
            quote(panel, expected=404, headers=unbound)
            quote(panel, expected=403, headers=read_only)
            quote(panel, expected=403, headers=submit_only)
            quote(panel, {**task, "ordinals": [0, 0]}, 400)
            quote(panel, {**task, "model": CANDIDATES[0]}, 400)
            no_route, _ = quote(panel, {**task, "model": NONPRIVATE})
            assert no_route["selected_offer_id"] is None
            cheap, _ = quote(panel, {**task, "max_total_usd_nanos": 0})
            assert cheap["selected_offer_id"] is None

            preview, headers = quote(panel)
            assert_private_response(headers)
            assert preview["id"].startswith("quo_s1_") and preview["expires_at"]
            assert preview["selected_offer_id"] == SYNTHESIZER and preview["input"]["data_requirements"] == privacy
            expected_sources = [{"ordinal": i, "request_id": row["request_id"], "model": CANDIDATES[i]}
                                for i, row in enumerate(batch["items"])]
            assert preview["synthesis"] == {"batch_id": batch["id"], "sources": expected_sources}
            assert QUESTION not in json.dumps(preview) and PRIVATE not in json.dumps(preview)
            changed, _ = submit(panel, preview["id"], "changed-synthesis-task", 409, body={**task, "question": QUESTION + "!"})
            assert changed["error"]["code"] == "quote_stale"
            receipt, headers = submit(panel, preview["id"], "durable-synthesis-key")
            assert headers["Location"] == receipt["status_url"]
            observed = wait_for_status(port, receipt, auth, "succeeded", 12)
            assert observed["quote"]["synthesis"] == preview["synthesis"]
            requote, _ = call(port, receipt["status_url"] + "/route-preview", 200, headers=auth, method="POST", body={})
            assert requote["recorded"]["synthesis"] == preview["synthesis"]
            assert requote["current"]["selected_offer_id"] == SYNTHESIZER
            assert requote["current"]["input"]["data_requirements"] == privacy
            result, headers = call(port, f"/v1/requests/{receipt['id']}/result", 200, headers=auth)
            assert_private_response(headers)
            assert result["result"]["text"] == ANSWER
            call(port, f"/v1/requests/{receipt['id']}/result", 404, headers=sibling)
            assert upstream.requests.count(SYNTHESIZER) == 1
            assert submit(panel, preview["id"], "durable-synthesis-key", 200,
                          body={**task, "ordinals": [0, 1]})[0] == receipt

        with service("synthesis-admission", [gateway], directory, env, lambda: ready(port)):
            queued_panel = f"{base}/{queued_batch['id']}/synthesis"
            queued_preview, _ = quote(queued_panel)
            queued, _ = submit(queued_panel, queued_preview["id"], "queued-synthesis-key")

            def erase(batch):
                target = batch["items"][0]["request_id"]
                call(port, f"/v1/projects/{project}/requests/{target}/content?account_id={account}", 200,
                     method="DELETE", headers=session)

            erase(batch)
            erase(queued_batch)
            assert submit(panel, preview["id"], "durable-synthesis-key", 200)[0] == receipt
            submit(panel, preview["id"], "durable-synthesis-key", 409, body={**task, "question": QUESTION + "!"})
            submit(panel, preview["id"], "fresh-key-after-removal", 404)
            quote(panel, expected=404)
            assert submit(queued_panel, queued_preview["id"], "queued-synthesis-key", 200)[0] == queued

        with service("synthesis-worker-restart", [gateway], directory, combined, lambda: ready(port)):
            failed = wait_for_status(port, queued, auth, "failed", 12)
            assert failed["upstream"]["error_code"] == "provider_synthesis_evidence_unavailable"
            assert upstream.requests.count(SYNTHESIZER) == 1
    print("PASS signed synthesis provenance, scoped reads, inherited privacy, idempotent replay, and evidence removal before dispatch")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-chat-synthesis-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)


if __name__ == "__main__":
    main()
