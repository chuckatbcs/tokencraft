"""Verify exact JPEG/WebP delivery through the real connector and a synthetic GPT Image stream."""

import argparse
from base64 import b64encode
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory

from inference_fixture import image_offer
from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_workflow_contract import HOST, ROOT, assert_private_response, call, loopback_port, ready, rehearse, service


PLUGIN = ROOT / "plugins/providers/inference/openai-images"
FIXTURES = ROOT / "scripts/fixtures/image_outputs"
# Synthetic 1024x1024 grayscale JPEG and translucent RGBA WebP encoded with the locked Rust image crate.
JPEG = (FIXTURES / "solid.jpg").read_bytes()
WEBP = (FIXTURES / "translucent.webp").read_bytes()
MODEL = "gpt-image-fixture"
KEY = "synthetic-compressed-image-key"
USAGE = {"input_tokens": 4, "output_tokens": 31, "total_tokens": 35}
JPEG_REQUEST = ("jpeg", {"output_compression": 0}, JPEG)
WEBP_REQUEST = ("webp", {"output_compression": 83, "background": "transparent"}, WEBP)
BAD_JPEG = ("jpeg", {}, JPEG[:-2])
BAD_WEBP = ("webp", {"output_compression": 100}, JPEG)
PROMPTS = {
    "Synthetic JPEG with explicit zero compression.": JPEG_REQUEST,
    "Synthetic transparent WebP.": WEBP_REQUEST,
    "Synthetic truncated JPEG with default compression.": BAD_JPEG,
    "Synthetic WebP response carrying a JPEG container.": BAD_WEBP,
}


class Vendor(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        assert self.path == "/v1/images/generations"
        assert self.headers["Authorization"] == "Bearer " + KEY
        assert self.headers["Accept"] == "text/event-stream"
        document = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        prompt = document.get("prompt")
        format_, options, data = PROMPTS[prompt]
        assert document == {
            "model": MODEL, "prompt": prompt, "n": 1, "size": "1024x1024",
            "output_format": format_, "stream": True, "partial_images": 0, **options,
        }
        self.server.prompts.append(prompt)
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        event = {"type": "image_generation.completed", "b64_json": b64encode(data).decode("ascii"),
                 "output_format": format_, "usage": USAGE}
        self.wfile.write(b"data: " + json.dumps(event).encode() + b"\n\n")


def configure(directory, settings, plugin_port, token):
    catalog = json.loads(Path(settings["TOKENCRAFT_CORE_CATALOG"]).read_text())
    offer = image_offer("fixture_raster", "openai", "openai-images-raster", MODEL, 57, ["1:1", "3:2", "2:3"], {
        "formats": ["png", "jpeg", "webp"], "backgrounds": ["opaque", "transparent"],
        "compression_formats": ["jpeg", "webp"],
    })
    catalog["offers"].append(offer)
    uncompressed = json.loads(json.dumps(offer))
    uncompressed.update(id="no_compression_fixture", model="no-compression-fixture")
    uncompressed["capabilities"][0]["output"].pop("compression_formats")
    catalog["offers"].append(uncompressed)
    (directory / "compressed-catalog.json").write_text(json.dumps(catalog))
    bindings = json.loads((PLUGIN / "compressed.bindings.example.json").read_text())
    bindings["bindings"][0]["origin"] = f"http://{HOST}:{plugin_port}/"
    (directory / "compressed-bindings.json").write_text(json.dumps(bindings))
    return dict(settings, TOKENCRAFT_PROCESS_ROLE="combined",
                TOKENCRAFT_CORE_CATALOG=str(directory / "compressed-catalog.json"),
                TOKENCRAFT_CONNECTORS=str(directory / "compressed-bindings.json"),
                TOKENCRAFT_CONNECTOR_TOKEN_OPENAI_IMAGES=token), offer["model"]


def verify(gateway, directory, settings, session, account, project):
    vendor = ThreadingHTTPServer((HOST, 0), Vendor)
    vendor.prompts = []
    port, plugin_port, token = int(settings["API_GATEWAY_PORT"]), loopback_port(), token_hex(32)
    plugin = {
        "PATH": settings["PATH"], "PORT": str(plugin_port),
        "TOKENCRAFT_OPENAI_IMAGE_TOKEN": token, "TOKENCRAFT_OPENAI_IMAGE_STATE": str(directory / "raster-state"),
        "TOKENCRAFT_OPENAI_IMAGE_STATE_KEY": token_hex(32), "OPENAI_IMAGE_API_KEY": KEY,
        "OPENAI_IMAGE_MODELS": MODEL, "OPENAI_IMAGE_API_ORIGIN": f"http://{HOST}:{vendor.server_port}",
    }
    env, alias = configure(directory, settings, plugin_port, token)
    lookup = "/v1/jobs/by-request/req_" + "1" * 26
    with (serve(vendor), service("compressed-openai-images", ["node", PLUGIN / "index.mjs"], directory, plugin,
                               lambda: call(plugin_port, lookup, 404, headers={"Authorization": "Bearer " + token})),
          service("compressed-image-api", [gateway], directory, env, lambda: ready(port))):
        def credential(client):
            key, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                          method="POST", headers=session, body={"name": client, "client_ref": client,
                                                              "scopes": ["requests:submit", "requests:read"]})
            return {"Authorization": "Bearer " + key["token"]}

        auth, sibling = credential("image-formats"), credential("image-formats-neighbor")

        def submit(body, key, status):
            return call(port, "/v1/images", status, method="POST", body=body,
                        headers={**auth, "Idempotency-Key": key})[0]

        first = next(iter(PROMPTS))
        request = {"model": alias, "prompt": first, "output": {"format": "jpeg", "output_compression": 0},
                   "max_total_usd_nanos": 57}
        submit(dict(request, n=2), "two-compressed-images", 400)
        submit(dict(request, preview=True), "compressed-preview", 400)
        submit(dict(request, output={"format": "jpeg", "background": "transparent"}), "opaque-jpeg-required", 400)
        submit(dict(request, output={"format": "png", "output_compression": 10}), "png-compression", 400)
        submit(dict(request, output={"format": "webp", "output_compression": 101}), "compression-too-high", 400)
        submit(dict(request, model="no-compression-fixture"), "compression-not-reviewed", (400, 422))
        assert not vendor.prompts

        catalog, _ = call(port, "/v1/images/models", 200, headers=auth)
        capability, = next(item for item in catalog["models"] if item["id"] == alias)["capabilities"]
        assert capability["output"]["formats"] == ["png", "jpeg", "webp"]
        assert capability["output"]["compression_formats"] == ["jpeg", "webp"]

        for index, (prompt, (format_, options, data)) in enumerate(PROMPTS.items()):
            values = dict(request, prompt=prompt, output={"format": format_, **options})
            quote = submit(dict(values, dry_run=True), f"raster-quote-{index}", 200)
            chosen, = [row for row in quote["candidates"] if row["selected"]]
            assert chosen["applied_output"] == values["output"]
            assert chosen["estimated_usd_nanos"] == 57
            signed = dict(values, quote_id=quote["id"])
            key = f"raster-image-{index}"
            receipt = submit(signed, key, 202)
            assert submit(signed, key, 200)["id"] == receipt["id"]
            if index == 0:
                changed = dict(values, output={"format": format_, "output_compression": 1})
                submit(changed, key, 409)
            status = wait_for_status(port, receipt, auth, "succeeded" if index < 2 else "failed", 12)
            if index >= 2:
                assert status["upstream"]["error_code"] == "provider_artifact_invalid"
                assert "image_usage" not in status["upstream"]
                call(port, f"/v1/requests/{receipt['id']}/artifacts/0", 404, headers=auth)
                continue
            view, response = call(port, receipt["image_url"], 200, headers=auth)
            assert_private_response(response)
            assert view["usage"] == USAGE and view["cost_state"] == "estimated"
            assert view.get("background") == options.get("background")
            item, = view["data"]
            mime = f"image/{format_}"
            assert (item["width"], item["height"], item["content_type"]) == (1024, 1024, mime)
            assert item["artifact"] == {"slot": 0, "byte_length": len(data), "sha256": sha256(data).hexdigest()}
            raw, headers = call(port, item["url"], 200, headers=auth)
            assert raw == data and headers.get_content_type() == mime
            extension = "jpg" if format_ == "jpeg" else "webp"
            assert headers["Content-Disposition"] == f'attachment; filename="tokencraft-image.{extension}"'
            assert headers["X-Content-Type-Options"] == "nosniff"
            assert headers["X-TokenCraft-Content-Sha256"] == sha256(data).hexdigest()
            call(port, item["url"], 404, headers=sibling)
        assert vendor.prompts == list(PROMPTS)
        print("PASS explicit JPEG/WebP compression, decoded WebP alpha, exact scoped artifacts, replay and provider usage")
        print("PASS malformed or mislabeled bytes fail without retention despite upstream completion metadata")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-compressed-images-") as temporary:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(temporary), verification=verify)


if __name__ == "__main__":
    main()
