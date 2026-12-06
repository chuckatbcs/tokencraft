"""Verify compatible reranking over the disposable native connector lifecycle."""

import argparse
from base64 import b64decode
from hashlib import sha256
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_multimodal_chat import UPLOADED_IMAGE
from smoke_plugin_inference import Fixture, config
from smoke_workflow_contract import HOST, call, loopback_port, ready, rehearse, service


PATH = "/v1/rerank"
VISION = "rerank-vision"


class RankingProvider(Fixture):
    def do_GET(self):
        if not self.authorize():
            return
        parts = self.path.split("/")
        request_id = parts[3] if len(parts) > 3 else ""
        operation = self.server.jobs.get(request_id)
        if operation is None:
            return self.respond(404, {"error": "unknown job"})
        assert operation["type"] == "rerank"
        query = operation["query"]
        if len(parts) == 4:
            if query == "Pending fixture" and not self.server.release:
                return self.respond(200, {"version": 1, "handle": request_id, "status": "running"})
            return self.respond(200, {
                "version": 1, "handle": request_id, "status": "succeeded",
                "provider_charge": {"unit": "documents", "quantity": str(len(operation["documents"]))},
            })
        assert parts[4:] == ["artifacts", "0"]
        indices = list(reversed(range(len(operation["documents"]))))[:operation["top_n"]]
        ranking = [{"index": index, "score": 1 - ordinal / 64} for ordinal, index in enumerate(indices)]
        if query == "Out of range fixture":
            ranking[0]["score"] = 1.01
        if query == "Invalid index fixture":
            ranking[0]["index"] = len(operation["documents"])
        return self.respond(200, {"type": "rerank", "ranking": ranking})


def verify(gateway, directory, settings, session, account, project):
    with serve(ThreadingHTTPServer((HOST, 0), RankingProvider)) as supplier:
        supplier.jobs = {}
        supplier.release = False
        port = loopback_port()
        env = dict(config(directory, supplier.server_port, settings), API_GATEWAY_PORT=str(port))
        catalog_path, binding_path = [Path(env[name]) for name in ("TOKENCRAFT_CORE_CATALOG", "TOKENCRAFT_CONNECTORS")]
        catalog, bindings = json.loads(catalog_path.read_text()), json.loads(binding_path.read_text())
        base = next(offer for offer in catalog["offers"] if offer["id"] == "rerank")
        catalog["offers"].append(dict(base, id=VISION, model=VISION, capabilities=[{
            "kind": "rerank", "features": ["rerank_images"],
            "inputs": {"reference_image": {"media_types": ["image/png"], "min_count": 0, "max_count": 2, "max_bytes": 512 * 1024}},
            "output": {"formats": ["json"]},
        }]))
        bindings["bindings"][0].update(receipt_lookup=True, accepts_rerank_images=True)
        catalog_path.write_text(json.dumps(catalog))
        binding_path.write_text(json.dumps(bindings))

        def upload(auth, data=UPLOADED_IMAGE, media_type="image/png"):
            result, _ = call(port, "/v1/assets", 201, method="POST", body=data, headers={
                **auth, "Content-Type": media_type, "X-TokenCraft-Content-Sha256": sha256(data).hexdigest(),
            })
            return {"type": "upload", "id": result["id"]}

        def image_quote(auth, source):
            quote, _ = call(port, "/v1/quotes/scoped", 200, method="POST", headers=auth, body={
                "model": VISION, "workload": {"kind": "inference", "operation": "rerank", "units": 2, "results": 1},
                "max_total_usd_nanos": 200, "operation": {"kind": "rerank", "output": {"format": "json"},
                "features": ["rerank_images"], "assets": [{"kind": "reference_image", "source": source}]},
            })
            assert quote["selected_offer_id"] == VISION
            return quote["id"]

        with service("compatible-rerank", [gateway], directory, env, lambda: ready(port)):
            def credential(client, scopes):
                issued, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                                 headers=session, method="POST", body={"name": client, "client_ref": client, "scopes": scopes})
                return {"Authorization": f"Bearer {issued['token']}"}

            auth = credential("ranking-fixture", ["requests:read", "requests:submit", "requests:cancel", "usage:read"])
            sibling = credential("ranking-sibling", ["requests:read", "requests:submit"])
            submit_only = credential("ranking-write-only", ["requests:submit"])
            body = {"model": "rerank", "query": "Which fixture is closest?",
                    "documents": ["red", {"text": "blue"}, "green"], "top_n": 2,
                    "provider": {"only": ["self_hosted"]}}

            def send(payload, key, status=200, *, headers=auth):
                return call(port, PATH, status, method="POST", body=payload, timeout=15,
                            headers={**headers, "Idempotency-Key": key})

            result, response = send(body, "compatible-rank-original")
            first_id = response["TokenCraft-Request-Id"]
            assert result == {"id": first_id, "model": "rerank", "results": [
                {"index": 2, "relevance_score": 1, "document": {"text": "green"}},
                {"index": 1, "relevance_score": 1 - 1 / 64, "document": {"text": "blue"}},
            ]}
            assert response["Location"] == f"/v1/requests/{first_id}"
            assert response["Cache-Control"] == "private, no-store"
            assert supplier.jobs[first_id]["documents"] == ["red", "blue", "green"]
            same, replay = send(dict(body, documents=[{"text": "red"}, "blue", "green"]), "compatible-rank-original")
            assert same == result and replay["Location"] == response["Location"] and len(supplier.jobs) == 1
            send(dict(body, top_n=1), "compatible-rank-original", 409)

            status, _ = call(port, response["Location"], 200, headers=auth)
            assert status["status"] == "succeeded" and status["quote"]["candidates"][0]["estimated_usd_nanos"] == 300
            assert status["quote"]["input"]["workload"] == {"kind": "inference", "operation": "rerank", "units": 3, "results": 2}
            charge = status["upstream"]["provider_charge"]
            assert charge["unit"] == "documents" and charge["quantity"] == "3"
            native, _ = call(port, response["Location"] + "/result", 200, headers=auth)
            assert native["result"]["inference"] == {"type": "rerank", "ranking": [
                {"index": 2, "score": 1}, {"index": 1, "score": 1 - 1 / 64},
            ]}
            call(port, response["Location"] + "/result", 404, headers=sibling)
            send(body, "compatible-rank-read-required", 403, headers=submit_only)
            send(body, "compatible-rank-cap", 400, headers={**auth, "X-TokenCraft-Max-Cost-Nanos": "299"})
            send(dict(body, documents=[{"text": "red", "image": "fixture"}]), "compatible-rank-image", 400)
            send(dict(body, top_n=4), "compatible-rank-overflow", 400)
            assert len(supplier.jobs) == 1

            all_documents = {key: value for key, value in body.items() if key != "top_n"}
            default, _ = send(all_documents, "compatible-rank-all-documents")
            assert [row["index"] for row in default["results"]] == [2, 1, 0]
            for query, code in [("Out of range fixture", "invalid_rerank_result"),
                                ("Invalid index fixture", "provider_failed")]:
                payload = {**body, "query": query}
                idem = "compatible-rank-" + query.split()[0]
                error, failed_headers = send(payload, idem, 502)
                assert error["error"]["code"] == code, error
                duplicate, duplicate_headers = send(payload, idem, 502)
                assert duplicate == error and duplicate_headers["Location"] == failed_headers["Location"]

            pending = dict(body, query="Pending fixture")
            pending_error, pending_headers = send(pending, "compatible-rank-pending", 504)
            assert pending_error["error"]["code"] == "inference_pending"
            supplier.release = True
            wait_for_status(port, {"status_url": pending_headers["Location"]}, auth, "succeeded", 15)
            completed, done = send(pending, "compatible-rank-pending")
            assert done["Location"] == pending_headers["Location"]
            assert completed["id"] == pending_headers["TokenCraft-Request-Id"]
            call(port, f"/v1/projects/{project}/requests/{first_id}/content?account_id={account}", 200,
                 method="DELETE", headers=session)
            expired, expired_headers = send(body, "compatible-rank-original", 410)
            assert expired["error"]["code"] == "result_unavailable" and expired_headers["Location"] == response["Location"]
            assert len(supplier.jobs) == 5
            usage, _ = call(port, "/v1/usage", 200, headers=auth)
            assert usage["totals"]["requests"] == 5 and usage["totals"]["estimated_usd_nanos"] == "1500"
            print("PASS compatible reranking validates ordered positions and scores, scopes receipts, preserves billing and resumes pending work", flush=True)

            source = upload(auth)
            hidden = upload(sibling)
            non_image = upload(auth, b"Fixture text.", "text/plain")
            image_doc = {"image": source, "text": "Reviewed image caption"}
            mixed = {"model": VISION, "query": "Find the image", "documents": ["Synthetic passage", image_doc], "top_n": 1}
            send(dict(mixed, model="rerank"), "image-rerank-text-only", 400)
            send(dict(mixed, documents=[{"image": hidden}]), "image-rerank-sibling-upload", 404)
            send(mixed, "image-rerank-other-client", 404, headers=sibling)
            send(dict(mixed, documents=[{"image": non_image}]), "image-rerank-mime", 400)
            send(dict(mixed, documents=[image_doc] * 3), "image-rerank-offer-limit", 400)
            send(mixed, "image-rerank-cap", 400, headers={**auth, "X-TokenCraft-Max-Cost-Nanos": "199"})
            assert len(supplier.jobs) == 5

            ranked, ranked_headers = send(mixed, "image-rerank-compatible")
            image_id = ranked_headers["TokenCraft-Request-Id"]
            assert ranked["results"] == [{"index": 1, "relevance_score": 1, "document": image_doc}]
            wire = supplier.jobs[image_id]
            assert wire["type"] == "rerank" and wire["documents"][0] == mixed["documents"][0]
            sent_image = wire["documents"][1]
            assert sent_image["text"] == image_doc["text"] and sent_image["image"]["media_type"] == "image/png"
            assert b64decode(sent_image["image"]["data_base64"], validate=True) == UPLOADED_IMAGE
            assert source["id"] not in json.dumps(wire)
            status, _ = call(port, ranked_headers["Location"], 200, headers=auth)
            assert status["quote"]["input"]["workload"]["units"] == 2
            assert status["upstream"]["provider_charge"]["quantity"] == "2"
            assert sent_image["image"]["data_base64"] not in json.dumps(status)
            call(port, ranked_headers["Location"] + "/result", 404, headers=sibling)
            send(dict(mixed, documents=list(reversed(mixed["documents"]))), "image-rerank-compatible", 409)

            native_input = {"type": "rerank", "query": mixed["query"], "documents": mixed["documents"], "top_n": 1}
            native, _ = call(port, "/v1/inference", 202, method="POST",
                headers={**auth, "Idempotency-Key": "image-rerank-signed"}, body={
                    "model": VISION, "quote_id": image_quote(auth, source), "max_total_usd_nanos": 200, "input": native_input,
                })
            wait_for_status(port, native, auth, "succeeded", 12)
            assert supplier.jobs[native["id"]] == wire
            call(port, "/v1/assets/" + source["id"], 204, method="DELETE", headers=auth)
            replay, replay_headers = send(mixed, "image-rerank-compatible")
            assert replay == ranked and replay_headers["TokenCraft-Request-Id"] == image_id
            send(mixed, "image-rerank-retired-upload", 404)
            assert len(supplier.jobs) == 7

        with service("rerank-api-only", [gateway], directory, dict(env, TOKENCRAFT_PROCESS_ROLE="api"), lambda: ready(port)):
            queued_image = upload(auth)
            queued, _ = call(port, "/v1/inference", 202, method="POST",
                headers={**auth, "Idempotency-Key": "image-rerank-removed-before-send"}, body={
                    "model": VISION, "input": dict(native_input, documents=["Synthetic passage", {"image": queued_image}]),
                })
            call(port, "/v1/assets/" + queued_image["id"], 204, method="DELETE", headers=auth)
        with service("rerank-after-retirement", [gateway], directory, env, lambda: ready(port)):
            stopped = wait_for_status(port, queued, auth, "failed", 12)
            assert stopped["upstream"]["error_code"] == "provider_rerank_image_unavailable"
            assert len(supplier.jobs) == 7
        print("PASS scoped image reranking verifies exact connector bytes, ordinals, quotes, cost, and queued upload retirement", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-compatible-rerank-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify)
