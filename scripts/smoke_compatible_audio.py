"""Verify the compatible speech and transcription routes on an isolated PostgreSQL 17 fixture."""

import argparse
import base64
from hashlib import sha256
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from urllib.parse import urlsplit

from smoke_cell_faults import eventually, serve
from smoke_connector_recovery import wait_for_status
from smoke_plugin_inference import Fixture, advance_retention, config, fixture_speech
from smoke_workflow_contract import HOST, call, loopback_port, ready, rehearse, service


SPEECH = "/v1/audio/speech"
TRANSCRIPTIONS = "/v1/audio/transcriptions"
WAV = fixture_speech(seconds=1)
WAV_DIGEST = sha256(WAV).hexdigest()
SPOKEN_TEXT = "Read this synthetic label."
TRANSCRIBED_TEXT = "The synthetic label was read."
TRANSCRIPTION = {"model": "transcription", "language": "en"}
SYNTHESIS = {"model": "speech_synthesis", "input": SPOKEN_TEXT, "voice": "studio", "response_format": "wav"}
TIMED = "timed_transcription"
TRANSCRIPT = {"text": TRANSCRIBED_TEXT, "language": "english", "duration": 1.0,
              "segments": [{"start": 0.0, "end": 0.875, "text": TRANSCRIBED_TEXT}],
              "words": [{"start": 0.125, "end": 0.25, "word": "synthetic"}]}


class AudioProvider(Fixture):
    def do_POST(self):
        if not self.authorize():
            return
        assert self.path == "/v1/jobs"
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        identifier = body["request_id"]
        assert body["version"] == 1 and self.headers["Idempotency-Key"] == identifier
        assert body["input"]["kind"] == "inference" and identifier not in self.server.jobs
        operation = body["input"]["operation"]
        assert body["model"] == operation["type"] or body["model"].startswith("timed_")
        if operation["type"] == "speech_synthesis":
            assert operation["text"] in {SPOKEN_TEXT, "Hold this request."} and operation["voice"] == "studio"
        else:
            assert operation["type"] == "transcription" and operation["language"] == "en"
            assert operation["audio"]["media_type"] == "audio/wav"
            assert base64.b64decode(operation["audio"]["data_base64"], validate=True) == WAV
            if body["model"].startswith("timed_"):
                assert operation["timestamp_granularities"] in (["segment"], ["word"], ["segment", "word"])
            else:
                assert "timestamp_granularities" not in operation
        operation["model"] = body["model"]
        if body["model"] == "timed_fallback":
            self.server.refused.append(identifier)
            return self.respond(200, {"version": 1, "request_id": identifier, "outcome": {"status": "rejected"}})
        self.server.jobs[identifier] = operation
        return self.respond(200, {"version": 1, "request_id": identifier,
                                  "outcome": {"status": "accepted", "handle": identifier}})

    def do_GET(self):
        if not self.authorize():
            return
        parts = self.path.split("/")
        identifier = parts[3]
        operation = self.server.jobs[identifier]
        if len(parts) == 4:
            if operation.get("text") == "Hold this request." and not self.server.release.is_set():
                return self.respond(200, {"version": 1, "handle": identifier, "status": "running"})
            return self.respond(200, {"version": 1, "handle": identifier, "status": "succeeded",
                                      "provider_charge": {"unit": "usd", "quantity": "0.000000123"}})
        assert parts[4:] == ["artifacts", "0"]
        if operation["type"] == "speech_synthesis":
            return self.respond(200, WAV, "audio/wav")
        if operation["model"] == TIMED:
            return self.respond(200, {"type": "transcription", **TRANSCRIPT})
        if operation["model"] == "timed_missing":
            return self.respond(200, {"type": "transcription", "text": TRANSCRIBED_TEXT})
        if operation["model"] == "timed_invalid":
            return self.respond(200, {"type": "transcription", **TRANSCRIPT,
                                      "segments": [{"start": 0, "end": 1.8, "text": TRANSCRIBED_TEXT}]})
        if operation["model"] == "timed_silence":
            return self.respond(200, {"type": "transcription", "text": "", "segments": []})
        return self.respond(200, {"type": "transcription", "text": TRANSCRIBED_TEXT})


def form(audio, media_type="audio/wav", extra_parts=(), *, model="transcription", response_format="json"):
    boundary = "tokencraft-synthetic-recording"
    parts = [("model", model.encode()), ("language", b"en"), ("response_format", response_format.encode()), *extra_parts]
    payload = b"".join(
        f'--{boundary}\r\nContent-Disposition: form-data; name="{name}"\r\n\r\n'.encode() + content + b"\r\n"
        for name, content in parts
    )
    payload += (f'--{boundary}\r\nContent-Disposition: form-data; name="file"; filename="fixture.wav"\r\n'
                f"Content-Type: {media_type}\r\n\r\n").encode() + audio
    payload += f"\r\n--{boundary}--\r\n".encode()
    return payload, {"Content-Type": f"multipart/form-data; boundary={boundary}"}


def verify(gateway, directory, settings, session, account, project, *, owner):
    with serve(ThreadingHTTPServer((HOST, 0), AudioProvider)) as provider:
        provider.jobs = {}
        provider.refused = []
        provider.release = Event()
        port = loopback_port()
        env = dict(config(directory, provider.server_port, settings), API_GATEWAY_PORT=str(port))
        catalog = Path(env["TOKENCRAFT_CORE_CATALOG"])
        data = json.loads(catalog.read_text())
        plain = next(offer for offer in data["offers"] if offer["id"] == "transcription")
        for model in (TIMED, "timed_missing", "timed_invalid", "timed_silence"):
            operation = {**plain["capabilities"][0], "features": [
                "transcription_segment_timestamps", "transcription_word_timestamps",
            ]}
            data["offers"].append(dict(plain, id=model, model=model, upstream_model=model, capabilities=[operation]))
        data["offers"].append(dict(plain, id="timed_plain", model=TIMED,
                                   pricing=dict(plain["pricing"], usd_nanos_per_unit=1)))
        reviewed = next(offer for offer in data["offers"] if offer["id"] == TIMED)
        data["offers"].extend([
            dict(reviewed, id="timed_primary", model="timed_fallback", upstream_model="timed_fallback"),
            dict(reviewed, id="timed_standby", model="timed_fallback", local_binding="alternate"),
            dict(plain, id="timed_untimed", model="timed_fallback", local_binding="alternate"),
        ])
        catalog.write_text(json.dumps(data))
        bindings_path = Path(env["TOKENCRAFT_CONNECTORS"])
        bindings = json.loads(bindings_path.read_text())
        bindings["bindings"].append(dict(bindings["bindings"][0], name="alternate"))
        bindings_path.write_text(json.dumps(bindings))
        with service("compatible-audio", [gateway], directory, env, lambda: ready(port)):
            def key(name, scopes):
                grant, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                                method="POST", headers=session, body={"name": name, "client_ref": name, "scopes": scopes})
                return {"Authorization": f"Bearer {grant['token']}"}

            scopes = ["requests:submit", "requests:read", "usage:read"]
            auth = key("audio-fixture", scopes)
            sibling = key("audio-sibling", scopes)
            submit_only = key("audio-writer", ["requests:submit"])

            def post(path, body, idem, status=200, *, bearer=auth, extras=None):
                return call(port, path, status, method="POST", timeout=13, body=body,
                            headers={**bearer, "Idempotency-Key": idem, **(extras or {})})

            def receipt(headers):
                identifier = headers["TokenCraft-Request-Id"]
                assert identifier.startswith("req_") and headers["Location"] == f"/v1/requests/{identifier}"
                assert headers["Cache-Control"] == "private, no-store"
                return identifier

            bytes_out, headers = post(SPEECH, SYNTHESIS, "audio-speech-first")
            speech = receipt(headers)
            assert bytes_out == WAV and headers["Content-Type"] == "audio/wav"
            assert headers["X-TokenCraft-Content-Sha256"] == WAV_DIGEST
            again, replay_headers = post(SPEECH, SYNTHESIS, "audio-speech-first")
            assert again == WAV and receipt(replay_headers) == speech and len(provider.jobs) == 1
            post(SPEECH, dict(SYNTHESIS, voice="other"), "audio-speech-first", 409)
            post(SPEECH, dict(SYNTHESIS, response_format="mp3"), "audio-unsupported-output", 400)
            post(SPEECH, SYNTHESIS, "audio-forbidden", 403, bearer=submit_only)
            post(SPEECH, SYNTHESIS, "audio-price-cap", 400, extras={"X-TokenCraft-Max-Cost-Nanos": "0"})
            post(SPEECH, dict(SYNTHESIS, model="transcription"), "audio-wrong-model", 400)

            inline = dict(TRANSCRIPTION, input_audio={"data": base64.b64encode(WAV).decode(), "format": "wav"})
            result, headers = post(TRANSCRIPTIONS, inline, "audio-transcribe-inline")
            recorded = receipt(headers)
            assert result == {"text": TRANSCRIBED_TEXT}
            multipart, upload_headers = form(WAV, "application/octet-stream")
            result, headers = post(TRANSCRIPTIONS, multipart, "audio-transcribe-inline", extras=upload_headers)
            assert result == {"text": TRANSCRIBED_TEXT} and receipt(headers) == recorded and len(provider.jobs) == 2
            post(TRANSCRIPTIONS, dict(inline, language="es"), "audio-transcribe-inline", 409)
            result, headers = post(TRANSCRIPTIONS, multipart, "audio-transcribe-multipart", extras=upload_headers)
            assert result == {"text": TRANSCRIBED_TEXT} and receipt(headers) != recorded
            history, _ = call(port, f"/v1/requests/{recorded}/content", 200, headers=auth)
            assert history["input"]["sha256"] == WAV_DIGEST and "data_base64" not in history["input"]

            invalid, invalid_headers = form(WAV, "audio/ogg")
            post(TRANSCRIPTIONS, invalid, "audio-incorrect-signature", 400, extras=invalid_headers)
            duplicate, duplicate_headers = form(WAV, extra_parts=(("model", b"transcription"),))
            post(TRANSCRIPTIONS, duplicate, "audio-duplicate-model", 400, extras=duplicate_headers)
            oversized, oversized_headers = form(WAV + bytes(3 * 1024 * 1024))
            post(TRANSCRIPTIONS, oversized, "audio-oversized-file", 413, extras=oversized_headers)
            post(TRANSCRIPTIONS, dict(TRANSCRIPTION, input_audio={"data": "!", "format": "wav"}), "audio-invalid-base64", 400)
            bad_model_media = dict(TRANSCRIPTION, input_audio={"data": base64.b64encode(b"fLaCfixture").decode(), "format": "flac"})
            post(TRANSCRIPTIONS, bad_model_media, "audio-ineligible-media", 400)

            asset, _ = call(port, "/v1/assets", 201, method="POST", body=WAV, headers={
                **auth, "Content-Type": "audio/wav", "X-TokenCraft-Content-Sha256": WAV_DIGEST,
            })
            scoped = dict(TRANSCRIPTION, audio={"type": "upload", "id": asset["id"]}, byte_length=len(WAV))
            post(TRANSCRIPTIONS, scoped, "audio-foreign-upload", 404, bearer=sibling)
            post(TRANSCRIPTIONS, dict(scoped, byte_length=len(WAV) - 1), "audio-length-mismatch", 400)
            uploaded, _ = post(TRANSCRIPTIONS, scoped, "audio-scoped-upload")
            assert uploaded == {"text": TRANSCRIBED_TEXT}
            scoped = dict(scoped, audio={"type": "artifact", "request_id": speech, "slot": 0})
            post(TRANSCRIPTIONS, scoped, "audio-foreign-artifact", 404, bearer=sibling)
            artifact, _ = post(TRANSCRIPTIONS, scoped, "audio-scoped-artifact")
            assert artifact == {"text": TRANSCRIBED_TEXT}

            pending = dict(SYNTHESIS, input="Hold this request.")
            error, headers = post(SPEECH, pending, "audio-pending-replay", 504)
            held = receipt(headers)
            assert error["error"]["code"] == "inference_pending"
            provider.release.set()
            audio, headers = post(SPEECH, pending, "audio-pending-replay")
            assert audio == WAV and receipt(headers) == held

            totals, _ = call(port, "/v1/usage", 200, headers=auth)
            assert totals["totals"]["requests"] == len(provider.jobs) == 6
            assert totals["totals"]["provider_reported_usd_nanos"] is None
            assert totals["totals"]["provider_charges"] == [{
                "provider": "self_hosted", "unit": "usd", "quantity": "0.000000738", "observations": 6,
            }], totals["totals"]
            call(port, f"/v1/projects/{project}/requests/{speech}/content?account_id={account}", 200,
                 method="DELETE", headers=session)
            expired, headers = post(SPEECH, SYNTHESIS, "audio-speech-first", 410)
            assert receipt(headers) == speech and expired["error"]["code"] == "result_unavailable"
            assert len(provider.jobs) == 6
            print("PASS scoped compatible WAV, JSON and multipart transcription, receipts, metering, deadlines, and retention", flush=True)

            verbose = dict(inline, model=TIMED, response_format="verbose_json", timestamp_granularities=["word", "segment"])
            result, headers = post(TRANSCRIPTIONS, verbose, "audio-verbose")
            timed = receipt(headers)
            assert result == TRANSCRIPT and provider.jobs[timed]["timestamp_granularities"] == ["segment", "word"]
            both, both_headers = form(WAV, model=TIMED, response_format="verbose_json",
                                      extra_parts=(("timestamp_granularities[]", b"segment"), ("timestamp_granularities[]", b"word")))
            replayed, headers = post(TRANSCRIPTIONS, both, "audio-verbose", extras=both_headers)
            assert replayed == result and receipt(headers) == timed and len(provider.jobs) == 7
            post(TRANSCRIPTIONS, dict(verbose, timestamp_granularities=["word"]), "audio-verbose", 409)

            native_asset = {"type": "upload", "id": asset["id"]}
            scoped_timed = dict(TRANSCRIPTION, model=TIMED, audio=native_asset, byte_length=len(WAV), response_format="verbose_json")
            default, headers = post(TRANSCRIPTIONS, scoped_timed, "audio-verbose-default")
            default_id = receipt(headers)
            assert "words" not in default and default["segments"] == TRANSCRIPT["segments"]
            explicit, headers = post(TRANSCRIPTIONS, dict(scoped_timed, timestamp_granularities=["segment"]), "audio-verbose-default")
            assert explicit == default and receipt(headers) == default_id
            words, _ = post(TRANSCRIPTIONS, dict(scoped_timed, timestamp_granularities=["word"]), "audio-verbose-word")
            assert "segments" not in words and words["words"] == TRANSCRIPT["words"]

            request_path = f"/v1/requests/{timed}"
            view, _ = call(port, request_path, 200, headers=auth)
            reasons = {entry["offer_id"]: entry["reason"] for entry in view["quote"]["candidates"]}
            assert reasons[TIMED] == "eligible" and reasons["timed_plain"] == "operation_unsupported", reasons
            native, _ = call(port, request_path + "/result", 200, headers=auth)
            assert native["result"]["inference"] == {"type": "transcription", **TRANSCRIPT}
            call(port, request_path + "/result", 404, headers=sibling)
            history, _ = call(port, request_path + "/content", 200, headers=auth)
            assert history["result"] == native["result"] and history["input"]["timestamp_granularities"] == ["segment", "word"]
            assert "data_base64" not in history["input"]

            native_input = {"type": "transcription", "audio": native_asset, "byte_length": len(WAV),
                            "language": "en", "timestamp_granularities": ["segment"]}
            quote_input = {"model": TIMED, "workload": {"kind": "inference", "operation": "transcription",
                           "units": len(WAV), "timestamp_granularities": ["segment"]},
                           "operation": {"kind": "transcription", "output": {"format": "json"},
                                         "assets": [{"kind": "reference_audio", "source": native_asset}]}}
            quote, _ = call(port, f"/v1/quotes/scoped?pinned_offer_id={TIMED}", 200, method="POST", body=quote_input, headers=auth)
            assert quote["selected_offer_id"] == TIMED
            queued, _ = post("/v1/inference", {"model": TIMED, "input": native_input, "quote_id": quote["id"],
                                               "pinned_offer_id": TIMED}, "audio-timed-native", 202)
            wait_for_status(port, queued, auth, "succeeded", 12)
            assert provider.jobs[queued["id"]]["timestamp_granularities"] == ["segment"]

            fallback_query = "/v1/quotes/scoped?pinned_offer_id=timed_primary"
            fallback_quote = dict(quote_input, model="timed_fallback")
            call(port, fallback_query, 400, method="POST", headers=auth,
                 body=dict(fallback_quote, fallback_offer_ids=["timed_untimed"]))
            approved, _ = call(port, fallback_query, 200, method="POST", headers=auth,
                               body=dict(fallback_quote, fallback_offer_ids=["timed_standby"]))
            fallback_input = {"model": "timed_fallback", "input": native_input,
                              "fallback_offer_ids": ["timed_standby"], "pinned_offer_id": "timed_primary"}
            post("/v1/inference", fallback_input, "audio-timed-unsigned-fallback", 400)
            fallback_input["quote_id"] = approved["id"]
            fallback, _ = post("/v1/inference", fallback_input, "audio-timed-fallback", 202)
            wait_for_status(port, fallback, auth, "succeeded", 12)
            fallback_id = fallback["id"]
            assert provider.refused == [fallback_id] and provider.jobs[fallback_id]["model"] == TIMED
            assert provider.jobs[fallback_id]["timestamp_granularities"] == ["segment"]
            replay, _ = post("/v1/inference", fallback_input, "audio-timed-fallback")
            assert replay["id"] == fallback_id and provider.refused == [fallback_id]

            for name, changes in [("duplicate", {"timestamp_granularities": ["word", "word"]}),
                                  ("empty", {"timestamp_granularities": []}), ("plain-format", {"response_format": "json"}),
                                  ("plain-offer", {"model": "transcription"})]:
                post(TRANSCRIPTIONS, {**verbose, **changes}, f"audio-timed-invalid-{name}", 400)
            for model in ("timed_missing", "timed_invalid"):
                failed, headers = post(TRANSCRIPTIONS, dict(scoped_timed, model=model), f"audio-bad-result-{model}", 502)
                assert failed["error"]["code"] == "provider_failed"
                view, _ = call(port, f"/v1/requests/{receipt(headers)}", 200, headers=auth)
                assert view["upstream"]["error_code"] == "provider_artifact_invalid"
            silence, _ = post(TRANSCRIPTIONS, dict(scoped_timed, model="timed_silence"), "audio-timed-silence")
            assert silence == {"text": "", "segments": []}

            connection = urlsplit(owner["DATABASE_URL"])
            pg_env = dict(owner, PGHOST=connection.hostname, PGPORT=str(connection.port), PGUSER=connection.username,
                          PGPASSWORD=connection.password, PGDATABASE=connection.path.removeprefix("/"))
            advance_retention(directory, pg_env, timed)
            eventually(lambda: call(port, request_path + "/content?metadata_only=true", 200, headers=auth)[0]["phase"] == "archived",
                       "timestamped transcript to enter retention storage", timeout=12)
            archived, _ = call(port, request_path + "/content/retrieve", 200, method="POST", headers=auth)
            assert archived["result"] == native["result"] and "data_base64" not in archived["input"]
            call(port, request_path + "/content/retrieve", 404, method="POST", headers=sibling)

        api = loopback_port()
        pending = {"model": TIMED, "input": native_input}
        pending_headers = {**auth, "Idempotency-Key": "audio-queued-capability-removal"}
        with service("audio-queue-before-reload", [gateway], directory,
                     dict(env, TOKENCRAFT_PROCESS_ROLE="api", API_GATEWAY_PORT=str(api)), lambda: ready(api)):
            queued, _ = call(api, "/v1/inference", 202, method="POST", body=pending, headers=pending_headers)
        for offer in data["offers"]:
            if offer["id"] == TIMED:
                offer["capabilities"][0].pop("features")
        catalog.write_text(json.dumps(data))
        worker = loopback_port()
        before = len(provider.jobs)
        with service("audio-queue-after-reload", [gateway], directory, dict(env, API_GATEWAY_PORT=str(worker)), lambda: ready(worker)):
            failed = wait_for_status(worker, queued, auth, "failed", 12)
            assert failed["upstream"]["error_code"] == "provider_transcription_timestamps_unavailable"
            replayed, _ = call(worker, "/v1/inference", 200, method="POST", body=pending, headers=pending_headers)
            assert replayed["id"] == queued["id"] and len(provider.jobs) == before

    print("PASS declared timestamp routing and native fallback, provider times, scoped archive, invalid artifacts, and queued capability changes", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-compatible-audio-") as temp:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(temp), verification=verify, with_owner=True)
