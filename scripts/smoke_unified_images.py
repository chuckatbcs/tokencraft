"""Verify model discovery, scoped image generation and editing, and retained image receipts."""

import argparse
from base64 import b64encode
import json
from hashlib import sha256
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import Connector, ConnectorHandler, PIXELS, eventually, serve
from smoke_connector_artifact_validation import check_failed_artifact
from smoke_connector_recovery import fixture_png, wait_for_status
from smoke_workflow_contract import HOST, assert_private_response, call, ready, rehearse, service

TRANSPARENT_PIXELS = fixture_png((35, 95, 210, 128), 16, 16)
OPAQUE_ALPHA_PIXELS = fixture_png((35, 95, 210, 255), 16, 16)


class ImageConnector(ConnectorHandler):
    def do_POST(self):
        if self.path != "/v1/jobs" or not self.authorized():
            return self.reply(404, {})
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        request = payload["request_id"]
        assert self.headers["Idempotency-Key"] == request
        with self.server.lock:
            self.server.jobs[request] += 1
            self.server.inputs[request] = payload["input"]
        return self.reply(200, {
            "version": 1, "request_id": request, "outcome": {"status": "accepted", "handle": request},
        })

    def do_GET(self):
        fields = self.path.strip("/").split("/")
        if self.authorized() and len(fields) == 5 and fields[3:] == ["artifacts", "0"]:
            with self.server.lock:
                job = self.server.inputs.get(fields[2], {})
            if job.get("prompt") == "Synthetic translucent square":
                return self.reply(200, TRANSPARENT_PIXELS, "image/png")
            if job.get("prompt") == "Synthetic fully opaque alpha channel":
                return self.reply(200, OPAQUE_ALPHA_PIXELS, "image/png")
        return super().do_GET()


def profile(directory, settings, connector):
    catalog = Path(settings["TOKENCRAFT_CORE_CATALOG"])
    document = json.loads(catalog.read_bytes())
    common = {
        "provider": "self_hosted", "adapter": "connector_queue", "local_binding": "image-fixture",
        "upstream_model": "synthetic-image",
        "pricing": {"kind": "image", "usd_nanos_per_image": 100, "aspect_ratios": ["1:1", "4:3"]},
    }
    for model, edit in [("studio-image", False), ("studio-edit", True)]:
        capabilities = {"kind": "image_edit" if edit else "text_to_image", "max_output_count": 1,
                        "output": {"formats": ["png"], "qualities": ["standard"]}}
        if edit:
            capabilities["inputs"] = {
                "source_image": {"media_types": ["image/png"], "min_count": 1, "max_count": 1, "max_bytes": 1024},
            }
        else:
            capabilities["output"]["backgrounds"] = ["transparent", "opaque"]
        document["offers"].append({
            **common, "id": model, "model": model, "image_edit": edit, "capabilities": [capabilities],
        })
    path = directory / "image-catalog.json"
    path.write_text(json.dumps(document))
    bindings = directory / "image-bindings.json"
    bindings.write_text(json.dumps({"version": 1, "bindings": [{
        "name": "image-fixture", "revision": "v1", "origin": f"http://{HOST}:{connector.server_port}/",
        "token_env": "TOKENCRAFT_CONNECTOR_TOKEN_STUDIO_IMAGE", "accepts_image_edits": True,
    }]}))
    return dict(settings, TOKENCRAFT_PROCESS_ROLE="combined", TOKENCRAFT_CORE_CATALOG=str(path),
                TOKENCRAFT_CONNECTORS=str(bindings), TOKENCRAFT_CONNECTOR_TOKEN_STUDIO_IMAGE=connector.token)


def verify(gateway, directory, settings, session, account, project):
    connector = Connector()
    connector.RequestHandlerClass = ImageConnector
    connector.inputs = {}
    with serve(connector):
        env = profile(directory, settings, connector)
        port = int(env["API_GATEWAY_PORT"])
        with service("unified-images", [gateway], directory, env, lambda: ready(port)):
            def credential(client, scopes=("requests:submit", "requests:read")):
                grant, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}",
                                201, method="POST", headers=session,
                                body={"name": client, "client_ref": client, "scopes": list(scopes)})
                return {"Authorization": "Bearer " + grant["token"]}

            auth = credential("image-studio")
            sibling = credential("image-sibling")
            submit_only = credential("image-submit-only", ("requests:submit",))
            root = "/v1/images"
            inventory, headers = call(port, root + "/models", 200, headers=auth)
            assert_private_response(headers)
            rows = {row["id"]: row for row in inventory["models"]}
            assert set(rows) == {"studio-image", "studio-edit"}
            work, = rows["studio-image"]["operation_profiles"]["text_to_image"]
            assert work["workload"]["aspect_ratios"] == ["1:1", "4:3"]
            assert work["capability"]["output"]["backgrounds"] == ["transparent", "opaque"]
            endpoints, _ = call(port, root + "/models/studio-edit/endpoints", 200, headers=auth)
            offer, = endpoints["offers"]
            assert offer["pricing"]["usd_nanos_per_image"] == 100
            assert offer["capabilities"][0]["inputs"]["source_image"]["min_count"] == 1
            assert "local_binding" not in offer and "upstream_model" not in offer
            call(port, root + "/models/runtime_text/endpoints", 404, headers=auth)
            call(port, root + "/models", 401)

            body = {"model": "studio-image", "prompt": "Synthetic red circle", "n": 1,
                    "aspect_ratio": "1:1", "output": {"format": "png", "quality": "standard"},
                    "max_total_usd_nanos": 100, "app_ref": "image-smoke"}

            def dispatch(payload, key, status=202, headers=auth, path=root):
                return call(port, path, status, method="POST", body=payload,
                            headers={**headers, "Idempotency-Key": key})

            def complete(receipt, headers=auth, expected=PIXELS):
                def result():
                    value, _ = call(port, receipt["image_url"], 200, headers=headers)
                    assert value["status"] not in ("failed", "awaiting_reconciliation", "canceled"), value
                    return value if value["status"] == "succeeded" else None
                eventually(result, "image output")
                value = result()
                tile, = value["data"]
                raw, response = call(port, tile["url"], 200, headers=headers)
                assert sha256(raw).hexdigest() == tile["artifact"]["sha256"]
                assert raw == expected and tile["content_type"] == "image/png"
                assert response["X-TokenCraft-Content-Sha256"] == tile["artifact"]["sha256"]
                assert value["estimated_usd_nanos"] == "100" and value["expires_at"]
                assert value["provider_charge"]["unit"] == "credit" and value["provider_charge"]["quantity"] == "1.25"
                assert "provider_reported_usd_nanos" not in value
                return value

            quote, _ = call(port, root, 200, method="POST", headers=auth, body=dict(body, dry_run=True))
            chosen, = [row for row in quote["candidates"] if row["selected"]]
            assert chosen["estimated_usd_nanos"] == 100 and quote["expires_at"] and not connector.jobs
            dispatch(dict(body, n=2), "image-count-limit", 400)
            dispatch(dict(body, max_total_usd_nanos=99), "image-cost-limit", 400)
            dispatch(dict(body, input_references=["https://example.com/image.png"]), "image-url", 422)
            dispatch(dict(body, output={"format": "png", "quality": "high"}), "image-quality", 400)

            request = dict(body, quote_id=quote["id"])
            receipt, headers = dispatch(request, "signed-image-generation")
            assert headers["Location"] == receipt["image_url"] and headers["TokenCraft-Request-Id"] == receipt["id"]
            assert dispatch(request, "signed-image-generation", 200)[0] == receipt
            dispatch(dict(request, prompt="Different outline"), "signed-image-generation", 409)
            call(port, receipt["image_url"], 404, headers=sibling)
            call(port, receipt["image_url"], 403, headers=submit_only)
            assert complete(receipt)["model"] == "studio-image"
            assert connector.jobs[receipt["id"]] == 1 and connector.inputs[receipt["id"]]["kind"] == "image"
            _, cached = call(port, receipt["image_url"], 200, headers=auth)
            call(port, receipt["image_url"], 304, headers={**auth, "If-None-Match": cached["ETag"]})

            transparent = dict(body, prompt="Synthetic translucent square",
                               output={**body["output"], "background": "transparent"})
            quote, _ = call(port, root, 200, method="POST", headers=auth, body=dict(transparent, dry_run=True))
            selected, = [row for row in quote["candidates"] if row["selected"]]
            assert selected["applied_output"]["background"] == "transparent"
            submitted = dict(transparent, quote_id=quote["id"])
            generated, _ = dispatch(submitted, "verified-transparent-image")
            result = complete(generated, expected=TRANSPARENT_PIXELS)
            assert result["background"] == "transparent"
            assert connector.inputs[generated["id"]]["output"]["background"] == "transparent"
            assert dispatch(submitted, "verified-transparent-image", 200)[0] == generated
            assert connector.jobs[generated["id"]] == 1
            call(port, result["data"][0]["url"], 404, headers=sibling)
            dispatch(dict(transparent, output={"format": "jpeg", "background": "transparent"}),
                     "background-needs-png", 400)

            opaque = dict(body, prompt="Synthetic fully opaque alpha channel",
                          output={**body["output"], "background": "opaque"})
            generated, _ = dispatch(opaque, "verified-opaque-image")
            assert complete(generated, expected=OPAQUE_ALPHA_PIXELS)["background"] == "opaque"
            for sample, key in [
                (dict(transparent, prompt=opaque["prompt"]), "opaque-pixels-rejected"),
                (dict(opaque, prompt=transparent["prompt"]), "translucent-pixels-rejected"),
            ]:
                invalid, _ = dispatch(sample, key)
                check_failed_artifact(port, invalid, auth)

            asset, _ = call(port, "/v1/assets", 201, method="POST", body=PIXELS, headers={
                **auth, "Content-Type": "image/png", "X-TokenCraft-Content-Sha256": sha256(PIXELS).hexdigest(),
            })
            edit = dict(body, model="studio-edit", operation="image_edit", input_references=[
                {"kind": "source_image", "source": {"type": "upload", "id": asset["id"]}},
            ])
            dispatch(dict(edit, input_references=[]), "image-source-required", 400)
            dispatch(dict(edit, output={**edit["output"], "background": "transparent"}), "background-not-advertised", 400)
            dispatch(edit, "image-cross-client-edit", 404, headers=sibling)
            edited, _ = dispatch(edit, "image-edit")
            assert complete(edited)["model"] == "studio-edit"
            assert connector.inputs[edited["id"]]["kind"] == "image_edit"
            assert dispatch(edit, "image-edit", 200)[0] == edited and connector.jobs[edited["id"]] == 1

            legacy = {
                "input": {"model": "studio-edit", "workload": {"kind": "image", "count": 1, "aspect_ratio": "1:1"}},
                "prompt": "Synthetic legacy edit", "source_sha256": sha256(PIXELS).hexdigest(),
            }
            legacy_quote, _ = call(port, "/v1/image/edits", 200, method="POST", headers=auth, body=dict(legacy, dry_run=True))
            legacy_body = dict(legacy, quote_id=legacy_quote["id"], source_image_base64=b64encode(PIXELS).decode())
            legacy_receipt, _ = dispatch(legacy_body, "legacy-image-edit", path="/v1/image/edits")
            assert complete(dict(legacy_receipt, image_url=f"{root}/{legacy_receipt['id']}"))["model"] == "studio-edit"
            assert connector.jobs[legacy_receipt["id"]] == 1

            query = f"?account_id={account}&project_id={project}"
            session_receipt, _ = dispatch(body, "session-image", headers=session, path=root + query)
            assert session_receipt["image_url"].endswith(query)
            session_result = complete(session_receipt, session)
            assert session_result["data"][0]["url"].endswith(query)
            call(port, f"/v1/projects/{project}/requests/{receipt['id']}/content?account_id={account}",
                 200, method="DELETE", headers=session)
            gone, _ = call(port, receipt["image_url"], 410, headers=auth)
            assert gone["error"]["code"] == "image_result_unavailable"
            assert dispatch(request, "signed-image-generation", 200)[0] == receipt
            print("PASS scoped image discovery, signed replay, edits, verified PNG backgrounds, and output expiry")

        with service("image-background-admission", [gateway], directory, dict(env, TOKENCRAFT_PROCESS_ROLE="api"), lambda: ready(port)):
            pending, _ = dispatch(transparent, "withdrawn-image-background")
            assert connector.jobs[pending["id"]] == 0
        file = Path(env["TOKENCRAFT_CORE_CATALOG"])
        document = json.loads(file.read_bytes())
        offer = next(offer for offer in document["offers"] if offer["id"] == "studio-image")
        del offer["capabilities"][0]["output"]["backgrounds"]
        file.write_text(json.dumps(document))
        with service("image-background-worker", [gateway], directory, env, lambda: ready(port)):
            failed = wait_for_status(port, pending, auth, "failed", 10)
            assert failed["upstream"]["error_code"] == "provider_image_background_unavailable"
            assert connector.jobs[pending["id"]] == 0
            print("PASS a queued background request never reaches the provider after support is withdrawn")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    options = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-unified-images-") as directory:
        rehearse(options.gateway.resolve(), options.admin.resolve(), Path(directory), verification=verify)
