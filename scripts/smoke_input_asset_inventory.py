"""Exercise scoped asset inventory and admission-safe retirement on local fixtures."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta
from hashlib import sha256
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from urllib.parse import urlencode

from smoke_account_usage import project_fixture_database
from smoke_cell_faults import serve
from smoke_compatible_audio import AudioProvider, TRANSCRIBED_TEXT, WAV
from smoke_connector_recovery import wait_for_status
from smoke_plugin_inference import config
from smoke_workflow_contract import HOST, assert_private_response, call, loopback_port, provision, ready, rehearse, service, setup_api


def verify(gateway, directory, settings, session, account, project, *, owner):
    sql, hold, waiting = project_fixture_database(directory, owner)
    client = "asset-fixture-client"
    scope_query = "?" + urlencode({"account_id": account, "project_id": project})
    with serve(ThreadingHTTPServer((HOST, 0), AudioProvider)) as provider:
        provider.jobs, provider.refused, provider.release = {}, [], Event()
        env = dict(config(directory, provider.server_port, settings), TOKENCRAFT_PROCESS_ROLE="api")
        with setup_api(gateway, directory, env) as (port, _):
            def issue(name, client_ref, scopes, project_id=project):
                key, _ = call(port, f"/v1/projects/{project_id}/service-principals?account_id={account}", 201,
                              method="POST", headers=session,
                              body={"name": name, "client_ref": client_ref, "scopes": scopes})
                return {"Authorization": "Bearer " + key["token"]}

            scopes = ["requests:submit", "requests:read", "requests:cancel"]
            auth = issue("Input asset manager", client, scopes)
            other_client = issue("Other client", "other-asset-client", scopes)
            writer = issue("Submit only", client, ["requests:submit"])
            reader = issue("Read only", client, ["requests:read"])
            without_cancel = issue("Submit and read", client, ["requests:submit", "requests:read"])
            outsider, _, _ = provision(port)
            other_project, _ = call(port, f"/v1/projects?account_id={account}", 201, method="POST", headers=session,
                                    body={"name": "Separate input scope"})
            sibling = issue("Other project", client, scopes, other_project["id"])

            def upload(content, media_type, credentials=auth):
                result, headers = call(port, "/v1/assets", 201, method="POST", body=content, headers={
                    **credentials, "Content-Type": media_type, "X-TokenCraft-Content-Sha256": sha256(content).hexdigest(),
                })
                assert_private_response(headers)
                return result

            def inventory(credentials=auth, expected=200, **filters):
                query = "?" + urlencode(filters) if filters else ""
                page, headers = call(port, "/v1/assets" + query, expected, headers=credentials)
                assert_private_response(headers)
                if expected == 200:
                    assert all(not {"payload", "sha256", "filename", "url"}.intersection(item) for item in page["items"])
                return page

            def retire(id, expected=204, credentials=auth):
                _, headers = call(port, f"/v1/assets/{id}", expected, method="DELETE", headers=credentials)
                assert_private_response(headers)

            def retain(id, expected=200, credentials=auth, query=""):
                kept, headers = call(port, f"/v1/assets/{id}/retain{query}", expected, method="POST", headers=credentials)
                assert_private_response(headers)
                return kept

            def inference(id, **extra):
                return {"model": "transcription", "input": {
                    "type": "transcription", "language": "en", "byte_length": len(WAV),
                    "audio": {"type": "upload", "id": id},
                }, **extra}

            def quote(id, status=200):
                return call(port, "/v1/quotes/scoped", status, method="POST", headers=auth, body={
                    "model": "transcription", "workload": {"kind": "inference", "operation": "transcription", "units": len(WAV)},
                    "operation": {"kind": "transcription", "output": {"format": "json"}, "assets": [
                        {"kind": "reference_audio", "source": {"type": "upload", "id": id}},
                    ]},
                })[0]

            recording = upload(WAV, "audio/wav")
            note = upload(b"Synthetic private input fixture.\n", "text/plain")
            assert upload(WAV, "audio/wav") == recording
            first = inventory(limit=1)
            second = inventory(limit=1, before=first["next_before"])
            assert first["client_ref"] == client and second["next_before"] is None
            assert {first["items"][0]["id"], second["items"][0]["id"]} == {recording["id"], note["id"]}
            assert inventory(session, account_id=account, project_id=project)["items"] == []
            assert inventory(other_client)["items"] == inventory(sibling)["items"] == []
            browser_page, _ = call(port, "/v1/assets" + scope_query, 200, headers={**session, "X-TokenCraft-Client-Ref": client})
            assert browser_page["client_ref"] == client and len(browser_page["items"]) == 2
            inventory(writer, 403)
            inventory(reader, 403)
            inventory(outsider, 404, account_id=account, project_id=project)
            inventory(expected=400, limit=33)
            call(port, f"/v1/assets/{recording['id']}", 404, headers=other_client)
            retire(recording["id"], 403, without_cancel)
            retire(recording["id"], 404, other_client)
            retire(recording["id"], 404, sibling)

            recorded_quote = quote(recording["id"])
            original = inference(recording["id"], quote_id=recorded_quote["id"])
            admitted_headers = {**auth, "Idempotency-Key": "asset-admission-before-retire"}
            accepted, _ = call(port, "/v1/inference", 202, method="POST", headers=admitted_headers, body=original)
            assert not provider.jobs
            retire(recording["id"])
            retire(recording["id"])
            assert [item["id"] for item in inventory()["items"]] == [note["id"]]
            retired = next(item for item in inventory(include_retired="true")["items"] if item["id"] == recording["id"])
            assert retired["retired_at"] and retired["expires_at"] == recording["expires_at"]
            call(port, f"/v1/assets/{recording['id']}", 404, headers=auth)
            quote(recording["id"], status=404)
            call(port, "/v1/inference", 404, method="POST", body=original,
                 headers={**auth, "Idempotency-Key": "fresh-admission-after-retire"})
            call(port, "/v1/audio/transcriptions", 404, method="POST",
                 body={"model": "transcription", "audio": {"type": "upload", "id": recording["id"]}, "byte_length": len(WAV)},
                 headers={**auth, "Idempotency-Key": "compatible-after-retire"})
            replay, _ = call(port, "/v1/inference", 200, method="POST", headers=admitted_headers, body=original)
            assert replay == accepted

            replacement = upload(WAV, "audio/wav")
            assert replacement["id"] != recording["id"] and replacement["sha256"] == recording["sha256"]
            batch_headers = {**auth, "Idempotency-Key": "asset-retirement-batch"}
            batch_body = {"requests": [inference(recording["id"]), inference(replacement["id"])]}
            batch, _ = call(port, "/v1/inference/batches", 202, method="POST", headers=batch_headers, body=batch_body)
            denied, begun = batch["items"]
            assert denied["ordinal"] == 0 and denied["error_code"] == "input_unavailable"
            assert begun["ordinal"] == 1 and begun["request_id"]
            retire(replacement["id"])
            replay_batch, _ = call(port, "/v1/inference/batches", 200, method="POST", headers=batch_headers, body=batch_body)
            assert replay_batch["items"] == batch["items"]

            contested = upload(WAV, "audio/wav")
            contested_quote = quote(contested["id"])
            fresh = inference(contested["id"], quote_id=contested_quote["id"])
            fresh_headers = {**auth, "Idempotency-Key": "asset-retire-lock-winner"}
            with ThreadPoolExecutor(max_workers=1) as job:
                # Hold an uncommitted retirement while admission stages the previous live snapshot.
                # After commit, the final FOR SHARE must observe the retired row and roll back.
                with hold("UPDATE gateway_assets SET retired_at = clock_timestamp() WHERE id = :'id';",
                          commit=True, id=contested["id"]):
                    pending = job.submit(call, port, "/v1/inference", 404, method="POST", headers=fresh_headers, body=fresh, timeout=10)
                    waiting("ORDER BY id COLLATE \"C\" FOR SHARE")
                pending.result(timeout=10)
            assert not provider.jobs
            assert sql("SELECT count(*) FROM gateway_requests WHERE project_id = :'id'", id=project) == "2"

            sql("UPDATE gateway_assets SET expires_at = clock_timestamp() - interval '1 second' WHERE id = :'id'", id=note["id"])
            assert note["id"] not in {item["id"] for item in inventory(include_retired="true")["items"]}
            retire(note["id"], 404)
            retain(note["id"], 404)

            reusable = upload(WAV, "audio/wav")
            reusable_id = reusable["id"]
            assert "retained_at" not in reusable
            retain(reusable_id, 403, writer)
            retain(reusable_id, 403, reader)
            retain(reusable_id, 404, other_client)
            retain(reusable_id, 404, sibling)
            retain(reusable_id, 404, outsider, scope_query)
            assert inventory(retained_only="true")["items"] == []
            with ThreadPoolExecutor(max_workers=2) as jobs:
                first = jobs.submit(retain, reusable_id, credentials=without_cancel)
                repeated = jobs.submit(retain, reusable_id)
                kept = first.result(timeout=10)
                assert repeated.result(timeout=10) == kept
            assert kept["id"] == reusable_id and kept["sha256"] == reusable["sha256"]
            assert datetime.fromisoformat(kept["expires_at"]) - datetime.fromisoformat(kept["retained_at"]) == timedelta(days=30)
            assert upload(WAV, "audio/wav") == kept
            assert call(port, f"/v1/assets/{reusable_id}", 200, headers=auth)[0] == kept
            kept_items = inventory(retained_only="true")["items"]
            assert len(kept_items) == 1 and kept_items[0]["id"] == reusable_id
            assert kept_items[0]["retained_at"] == kept["retained_at"]

            sql("""UPDATE gateway_assets SET retained_at = retained_at - interval '2 hours',
                   expires_at = expires_at - interval '2 hours' WHERE id = :'id'""", id=reusable_id)
            usable = quote(reusable_id)
            admitted_kept, _ = call(port, "/v1/inference", 202, method="POST", body=inference(reusable_id, quote_id=usable["id"]),
                                    headers={**auth, "Idempotency-Key": "retained-asset-past-temporary-expiry"})
            retire(reusable_id)
            retain(reusable_id, 404)
            retire(reusable_id)
            assert inventory(retained_only="true")["items"] == []
            [retired_kept] = inventory(retained_only="true", include_retired="true")["items"]
            assert isinstance(retired_kept["retained_at"], str)
            assert datetime.fromisoformat(retired_kept["expires_at"]) - datetime.fromisoformat(retired_kept["retired_at"]) == timedelta(hours=1)

            retained_candidates = [upload(f"Synthetic stored fixture {index}.\n".encode(), "text/plain") for index in range(16)]
            for candidate in retained_candidates[:-1]:
                retain(candidate["id"])
            last_id = retained_candidates[-1]["id"]
            retain(last_id, 409)
            other_asset = upload(b"Synthetic other client asset.\n", "text/plain", other_client)
            retain(other_asset["id"], 409, other_client)
            assert len(inventory(retained_only="true", include_retired="true")["items"]) == 16
            sql("UPDATE gateway_assets SET expires_at = clock_timestamp() - interval '1 second' WHERE id = :'id'", id=reusable_id)
            retain(last_id)
            assert retain(last_id)["id"] == last_id
            assert len(inventory(retained_only="true")["items"]) == 16
            assert "retained_at" not in upload(b"Synthetic temporary asset beside full retention.\n", "text/plain")

            worker_port = loopback_port()
            worker = dict(env, TOKENCRAFT_PROCESS_ROLE="worker", API_GATEWAY_PORT=str(worker_port))
            with service("input-asset-worker", [gateway], directory, worker, lambda: ready(worker_port)):
                for durable in [accepted["id"], begun["request_id"], admitted_kept["id"]]:
                    receipt = {"status_url": f"/v1/requests/{durable}"}
                    wait_for_status(port, receipt, auth, "succeeded", timeout=12)
                result, _ = call(port, accepted["status_url"] + "/result", 200, headers=auth)
                assert result["result"]["inference"] == {"type": "transcription", "text": TRANSCRIBED_TEXT}
                assert set(provider.jobs) == {accepted["id"], begun["request_id"], admitted_kept["id"]}
            print("PASS scoped asset inventory, retention and separate shared quotas, retirement, deduplication, expiry, race fencing and staged replay")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-input-asset-inventory-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify, with_owner=True)
