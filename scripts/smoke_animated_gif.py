"""Exercise verified animated GIFs through a disposable cell and loopback GPT Image API."""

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
GIF = (ROOT / "scripts/fixtures/image_outputs/animated.gif").read_bytes()
MODEL = "gpt-image-2.6-sunburst"
KEY = "synthetic-animation-key"
USAGE = {"input_tokens": 18, "output_tokens": 420, "total_tokens": 438}
VALID = {"frame_count": 3, "frame_duration_ms": 120}
SIZE = {"width": 1024, "height": 1024}

CASES = {
    "Synthetic moving geometric shape.": (VALID, GIF),
    "Synthetic wrong frame count.": (dict(VALID, frame_count=4), GIF),
    "Synthetic wrong frame delay.": (dict(VALID, frame_duration_ms=130), GIF),
    "Synthetic wrong logical canvas size.": (VALID, GIF[:6] + b"\x10\x04" + GIF[8:]),
    "Synthetic truncated animation.": (VALID, GIF[:-1]),
    "Synthetic data following the trailer.": (VALID, GIF + b"trailing-data"),
}


class Vendor(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        assert self.path == "/v1/images/generations"
        assert self.headers["Authorization"] == "Bearer " + KEY
        assert self.headers["Accept"] == "application/json"
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        prompt = request["prompt"]
        animation, gif = CASES[prompt]
        assert request == {"model": MODEL, "prompt": prompt, "n": 1, "size": "1024x1024", "output_format": "gif", **animation}
        self.server.prompts.append(prompt)
        response = json.dumps({"created": 869, "output_format": "gif", "size": "1024x1024", "usage": USAGE,
                               "data": [{"b64_json": b64encode(gif).decode()}]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(response)))
        self.end_headers()
        self.wfile.write(response)


def configure(directory, settings, plugin_port, token):
    catalog = json.loads(Path(settings["TOKENCRAFT_CORE_CATALOG"]).read_text())
    offer = image_offer("fixture_animation", "openai", "openai-images-animation", MODEL, 88, ["1:1"], {
        "formats": ["gif"], "dimensions": [SIZE], "qualities": ["low", "standard", "high"],
        "animation": {"max_frame_count": 9, "max_frame_duration_ms": 1000},
    })
    catalog["offers"].append(offer)
    catalog_path = directory / "gif-catalog.json"
    catalog_path.write_text(json.dumps(catalog))
    bindings = json.loads((PLUGIN / "gif.bindings.example.json").read_text())
    bindings["bindings"][0]["origin"] = f"http://{HOST}:{plugin_port}/"
    binding_path = directory / "gif-bindings.json"
    binding_path.write_text(json.dumps(bindings))
    return dict(settings, TOKENCRAFT_PROCESS_ROLE="combined", TOKENCRAFT_CORE_CATALOG=str(catalog_path),
                TOKENCRAFT_CONNECTORS=str(binding_path), TOKENCRAFT_CONNECTOR_TOKEN_OPENAI_IMAGES=token), offer["model"]


def verify(gateway, directory, settings, session, account, project):
    vendor = ThreadingHTTPServer((HOST, 0), Vendor)
    vendor.prompts = []
    port, plugin_port, token = int(settings["API_GATEWAY_PORT"]), loopback_port(), token_hex(32)
    plugin = {"PATH": settings["PATH"], "PORT": str(plugin_port), "TOKENCRAFT_OPENAI_IMAGE_TOKEN": token,
              "TOKENCRAFT_OPENAI_IMAGE_STATE": str(directory / "gif-state"), "TOKENCRAFT_OPENAI_IMAGE_STATE_KEY": token_hex(32),
              "OPENAI_IMAGE_API_KEY": KEY, "OPENAI_IMAGE_MODELS": MODEL, "OPENAI_IMAGE_GIF_MODELS": MODEL,
              "OPENAI_IMAGE_API_ORIGIN": f"http://{HOST}:{vendor.server_port}"}
    env, alias = configure(directory, settings, plugin_port, token)
    with (serve(vendor), service("gif-openai-images", ["node", PLUGIN / "index.mjs"], directory, plugin,
                               lambda: call(plugin_port, "/v1/jobs/by-request/req_" + "1" * 26, 404,
                                            headers={"Authorization": "Bearer " + token})),
          service("animated-gif-api", [gateway], directory, env, lambda: ready(port))):
        def credential(client):
            key, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                          method="POST", headers=session, body={"name": client, "client_ref": client,
                                                               "scopes": ["requests:submit", "requests:read"]})
            return {"Authorization": "Bearer " + key["token"]}

        auth, neighbor = credential("animated-gif"), credential("animated-gif-neighbor")

        def submit(body, key, status):
            return call(port, "/v1/images", status, method="POST", body=body, headers={**auth, "Idempotency-Key": key})[0]

        prompt = next(iter(CASES))
        output = {"format": "gif", "dimensions": SIZE, "animation": VALID}
        body = {"model": alias, "prompt": prompt, "output": output, "max_total_usd_nanos": 88}
        submit(dict(body, n=2), "gif-count-rejected", 400)
        submit(dict(body, preview=True), "gif-preview-rejected", 400)
        submit(dict(body, output=dict(output, output_compression=20)), "gif-compression-rejected", 400)
        submit(dict(body, output=dict(output, animation=dict(VALID, frame_duration_ms=119))), "gif-delay-rejected", 400)
        submit(dict(body, output=dict(output, animation=dict(VALID, frame_count=10))), "gif-limit-rejected", 400)
        submit(dict(body, output={"format": "gif", "dimensions": SIZE}), "gif-timing-required", 400)
        submit(dict(body, output={"format": "png", "dimensions": SIZE, "animation": VALID}), "png-timing-rejected", 400)
        assert not vendor.prompts

        catalog, _ = call(port, "/v1/images/models", 200, headers=auth)
        row = next(model for model in catalog["models"] if model["id"] == alias)
        capability, = row["capabilities"]
        assert capability["output"]["animation"] == {"max_frame_count": 9, "max_frame_duration_ms": 1000}

        quote = submit(dict(body, dry_run=True), "gif-quote-request", 200)
        selected, = [candidate for candidate in quote["candidates"] if candidate["selected"]]
        assert selected["applied_output"] == output and selected["estimated_usd_nanos"] == 88
        signed = dict(body, quote_id=quote["id"])
        receipt = submit(signed, "gif-signed-generation", 202)
        assert "preview_url" not in receipt
        assert submit(signed, "gif-signed-generation", 200)["id"] == receipt["id"]
        submit(dict(body, output=dict(output, animation=dict(VALID, frame_duration_ms=130))), "gif-signed-generation", 409)
        status = wait_for_status(port, receipt, auth, "succeeded", 12)
        assert status["upstream"]["image_usage"] == USAGE
        result, headers = call(port, receipt["image_url"], 200, headers=auth)
        assert_private_response(headers)
        assert result["usage"] == USAGE and result["estimated_usd_nanos"] == "88" and result["cost_state"] == "estimated"
        image, = result["data"]
        assert image["animation"] == VALID and image["width"] == image["height"] == 1024
        raw, headers = call(port, image["url"], 200, headers=auth)
        assert raw == GIF and headers.get_content_type() == "image/gif"
        assert headers["X-TokenCraft-Content-Sha256"] == sha256(GIF).hexdigest()
        assert headers["X-Content-Type-Options"] == "nosniff"
        assert headers["Content-Disposition"] == 'attachment; filename="tokencraft-image.gif"'
        call(port, image["url"], 404, headers=neighbor)

        for index, (sample, (settings, _)) in enumerate(list(CASES.items())[1:]):
            invalid = submit(dict(body, prompt=sample, output=dict(output, animation=settings)), f"gif-invalid-artifact-{index}", 202)
            failed = wait_for_status(port, invalid, auth, "failed", 12)
            assert failed["upstream"]["error_code"] == "provider_artifact_invalid"
            assert "image_usage" not in failed["upstream"]
            call(port, f"/v1/requests/{invalid['id']}/artifacts/0", 404, headers=auth)
        assert vendor.prompts == list(CASES)
        print("PASS bounded buffered GPT Image GIF, exact signed animation terms, replay, token usage, and private same-byte artifact")
        print("PASS decoded canvas, frame count, frame delay, truncation, and exact container termination fence")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    options = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-animated-gif-") as folder:
        rehearse(options.gateway.resolve(), options.admin.resolve(), Path(folder), verification=verify)
