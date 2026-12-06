"""Verify durable provider prompt-cache evidence with a synthetic upstream."""

import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_multimodal_chat import Fixture, post_stream
from smoke_stream_failover import CHAT, MODEL, RESPONSES, configure_chat
from smoke_workflow_contract import HOST, call, loopback_port, ready, rehearse, service


DETAILS = {
    "read-only": {"cached_tokens": 0},
    "write-only": {"cache_write_tokens": 0},
    "read-write": {"cached_tokens": 7, "cache_write_tokens": 5},
    "malformed": {"cached_tokens": 19, "cache_write_tokens": 2},
    "gateway-reuse": {"cached_tokens": 6, "cache_write_tokens": 4},
    "cache-fallback": {"cached_tokens": 7, "cache_write_tokens": 5},
}
RATES = {
    "usd_nanos_per_1000_input_tokens": 10_000,
    "usd_nanos_per_1000_cached_input_tokens": 2_000,
    "usd_nanos_per_1000_cache_write_tokens": 15_000,
}


class PromptCacheProvider(Fixture):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and body["model"] == MODEL
        self.server.requests.append(body)
        prompt = body["messages"][-1]["content"]
        if prompt == "cache-fallback" and getattr(self.server, "throttle", False):
            self.send_error(429, "Synthetic capacity limit.")
            return
        usage = {"prompt_tokens": 20, "completion_tokens": 2, "cost": 0.000000123}
        if prompt in DETAILS:
            usage["prompt_tokens_details"] = DETAILS[prompt]
        if body["stream"]:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.frame({"content": "Synthetic fixture."})
            self.frame({}, "stop")
            self.frame(None, usage=usage)
            self.wfile.write(b"data: [DONE]\n\n")
            return
        payload = json.dumps({
            "id": "buffered-cache-fixture", "model": MODEL, "usage": usage,
            "choices": [{"index": 0, "finish_reason": "stop",
                         "message": {"role": "assistant", "content": "Synthetic fixture."}}],
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)


def verify(gateway, directory, settings, session, account, project):
    with serve(ThreadingHTTPServer((HOST, 0), PromptCacheProvider)) as provider:
        provider.requests = []
        port = loopback_port()
        configuration = configure_chat(directory, provider.server_port)
        catalog_path = Path(configuration["TOKENCRAFT_CORE_CATALOG"])
        catalog = json.loads(catalog_path.read_text())
        configured = catalog["offers"][0]
        configured["pricing"]["usd_nanos_per_1000_input_tokens"] = 10_000
        configured["prompt_cache_rates"] = RATES
        catalog_path.write_text(json.dumps(catalog))
        binding_path = Path(configuration["TOKENCRAFT_LOCAL_CHAT_BINDINGS"])
        bindings = json.loads(binding_path.read_text())
        bindings["bindings"][0]["reports_billed_usd"] = True
        binding_path.write_text(json.dumps(bindings))
        env = dict(settings, **configuration, TOKENCRAFT_PROCESS_ROLE="combined", API_GATEWAY_PORT=str(port))
        with service("chat-prompt-cache", [gateway], directory, env, lambda: ready(port)):
            def credential(client):
                grant, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}",
                                201, headers=session, method="POST", body={
                                    "name": client, "client_ref": client,
                                    "scopes": ["requests:read", "requests:submit", "usage:read"],
                                })
                return {"Authorization": f"Bearer {grant['token']}"}

            auth = credential("prompt-cache-fixture")
            sibling = credential("prompt-cache-sibling")

            def chat_body(content):
                return {"model": MODEL, "messages": [{"role": "user", "content": content}]}

            def buffered(content, key=None, *, headers=auth, path=CHAT):
                if key:
                    headers = {**headers, "Idempotency-Key": key}
                body = chat_body(content) if path == CHAT else {"model": MODEL, "input": content}
                return call(port, path, 200, method="POST", headers=headers, body=body, timeout=12)

            def verify_receipt(request_id, expected):
                path = f"/v1/requests/{request_id}"
                request, _ = call(port, path, 200, headers=auth)
                upstream = request["upstream"]
                assert upstream["input_tokens"] == 20 and upstream["output_tokens"] == 2
                assert upstream["reported_usd_nanos"] == "123"
                for name, field in [("cached_input_tokens", "cached_tokens"),
                                    ("cache_write_input_tokens", "cache_write_tokens")]:
                    if field in expected:
                        assert upstream[name] == expected[field]
                    else:
                        assert name not in upstream
                return path

            def usage_totals():
                report, _ = call(port, "/v1/usage", 200, headers=auth)
                return report["totals"]

            first, headers = buffered("read-only", "prompt-cache-buffered")
            first_id = headers["TokenCraft-Request-Id"]
            assert first["usage"] == {
                "prompt_tokens": 20, "completion_tokens": 2, "total_tokens": 22,
                "prompt_tokens_details": {"cached_tokens": 0},
            }
            replay, headers = buffered("read-only", "prompt-cache-buffered")
            assert replay == first and headers["TokenCraft-Request-Id"] == first_id
            assert len(provider.requests) == 1
            receipt_path = verify_receipt(first_id, DETAILS["read-only"])
            call(port, receipt_path, (403, 404), headers=sibling)
            generation_path = f"/v1/generations/{first_id}"
            generation, metadata_headers = call(port, generation_path, 200, headers=auth)
            assert metadata_headers["Cache-Control"] == "private, no-store"
            assert generation["id"] == first_id and generation["status"] == "succeeded"
            assert generation["account_id"] == account and generation["project_id"] == project
            assert generation["client_ref"] == "prompt-cache-fixture"
            assert generation["route"]["model"] == MODEL and generation["route"]["offer_switches"] == 0
            assert generation["costs"]["state"] == "provider_reported"
            assert generation["costs"]["provider_reported_usd_nanos"] == "123"
            assert generation["costs"]["prompt_cache"] == {"rates": RATES, "read_savings_usd_nanos": "0"}
            assert generation["tokens"] == {"input": 20, "output": 2, "cached_input": 0}
            assert generation["request_url"] == f"{receipt_path}?account_id={account}&project_id={project}"
            assert generation["trace_url"] == f"{receipt_path}/trace?account_id={account}&project_id={project}"
            assert generation["timing"]["end_to_end_ms"] >= 0
            assert "first_stored_output_at" not in generation["timing"]
            assert "Synthetic fixture." not in json.dumps(generation) and "read-only" not in json.dumps(generation)
            call(port, generation_path, 304, headers={**auth, "If-None-Match": metadata_headers["ETag"]})
            call(port, generation_path, (403, 404), headers={**sibling, "If-None-Match": metadata_headers["ETag"]})
            assert usage_totals()["prompt_cache"] == {
                "requests": 1, "cached_input_tokens": 0, "cache_write_input_tokens": None,
            }

            chat_stream = dict(chat_body("read-write"), stream=True, stream_options={"include_usage": True})
            request_id, frames = post_stream(port, auth, "prompt-cache-chat-stream", chat_stream)
            assert frames[-1] == "[DONE]"
            assert frames[-2]["usage"]["total_tokens"] == 22
            assert frames[-2]["usage"]["prompt_tokens_details"] == DETAILS["read-write"]
            assert post_stream(port, auth, "prompt-cache-chat-stream", chat_stream) == (request_id, frames)
            verify_receipt(request_id, DETAILS["read-write"])
            streamed, _ = call(port, f"/v1/generations/{request_id}", 200, headers=auth)
            quoted_cache_effect = {
                "rates": RATES, "read_savings_usd_nanos": "56",
                "write_premium_usd_nanos": "25", "net_savings_usd_nanos": "31",
            }
            assert streamed["costs"]["prompt_cache"] == quoted_cache_effect
            native, _ = call(port, f"/v1/requests/{request_id}", 200, headers=auth)
            assert native["upstream"]["prompt_cache_cost"] == quoted_cache_effect
            streamed_id = request_id
            assert streamed["timing"]["send_to_first_stored_output_ms"] >= 0
            assert streamed["timing"]["end_to_end_ms"] >= streamed["timing"]["send_to_first_stored_output_ms"]

            result, headers = buffered("write-only", "prompt-cache-responses", path=RESPONSES)
            assert result["usage"]["input_tokens_details"] == DETAILS["write-only"]
            assert result["usage"]["total_tokens"] == 22
            verify_receipt(headers["TokenCraft-Request-Id"], DETAILS["write-only"])

            response_stream = {"model": MODEL, "input": "read-write", "stream": True}
            request_id, frames = post_stream(port, auth, "prompt-cache-responses-stream", response_stream, RESPONSES)
            assert frames[-1]["type"] == "response.completed"
            assert frames[-1]["response"]["usage"]["input_tokens_details"] == DETAILS["read-write"]
            verify_receipt(request_id, DETAILS["read-write"])

            result, headers = buffered("malformed", "prompt-cache-malformed")
            assert result["usage"] == {"prompt_tokens": 20, "completion_tokens": 2, "total_tokens": 22}
            verify_receipt(headers["TokenCraft-Request-Id"], {})
            malformed, _ = call(port, f"/v1/generations/{headers['TokenCraft-Request-Id']}", 200, headers=auth)
            assert "prompt_cache" not in malformed["costs"]

            result, headers = buffered("unknown", "prompt-cache-unknown", path=RESPONSES)
            assert result["usage"]["input_tokens_details"] == {}
            verify_receipt(headers["TokenCraft-Request-Id"], {})

            reuse_headers = {**auth, "X-TokenCraft-Cache": "true"}
            miss, miss_headers = buffered("gateway-reuse", headers=reuse_headers)
            hit, hit_headers = buffered("gateway-reuse", headers=reuse_headers)
            assert miss_headers["TokenCraft-Cache-Status"] == "MISS"
            assert hit_headers["TokenCraft-Cache-Status"] == "HIT"
            assert hit_headers["TokenCraft-Request-Id"] == miss_headers["TokenCraft-Request-Id"]
            assert miss["usage"]["prompt_tokens_details"] == DETAILS["gateway-reuse"]
            assert hit["usage"] == {"prompt_tokens": 20, "completion_tokens": 2, "total_tokens": 22}
            verify_receipt(hit_headers["TokenCraft-Request-Id"], DETAILS["gateway-reuse"])

            totals = usage_totals()
            assert len(provider.requests) == 7 and totals["requests"] == 7
            assert totals["provider_input_tokens"] == 140 and totals["provider_output_tokens"] == 14
            assert totals["provider_reported_usd_nanos"] == "861"
            assert totals["prompt_cache"] == {
                "requests": 5, "cached_input_tokens": 20, "cache_write_input_tokens": 14,
            }
            print("PASS durable buffered and SSE prompt-cache evidence, replay, usage, and billing", flush=True)

        with serve(ThreadingHTTPServer((HOST, 0), PromptCacheProvider)) as backup:
            backup.requests = []
            provider.throttle = True
            configured["pricing"]["usd_nanos_per_1000_input_tokens"] = 20_000
            secondary_rates = {
                "usd_nanos_per_1000_input_tokens": 40_000,
                "usd_nanos_per_1000_cached_input_tokens": 20_000,
                "usd_nanos_per_1000_cache_write_tokens": 50_000,
            }
            catalog["offers"].append({
                **configured, "id": "cache-backup", "provider": "fixture_backup", "local_binding": "cache-backup",
                "pricing": {**configured["pricing"], "usd_nanos_per_1000_input_tokens": 40_000},
                "prompt_cache_rates": secondary_rates,
            })
            catalog_path.write_text(json.dumps(catalog))
            bindings["bindings"].append({
                "name": "cache-backup", "endpoint": f"http://{HOST}:{backup.server_port}{CHAT}",
                "reports_billed_usd": True,
            })
            binding_path.write_text(json.dumps(bindings))
            port = loopback_port()
            with service("chat-prompt-cache-updated", [gateway], directory, dict(env, API_GATEWAY_PORT=str(port)), lambda: ready(port)):
                retained, _ = call(port, f"/v1/generations/{streamed_id}", 200, headers=auth)
                assert retained["costs"]["prompt_cache"] == quoted_cache_effect
                _, headers = buffered("read-write", "cache-rates-mismatch")
                mismatch, _ = call(port, f"/v1/generations/{headers['TokenCraft-Request-Id']}", 200, headers=auth)
                assert "prompt_cache" not in mismatch["costs"]
                body = {**chat_body("cache-fallback"), "provider": {"order": ["self_hosted"]}}
                _, headers = call(port, CHAT, 200, method="POST", body=body, headers={
                    **auth, "Idempotency-Key": "prompt-cache-fallback",
                }, timeout=12)
                switched_id = headers["TokenCraft-Request-Id"]
                switched, _ = call(port, f"/v1/generations/{switched_id}", 200, headers=auth)
                assert switched["route"]["offer_id"] == "cache-backup" and switched["route"]["offer_switches"] == 1
                effect = {"rates": secondary_rates, "read_savings_usd_nanos": "140",
                          "write_premium_usd_nanos": "50", "net_savings_usd_nanos": "90"}
                assert switched["costs"]["prompt_cache"] == effect
                assert switched["costs"]["provider_reported_usd_nanos"] == "123"
                native, _ = call(port, f"/v1/requests/{switched_id}", 200, headers=auth)
                assert native["upstream"]["prompt_cache_cost"] == effect
                assert len(backup.requests) == 1
                print("PASS cache cost estimates use immutable matching tariffs and the actual fallback offer", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-prompt-cache-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify)
