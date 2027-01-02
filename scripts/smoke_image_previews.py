"""Deliver live OpenAI-style image events through the private gateway preview path."""

import argparse
from contextlib import ExitStack
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory
from threading import Event

from inference_fixture import image_offer
from postgres_tools import postgres_bin
from smoke_cell_faults import eventually, serve
from smoke_connector_recovery import fixture_png, wait_for_status
from smoke_workflow_contract import HOST, ROOT, assert_private_response, call, command, loopback_port, ready, rehearse, service


PLUGIN = ROOT / "plugins/providers/inference/openai-images"
KEY = "fixture-openai-image-key"
MODEL = "fixture-openai-image"
FIRST = fixture_png((133, 150, 250), 1024, 1024)
SECOND = fixture_png((78, 140, 215), 1024, 1024)
FINAL = fixture_png((60, 120, 208), 1024, 1024)
PROMPT = "Record a synthetic private image prompt."
MALFORMED = "Synthetic image with an inconsistent token total."
ABSENT = "Synthetic image with no token report."
USAGE = {"input_tokens": 12, "output_tokens": 45, "total_tokens": 57,
         "input_tokens_details": {"image_tokens": 0, "text_tokens": 12}}


class Vendor(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        assert self.path == "/v1/images/generations"
        assert self.headers["Authorization"] == "Bearer " + KEY
        assert self.headers["Accept"] == "text/event-stream"
        document = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        prompt = document.get("prompt")
        assert prompt in {PROMPT, MALFORMED, ABSENT}
        assert document == {
            "model": MODEL, "prompt": prompt, "n": 1, "size": "1024x1024", "output_format": "png",
            "stream": True, "partial_images": 2 if prompt == PROMPT else 0,
        }, document
        self.server.submissions += 1
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        if prompt == MALFORMED:
            return self.emit("completed", FINAL, usage=dict(USAGE, total_tokens=58))
        if prompt == ABSENT:
            return self.emit("completed", FINAL)
        self.emit("partial_image", FIRST, partial_image_index=0, usage=dict(USAGE, output_tokens=15, total_tokens=27))
        assert self.server.advance.wait(18), "fixture did not allow second preview"
        self.emit("partial_image", FINAL, partial_image_index=0)
        self.emit("partial_image", SECOND, partial_image_index=1)
        assert self.server.complete.wait(18), "fixture did not allow final result"
        self.emit("completed", FINAL, usage=USAGE)

    def emit(self, kind, png, **fields):
        from base64 import b64encode

        event = f"image_generation.{kind}"
        payload = {"type": event, "b64_json": b64encode(png).decode("ascii"), "output_format": "png", **fields}
        # Fragment headers and data to cover ordinary transport chunking.
        self.wfile.write(f"event: {event}\r\ndata: ".encode())
        self.wfile.flush()
        self.wfile.write(json.dumps(payload).encode() + b"\r\n\r\n")
        self.wfile.flush()


def configure(directory, settings, plugin_port, token):
    catalog = json.loads(Path(settings["TOKENCRAFT_CORE_CATALOG"]).read_bytes())
    offer = image_offer("fixture_preview", "openai", "openai-images", MODEL, 101, ["1:1", "3:2", "2:3"],
                        {"formats": ["png"]}, features=["image_previews"])
    catalog["offers"].append(offer)
    (directory / "image-catalog.json").write_text(json.dumps(catalog))
    bindings = json.loads((PLUGIN / "bindings.example.json").read_text())
    binding, = bindings["bindings"]
    binding["origin"] = f"http://{HOST}:{plugin_port}/"
    (directory / "image-bindings.json").write_text(json.dumps(bindings))
    return dict(settings, TOKENCRAFT_PROCESS_ROLE="api",
                TOKENCRAFT_CORE_CATALOG=str(directory / "image-catalog.json"),
                TOKENCRAFT_CONNECTORS=str(directory / "image-bindings.json"),
                TOKENCRAFT_CONNECTOR_TOKEN_OPENAI_IMAGES=token), offer["model"]


def verify(gateway, directory, settings, session, account, project, *, owner):
    vendor = ThreadingHTTPServer((HOST, 0), Vendor)
    vendor.submissions = 0
    vendor.advance, vendor.complete = Event(), Event()
    port, plugin_port = int(settings["API_GATEWAY_PORT"]), loopback_port()
    token = token_hex(32)
    state = directory / "image-state"
    plugin = {
        "PATH": settings["PATH"], "PORT": str(plugin_port),
        "TOKENCRAFT_OPENAI_IMAGE_TOKEN": token, "TOKENCRAFT_OPENAI_IMAGE_STATE": str(state),
        "TOKENCRAFT_OPENAI_IMAGE_STATE_KEY": token_hex(32), "OPENAI_IMAGE_API_KEY": KEY,
        "OPENAI_IMAGE_MODELS": MODEL, "OPENAI_IMAGE_API_ORIGIN": f"http://{HOST}:{vendor.server_port}",
    }
    env, model = configure(directory, settings, plugin_port, token)
    lookup = "/v1/jobs/by-request/req_" + "1" * 26
    with (serve(vendor), service("openai-images", ["node", PLUGIN / "index.mjs"], directory, plugin,
                               lambda: call(plugin_port, lookup, 404, headers={"Authorization": "Bearer " + token})),
          service("image-preview-api", [gateway], directory, env, lambda: ready(port)), ExitStack() as workers):
        def credential(client):
            key, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                          method="POST", headers=session, body={
                              "name": client, "client_ref": client,
                              "scopes": ["requests:submit", "requests:read", "requests:cancel"],
                          })
            return {"Authorization": "Bearer " + key["token"]}

        auth, sibling = credential("image-studio"), credential("image-sibling")
        data = {"model": model, "prompt": PROMPT, "preview": True, "max_total_usd_nanos": 101}

        def submit(body, key, status):
            return call(port, "/v1/images", status, method="POST", body=body,
                        headers={**auth, "Idempotency-Key": key})

        models, _ = call(port, "/v1/images/models", 200, headers=auth)
        selected = next(item for item in models["models"] if item["id"] == model)
        assert selected["capabilities"][0]["features"] == ["image_previews"]
        submit(dict(data, n=2), "wrong-count", 400)
        quote, _ = submit(dict(data, dry_run=True), "quote", 200)
        assert not vendor.submissions
        assert next(candidate for candidate in quote["candidates"] if candidate["selected"])["estimated_usd_nanos"] == 101
        request = dict(data, quote_id=quote["id"])
        canceled, _ = submit(request, "cancel-before-image-send", 202)
        call(port, canceled["preview_url"], 204, headers=auth)
        status, _ = call(port, canceled["status_url"] + "/cancel", 200, headers=auth, method="POST", body={})
        assert status["status"] == "canceled"
        call(port, canceled["preview_url"], 410, headers=auth)
        assert not vendor.submissions

        worker_port = loopback_port()
        worker = dict(env, API_GATEWAY_PORT=str(worker_port), TOKENCRAFT_PROCESS_ROLE="worker")
        workers.enter_context(service("image-preview-worker", [gateway], directory, worker, lambda: ready(worker_port)))
        receipt, headers = submit(request, "image-stream", 202)
        assert_private_response(headers)
        assert receipt["preview_url"] == f"/v1/images/{receipt['id']}/preview"
        assert submit(request, "image-stream", 200)[0]["id"] == receipt["id"]
        submit(dict(data, preview=False), "image-stream", 409)
        call(port, receipt["preview_url"], 404, headers=sibling)
        call(port, receipt["preview_url"], 401)
        call(port, receipt["preview_url"] + "?after=3", 400, headers=auth)

        def frame(after, sequence, expected):
            def observe():
                png, headers = call(port, receipt["preview_url"] + f"?after={after}", (200, 204), headers=auth)
                assert_private_response(headers)
                if not png:
                    assert headers["Retry-After"] == "1"
                    return False
                assert headers.get_content_type() == "image/png"
                assert headers["X-TokenCraft-Preview-Sequence"] == str(sequence)
                assert headers["X-TokenCraft-Content-Sha256"] == sha256(expected).hexdigest()
                assert headers["X-TokenCraft-Image-Usage"] is None
                assert png == expected
                return True
            eventually(observe, f"live image preview {sequence}")

        try:
            frame(0, 1, FIRST)
            trace, _ = call(port, f"/v1/model-requests/{receipt['id']}", 200, headers=auth)
            assert trace["image_previews"] is True
            assert "image_usage" not in trace["upstream"]
            assert call(port, receipt["preview_url"] + "?after=1", 204, headers=auth)[0] == b""
            journal = next(state.glob("req_*.json")).read_text()
            assert "encrypted" in journal and PROMPT not in journal and KEY not in journal
            vendor.advance.set()
            frame(1, 2, SECOND)
            assert call(port, receipt["preview_url"] + "?after=2", 204, headers=auth)[0] == b""
            assert vendor.submissions == 1
        finally:
            vendor.advance.set()
            vendor.complete.set()

        native = wait_for_status(port, receipt, auth, "succeeded", 12)
        assert native["upstream"]["image_usage"] == USAGE
        result, _ = call(port, receipt["image_url"], 200, headers=auth)
        assert result["usage"] == USAGE
        assert result["cost_state"] == "estimated" and result["estimated_usd_nanos"] == "101"
        assert "provider_reported_usd_nanos" not in result
        output, = result["data"]
        assert output["artifact"]["sha256"] == sha256(FINAL).hexdigest()
        final, headers = call(port, output["url"], 200, headers=auth)
        assert headers["X-TokenCraft-Image-Usage"] is None
        assert final == FINAL
        call(port, receipt["preview_url"], 410, headers=auth)
        call(port, receipt["preview_url"], 404, headers=sibling)
        call(port, receipt["image_url"], 404, headers=sibling)
        assert submit(request, "image-stream", 200)[0]["id"] == receipt["id"]
        assert vendor.submissions == 1
        trace, _ = call(port, f"/v1/model-requests/{receipt['id']}", 200, headers=auth)
        assert trace["upstream"]["image_usage"] == USAGE
        query = """
            SELECT source, input_tokens, output_tokens, input_image_tokens, input_text_tokens,
                   amount_usd_nanos IS NULL FROM public.gateway_usage_observations WHERE request_id = :'request';
        """
        observed = command(postgres_bin() / "psql", "-XAtw", owner["DATABASE_URL"], "-v", "ON_ERROR_STOP=1",
                           "-v", f"request={receipt['id']}", cwd=directory, env=owner, stdin=query)
        assert observed.splitlines() == ["connector_result|12|45|0|12|t"]
        call(port, f"/v1/projects/{project}/requests/{receipt['id']}/content?account_id={account}",
             200, method="DELETE", headers=session)
        call(port, receipt["image_url"], 410, headers=auth)
        removed, _ = call(port, receipt["status_url"], 200, headers=auth)
        assert removed["content_removed_at"] and removed["upstream"]["image_usage"] == USAGE
        for key, prompt in (("malformed-usage", MALFORMED), ("absent-usage", ABSENT)):
            other, _ = submit(dict(data, prompt=prompt, preview=False), key, 202)
            status = wait_for_status(port, other, auth, "succeeded", 12)
            summary, _ = call(port, other["image_url"], 200, headers=auth)
            assert "usage" not in summary and "image_usage" not in status["upstream"]
            assert summary["data"][0]["artifact"]["sha256"] == sha256(FINAL).hexdigest()
        assert vendor.submissions == 3
        print("PASS one supplier stream delivers private previews and the final image with one durable usage observation")
        print("PASS exact usage survives content removal. Absent or inconsistent telemetry preserves valid images")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-image-previews-") as temporary:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(temporary), verification=verify, with_owner=True)


if __name__ == "__main__":
    main()
