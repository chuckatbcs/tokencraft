"""Dispatch private source and mask PNGs through the real GPT Image edit connector."""

import argparse
from base64 import b64encode
from email import policy
from email.parser import BytesParser
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory

from inference_fixture import image_input, image_offer
from smoke_cell_faults import serve
from smoke_connector_recovery import fixture_png, wait_for_status
from smoke_workflow_contract import HOST, ROOT, assert_private_response, call, command, loopback_port, ready, rehearse, service


PLUGIN = ROOT / "plugins/providers/inference/openai-images"
MODEL = "gpt-image-edit-fixture"
KEY = "synthetic-image-edit-key"
SOURCE = fixture_png((30, 90, 150), 1024, 1024)
MASK = fixture_png((255, 255, 255, 0), 1024, 1024)
OPAQUE_MASK = fixture_png((255, 255, 255, 255), 1024, 1024)
MISMATCHED_MASK = fixture_png((255, 255, 255, 0), 1024, 768)
SMALL_PNG = fixture_png((170, 90, 23), 32, 32)
FINAL = fixture_png((170, 90, 23), 1024, 1024)
USAGE = {"input_tokens": 43, "output_tokens": 80, "total_tokens": 123,
         "input_tokens_details": {"image_tokens": 37, "text_tokens": 6}}
SOURCE_EDIT = "Synthetic unmasked GPT Image edit."
MASKED_EDIT = "Synthetic GPT Image edit of the alpha-zero region."
SMALL_RESULT = "Synthetic provider returns an incorrect square size."


class Vendor(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        assert self.path == "/v1/images/edits"
        assert self.headers["Authorization"] == "Bearer " + KEY
        assert self.headers["Accept"] == "text/event-stream"
        assert self.headers.get_content_type() == "multipart/form-data"
        data = self.rfile.read(int(self.headers["Content-Length"]))
        parts = BytesParser(policy=policy.default).parsebytes(
            b"Content-Type: " + self.headers["Content-Type"].encode() + b"\r\n\r\n" + data)
        form = {}
        files = {}
        for part in parts.iter_parts():
            field = part.get_param("name", header="content-disposition")
            assert field not in form and field not in files
            if part.get_filename():
                assert part.get_content_type() == "image/png"
                files[field] = (part.get_filename(), part.get_payload(decode=True))
            else:
                form[field] = part.get_content().strip()
        prompt = form["prompt"]
        assert form == {"model": MODEL, "prompt": prompt, "size": "1024x1024", "n": "1", "stream": "true",
                        "partial_images": "0", "output_format": "png",
                        **({"quality": "medium", "background": "opaque"} if prompt == MASKED_EDIT else {})}
        assert files == {"image[]": ("source.png", SOURCE),
                         **({"mask": ("mask.png", MASK)} if prompt == MASKED_EDIT else {})}
        assert prompt in (SOURCE_EDIT, MASKED_EDIT, SMALL_RESULT)
        self.server.prompts.append(prompt)
        output = SMALL_PNG if prompt == SMALL_RESULT else FINAL
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        # Neither generation event names nor partials can substitute for the final edit.
        for kind, result in (("image_generation.completed", SMALL_PNG), ("image_edit.partial_image", SMALL_PNG),
                             ("image_edit.completed", output)):
            event = {"type": kind, "b64_json": b64encode(result).decode(), "usage": USAGE, "output_format": "png"}
            self.wfile.write(b"data: " + json.dumps(event).encode() + b"\n\n")


def configure(directory, settings, plugin_port, token):
    catalog = json.loads(Path(settings["TOKENCRAFT_CORE_CATALOG"]).read_text())
    offer = image_offer("fixture_edit", "openai", "openai-images-edit", MODEL, 57, ["1:1", "3:2", "2:3"], {
        "formats": ["png"], "qualities": ["low", "standard", "high"], "backgrounds": ["opaque", "transparent"],
        "dimensions": [{"width": w, "height": h} for w, h in ((1024, 1024), (1536, 1024), (1024, 1536))],
    }, inputs={"source_image": image_input(), "mask": image_input(min_count=0)})
    catalog["offers"].append(offer)
    catalog_path = directory / "openai-edit-catalog.json"
    catalog_path.write_text(json.dumps(catalog))
    bindings = json.loads((PLUGIN / "edit.bindings.example.json").read_text())
    bindings["bindings"][0]["origin"] = f"http://{HOST}:{plugin_port}/"
    binding_path = directory / "openai-edit-bindings.json"
    binding_path.write_text(json.dumps(bindings))
    return dict(settings, TOKENCRAFT_PROCESS_ROLE="combined", TOKENCRAFT_CORE_CATALOG=str(catalog_path),
                TOKENCRAFT_CONNECTORS=str(binding_path), TOKENCRAFT_CONNECTOR_TOKEN_OPENAI_IMAGES=token), offer["model"]


def verify(gateway, directory, settings, session, account, project, *, owner):
    vendor = ThreadingHTTPServer((HOST, 0), Vendor)
    vendor.prompts = []
    port, plugin_port, token = int(settings["API_GATEWAY_PORT"]), loopback_port(), token_hex(32)
    state_dir = directory / "openai-edit-state"
    plugin = {"PATH": settings["PATH"], "PORT": str(plugin_port), "TOKENCRAFT_OPENAI_IMAGE_TOKEN": token,
              "TOKENCRAFT_OPENAI_IMAGE_STATE": str(state_dir), "TOKENCRAFT_OPENAI_IMAGE_STATE_KEY": token_hex(32),
              "OPENAI_IMAGE_API_KEY": KEY, "OPENAI_IMAGE_MODELS": MODEL, "OPENAI_IMAGE_EDIT_MODELS": MODEL,
              "OPENAI_IMAGE_API_ORIGIN": f"http://{HOST}:{vendor.server_port}"}
    env, alias = configure(directory, settings, plugin_port, token)
    service_auth = {"Authorization": "Bearer " + token}
    lookup = "/v1/jobs/by-request/req_" + "1" * 26
    with (serve(vendor), service("openai-image-edits", ["node", PLUGIN / "index.mjs"], directory, plugin,
                               lambda: call(plugin_port, lookup, 404, headers=service_auth)),
          service("image-edit-api", [gateway], directory, env, lambda: ready(port))):
        def credential(client):
            key, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                          method="POST", headers=session, body={"name": client, "client_ref": client,
                                                              "scopes": ["requests:submit", "requests:read", "requests:cancel"]})
            return {"Authorization": "Bearer " + key["token"]}

        auth, neighbor = credential("gpt-image-edit"), credential("gpt-image-edit-neighbor")

        def submit(path, body, key, status, headers=auth):
            return call(port, path, status, method="POST", body=body, headers={**headers, "Idempotency-Key": key})[0]

        def upload(kind, png):
            row, _ = call(port, "/v1/assets", 201, method="POST", body=png, headers={
                **auth, "Content-Type": "image/png", "X-TokenCraft-Content-Sha256": sha256(png).hexdigest(),
            })
            return {"kind": kind, "source": {"type": "upload", "id": row["id"]}}

        def completed(receipt):
            status = wait_for_status(port, receipt, auth, "succeeded", 12)
            assert status["upstream"]["image_usage"] == USAGE
            image_url = f"/v1/images/{receipt['id']}"
            view, headers = call(port, image_url, 200, headers=auth)
            assert_private_response(headers)
            assert view["usage"] == USAGE and view["cost_state"] == "estimated" and view["estimated_usd_nanos"] == "57"
            result, = view["data"]
            assert result["width"] == result["height"] == 1024
            assert result["artifact"]["sha256"] == sha256(FINAL).hexdigest()
            pixels, _ = call(port, result["url"], 200, headers=auth)
            assert pixels == FINAL
            call(port, result["url"], 404, headers=neighbor)
            stored = (state_dir / f"{receipt['id']}.json").read_text()
            assert all(value not in stored for value in (b64encode(SOURCE).decode(), b64encode(MASK).decode(), MASKED_EDIT, KEY))
            return view

        native = {"model": alias, "workload": {"kind": "image", "count": 1, "aspect_ratio": "1:1"},
                  "max_total_usd_nanos": 57}
        legacy = {"input": native, "prompt": SOURCE_EDIT, "source_sha256": sha256(SOURCE).hexdigest()}
        quote = submit("/v1/image/edits", dict(legacy, dry_run=True), "gpt-edit-legacy-quote", 200)
        assert quote["candidates"][0]["applied_output"] == {"format": "png", "dimensions": {"width": 1024, "height": 1024}}
        body = dict(legacy, input=quote["input"], quote_id=quote["id"], source_image_base64=b64encode(SOURCE).decode())
        unmasked = submit("/v1/image/edits", body, "gpt-edit-legacy", 202)
        assert submit("/v1/image/edits", body, "gpt-edit-legacy", 200)["id"] == unmasked["id"]
        assert completed(unmasked)["model"] == alias

        source, mask = upload("source_image", SOURCE), upload("mask", MASK)
        wrong_shape = upload("mask", MISMATCHED_MASK)
        opaque = upload("mask", OPAQUE_MASK)
        output = {"format": "png", "quality": "standard", "background": "opaque"}
        edit = {"model": alias, "operation": "image_edit", "prompt": MASKED_EDIT, "max_total_usd_nanos": 57,
                "input_references": [source, mask], "output": output}
        submit("/v1/images", edit, "gpt-edit-sibling", 404, headers=neighbor)
        submit("/v1/images", dict(edit, n=2), "gpt-edit-two-outputs", 400)
        submit("/v1/images", dict(edit, output={"format": "jpeg"}), "gpt-edit-jpeg-disabled", 400)
        submit("/v1/images", dict(edit, input_references=[source, wrong_shape]), "gpt-edit-mask-size", 400)
        assert vendor.prompts == [SOURCE_EDIT]

        native_input = dict(native, operation={"kind": "image_edit", "assets": [source, mask], "output": output})
        quote = submit("/v1/quotes/scoped", native_input, "gpt-edit-mask-quote", 200)
        assert quote["candidates"][0]["applied_output"] == {**output, "dimensions": {"width": 1024, "height": 1024}}
        body = {"quote_id": quote["id"], "input": quote["input"], "image_prompt": MASKED_EDIT}
        masked = submit("/v1/requests", body, "gpt-edit-masked", 202)
        assert completed(masked)["background"] == "opaque"
        call(port, f"/v1/assets/{mask['source']['id']}", 204, method="DELETE", headers=auth)
        assert submit("/v1/requests", body, "gpt-edit-masked", 200)["id"] == masked["id"]

        connector_job = {"version": 1, "request_id": masked["id"], "model": MODEL,
                         "input": {"kind": "image_edit", "count": 1, "prompt": MASKED_EDIT, "aspect_ratio": "1:1",
                                   "source_image": {"media_type": "image/png", "data_base64": b64encode(SOURCE).decode()},
                                   "assets": [{"kind": "mask", "media_type": "image/png", "data_base64": b64encode(MASK).decode()}],
                                   "output": output}}
        replay, _ = call(plugin_port, "/v1/jobs", 200, method="POST", body=connector_job,
                         headers={**service_auth, "Idempotency-Key": masked["id"]})
        assert replay["outcome"] == {"status": "accepted", "handle": masked["id"]}
        connector_job["input"]["assets"][0]["data_base64"] = b64encode(OPAQUE_MASK).decode()
        different, _ = call(plugin_port, "/v1/jobs", 200, method="POST", body=connector_job,
                            headers={**service_auth, "Idempotency-Key": masked["id"]})
        assert different["outcome"] == {"status": "uncertain"}

        invalid = submit("/v1/images", dict(edit, input_references=[source, opaque]), "gpt-edit-opaque-mask", 202)
        fail = wait_for_status(port, invalid, auth, "failed", 12)
        assert fail["upstream"]["error_code"] == "provider_image_edit_input_invalid"
        wrong_size = submit("/v1/images", dict(edit, prompt=SMALL_RESULT, output={}, input_references=[source]),
                            "gpt-edit-wrong-size", 202)
        fail = wait_for_status(port, wrong_size, auth, "failed", 12)
        assert fail["upstream"]["error_code"] == "provider_artifact_invalid"
        assert "image_usage" not in fail["upstream"]
        assert vendor.prompts == [SOURCE_EDIT, MASKED_EDIT, SMALL_RESULT]
        staged_count = command("psql", "-XAtw", "-d", owner["DATABASE_URL"], "-c", "SELECT count(*) FROM gateway_provider_workflow_frames",
                               cwd=directory, env=owner)
        assert staged_count == "0"
        print("PASS original scoped PNG source and mask bytes, exact GPT Image edit multipart, same receipt replay and verified usage")
        print("PASS no supplier call on non-alpha mask, verified final dimensions, and staged input cleanup")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    options = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-openai-image-edits-") as folder:
        rehearse(options.gateway.resolve(), options.admin.resolve(), Path(folder), verification=verify, with_owner=True)
