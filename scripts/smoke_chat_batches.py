"""Exercise durable, scoped chat batches with a synthetic provider."""

import argparse
import json
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_multimodal_chat import Fixture
from smoke_provider_throttle import database_fixture
from smoke_stream_failover import MODEL, configure_chat
from smoke_workflow_contract import HOST, assert_private_response, call, command, provision, ready, rehearse, service


PLANNED = {"requests": [{"custom_id": "generated", "body": {"model": MODEL,
           "messages": [{"role": "user", "content": "Synthetic generated request."}]}}]}
PRIVATE_LABELS = {"workflow": "fixture-private-batch-label", "version": ""}


class BatchProvider(Fixture):
    def do_POST(self):
        assert self.path == "/v1/chat/completions"
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert body["model"] == MODEL and not body.get("stream") and "metadata" not in body
        self.server.requests.append(body)
        if body["messages"][0]["content"] == "Synthetic row provider-error.":
            self.send_error(400, "Synthetic provider rejection")
            return
        if body.get("response_format") == {"type": "json_object"}:
            assert body["messages"][0]["role"] == "system"
            self.buffered(json.dumps(PLANNED))
            return
        self.buffered("Synthetic batch output.")


def verify(gateway, directory, settings, session, account, project):
    port = int(settings["API_GATEWAY_PORT"])
    base = "/v1/chat/batches"
    scope = f"?account_id={account}&project_id={project}"
    keys = f"/v1/projects/{project}/service-principals?account_id={account}"

    def key(name, permissions, client):
        result, _ = call(port, keys, 201, headers=session, method="POST",
                         body={"name": name, "scopes": permissions, "client_ref": client})
        return {"Authorization": "Bearer " + result["token"]}

    def row(custom_id, **overrides):
        return {"custom_id": custom_id, "body": {"model": MODEL,
                "messages": [{"role": "user", "content": f"Synthetic row {custom_id}."}], **overrides}}

    def create(requests, token, expected=202, *, path=base, auth=None):
        return call(port, path, expected, method="POST", body={"requests": requests},
                    headers={**(auth or batch_auth), "Idempotency-Key": token})

    with serve(ThreadingHTTPServer((HOST, 0), BatchProvider)) as provider:
        provider.requests = []
        env = dict(settings, **configure_chat(directory, provider.server_port))
        catalog_path = Path(env["TOKENCRAFT_CORE_CATALOG"])
        catalog = json.loads(catalog_path.read_text())
        offer, = catalog["offers"]
        offer["pricing"].update(usd_nanos_per_1000_input_tokens=1000, usd_nanos_per_1000_output_tokens=1000)
        offer["capabilities"] = [{"kind": "chat", "features": ["text_output", "structured_output"],
                                  "output": {"formats": ["json"]}}]
        catalog_path.write_text(json.dumps(catalog))
        psql, pg_env, _ = database_fixture(directory, settings)
        with service("batch-admission", [gateway], directory, env, lambda: ready(port)):
            permissions = ["requests:read", "requests:submit", "requests:cancel"]
            batch_auth = key("Batch client", permissions, "batch-client")
            other_client = key("Other client", permissions, "other-client")
            submit_only = key("Submit only", ["requests:submit"], "batch-client")
            read_only = key("Read only", ["requests:read"], "batch-client")

            create([row("duplicate"), row("duplicate")], "invalid-batch-key", 400)
            create([row("read-required")], "submit-only-key", 403, auth=submit_only)
            create([row("body-bound", messages=[{"role": "user", "content": "x" * (256 * 1024)}])],
                   "large-batch-key", 413)

            source = [row("cancel-this", metadata=PRIVATE_LABELS), row("bad-body", stream=True)]
            batch, headers = create(source, "first-chat-batch")
            assert headers["Location"] == batch["status_url"]
            assert_private_response(headers)
            assert batch["status"] == "in_progress"
            queued, rejected = batch["items"]
            assert queued["status"] == "queued" and queued["can_cancel"] and queued["request_id"]
            assert rejected["status"] == "failed" and rejected["error_code"] == "streaming_unsupported"
            assert rejected["request_id"] is None and not rejected["can_cancel"] and rejected["custom_id"] == "bad-body"
            assert batch["progress"]["queued"] == batch["progress"]["failed"] == 1
            assert sum(batch["progress"].values()) == 2
            replay, _ = create(source, "first-chat-batch", 200)
            assert replay == batch
            reordered = [row("cancel-this", metadata=dict(reversed(list(PRIVATE_LABELS.items())))), source[1]]
            replay, _ = create(reordered, "first-chat-batch", 200)
            assert replay == batch
            create([row("cancel-this", metadata={"workflow": "changed"}), source[1]], "first-chat-batch", 409)
            create(list(reversed(source)), "first-chat-batch", 409)
            path = f"{base}/{batch['id']}"
            call(port, path, 404, headers=other_client)
            labels_path = f"/v1/requests/{queued['request_id']}/metadata"
            labels, private_headers = call(port, labels_path, 200, headers=read_only)
            assert labels["metadata"] == PRIVATE_LABELS and labels["expires_at"]
            assert_private_response(private_headers)
            call(port, labels_path, 403, headers=submit_only)
            call(port, labels_path, 404, headers=other_client)
            call(port, f"/v1/inference/batches/{batch['id']}", 404, headers=batch_auth)
            call(port, f"{path}/cancel", 403, method="POST", headers=read_only)
            canceled, _ = call(port, f"{path}/cancel", 200, method="POST", headers=batch_auth)
            assert canceled["status"] == "completed" and canceled["progress"]["canceled"] == 1
            assert canceled["items"][0]["request_id"] == queued["request_id"]
            canceled_again, _ = call(port, f"{path}/cancel{scope}", 200, method="POST", headers=session)
            assert canceled_again == canceled

            source = [row("survives-restart", metadata=PRIVATE_LABELS), row("malformed", metadata={"invalid": 17}),
                      row("provider-error")]
            batch2, _ = create(source, "second-chat-batch", path=f"{base}{scope}", auth=session)
            assert batch2["items"][1]["error_code"] == "invalid_request"
            receipt = batch2["items"][0]
            assert receipt["status"] == "queued"
            labels_path = f"/v1/requests/{receipt['request_id']}/metadata{scope}"
            original_labels, _ = call(port, labels_path, 200, headers=session)
            assert original_labels["metadata"] == PRIVATE_LABELS
            assert PRIVATE_LABELS["workflow"] not in json.dumps(batch2)
            scoped, _ = call(port, f"{base}{scope}&limit=1", 200, headers=session)
            assert scoped["batches"][0]["id"] == batch2["id"]
            assert "items" not in scoped["batches"][0] and scoped["next_cursor"] == batch2["id"]
            older, _ = call(port, f"{base}{scope}&limit=1&before={scoped['next_cursor']}", 200, headers=session)
            assert older["batches"][0]["id"] == batch["id"] and older["next_cursor"] is None
            own, _ = call(port, base, 200, headers=batch_auth)
            assert [item["id"] for item in own["batches"]] == [batch["id"]]
            client_filter = {**session, "X-TokenCraft-Client-Ref": "batch-client"}
            filtered, _ = call(port, f"{base}{scope}", 200, headers=client_filter)
            assert filtered == own
            assert PRIVATE_LABELS["workflow"] not in json.dumps(scoped)
            unrelated_session, other_account, other_project = provision(port)
            call(port, f"{base}/{batch2['id']}?account_id={other_account}&project_id={other_project}",
                 404, headers=unrelated_session)

            # Simulate a process stopping just after native admission committed but before recording its row.
            script = directory / "interrupt-chat-batch.sql"
            script.write_text("UPDATE gateway_inference_batches SET closed_at = NULL WHERE id = :'batch';\n"
                              "DELETE FROM gateway_inference_batch_items WHERE batch_id = :'batch' AND ordinal = 0;\n")
            command(*psql, "-v", f"batch={batch2['id']}", "-f", script, cwd=directory, env=pg_env)
            unfinished, _ = call(port, batch2["status_url"], 200, headers=session)
            assert unfinished["status"] == "submitting" and unfinished["items"][0]["custom_id"] == "survives-restart"
            assert not unfinished["items"][0]["can_cancel"]
            call(port, f"{base}/{batch2['id']}/cancel{scope}", 409, method="POST", headers=session)
            assert not provider.requests

        with service("batch-restart", [gateway], directory, dict(env, TOKENCRAFT_PROCESS_ROLE="combined"), lambda: ready(port)):
            recovered, _ = create(source, "second-chat-batch", 200, path=f"{base}{scope}", auth=session)
            assert recovered["items"][0]["request_id"] == receipt["request_id"]
            replayed_labels, _ = call(port, labels_path, 200, headers=session)
            assert replayed_labels == original_labels
            wait_for_status(port, {"id": receipt["request_id"], "status_url": receipt["status_url"]}, session, "succeeded", 12)
            wait_for_status(port, recovered["items"][2], session, "failed", 12)
            result, _ = call(port, f"/v1/requests/{receipt['request_id']}/result{scope}", 200, headers=session)
            assert result["result"]["text"] == "Synthetic batch output."
            trace, _ = call(port, f"/v1/requests/{receipt['request_id']}/trace{scope}", 200, headers=session)
            assert PRIVATE_LABELS["workflow"] not in json.dumps([trace, result])
            finished, _ = call(port, batch2["status_url"], 200, headers=session)
            assert finished["status"] == "completed" and finished["progress"]["succeeded"] == 1
            assert finished["progress"]["failed"] == 2 and len(provider.requests) == 2
            assert finished["items"][2]["error_code"] and finished["items"][2]["request_id"]

            # Exercise the browser planner's single buffered row with a bound client and cost ceiling.
            planning = [row("request-plan", messages=[{"role": "system", "content": "Draft request JSON."},
                        {"role": "user", "content": "Create one synthetic request."}],
                        response_format={"type": "json_object"}, max_completion_tokens=2048)]
            planner = {**client_filter, "X-TokenCraft-App-Ref": "request-builder-planner"}
            blocked, _ = create(planning, "planner-denied-budget", path=f"{base}{scope}",
                                auth={**planner, "X-TokenCraft-Max-Cost-Nanos": "0"})
            assert blocked["items"][0]["status"] == "failed" and blocked["items"][0]["request_id"] is None
            assert len(provider.requests) == 2
            allowed = {**planner, "X-TokenCraft-Max-Cost-Nanos": "1000000"}
            plan, _ = create(planning, "planner-durable-receipt", path=f"{base}{scope}", auth=allowed)
            plan_receipt, = plan["items"]
            wait_for_status(port, plan_receipt, allowed, "succeeded", 12)
            result_path = f"/v1/requests/{plan_receipt['request_id']}/result"
            plan_result, _ = call(port, result_path + scope, 200, headers=allowed)
            assert json.loads(plan_result["result"]["text"]) == PLANNED
            call(port, result_path, 404, headers=other_client)
            metadata, _ = call(port, f"/v1/generations/{plan_receipt['request_id']}{scope}", 200, headers=allowed)
            assert metadata["app_ref"] == "request-builder-planner" and metadata["client_ref"] == "batch-client"
            repeated, _ = create(planning, "planner-durable-receipt", 200, path=f"{base}{scope}", auth=allowed)
            assert repeated["items"][0]["request_id"] == plan_receipt["request_id"] and len(provider.requests) == 3

            # Duplicate labels must fail at row level without resolving to the valid normalized body.
            normalized = row("duplicate-label", metadata={"workflow": "second"})
            raw = json.dumps({"requests": [normalized]}).replace('"workflow": "second"', '"workflow": "first", "workflow": "second"')
            ambiguous = {**batch_auth, "Idempotency-Key": "duplicate-label-batch", "Content-Type": "application/json"}
            duplicate, _ = call(port, base, 202, method="POST", body=raw.encode(), headers=ambiguous)
            item, = duplicate["items"]
            assert item["status"] == "failed" and item["error_code"] == "invalid_request" and item["request_id"] is None
            call(port, base, 200, method="POST", body=raw.encode(), headers=ambiguous)
            create([normalized], "duplicate-label-batch", 409)
            assert len(provider.requests) == 3
    print("PASS scoped chat batch replay, cancellation, retained results, and encrypted per-row metadata", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-chat-batches-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)


if __name__ == "__main__":
    main()
