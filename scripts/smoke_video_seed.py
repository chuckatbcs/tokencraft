"""Exercise seed-aware Wan 2.6 through the Fal connector and a disposable cell."""

import argparse
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from secrets import token_hex
from struct import pack
from tempfile import TemporaryDirectory

from inference_fixture import queue_offer
from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_video_generation import box
from smoke_workflow_contract import HOST, ROOT, assert_private_response, call, loopback_port, ready, rehearse, service


PLUGIN = ROOT / "plugins/providers/inference/fal"
MODEL = "wan/v2.6/text-to-video"
KEY = "synthetic-wan-seed-key"
MAX_SEED = (1 << 32) - 1
ZERO = "Synthetic explicit zero seed."
RANDOM = "Synthetic provider-selected seed."
MISMATCH = "Synthetic provider reports a different seed."
MALFORMED = "Synthetic provider reports a string in the seed field."
CASES = {ZERO: (0, 0), RANDOM: (None, 175932751), MISMATCH: (MAX_SEED, 7), MALFORMED: (12, "12")}
# Synthetic ISO BMFF metadata with exact 720p dimensions and five-second duration.
MP4 = (box(b"ftyp", b"isom" + bytes(4))
       + box(b"moov", box(b"mvhd", bytes(12) + pack(">II", 1000, 5000))
             + box(b"trak", box(b"tkhd", bytes(76) + pack(">II", 1280 << 16, 720 << 16))
                   + box(b"mdia", box(b"hdlr", bytes(8) + b"vide"))))
       + box(b"mdat", b"synthetic-wan-video"))


class Vendor(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send(self, body, content_type="application/json"):
        body = json.dumps(body).encode() if content_type == "application/json" else body
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        assert self.path == f"/{MODEL}"
        assert self.headers["Authorization"] == "Key " + KEY
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        prompt = body["prompt"]
        requested, observed = CASES[prompt]
        assert body == {"prompt": prompt, "duration": "5", "aspect_ratio": "16:9", "resolution": "720p",
                        "enable_prompt_expansion": False, "multi_shots": False, "enable_safety_checker": True,
                        **({"seed": requested} if requested is not None else {})}
        handle = f"wan-fixture-{len(self.server.jobs)}"
        self.server.jobs[handle] = observed
        self.server.prompts.append(prompt)
        self.send({"request_id": handle})

    def do_GET(self):
        fields = self.path.split("/")
        if fields[1] == "files":
            assert fields[2] in self.server.jobs and not self.headers.get("Authorization")
            return self.send(MP4, "video/mp4")
        assert fields[1:4] == ["wan", "v2.6", "requests"]
        assert self.headers["Authorization"] == "Key " + KEY
        handle = fields[4]
        observed = self.server.jobs[handle]
        if len(fields) == 6:
            assert fields[5] == "status"
            return self.send({"status": "COMPLETED"})
        self.send({"video": {"url": f"http://{HOST}:{self.server.server_port}/files/{handle}"},
                   "seed": observed, "actual_prompt": "Supplier-only text must never appear on the receipt"})


def configure(directory, settings, connector_port, token):
    catalog_path = directory / "video-seed-catalog.json"
    document = json.loads(Path(settings["TOKENCRAFT_CORE_CATALOG"]).read_text())
    offer = queue_offer("fixture_seed", "fal", "fal-wan-video-seed", MODEL, {
        "kind": "video", "usd_nanos_per_second": 100, "durations_seconds": [5],
        "aspect_ratios": ["16:9"], "resolution": "720p",
    }, capability={"kind": "text_to_video", "output": {
        "formats": ["mp4"], "dimensions": [{"width": 1280, "height": 720}], "seed": True,
    }})
    document["offers"].append(offer)
    catalog_path.write_text(json.dumps(document))
    bindings_path = directory / "video-seed-bindings.json"
    bindings = json.loads((PLUGIN / "wan-seed.bindings.example.json").read_text())
    bindings["bindings"][0]["origin"] = f"http://{HOST}:{connector_port}/"
    bindings_path.write_text(json.dumps(bindings))
    return dict(settings, TOKENCRAFT_PROCESS_ROLE="combined", TOKENCRAFT_CORE_CATALOG=str(catalog_path),
                TOKENCRAFT_CONNECTORS=str(bindings_path), TOKENCRAFT_CONNECTOR_TOKEN_FAL_WAN_SEED=token), offer["model"]


def verify(gateway, directory, settings, session, account, project):
    vendor = ThreadingHTTPServer((HOST, 0), Vendor)
    vendor.jobs, vendor.prompts = {}, []
    port, plugin_port, token = int(settings["API_GATEWAY_PORT"]), loopback_port(), token_hex(32)
    launch = f"""
        import {{ fal }} from {json.dumps((PLUGIN / 'provider.mjs').as_uri())};
        import {{ queueServer }} from {json.dumps((PLUGIN / 'queue.mjs').as_uri())};
        const origin = process.env.FIXTURE_ORIGIN;
        const provider = fal({{ origin, key: process.env.FAL_KEY, artifactOrigins: [origin] }});
        const server = await queueServer({{ provider, token: process.env.CONNECTOR_TOKEN, state: process.env.QUEUE_STATE }});
        server.listen(Number(process.env.PORT), '127.0.0.1');
    """
    connector = {"PATH": settings["PATH"], "PORT": str(plugin_port), "CONNECTOR_TOKEN": token,
                 "QUEUE_STATE": str(directory / "fal-seed-state"), "FAL_KEY": KEY,
                 "FIXTURE_ORIGIN": f"http://{HOST}:{vendor.server_port}"}
    env, alias = configure(directory, settings, plugin_port, token)
    with (serve(vendor), service("wan-seed-connector", ["node", "--input-type=module", "-e", launch], directory, connector,
                                lambda: call(plugin_port, "/v1/jobs/by-request/unknown", 404,
                                             headers={"Authorization": "Bearer " + token}))):
        with service("video-seed-api", [gateway], directory, env, lambda: ready(port)):
            def credential(client):
                grant, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                                method="POST", headers=session, body={"name": client, "client_ref": client,
                                                                    "scopes": ["requests:submit", "requests:read"]})
                return {"Authorization": "Bearer " + grant["token"]}

            auth, sibling = credential("wan-seed"), credential("wan-seed-sibling")

            def submit(body, key, status):
                return call(port, "/v1/videos", status, method="POST", body=body,
                            headers={**auth, "Idempotency-Key": key})[0]

            body = {"model": alias, "prompt": ZERO, "duration_seconds": 5, "aspect_ratio": "16:9", "resolution": "720p",
                    "max_total_usd_nanos": 500, "seed": 0}
            submit(dict(body, seed=-1), "wan-negative-seed", 422)
            submit(dict(body, seed=MAX_SEED + 1), "wan-overflow-seed", 422)
            submit(dict(body, output={"seed": 0}), "wan-duplicate-seed", 400)
            assert not vendor.prompts
            models, _ = call(port, "/v1/videos/models", 200, headers=auth)
            model = next(model for model in models["models"] if model["id"] == alias)
            assert model["operation_profiles"]["text_to_video"][0]["capability"]["output"]["seed"] is True

            quote = submit(dict(body, dry_run=True), "wan-seed-quote", 200)
            assert quote["input"]["operation"]["output"]["seed"] == 0
            chosen, = [candidate for candidate in quote["candidates"] if candidate["selected"]]
            assert chosen["applied_output"]["seed"] == 0
            first = submit(dict(body, quote_id=quote["id"]), "wan-signed-seed", 202)
            assert submit(dict(body, quote_id=quote["id"]), "wan-signed-seed", 200)["id"] == first["id"]
            submit(dict(body, seed=1), "wan-signed-seed", 409)
            wait_for_status(port, first, auth, "succeeded", 15)

            for index, (prompt, (requested, observed)) in enumerate(CASES.items()):
                request = {key: value for key, value in body.items() if key != "seed"}
                request["prompt"] = prompt
                if requested is not None:
                    request["seed"] = requested
                receipt = first if index == 0 else submit(request, f"wan-seed-case-{index}", 202)
                wait_for_status(port, receipt, auth, "succeeded", 15)
                view, headers = call(port, receipt["video_url"], 200, headers=auth)
                assert_private_response(headers)
                assert view.get("requested_seed") == requested and view["content_status"] == "available"
                assert view["video"].get("provider_reported_seed") == (observed if isinstance(observed, int) else None)
                assert view["estimated_usd_nanos"] == "500" and view["cost_state"] == "estimated"
                assert "actual_prompt" not in json.dumps(view)
                pixels, headers = call(port, view["video"]["url"], 200, headers=auth)
                assert pixels == MP4 and headers["X-TokenCraft-Content-Sha256"] == sha256(MP4).hexdigest()
                call(port, receipt["video_url"], 404, headers=sibling)
            assert vendor.prompts == list(CASES)
            print("PASS explicit zero, omitted seed, provider mismatch evidence, malformed telemetry, scoped replay and exact MP4")

        with service("pre-withdrawal-api", [gateway], directory, dict(env, TOKENCRAFT_PROCESS_ROLE="api"), lambda: ready(port)):
            queued = submit(body, "wan-seed-capability-withdrawn", 202)
            assert vendor.prompts == list(CASES)
        path = Path(env["TOKENCRAFT_CORE_CATALOG"])
        document = json.loads(path.read_text())
        offer = next(offer for offer in document["offers"] if offer["model"] == alias)
        offer["capabilities"][0]["output"].pop("seed")
        path.write_text(json.dumps(document))
        with service("post-withdrawal-worker", [gateway], directory, env, lambda: ready(port)):
            submit(body, "wan-seed-unavailable", 400)
            failed = wait_for_status(port, queued, auth, "failed", 15)
            assert failed["upstream"]["error_code"] == "provider_video_seed_unavailable"
            assert vendor.prompts == list(CASES)
            print("PASS withdrawing seed support rejects queued work before the supplier POST")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    options = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-wan-seed-") as folder:
        rehearse(options.gateway.resolve(), options.admin.resolve(), Path(folder), verification=verify)
