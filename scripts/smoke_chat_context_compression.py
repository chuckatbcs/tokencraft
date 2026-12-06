"""Verify opt-in context compression with a disposable provider and database."""

import argparse
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_chat_session_affinity import ComputeFixture
from smoke_multimodal_chat import IMAGE, TOOL
from smoke_stream_failover import CHAT
from smoke_workflow_contract import HOST, call, loopback_port, ready, rehearse, service


MODEL = "fixture-compression"
ALIAS = "fixture-compression-latest"
MEDIA = "fixture-compression-media"
DROPPED = "TokenCraft-Context-Messages-Dropped"


def message(role, text):
    return {"role": role, "content": text}


OPENING = [message("system", "Opening system instruction."), message("developer", "Opening developer instruction."),
           message("user", "Preserve the first request."), message("assistant", "First reply.")]
OLD = [message("user", "Old dialogue. " * 22), message("assistant", "Old plain reply.")]
TOOL_TURN = [message("user", "A tool-assisted turn."), {"role": "assistant", "content": None, "tool_calls": [{
    "id": "call_palette", "type": "function", "function": {"name": TOOL["function"]["name"], "arguments": '{"x":1}'},
}]}, {**message("tool", "blue"), "tool_call_id": "call_palette"}, message("assistant", "Keep the complete tool turn.")]
RECENT = [message("user", "Remember this more recent question."), message("assistant", "More recent answer.")]
LATEST = [message("user", "What matters now?")]
HISTORY = OPENING + OLD + TOOL_TURN + RECENT + LATEST
EXPECTED = OPENING + TOOL_TURN + RECENT + LATEST


class Upstream(ComputeFixture):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and body["model"] == self.server.model
        assert "context_compression" not in body and "context_compression" not in self.headers
        assert body["max_tokens"] == 16
        self.server.requests.append(body)
        if self.server.throttle:
            return self.json_reply(429, {"error": {"message": "Synthetic capacity limit."}})
        identity = {"id": "fixture-upstream", "model": self.server.model}
        if not body["stream"]:
            return self.json_reply(200, {**identity, "choices": [{
                "message": {"content": self.server.label}, "finish_reason": "stop",
            }]})
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for delta, reason in [({"content": self.server.label}, None), ({}, "stop")]:
            value = {**identity, "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
            self.wfile.write(b"data: " + json.dumps(value).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")


def verify(gateway, directory, settings, session, account, project):
    declarations = {
        "tight": (MODEL, "self_hosted", 550, 1100, 3600),
        "roomy": (MODEL, "openrouter", 4096, 1000, 0),
        "spare": (MODEL, "fixture_spare", 600, 1300, 0),
        "media": (MEDIA, "self_hosted", 4500, 1000, 0),
    }
    catalog_path = directory / "compression-catalog.json"
    bindings_path = directory / "compression-bindings.json"
    with ExitStack() as services:
        offers, bindings, upstreams = {}, [], {}
        for name, (model, provider, context, rate, retention) in declarations.items():
            supplier = services.enter_context(serve(ThreadingHTTPServer((HOST, 0), Upstream)))
            supplier.model, supplier.label, supplier.requests, supplier.throttle = model, name, [], False
            upstreams[name] = supplier
            capability = {"kind": "chat", "features": ["text_output", "tool_calls"], "output": {"formats": ["json"]}}
            if name == "media":
                capability["inputs"] = {"reference_image": {"min_count": 0, "max_count": 2,
                                                              "max_bytes": 32768, "media_types": ["image/png"]}}
            offers[name] = {"id": name, "model": model, "provider": provider, "adapter": "openai_compatible_chat",
                            "local_binding": name, "upstream_model": model, "capabilities": [capability],
                            "chat_limits": {"context_length": context}, "data_handling": {"retention_seconds": retention},
                            "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": rate,
                                        "usd_nanos_per_1000_output_tokens": rate}}
            bindings.append({"name": name, "endpoint": f"http://{HOST}:{supplier.server_port}{CHAT}"})
        bindings_path.write_text(json.dumps({"version": 1, "bindings": bindings}))

        def publish():
            catalog_path.write_text(json.dumps({"version": 1, "offers": list(offers.values()), "model_aliases": {ALIAS: MODEL}}))

        def start(port, name):
            env = dict(settings, API_GATEWAY_PORT=str(port), APP_BASE_URL=f"http://localhost:{port}",
                       TOKENCRAFT_PROCESS_ROLE="combined", TOKENCRAFT_CORE_CATALOG=str(catalog_path),
                       TOKENCRAFT_LOCAL_CHAT_BINDINGS=str(bindings_path))
            return service(name, [gateway], directory, env, lambda: ready(port))

        def submit(port, key, payload, expected=200, headers=None):
            return call(port, CHAT, expected, method="POST", body=payload, timeout=15,
                        headers={**auth, **(headers or {}), "Idempotency-Key": key})

        tight = {"only": ["self_hosted"]}
        base = {"model": ALIAS, "messages": HISTORY, "tools": [TOOL], "max_completion_tokens": 16}
        compressed = {**base, "provider": tight, "context_compression": True}
        publish()
        first, second = loopback_port(), loopback_port()
        with start(first, "compression-original"):
            issued, _ = call(first, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                             method="POST", headers=session,
                             body={"name": "Context fixture", "scopes": ["requests:submit", "requests:read"]})
            auth = {"Authorization": "Bearer " + issued["token"]}
            rejected, _ = submit(first, "compress-disabled", {**base, "provider": tight}, 400)
            assert rejected["error"]["code"] == "context_length_exceeded"
            _, unchanged = submit(first, "compress-unchanged", {**base, "context_compression": True})
            assert unchanged[DROPPED] == "0" and upstreams["roomy"].requests[-1]["messages"] == HISTORY

            payload, admitted = submit(first, "compress-original", compressed)
            assert admitted[DROPPED] == "2" and DROPPED.lower() in admitted["Access-Control-Expose-Headers"].lower()
            assert upstreams["tight"].requests[-1]["messages"] == EXPECTED
            assert upstreams["tight"].requests[-1]["tools"] == [TOOL]
            state, _ = call(first, admitted["Location"], 200, headers=auth)
            evidence = state["quote"]["context_compression"]
            assert evidence["messages_dropped"] == 2 and evidence["original_input_token_bound"] > 550
            assert evidence["sent_input_token_bound"] + 16 <= 550
            assert state["quote"]["input"]["workload"]["max_input_tokens"] == evidence["sent_input_token_bound"]
            assert state["quote"]["resolved_model"] == MODEL and payload["model"] == MODEL
            receipt, _ = call(first, "/v1/requests/receipt", 200, headers={**auth, "Idempotency-Key": "compress-original"})
            assert receipt["context_compression"] == evidence and receipt["id"] == state["id"]
            edited = HISTORY.copy()
            edited[4] = message("user", OLD[0]["content"][:-1] + "!")
            submit(first, "compress-original", {**compressed, "messages": edited}, 409)
            submit(first, "compress-original", {**compressed, "context_compression": False}, 409)

            cost = (1100 * (evidence["sent_input_token_bound"] + 16) + 999) // 1000
            assert cost < evidence["original_input_token_bound"] + 16
            _, capped = submit(first, "compress-cost", {**base, "context_compression": True,
                               "provider": {"order": ["openrouter"]}}, headers={"X-TokenCraft-Max-Cost-Nanos": str(cost)})
            capped_quote, _ = call(first, capped["Location"], 200, headers=auth)
            assert capped_quote["quote"]["selected_offer_id"] == "tight" and capped[DROPPED] == "2"
            assert all(offer["offer_id"] != "roomy" for offer in capped_quote["quote"]["candidates"])

            upstreams["tight"].throttle = True
            streamed_body = {**compressed, "provider": {"only": ["self_hosted", "fixture_spare"], "allow_fallbacks": True}, "stream": True}
            stream, headers = submit(first, "compress-stream", streamed_body)
            assert b'"content":"spare"' in stream and b"data: [DONE]" in stream and headers[DROPPED] == "2"
            assert upstreams["tight"].requests[-1]["messages"] == upstreams["spare"].requests[-1]["messages"] == EXPECTED
            upstreams["tight"].throttle = False
            replay, again = submit(first, "compress-stream", streamed_body)
            assert replay == stream and again["Location"] == headers["Location"] and again[DROPPED] == "2"

            before = sum(len(provider.requests) for provider in upstreams.values())
            submit(first, "compress-privacy", {**compressed, "provider": {**tight, "zdr": True}}, 400)
            tool_incomplete = OPENING + OLD + TOOL_TURN[:2] + LATEST
            submit(first, "compress-incomplete-tool", {**compressed, "messages": tool_incomplete}, 400)
            media = OPENING + OLD + [message("user", [{"type": "image_url", "image_url": {"url": IMAGE}}])]
            submit(first, "compress-media", {**compressed, "model": MEDIA, "messages": media}, 400)
            incompatible = {key: value for key, value in compressed.items() if key != "model"}
            error, _ = submit(first, "compress-model-chain", {**incompatible, "models": [ALIAS, MEDIA]}, 400)
            assert error["error"]["param"] == "context_compression"
            assert sum(len(provider.requests) for provider in upstreams.values()) == before

        offers["tight"]["chat_limits"]["context_length"] = 4096
        publish()
        with start(second, "compression-reconfigured"):
            before = len(upstreams["tight"].requests)
            _, original = submit(second, "compress-original", compressed)
            assert original["Location"] == admitted["Location"] and original[DROPPED] == "2"
            assert len(upstreams["tight"].requests) == before
            _, newer = submit(second, "compress-new-capacity", compressed)
            assert newer[DROPPED] == "0" and upstreams["tight"].requests[-1]["messages"] == HISTORY

    print("PASS opt-in compression preserves protected turns and scoped routing, streams and replays the same receipt")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-chat-compression-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
