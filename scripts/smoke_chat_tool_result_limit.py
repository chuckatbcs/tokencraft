"""Verify scoped compatible chat tool-result clipping through a loopback supplier."""

import argparse
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_chat_context_compression import Upstream
from smoke_multimodal_chat import TOOL, configured_capabilities
from smoke_stream_failover import CHAT, MODEL
from smoke_workflow_contract import HOST, call, loopback_port, ready, rehearse, service


HEADER = "TokenCraft-Tool-Results-Truncated"
MARKER = "\n[TokenCraft truncated tool result]\n"
RESPONSES = "/v1/responses"
RESULT = "Résumé 🧾 HEAD " + "[synthetic private middle] " * 240 + "fin 🧾 TAIL"
JSON_RESULT = json.dumps({"valid": "synthetic partial output " * 6})
PARTS = [{"type": "text", "text": "Typed content stays as supplied. " * 5}]


def verify(gateway, directory, settings, session, account, project):
    with ExitStack() as stack:
        upstream = stack.enter_context(serve(ThreadingHTTPServer((HOST, 0), Upstream)))
        upstream.model, upstream.label, upstream.requests, upstream.throttle = MODEL, "Done", [], False
        port = loopback_port()
        archive = directory / "tool-results-archive"
        archive.mkdir(mode=0o700)
        env = dict(settings, **configured_capabilities(directory, upstream.server_port),
                   TOKENCRAFT_PROCESS_ROLE="combined", API_GATEWAY_PORT=str(port), APP_BASE_URL=f"http://localhost:{port}",
                   TOKENCRAFT_CHAT_ARCHIVE_DIR=str(archive))
        stack.enter_context(service("tool-result-limit", [gateway], directory, env, lambda: ready(port)))

        def credential(client):
            issued, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201, method="POST",
                             headers=session, body={"name": client, "client_ref": client, "scopes": ["requests:submit", "requests:read"]})
            return {"Authorization": f"Bearer {issued['token']}"}

        auth, sibling = credential("tool-result-limit"), credential("tool-result-sibling")
        function = {"name": TOOL["function"]["name"], "arguments": '{"x":0}'}
        user = {"role": "user", "content": "Inspect the final result."}
        chat = {"model": MODEL, "max_completion_tokens": 16, "tools": [TOOL], "messages": [user,
                {"role": "assistant", "content": None, "tool_calls": [{"type": "function", "id": "call_a", "function": function}]},
                {"role": "tool", "tool_call_id": "call_a", "content": RESULT}]}
        responses = {"model": MODEL, "max_output_tokens": 16, "tools": [{"type": "function", **TOOL["function"]}], "input": [user,
                     {"type": "function_call", "call_id": "call_a", **function},
                     {"type": "function_call_output", "call_id": "call_a", "output": RESULT}]}

        def post(path, key, body, expected=200):
            return call(port, path, expected, method="POST", body=body,
                        headers={**auth, "Idempotency-Key": key}, timeout=15)

        for invalid in [0, 63, 4097]:
            error, _ = post(CHAT, f"clip-invalid-{invalid}", {**chat, "tool_result_max_bytes": invalid}, 400)
            assert error["error"]["param"] == "tool_result_max_bytes"
        post(CHAT, "clip-omitted-long", chat, 400)
        batch, _ = post("/v1/chat/batches", "clip-unsupported-batch", {"requests": [{"custom_id": "clip-row",
                        "body": {"model": MODEL, "messages": [user], "tool_result_max_bytes": 64}}]}, 202)
        item, = batch["items"]
        assert item["error_code"] == "tool_result_max_bytes_unsupported" and not item["request_id"]
        assert not upstream.requests

        def verify_result(path, body, key, stream):
            before = len(upstream.requests)
            body = {**body, "tool_result_max_bytes": 64, "stream": stream}
            result, headers = post(path, key, body)
            assert headers[HEADER] == "1" and HEADER.lower() in headers["Access-Control-Expose-Headers"].lower()
            assert len(upstream.requests) == before + 1
            vendor_messages = upstream.requests[-1]["messages"]
            assert vendor_messages[0] == user and vendor_messages[1]["tool_calls"][0]["id"] == "call_a"
            tool = vendor_messages[2]
            clipped = tool["content"]
            first, last = clipped.split(MARKER)
            assert isinstance(clipped, str) and len(clipped.encode()) <= 64
            assert first and last and RESULT.startswith(first) and RESULT.endswith(last)
            assert tool["tool_call_id"] == "call_a" and "tool_result_max_bytes" not in upstream.requests[-1]
            if stream:
                assert b"Done" in result and (b"[DONE]" in result if path == CHAT else b"response.completed" in result)
            else:
                assert "Done" in json.dumps(result)

            request_path = headers["Location"]
            state, _ = call(port, request_path, 200, headers=auth)
            assert state["status"] == "succeeded"
            evidence = {"max_bytes_per_result": 64, "truncated_results": 1,
                        "original_bytes": len(RESULT.encode()), "sent_bytes": len(clipped.encode())}
            assert state["quote"]["tool_result_clipping"] == evidence
            assert state["quote"]["input"]["workload"]["max_input_tokens"] < 1024
            receipt, _ = call(port, "/v1/requests/receipt", 200, headers={**auth, "Idempotency-Key": key})
            assert receipt["id"] == state["id"] and receipt["tool_result_clipping"] == evidence
            generation, _ = call(port, f"/v1/generations/{state['id']}", 200, headers=auth)
            assert generation["tool_result_clipping"] == evidence
            model_view, _ = call(port, f"/v1/model-requests/{state['id']}", 200, headers=auth)
            assert model_view["tool_result_clipping"] == evidence
            trace, _ = call(port, request_path + "/trace", 200, headers=auth)
            trace_bytes = json.dumps(trace)
            assert "Tool results truncated" in trace_bytes and "synthetic private middle" not in trace_bytes
            history, _ = call(port, request_path + "/content", 200, headers=auth)
            assert history["input"]["messages"] == vendor_messages
            assert "synthetic private middle" not in json.dumps(history)
            call(port, request_path, 404, headers=sibling)
            call(port, request_path + "/content", 404, headers=sibling)
            call(port, f"/v1/generations/{state['id']}", 404, headers=sibling)
            recovered, replay = post(path, key, body)
            assert replay[HEADER] == "1" and replay["Location"] == request_path
            assert recovered == result and len(upstream.requests) == before + 1
            return body

        session_chat = {**chat, "session_id": "fixture-tool-session"}
        original = verify_result(CHAT, session_chat, "clip-chat-buffer", False)
        verify_result(CHAT, session_chat, "clip-chat-stream", True)
        assert upstream.requests[0]["messages"] == upstream.requests[1]["messages"]
        verify_result(RESPONSES, responses, "clip-responses-buffer", False)
        verify_result(RESPONSES, responses, "clip-responses-stream", True)
        before = len(upstream.requests)
        post(CHAT, "clip-chat-buffer", {**original, "tool_result_max_bytes": 65}, 409)
        different_middle = RESULT.replace("[synthetic private middle]", "[a different opaque middle]", 1)
        post(CHAT, "clip-chat-buffer", {**original, "messages": [*chat["messages"][:2],
             {**chat["messages"][2], "content": different_middle}]}, 409)
        assert len(upstream.requests) == before

        for name, unchanged in [("json", JSON_RESULT), ("parts", PARTS), ("empty", "")]:
            message = {**chat["messages"][2], "content": unchanged}
            payload = {**chat, "messages": [*chat["messages"][:2], message], "tool_result_max_bytes": 64}
            _, headers = post(CHAT, f"clip-preserve-{name}", payload)
            assert headers[HEADER] == "0" and upstream.requests[-1]["messages"][-1] == message
        _, headers = post(CHAT, "clip-preserve-default", {**chat, "messages": [*chat["messages"][:2],
                          {**chat["messages"][2], "content": "unbounded by default"}]})
        assert not headers.get(HEADER)
        assert upstream.requests[-1]["messages"][-1]["content"] == "unbounded by default"
        assert len(upstream.requests) == 8
        print("PASS Chat Completions and Responses clipped oversized plain tool outputs before quoting, including SSE, and replayed scoped evidence without redispatch.")
        print("PASS changed original input or cap conflicted. Unspecified behavior, complete JSON, typed parts, and empty outputs were preserved.")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tc-tool-result-limit-db-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify)
