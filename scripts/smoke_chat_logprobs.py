"""Verify declared chat token probabilities, retention, replay and dispatch constraints."""

import argparse
import json
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory
from time import sleep

from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_stream_failover import CHAT, MODEL, configure_chat
from smoke_workflow_contract import ComputeFixture, HOST, call, ready, rehearse, service


BACKUP = "fixture-logprobs-backup"
SUPPLIERS = {"plain": "self_hosted", "scored": "openrouter", "backup": "fixture_logprobs_backup"}


def scores(text, alternatives):
    token = {"token": text, "logprob": -0.125, "bytes": list(text.encode())}
    return {"content": [{**token, "top_logprobs": [token][:alternatives]}]}


class Upstream(ComputeFixture):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and body["model"] == MODEL
        self.server.calls.append(body)
        prompt = body["messages"][-1]["content"]
        label = self.server.label
        if label == "scored" and prompt == "Synthetic failover.":
            return self.json_reply(429, {"error": "synthetic provider capacity"})
        alternatives = int(body.get("top_logprobs", 0) > 0)
        first = scores("Hello", alternatives)
        second = scores(" world", alternatives)
        if prompt == "Synthetic bad scores.":
            first["content"][0]["logprob"] = 0.5
        model = "different-fixture-model" if prompt == "Synthetic wrong model." else MODEL
        if not body["stream"]:
            return self.json_reply(200, {
                "id": "fixture-logprobs-completion", "model": model,
                "choices": [{"index": 0, "finish_reason": "stop",
                             "message": {"role": "assistant", "content": "Hello"},
                             "logprobs": first}],
                "usage": {"prompt_tokens": 10, "completion_tokens": 1},
            })
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for index, (text, evidence) in enumerate((("Hello", first), (" world", second))):
            delta = {"content": text}
            if prompt == "Synthetic forged delta.":
                delta["logprobs"] = scores("forged", 1)
                evidence = None
            if index == 1 and prompt == "Synthetic score gap.":
                evidence = None
            frame = {"id": "fixture-logprobs-stream", "model": model, "choices": [
                {"index": 0, "delta": delta, "logprobs": evidence, "finish_reason": None}
            ]}
            self.wfile.write(b"data: " + json.dumps(frame).encode() + b"\n\n")
        terminal = {"id": "fixture-logprobs-stream", "model": model, "choices": [
            {"index": 0, "delta": {}, "finish_reason": "stop"}
        ], "usage": {"prompt_tokens": 10, "completion_tokens": 2}}
        self.wfile.write(b"data: " + json.dumps(terminal).encode() + b"\n\ndata: [DONE]\n\n")


def verify(gateway, directory, settings, session, account, project):
    port = int(settings["API_GATEWAY_PORT"])
    with ExitStack() as providers:
        suppliers = {}
        for label in SUPPLIERS:
            server = providers.enter_context(serve(ThreadingHTTPServer((HOST, 0), Upstream)))
            server.label, server.calls = label, []
            suppliers[label] = server
        config = configure_chat(directory, suppliers["plain"].server_port)
        catalog = Path(config["TOKENCRAFT_CORE_CATALOG"])
        base, = json.loads(catalog.read_text())["offers"]
        offers = []
        for index, (label, provider) in enumerate(SUPPLIERS.items()):
            features = ["text_output"]
            if label != "plain":
                features.append("logprobs")
            if label == "scored":
                features.append("top_logprobs")
            pricing = dict(base["pricing"], usd_nanos_per_1000_input_tokens=index * 1000,
                           usd_nanos_per_1000_output_tokens=index * 1000)
            offers.append(dict(base, id=f"prob-{label}", local_binding=f"prob-{label}", provider=provider,
                               model=BACKUP if label == "backup" else MODEL, pricing=pricing,
                               capabilities=[{"kind": "chat", "features": features, "output": {"formats": ["json"]}}]))
        catalog_data = {"version": 1, "offers": offers}
        catalog.write_text(json.dumps(catalog_data))
        Path(config["TOKENCRAFT_LOCAL_CHAT_BINDINGS"]).write_text(json.dumps({"version": 1, "bindings": [
            {"name": f"prob-{label}", "endpoint": f"http://{HOST}:{server.server_port}{CHAT}"}
            for label, server in suppliers.items()
        ]}))
        env = dict(settings, **config)

        def request(prompt="Synthetic token probabilities.", **options):
            return {"model": MODEL, "messages": [{"role": "user", "content": prompt}], "max_completion_tokens": 32, **options}

        def send(body, *, status=200, key=None, path=CHAT, extra=None):
            headers = auth | ({"Idempotency-Key": key} if key else {}) | (extra or {})
            for _ in range(5):
                result, response = call(port, path, (status, 429), method="POST", headers=headers, body=body, timeout=12)
                failure = result.get("error", {}) if isinstance(result, dict) else {}
                if failure.get("code") != "submission_rate_limit":
                    return result, response
                sleep(int(response["Retry-After"]))
            raise AssertionError("Fixture exceeded its bounded rate-limit retry")

        def proof(frames):
            decoded = [json.loads(row[6:]) for row in frames.splitlines() if row.startswith(b"data: {")]
            choices = [choice for frame in decoded for choice in frame["choices"]]
            assert all("logprobs" not in choice["delta"] for choice in choices)
            return [choice["logprobs"] for choice in choices if "logprobs" in choice]

        with service("logprobs-live", [gateway], directory, dict(env, TOKENCRAFT_PROCESS_ROLE="combined"),
                     lambda: ready(port)):
            principal, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                                method="POST", headers=session, body={"name": "Token probability fixture",
                                    "scopes": ["requests:read", "requests:submit"]})
            auth = {"Authorization": "Bearer " + principal["token"]}
            listed, _ = call(port, "/v1/models?supported_parameters=logprobs,top_logprobs", 200, headers=auth)
            assert [model["id"] for model in listed["data"]] == [MODEL]
            assert [offer["offer_id"] for offer in listed["data"][0]["chat_offers"]] == ["prob-scored"]
            unsolicited, _ = send(request(logprobs=False))
            assert "logprobs" not in unsolicited["choices"][0] and "logprobs" not in suppliers["plain"].calls[-1]
            explicit = request(logprobs=True, top_logprobs=1)
            buffered, headers = send(explicit, key="fixture-logprob-replay")
            assert buffered["choices"][0]["logprobs"] == scores("Hello", 1)
            assert suppliers["scored"].calls[-1]["logprobs"] is True and suppliers["scored"].calls[-1]["top_logprobs"] == 1
            receipt, _ = call(port, headers["Location"], 200, headers=auth)
            assert set(receipt["quote"]["input"]["operation"]["features"]) >= {"logprobs", "top_logprobs"}
            retained, _ = call(port, headers["Location"] + "/result", 200, headers=auth)
            assert retained["result"]["logprobs"] == scores("Hello", 1)
            count = len(suppliers["scored"].calls)
            assert send(explicit, key="fixture-logprob-replay")[0] == buffered
            send(dict(explicit, top_logprobs=0), key="fixture-logprob-replay", status=409)
            assert len(suppliers["scored"].calls) == count
            zero, cache = send(request(logprobs=True, top_logprobs=0), extra={"X-TokenCraft-Cache": "true"})
            assert cache["TokenCraft-Cache-Status"] == "BYPASS" and zero["choices"][0]["logprobs"] == scores("Hello", 0)
            assert suppliers["scored"].calls[-1]["top_logprobs"] == 0
            for invalid in ({"top_logprobs": 0}, {"logprobs": False, "top_logprobs": 1},
                            {"logprobs": True, "top_logprobs": 21}, {"logprobs": True, "top_logprobs": 1.5},
                            {"logprobs": True, "top_logprobs": None}):
                send(request(**invalid), status=400)
            send(dict(explicit, provider={"only": [SUPPLIERS["plain"]]}), status=400)

            for invalid_prompt in ("Synthetic bad scores.", "Synthetic wrong model."):
                preserved, _ = send(request(invalid_prompt, logprobs=True, top_logprobs=1))
                assert preserved["choices"][0]["message"]["content"] == "Hello"
                assert "logprobs" not in preserved["choices"][0]
            stream = dict(explicit, stream=True)
            live, live_headers = send(stream, key="fixture-logprobs-stream")
            assert b"data: [DONE]" in live and proof(live) == [scores("Hello", 1), scores(" world", 1)]
            count = len(suppliers["scored"].calls)
            replayed, _ = send(stream, key="fixture-logprobs-stream")
            assert proof(replayed) == proof(live) and len(suppliers["scored"].calls) == count
            streamed_result, _ = call(port, live_headers["Location"] + "/result", 200, headers=auth)
            assert streamed_result["result"]["logprobs"]["content"] == scores("Hello", 1)["content"] + scores(" world", 1)["content"]
            gapped, gap_headers = send(request("Synthetic score gap.", logprobs=True, top_logprobs=1, stream=True))
            assert proof(gapped) == [scores("Hello", 1)]
            gap_result, _ = call(port, gap_headers["Location"] + "/result", 200, headers=auth)
            assert gap_result["result"]["text"] == "Hello world" and "logprobs" not in gap_result["result"]
            forged, _ = send(request("Synthetic forged delta.", stream=True))
            assert not proof(forged) and b"data: [DONE]" in forged

            fallback = request("Synthetic failover.", logprobs=True)
            del fallback["model"]
            fallback["models"] = [MODEL, BACKUP]
            switched, _ = send(fallback)
            assert switched["model"] == BACKUP and switched["choices"][0]["logprobs"] == scores("Hello", 0)
            count = len(suppliers["backup"].calls)
            send(dict(fallback, top_logprobs=0), status=502)
            assert len(suppliers["backup"].calls) == count

        with service("logprobs-admit-only", [gateway], directory, dict(env, TOKENCRAFT_PROCESS_ROLE="api"),
                     lambda: ready(port)):
            batch, _ = send({"requests": [{"custom_id": "before-withdrawal", "body": explicit}]},
                            key=token_hex(16), path="/v1/chat/batches", status=202)
            queued, = batch["items"]
            assert queued["status"] == "queued"
        before = {label: len(server.calls) for label, server in suppliers.items()}
        offers[1]["capabilities"][0]["features"].remove("top_logprobs")
        catalog.write_text(json.dumps(catalog_data))
        with service("logprobs-withdrawn", [gateway], directory, dict(env, TOKENCRAFT_PROCESS_ROLE="combined"),
                     lambda: ready(port)):
            rejected = wait_for_status(port, queued, auth, "failed", 12)
            assert rejected["upstream"]["error_code"] == "provider_logprobs_unavailable"
            assert send(explicit, key="fixture-logprob-replay")[0] == buffered
        assert before == {label: len(server.calls) for label, server in suppliers.items()}
    print("PASS scoped token probabilities, buffered and streamed evidence, replay, fallback, batch and current capability")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-chat-logprobs-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
