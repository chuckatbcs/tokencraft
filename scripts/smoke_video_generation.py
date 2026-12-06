"""Rehearse scoped async text and first-frame video with a loopback connector."""

import argparse
import base64
from datetime import date, timedelta
from hashlib import sha256
import json
from pathlib import Path
from struct import pack
from tempfile import TemporaryDirectory

from smoke_cell_faults import Connector, ConnectorHandler, PIXELS, eventually, serve
from smoke_workflow_contract import HOST, assert_private_response, call, command, postgres_bin, ready, rehearse, service


def box(kind, body):
    return pack(">I", 8 + len(body)) + kind + body


# Synthetic ISO BMFF metadata for the gateway duration, dimension and digest checks.
# The fixture contains no playable video or downloaded media.
MP4 = (
    box(b"ftyp", b"isom" + bytes(4))
    + box(b"moov",
          box(b"mvhd", bytes(12) + pack(">II", 1000, 5000))
          + box(b"trak", box(b"tkhd", bytes(76) + pack(">II", 960 << 16, 540 << 16))
                + box(b"mdia", box(b"hdlr", bytes(8) + b"vide"))))
    + box(b"mdat", b"synthetic")
)


class VideoConnector(ConnectorHandler):
    def do_POST(self):
        if self.path != "/v1/jobs" or not self.authorized():
            return self.reply(404, {})
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        request = payload["request_id"]
        assert self.headers["Idempotency-Key"] == request
        with self.server.lock:
            self.server.jobs[request] += 1
            self.server.inputs[request] = payload["input"]
        self.server.started.set()
        self.server.release.wait(18)
        return self.reply(200, {
            "version": 1, "request_id": request, "outcome": {"status": "accepted", "handle": request},
        })

    def do_GET(self):
        if self.path.endswith("/artifacts/0") and self.authorized():
            request = self.path.split("/")[3]
            data = b"invalid clip" if self.server.inputs[request]["prompt"] == "Synthetic invalid artifact" else MP4
            return self.reply(200, data, "video/mp4")
        return super().do_GET()


def fixture_config(directory, settings, connector):
    document = json.loads(Path(settings["TOKENCRAFT_CORE_CATALOG"]).read_bytes())
    common = {
        "provider": "self_hosted", "adapter": "connector_queue", "local_binding": "video-fixture",
        "upstream_model": "synthetic-video",
        "pricing": {"kind": "video", "usd_nanos_per_second": 100, "durations_seconds": [5],
                    "aspect_ratios": ["16:9"], "resolution": "540p"},
    }
    frame = {"media_types": ["image/png"], "min_count": 1, "max_count": 1, "max_bytes": 1024}
    for model, operation, inputs in [
        ("studio-video", "text_to_video", {}),
        ("studio-frame", "image_to_video", {"first_frame": frame, "last_frame": dict(frame, min_count=0)}),
    ]:
        document["offers"].append(dict(common, id=model, model=model, capabilities=[{
            "kind": operation, "inputs": inputs, "output": {"formats": ["mp4"]},
        }]))
    catalog = directory / "video-catalog.json"
    catalog.write_text(json.dumps(document))
    bindings = directory / "video-bindings.json"
    bindings.write_text(json.dumps({"version": 1, "bindings": [{
        "name": "video-fixture", "revision": "v1", "origin": f"http://{HOST}:{connector.server_port}/",
        "token_env": "TOKENCRAFT_CONNECTOR_TOKEN_STUDIO_VIDEO", "accepts_workflow_frames": True,
    }]}))
    return dict(settings, TOKENCRAFT_PROCESS_ROLE="combined", TOKENCRAFT_CORE_CATALOG=str(catalog),
                TOKENCRAFT_CONNECTORS=str(bindings), TOKENCRAFT_CONNECTOR_TOKEN_STUDIO_VIDEO=connector.token)


def verify(gateway, directory, settings, session, account, project, *, owner):
    connector = Connector(hold=True)
    connector.RequestHandlerClass = VideoConnector
    connector.inputs = {}
    with serve(connector):
        env = fixture_config(directory, settings, connector)
        port = int(env["API_GATEWAY_PORT"])
        with service("video-api", [gateway], directory, env, lambda: ready(port)):
            def credential(client, scopes=("requests:submit", "requests:read"), project_id=project):
                grant, _ = call(port, f"/v1/projects/{project_id}/service-principals?account_id={account}",
                                201, method="POST", headers=session,
                                body={"name": client, "client_ref": client, "scopes": list(scopes)})
                return {"Authorization": "Bearer " + grant["token"]}

            auth = credential("video-studio")
            sibling = credential("video-sibling")
            submit_only = credential("video-submit-only", ("requests:submit",))
            foreign, _ = call(port, f"/v1/projects?account_id={account}", 201, method="POST", headers=session,
                              body={"name": "Second video project"})
            foreign_auth = credential("video-studio", project_id=foreign["id"])
            root = "/v1/videos"
            models, headers = call(port, root + "/models", 200, headers=auth)
            assert_private_response(headers)
            rows = {model["id"]: model for model in models["models"]}
            assert set(rows) == {"studio-video", "studio-frame"}, rows
            profile, = rows["studio-video"]["operation_profiles"]["text_to_video"]
            assert profile["workload"] == {
                "kind": "video", "durations_seconds": [5], "aspect_ratios": ["16:9"], "resolution": "540p",
            }
            endpoints, _ = call(port, root + "/models/studio-frame/endpoints", 200, headers=auth)
            endpoint, = endpoints["offers"]
            assert endpoint["pricing"]["usd_nanos_per_second"] == 100
            capability, = endpoint["capabilities"]
            assert capability["inputs"]["first_frame"] == {
                "media_types": ["image/png"], "min_count": 1, "max_count": 1, "max_bytes": 1024,
            }
            assert "local_binding" not in endpoint and "upstream_model" not in endpoint
            call(port, root + "/models/runtime_text/endpoints", 404, headers=auth)
            call(port, root + "/models", 401)

            body = {"model": "studio-video", "prompt": "Synthetic slow turntable",
                    "duration_seconds": 5, "aspect_ratio": "16:9", "resolution": "540p",
                    "max_total_usd_nanos": 500, "app_ref": "video-smoke", "client_ref": "video-studio"}

            def submit(payload, key, expected=202, headers=auth, path=root):
                return call(port, path, expected, method="POST", body=payload,
                            headers={**headers, "Idempotency-Key": key})

            def output(receipt, headers=auth):
                def success():
                    value, _ = call(port, receipt["video_url"], 200, headers=headers)
                    assert value["status"] in ("queued", "running", "succeeded"), value
                    return value if value["status"] == "succeeded" else None
                eventually(success, "video output")
                value = success()
                video = value["video"]
                raw, response = call(port, video["url"], 200, headers=headers)
                assert_private_response(response)
                assert video["width"] == 960 and video["height"] == 540 and video["duration_ms"] == 5000
                assert video["content_type"] == response.get_content_type() == "video/mp4"
                assert video["artifact"] == {"slot": 0, "sha256": sha256(MP4).hexdigest(), "byte_length": len(MP4)}
                assert raw == MP4 and response["X-TokenCraft-Content-Sha256"] == video["artifact"]["sha256"]
                assert value["content_status"] == "available" and value["expires_at"]
                assert value["estimated_usd_nanos"] == "500" and "provider_reported_usd_nanos" not in value
                assert value["provider_charge"]["unit"] == "credit" and value["provider_charge"]["quantity"] == "1.25"
                return value

            quote, _ = call(port, root, 200, method="POST", headers=auth, body=dict(body, dry_run=True))
            chosen, = [row for row in quote["candidates"] if row["selected"]]
            assert chosen["estimated_usd_nanos"] == 500 and quote["expires_at"] and not connector.jobs
            submit(dict(body, duration_seconds=8), "duration-limit", 400)
            submit(dict(body, max_total_usd_nanos=499), "video-cap", 400)
            submit(dict(body, input_references=["https://example.com/first.png"]), "reject-url", 422)
            submit(dict(body, output={"format": "png"}), "unsupported-output", 400)
            submit(body, "client-selector-mismatch", 400, path=root + "?client_ref=video-sibling")

            request = dict(body, quote_id=quote["id"])
            receipt, headers = submit(request, "signed-video-generation")
            req_id = receipt["id"]
            content = f"{root}/{req_id}/content"
            assert headers["Location"] == receipt["video_url"] and headers["TokenCraft-Request-Id"] == req_id
            assert receipt["video_url"].endswith("?client_ref=video-studio")
            assert submit(request, "signed-video-generation", 200)[0] == receipt
            submit(dict(request, prompt="Different synthetic frame"), "signed-video-generation", 409)
            call(port, receipt["video_url"].split("?")[0], 404, headers=sibling)
            call(port, content, 404, headers=sibling)
            call(port, content, 404, headers=foreign_auth)
            call(port, content, 403, headers=submit_only)
            queued, _ = call(port, root, 200, headers=auth)
            pending_job, = queued["videos"]
            assert pending_job["id"] == req_id and pending_job["status"] in ("queued", "running")
            assert "prompt" not in str(pending_job) and "provider_handle" not in pending_job
            pending, retry = call(port, content, 409, headers=auth)
            assert pending["error"]["code"] == "video_result_pending" and retry["Retry-After"]
            connector.release.set()
            assert output(receipt)["model"] == "studio-video"
            assert connector.jobs[req_id] == 1 and connector.inputs[req_id]["kind"] == "video"
            _, cached = call(port, receipt["video_url"], 200, headers=auth)
            call(port, receipt["video_url"], 304, headers={**auth, "If-None-Match": cached["ETag"]})

            asset, _ = call(port, "/v1/assets", 201, method="POST", body=PIXELS, headers={
                **auth, "Content-Type": "image/png", "X-TokenCraft-Content-Sha256": sha256(PIXELS).hexdigest(),
            })
            source = {"type": "upload", "id": asset["id"]}
            frame = dict(body, model="studio-frame", operation="image_to_video", input_references=[
                {"kind": "first_frame", "source": source}, {"kind": "last_frame", "source": source},
            ])
            submit(dict(frame, input_references=[]), "require-first-frame", 400)
            submit(dict(frame, client_ref="video-sibling"), "cross-client-frame", 404, headers=sibling)
            animated, _ = submit(frame, "animate-private-frame")
            assert output(animated)["model"] == "studio-frame"
            sent = connector.inputs[animated["id"]]
            assert base64.b64decode(sent["first_frame"]["data_base64"]) == PIXELS
            assert [item["kind"] for item in sent["assets"]] == ["last_frame"], sent["assets"]
            assert submit(frame, "animate-private-frame", 200)[0] == animated
            assert connector.jobs[animated["id"]] == 1

            legacy = {k: v for k, v in body.items() if k not in {"client_ref", "app_ref", "max_total_usd_nanos"}}
            legacy_receipt, _ = submit(dict(legacy, task="text_to_video", operation={"kind": "text_to_video"}),
                                       "single-video-route", path="/v1/video")
            assert output(dict(legacy_receipt, video_url=f"{root}/{legacy_receipt['id']}"))["operation"] == "text_to_video"
            failed, _ = submit(dict(body, prompt="Synthetic invalid artifact"), "video-invalid-artifact")

            def failed_job():
                value, _ = call(port, failed["video_url"], 200, headers=auth)
                return value if value["status"] == "failed" else None

            eventually(failed_job, "invalid video failure")
            invalid, retry = call(port, f"{root}/{failed['id']}/content", 409, headers=auth)
            assert invalid["error"]["code"] == "video_result_unavailable" and retry["Retry-After"] is None
            chat, _ = call(port, "/v1/chat/completions", 200, method="POST", headers={
                **auth, "Idempotency-Key": "unrelated-chat-video-history",
            }, body={"model": "fixture-chat", "messages": [{"role": "user", "content": "Synthetic other workload"}]})
            call(port, f"{root}/{chat['id']}/content", 404, headers=auth)

            history, response = call(port, root, 200, headers=auth)
            assert_private_response(response)
            assert [item["id"] for item in history["videos"]] == [
                failed["id"], legacy_receipt["id"], animated["id"], req_id,
            ]
            text_job = history["videos"][-1]
            assert text_job["operation"] == "text_to_video" and text_job["duration_seconds"] == 5
            assert text_job["requested_aspect_ratio"] == text_job["applied_aspect_ratio"] == "16:9"
            assert text_job["client_ref"] == "video-studio" and text_job["app_ref"] == "video-smoke"
            assert text_job["provider_charge"]["unit"] == "credit" and "provider_reported_usd_nanos" not in text_job
            assert all(not {"quote", "video", "provider_handle"} & item.keys() for item in history["videos"])
            filtered, _ = call(port, root + "?model=studio-frame&status=succeeded", 200, headers=auth)
            assert [item["id"] for item in filtered["videos"]] == [animated["id"]]
            errors, _ = call(port, root + "?status=failed", 200, headers=auth)
            assert [item["id"] for item in errors["videos"]] == [failed["id"]]
            old = date(2000, 1, 1)
            for query, headers in [
                (f"?from={old.isoformat()}&to={(old + timedelta(days=1)).isoformat()}", auth),
                ("", sibling), ("", foreign_auth),
            ]:
                empty, _ = call(port, root + query, 200, headers=headers)
                assert empty == {"videos": [], "next_after": None}
            call(port, root, 403, headers=submit_only)
            call(port, root + "?client_ref=video-studio", 400, headers={**auth, "X-TokenCraft-Client-Ref": "video-sibling"})

            session_scope = f"?account_id={account}&project_id={project}"
            session_record = output(dict(receipt, video_url=f"{root}/{req_id}" + session_scope), session)
            assert session_record["video"]["url"] == content + session_scope + "&client_ref=video-studio"
            call(port, f"/v1/projects/{project}/requests/{req_id}/content?account_id={account}",
                 200, method="DELETE", headers=session)
            gone, _ = call(port, content, 410, headers=auth)
            assert gone["error"]["code"] == "video_result_unavailable"
            terminal, _ = call(port, receipt["video_url"], 200, headers=auth)
            assert terminal["status"] == "succeeded" and terminal["content_status"] == "unavailable" and "video" not in terminal
            assert submit(request, "signed-video-generation", 200)[0] == receipt

            # Insert canceled copies of an authorized fixture receipt to exercise exactly
            # one pagination boundary without sending extra provider jobs.
            sql = directory / "video-history-page.sql"
            sql.write_text("""
                INSERT INTO gateway_requests (
                    id, account_id, project_id, actor_id, idempotency_digest, intent_digest, model, offer_id,
                    provider, quote, adapter, estimated_usd_nanos, client_ref, created_at, canceled_at
                )
                SELECT 'req_' || lpad(n::text, 26, '0'), account_id, project_id, actor_id,
                    lpad(n::text, 64, '0'), intent_digest, model, offer_id, provider, quote, adapter,
                    estimated_usd_nanos, client_ref, now(), now()
                FROM gateway_requests CROSS JOIN generate_series(1, 26) AS s(n)
                WHERE id = :'seed';
            """)
            command(postgres_bin() / "psql", "-Xw", owner["DATABASE_URL"], "-v", "ON_ERROR_STOP=1",
                    "-v", f"seed={req_id}", "-f", sql, cwd=directory, env=owner)
            page1, _ = call(port, root + "?status=canceled", 200, headers=auth)
            assert len(page1["videos"]) == 25 and page1["next_after"] == page1["videos"][-1]["id"]
            page2, _ = call(port, root + "?status=canceled&after=" + page1["next_after"], 200, headers=auth)
            assert len(page2["videos"]) == 1 and page2["next_after"] is None
            assert page2["videos"][0]["id"] not in {item["id"] for item in page1["videos"]}
            print("PASS scoped video discovery, signed quotes, async replay, frame isolation, verified MP4 and expiry")
            print("PASS mixed-source video history, model/status/UTC filters, client/project isolation and native cursor pagination")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    options = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-video-generation-") as directory:
        rehearse(options.gateway.resolve(), options.admin.resolve(), Path(directory), verification=verify, with_owner=True)
