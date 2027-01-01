"""Generate a bounded editable SVG using the bundled Fal plugin and a synthetic Recraft supplier."""

import argparse
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from inference_fixture import image_offer
from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_workflow_contract import HOST, ROOT, assert_private_response, call, loopback_port, ready, rehearse, service


PLUGIN = ROOT / "plugins/providers/inference/fal"
MODEL = "fal-ai/recraft/v4.1/text-to-vector"
KEY = "synthetic-recraft-provider-key"
SVG = "image/svg+xml"
VALID = b'''<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768" viewBox="0 0 1024 768">
  <defs><clipPath id="canvas"><rect width="1024" height="768"/></clipPath></defs>
  <g id="illustration" clip-path="url(#canvas)"><path d="M100 200L600 570L850 120Z" fill="#a94b51"/></g>
</svg>
'''
INVALID = b'<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="768"><foreignObject/></svg>'
PROMPTS = {"Synthetic editable drawing.": VALID, "Synthetic invalid SVG response.": INVALID}
NODE_CONNECTOR = """
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
const imports = (name) => import(pathToFileURL(join(process.env.PLUGIN_DIR, name)));
const { fal } = await imports('provider.mjs');
const { queueServer } = await imports('queue.mjs');
const origin = process.env.FAL_FIXTURE_ORIGIN;
const provider = fal({ origin: origin + '/', key: process.env.FAL_FIXTURE_KEY, artifactOrigins: [origin] });
const server = await queueServer({ state: process.env.FAL_FIXTURE_STATE, token: process.env.CONNECTOR_TOKEN, provider });
server.listen(Number(process.env.PORT), '127.0.0.1');
"""


class Vendor(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, value, media_type="application/json", status=200):
        body = value if isinstance(value, bytes) else json.dumps(value).encode()
        self.send_response(status)
        self.send_header("Content-Type", media_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        assert self.path == "/" + MODEL
        assert self.headers["Authorization"] == "Key " + KEY
        terms = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        prompt = terms.get("prompt")
        assert prompt in PROMPTS
        assert terms == {"prompt": prompt, "image_size": {"width": 1024, "height": 768},
                         "enable_safety_checker": True}
        request_id = f"vector-{len(self.server.jobs) + 1}"
        self.server.jobs[request_id] = PROMPTS[prompt]
        self.reply({"request_id": request_id})

    def do_GET(self):
        path = urlsplit(self.path).path
        if path.startswith("/objects/"):
            assert self.headers.get("Authorization") is None
            handle = path.split("/")[-1].removesuffix(".svg")
            return self.reply(self.server.jobs[handle], SVG)
        assert self.headers["Authorization"] == "Key " + KEY
        prefix = "/fal-ai/recraft/requests/"
        assert path.startswith(prefix)
        handle, *parts = path.removeprefix(prefix).split("/")
        if handle not in self.server.jobs:
            return self.reply({}, status=404)
        if parts == ["status"]:
            return self.reply({"status": "COMPLETED"})
        assert not parts
        return self.reply({"images": [{"url": f"http://{HOST}:{self.server.server_port}/objects/{handle}.svg",
                                      "content_type": SVG, "file_size": len(self.server.jobs[handle]),
                                      "file_name": "test-vector.svg"}]})


def configure(directory, settings, plugin_port, token):
    catalog = json.loads(Path(settings["TOKENCRAFT_CORE_CATALOG"]).read_text())
    offer = image_offer("fixture_vector", "fal", "fal", MODEL, 211,
                        ["1:1", "4:3", "3:4", "16:9", "9:16"], {"formats": ["svg"]})
    catalog["offers"].append(offer)
    (directory / "vector-catalog.json").write_text(json.dumps(catalog))
    bindings = {"version": 1, "bindings": [{
        "name": "fal", "revision": "vector-fixture-v1", "origin": f"http://{HOST}:{plugin_port}/",
        "token_env": "TOKENCRAFT_CONNECTOR_TOKEN_FAL", "receipt_lookup": True,
    }]}
    (directory / "vector-bindings.json").write_text(json.dumps(bindings))
    return dict(settings, TOKENCRAFT_PROCESS_ROLE="combined",
                TOKENCRAFT_CORE_CATALOG=str(directory / "vector-catalog.json"),
                TOKENCRAFT_CONNECTORS=str(directory / "vector-bindings.json"),
                TOKENCRAFT_CONNECTOR_TOKEN_FAL=token), offer["model"]


def verify(gateway, directory, settings, session, account, project):
    vendor = ThreadingHTTPServer((HOST, 0), Vendor)
    vendor.jobs = {}
    port, plugin_port = int(settings["API_GATEWAY_PORT"]), loopback_port()
    token = token_hex(32)
    plugin = {
        "PATH": settings["PATH"], "PORT": str(plugin_port), "PLUGIN_DIR": str(PLUGIN),
        "CONNECTOR_TOKEN": token, "FAL_FIXTURE_STATE": str(directory / "fal-vector-state"),
        "FAL_FIXTURE_ORIGIN": f"http://{HOST}:{vendor.server_port}", "FAL_FIXTURE_KEY": KEY,
    }
    env, alias = configure(directory, settings, plugin_port, token)
    lookup = "/v1/jobs/by-request/req_" + "1" * 26
    with (serve(vendor), service("fal-vector", ["node", "--input-type=module", "-e", NODE_CONNECTOR], directory, plugin,
                               lambda: call(plugin_port, lookup, 404, headers={"Authorization": "Bearer " + token})),
          service("vector-api", [gateway], directory, env, lambda: ready(port))):
        def credential(client):
            key, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                          method="POST", headers=session, body={"name": client, "client_ref": client,
                                                              "scopes": ["requests:submit", "requests:read"]})
            return {"Authorization": "Bearer " + key["token"]}

        auth, neighbor = credential("vector-studio"), credential("vector-neighbor")
        request = {"model": alias, "prompt": next(iter(PROMPTS)), "aspect_ratio": "4:3",
                   "output": {"format": "svg"}, "max_total_usd_nanos": 211}

        def submit(body, key, status):
            return call(port, "/v1/images", status, method="POST", body=body,
                        headers={**auth, "Idempotency-Key": key})[0]

        models, _ = call(port, "/v1/images/models", 200, headers=auth)
        capability, = next(row for row in models["models"] if row["id"] == alias)["capabilities"]
        assert capability["output"]["formats"] == ["svg"]
        assert capability["max_output_count"] == 1
        submit({name: value for name, value in request.items() if name != "output"}, "no-format", (400, 422))
        submit(dict(request, n=2), "two-vectors", 400)
        submit(dict(request, preview=True), "svg-preview", 400)
        submit(dict(request, output={"format": "png"}), "wrong-format", (400, 422))
        assert not vendor.jobs

        quote = submit(dict(request, dry_run=True), "quote-vector", 200)
        selected, = [item for item in quote["candidates"] if item["selected"]]
        assert selected["applied_output"]["format"] == "svg" and selected["estimated_usd_nanos"] == 211
        assert not vendor.jobs
        signed = dict(request, quote_id=quote["id"])
        receipt = submit(signed, "valid-vector", 202)
        assert submit(signed, "valid-vector", 200)["id"] == receipt["id"]
        submit(dict(request, prompt="Changed even though the same key was used."), "valid-vector", 409)
        status = wait_for_status(port, receipt, auth, "succeeded", 12)
        assert status["quote"]["input"]["operation"]["output"]["format"] == "svg"
        result, headers = call(port, receipt["image_url"], 200, headers=auth)
        assert_private_response(headers)
        item, = result["data"]
        assert (item["width"], item["height"], item["content_type"]) == (1024, 768, SVG)
        assert item["artifact"] == {"slot": 0, "byte_length": len(VALID), "sha256": sha256(VALID).hexdigest()}
        content, headers = call(port, item["url"], 200, headers=auth)
        assert content == VALID
        assert headers.get_content_type() == SVG and headers["X-Content-Type-Options"] == "nosniff"
        assert headers["Content-Disposition"] == 'attachment; filename="tokencraft-image.svg"'
        assert "sandbox" in headers["Content-Security-Policy"] and "default-src 'none'" in headers["Content-Security-Policy"]
        assert headers["X-TokenCraft-Content-Sha256"] == sha256(VALID).hexdigest()
        call(port, item["url"], 404, headers=neighbor)
        call(port, item["url"], 401)
        assert len(vendor.jobs) == 1

        bad = submit(dict(request, prompt="Synthetic invalid SVG response."), "invalid-vector", 202)
        failed = wait_for_status(port, bad, auth, "failed", 12)
        assert failed["upstream"]["error_code"] == "provider_artifact_invalid"
        call(port, f"/v1/requests/{bad['id']}/artifacts/0", 404, headers=auth)
        assert len(vendor.jobs) == 2
        print("PASS reviewed Fal vector quote, one paid send per receipt, original editable geometry and secured scoped SVG download")
        print("PASS unsupported SVG combinations and active SVG artifact rejection")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-svg-") as temporary:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(temporary), verification=verify)


if __name__ == "__main__":
    main()
