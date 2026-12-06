"""Verify scoped audio discovery and reviewed speech voice routing on PostgreSQL 17."""

import argparse
from copy import deepcopy
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_plugin_inference import Fixture, config, fixture_speech
from smoke_workflow_contract import HOST, call, loopback_port, ready, rehearse, service


SPEECH = "/v1/audio/speech"
TRANSCRIPTION_MODELS = "/v1/audio/transcriptions/models"
SPEECH_MODELS = SPEECH + "/models"
LEGACY = "speech_synthesis"
REVIEWED = "reviewed_speech"
ALIAS = "speech_release"
PRIVATE = "private_speech"
WAV = fixture_speech(seconds=1)


class SpeechProvider(Fixture):
    def do_POST(self):
        if not self.authorize():
            return
        assert self.path == "/v1/jobs"
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        identifier = body["request_id"]
        operation = body["input"]["operation"]
        model = body["model"]
        assert body["version"] == 1 and self.headers["Idempotency-Key"] == identifier
        assert body["input"]["kind"] == "inference" and operation["type"] == "speech_synthesis"
        assert operation["voice"] in {LEGACY: {"arbitrary-legacy"}, "speech_primary": {"studio"},
                                     "speech_spare": {"studio", "stage"}, "speech_wrong": {"other"}}[model]
        self.server.calls.append((identifier, model, operation["voice"]))
        outcome = ({"status": "rejected"} if model == "speech_primary" and operation["text"] == "Try the standby."
                   else {"status": "accepted", "handle": identifier})
        return self.respond(200, {"version": 1, "request_id": identifier, "outcome": outcome})

    def do_GET(self):
        if not self.authorize():
            return
        parts = self.path.split("/")
        identifier = parts[3]
        if len(parts) == 4:
            return self.respond(200, {"version": 1, "handle": identifier, "status": "succeeded"})
        assert parts[4:] == ["artifacts", "0"]
        return self.respond(200, WAV, "audio/wav")


def verify(gateway, directory, settings, session, account, project):
    with serve(ThreadingHTTPServer((HOST, 0), SpeechProvider)) as supplier:
        supplier.calls = []
        env = config(directory, supplier.server_port, settings)
        catalog = Path(env["TOKENCRAFT_CORE_CATALOG"])
        bindings_path = Path(env["TOKENCRAFT_CONNECTORS"])
        data = json.loads(catalog.read_text())
        bindings = json.loads(bindings_path.read_text())
        for name in ("spare", "private-audio"):
            bindings["bindings"].append(dict(bindings["bindings"][0], name=name))
        bindings_path.write_text(json.dumps(bindings))
        scope = f"?account_id={account}"
        plain = next(offer for offer in data["offers"] if offer["id"] == LEGACY)

        def speech(offer_id, upstream, voice_ids, price, *, model=REVIEWED, binding="inference"):
            capability = dict(plain["capabilities"][0], speech_voices=voice_ids)
            return dict(plain, id=offer_id, model=model, local_binding=binding, upstream_model=upstream,
                        pricing=dict(plain["pricing"], usd_nanos_per_unit=price), capabilities=[capability])

        data["offers"].extend([
            speech("speech_primary", "speech_primary", ["studio"], 10),
            speech("speech_spare", "speech_spare", ["studio", "stage"], 30, binding="spare"),
            speech("speech_wrong", "speech_wrong", ["other"], 5, binding="spare"),
            speech(PRIVATE, "speech_primary", ["tenant-only"], 1, model=PRIVATE, binding="private-audio"),
        ])
        transcribe = next(offer for offer in data["offers"] if offer["id"] == "transcription")
        transcription = transcribe["capabilities"][0]
        transcription["features"] = ["transcription_word_timestamps"]
        transcription["transcription_language_hints"] = ["en", "pt-BR"]
        transcription["inputs"]["reference_audio"]["media_types"] = ["audio/wav", "audio/flac", "audio/pcm"]
        transcribe["pricing"]["max_units"] = 65_536
        data["model_aliases"] = {ALIAS: REVIEWED}
        data["connection_access"] = {"self_hosted/connector_queue/private-audio": {"account": account, "projects": [project]}}
        catalog.write_text(json.dumps(data))

        candidate = directory / "invalid-audio-catalog.json"
        for voices in ([], ["studio", "studio"], ["bad/voice"], [f"voice{i}" for i in range(33)]):
            malformed = deepcopy(data)
            next(offer for offer in malformed["offers"] if offer["id"] == "speech_primary")["capabilities"][0]["speech_voices"] = voices
            candidate.write_text(json.dumps(malformed))
            result = subprocess.run([gateway, "catalog", "check-bindings", "--catalog", candidate], cwd=directory,
                                    env=env, capture_output=True, text=True, timeout=10)
            assert result.returncode and "invalid or duplicate operation capability" in result.stderr

        def gateway_service(name, port, role="combined"):
            return service(name, [gateway], directory, dict(env, API_GATEWAY_PORT=str(port), TOKENCRAFT_PROCESS_ROLE=role),
                           lambda: ready(port))

        port = loopback_port()
        with gateway_service("audio-discovery", port):
            foreign, _ = call(port, f"/v1/projects{scope}", 201, method="POST", headers=session,
                              body={"name": "Independent audio project"})

            def issue(project_id, client, scopes=None):
                grant, _ = call(port, f"/v1/projects/{project_id}/service-principals{scope}", 201, method="POST", headers=session,
                                body={"name": client, "client_ref": client, "scopes": scopes or ["requests:submit", "requests:read"]})
                return {"Authorization": f"Bearer {grant['token']}"}, grant["principal_id"]

            auth, principal = issue(project, "audio-discovery")
            reader, _ = issue(project, "reader", ["requests:read"])
            sibling, _ = issue(foreign["id"], "audio-sibling")
            call(port, SPEECH_MODELS, 401)
            call(port, SPEECH_MODELS, 403, headers=reader)
            call(port, SPEECH_MODELS + "?client_ref=wrong-client", 404, headers=auth)
            speech_list, response = call(port, SPEECH_MODELS, 200, headers=auth)
            assert speech_list["object"] == "list" and response["Cache-Control"] == "private, no-store"
            by_model = {model["id"]: model for model in speech_list["data"]}
            assert set(by_model) == {LEGACY, REVIEWED, ALIAS, PRIVATE}
            assert "voices" not in by_model[LEGACY]["offers"][0]
            assert by_model[PRIVATE]["offers"][0]["voices"] == ["tenant-only"]
            assert by_model[ALIAS]["resolved_model"] == REVIEWED and by_model[ALIAS]["offers"] == by_model[REVIEWED]["offers"]
            assert {offer["id"]: offer["voices"] for offer in by_model[REVIEWED]["offers"]} == {
                "speech_primary": ["studio"], "speech_spare": ["studio", "stage"], "speech_wrong": ["other"],
            }
            assert all(set(offer) == {"id", "provider", "response_formats", "voices"} for offer in by_model[REVIEWED]["offers"])
            public_only, _ = call(port, SPEECH_MODELS, 200, headers=sibling)
            assert PRIVATE not in json.dumps(public_only) and "tenant-only" not in json.dumps(public_only)
            missing, _ = call(port, f"{SPEECH_MODELS}/{PRIVATE}", 404, headers=sibling)
            assert call(port, f"{SPEECH_MODELS}/does-not-exist", 404, headers=sibling)[0] == missing
            using_session, _ = call(port, f"{SPEECH_MODELS}/{ALIAS}{scope}&project_id={project}", 200, headers=session)
            assert using_session == by_model[ALIAS]

            stt, _ = call(port, TRANSCRIPTION_MODELS, 200, headers=auth)
            exact, _ = call(port, f"{TRANSCRIPTION_MODELS}/transcription", 200, headers=auth)
            assert stt["data"] == [exact] and exact["operation"] == "transcription"
            assert exact["offers"] == [{"id": "transcription", "provider": "self_hosted",
                "response_formats": ["json", "verbose_json"], "timestamp_granularities": ["word"],
                "input_audio": {"media_types": ["audio/wav", "audio/flac"], "max_bytes": 65_536},
                "language_hints": ["en", "pt-BR"]}]
            call(port, f"{TRANSCRIPTION_MODELS}/{ALIAS}", 404, headers=auth)

            def post(path, body, key, expected=200):
                return call(port, path, expected, method="POST", body=body, timeout=12,
                            headers={**auth, "Idempotency-Key": key})

            speech_input = {"model": REVIEWED, "input": "Voice fixture.", "voice": "studio"}
            wav, headers = post(SPEECH, speech_input, "voice-reviewed-first")
            first = headers["TokenCraft-Request-Id"]
            assert wav == WAV and supplier.calls == [(first, "speech_primary", "studio")]
            post(SPEECH, dict(speech_input, voice="absent"), "voice-unsupported", 400)
            assert len(supplier.calls) == 1
            post(SPEECH, dict(speech_input, voice="stage"), "voice-supported-spare")
            assert supplier.calls[-1][1:] == ("speech_spare", "stage")
            post(SPEECH, dict(speech_input, model=LEGACY, voice="arbitrary-legacy"), "voice-legacy-plain")
            assert supplier.calls[-1][1:] == (LEGACY, "arbitrary-legacy")

            def quote_terms(model, text, voice=None, fallback=None):
                terms = {"model": model, "workload": {"kind": "inference", "operation": "speech_synthesis", "units": len(text)},
                         "operation": {"kind": "speech_synthesis", "output": {"format": "wav"}}}
                if voice is not None:
                    terms["operation"]["speech_voice"] = voice
                if fallback is not None:
                    terms["fallback_offer_ids"] = [fallback]
                return terms

            text = "Try the standby."
            path = "/v1/quotes/scoped?pinned_offer_id=speech_primary"
            call(port, path, 400, method="POST", headers=auth, body=quote_terms(REVIEWED, text, "studio", "speech_wrong"))
            approved, _ = call(port, path, 200, method="POST", headers=auth, body=quote_terms(REVIEWED, text, "studio", "speech_spare"))
            assert approved["selected_offer_id"] == "speech_primary" and approved["input"]["operation"]["speech_voice"] == "studio"
            body = {"model": REVIEWED, "input": {"type": "speech_synthesis", "text": text, "voice": "studio"},
                    "quote_id": approved["id"], "pinned_offer_id": "speech_primary", "fallback_offer_ids": ["speech_spare"]}
            request, _ = post("/v1/inference", body, "voice-reviewed-fallback", 202)
            wait_for_status(port, request, auth, "succeeded", 12)
            assert supplier.calls[-2:] == [(request["id"], "speech_primary", "studio"), (request["id"], "speech_spare", "studio")]
            assert post("/v1/inference", body, "voice-reviewed-fallback")[0]["id"] == request["id"]

            legacy_text = "Legacy quote remains valid."
            general, _ = call(port, "/v1/quotes/scoped", 200, method="POST", headers=auth, body=quote_terms(LEGACY, legacy_text))
            old, _ = post("/v1/inference", {"model": LEGACY, "quote_id": general["id"],
                          "input": {"type": "speech_synthesis", "text": legacy_text, "voice": "arbitrary-legacy"}}, "voice-old-quote", 202)
            wait_for_status(port, old, auth, "succeeded", 12)
            call(port, f"/v1/projects/{project}/service-principals/{principal}/guardrail{scope}", 200, method="PUT", headers=session,
                 body={"expected_revision": 0, "guardrail": {"allowed_models": [REVIEWED]}})
            restricted, _ = call(port, SPEECH_MODELS, 200, headers=auth)
            assert {model["id"] for model in restricted["data"]} == {REVIEWED, ALIAS}

        pending_body = {"model": REVIEWED, "input": {"type": "speech_synthesis", "text": "Awaiting the worker.", "voice": "studio"}}
        pending_headers = {**auth, "Idempotency-Key": "voice-capability-removed"}
        queue = loopback_port()
        with gateway_service("audio-admit-only", queue, "api"):
            pending, _ = call(queue, "/v1/inference", 202, method="POST", body=pending_body, headers=pending_headers)
        next(offer for offer in data["offers"] if offer["id"] == "speech_primary")["capabilities"][0]["speech_voices"] = ["retuned"]
        catalog.write_text(json.dumps(data))
        worker = loopback_port()
        before = len(supplier.calls)
        with gateway_service("audio-worker-reloaded", worker):
            failed = wait_for_status(worker, pending, auth, "failed", 12)
            assert failed["upstream"]["error_code"] == "provider_speech_voice_unavailable"
            again, _ = call(worker, "/v1/inference", 200, method="POST", body=pending_body, headers=pending_headers)
            assert again["id"] == pending["id"] and len(supplier.calls) == before

    print("PASS scoped audio discovery, voice quotes, signed fallback, unchanged legacy speech, and current worker declaration checks", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-audio-discovery-") as temp:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(temp), verification=verify)
