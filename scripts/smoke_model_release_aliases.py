"""Promote a reviewed model alias across a gateway restart in a disposable cell."""

import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_multimodal_chat import post_stream
from smoke_stream_failover import CHAT, RESPONSES
from smoke_workflow_contract import ComputeFixture, HOST, call, loopback_port, ready, rehearse, service


V1, V2, PRIVATE = "fixture-release-v1", "fixture-release-v2", "fixture-release-private"
ALIAS, PRIVATE_ALIAS = "fixture-release-latest", "fixture-private-latest"


class ReleaseProvider(ComputeFixture):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        model = body["model"]
        assert self.path == CHAT and model in (V1, V2, PRIVATE)
        self.server.requests.append(model)
        if model == V2 and body["messages"][-1]["content"] == "Exercise ordered fallback.":
            return self.json_reply(429, {"error": {"message": "Synthetic release rate limit."}})
        identity = {"id": f"provider-{model}", "model": model}
        usage = {"prompt_tokens": 2, "completion_tokens": 1}
        if not body["stream"]:
            return self.json_reply(200, {**identity, "usage": usage, "choices": [{
                "message": {"content": model}, "finish_reason": "stop",
            }]})
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for choice in ({"index": 0, "delta": {"content": model}, "finish_reason": None},
                       {"index": 0, "delta": {}, "finish_reason": "stop"}):
            self.wfile.write(b"data: " + json.dumps({**identity, "choices": [choice]}).encode() + b"\n\n")
        self.wfile.write(b"data: " + json.dumps({**identity, "choices": [], "usage": usage}).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")


def verify(gateway, directory, settings, session, account, project):
    with serve(ThreadingHTTPServer((HOST, 0), ReleaseProvider)) as provider:
        provider.requests = []
        catalog_path, binding_path = directory / "release-catalog.json", directory / "release-bindings.json"
        offers = []
        for model, price in [(V1, 1000), (V2, 2000), (PRIVATE, 3000)]:
            binding = "release-private" if model == PRIVATE else "release-public"
            offers.append({"id": model, "model": model, "provider": "self_hosted", "adapter": "openai_compatible_chat",
                           "local_binding": binding, "upstream_model": model,
                           "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": price,
                                       "usd_nanos_per_1000_output_tokens": price}})
        binding_path.write_text(json.dumps({"version": 1, "bindings": [
            {"name": binding, "endpoint": f"http://{HOST}:{provider.server_port}{CHAT}"}
            for binding in ("release-public", "release-private")
        ]}))

        def promote(target):
            draft = catalog_path.with_suffix(".new")
            draft.write_text(json.dumps({
                "version": 1, "offers": offers, "model_aliases": {ALIAS: target, PRIVATE_ALIAS: PRIVATE},
                "connection_access": {"self_hosted/openai_compatible_chat/release-private": {
                    "account": account, "projects": [project],
                }},
            }))
            draft.replace(catalog_path)

        port = loopback_port()
        env = dict(settings, TOKENCRAFT_CORE_CATALOG=str(catalog_path), TOKENCRAFT_LOCAL_CHAT_BINDINGS=str(binding_path),
                   API_GATEWAY_PORT=str(port), TOKENCRAFT_PROCESS_ROLE="combined")

        def key(selected):
            issued, _ = call(port, f"/v1/projects/{selected}/service-principals?account_id={account}", 201,
                             method="POST", headers=session,
                             body={"name": "Release fixture", "scopes": ["requests:submit", "requests:read"]})
            return {"Authorization": f"Bearer {issued['token']}"}

        messages = [{"role": "user", "content": "Name the synthetic release."}]
        chat = {"model": ALIAS, "messages": messages, "max_tokens": 16}
        responses = {"model": ALIAS, "input": messages[0]["content"], "stream": True}
        quote_input = {"model": ALIAS, "workload": {"kind": "text", "max_input_tokens": 64, "max_output_tokens": 16}}

        def send(path, body, idem, status=200):
            return call(port, path, status, method="POST", body=body, timeout=12,
                        headers={**auth, "Idempotency-Key": idem})

        def cached_chat(ttl=300):
            return call(port, CHAT, 200, method="POST", body=chat, timeout=12,
                        headers={**auth, "X-TokenCraft-Cache-TTL": str(ttl)})

        def quote(body=quote_input):
            return call(port, "/v1/quotes/scoped", 200, method="POST", headers=auth, body=body)[0]

        def submit(quote, idem, status=202):
            return send("/v1/requests", {"quote_id": quote["id"], "input": quote["input"], "messages": messages}, idem, status)[0]

        def verify_offers(model, price):
            result, _ = call(port, f"/v1/catalog/models/{ALIAS}/offers", 200, headers=auth)
            concrete, _ = call(port, f"/v1/catalog/models/{model}/offers", 200, headers=auth)
            assert result["model"] == ALIAS and result["resolved_model"] == model
            assert result["offers"] == concrete["offers"]
            assert result["offers"][0]["pricing"]["usd_nanos_per_1000_input_tokens"] == price
            filtered, _ = call(port, f"/v1/catalog/models/scoped?q={ALIAS}&output_modalities=text", 200, headers=auth)
            assert [(model["id"], model["resolved_model"]) for model in filtered["models"]] == [(ALIAS, model)]
            compatible, _ = call(port, f"/v1/models?q={ALIAS}", 200, headers=auth)
            assert [(model["id"], model["resolved_model"]) for model in compatible["data"]] == [(ALIAS, model)]

        promote(V1)
        with service("release-alias-original", [gateway], directory, env, lambda: ready(port)):
            auth = key(project)
            sibling, _ = call(port, f"/v1/projects?account_id={account}", 201, method="POST", headers=session,
                              body={"name": "Sibling release fixture"})
            sibling_auth = key(sibling["id"])
            verify_offers(V1, 1000)
            public, _ = call(port, f"/v1/catalog/models?q={PRIVATE_ALIAS}", 200)
            assert public["models"] == []
            owner_offers, _ = call(port, f"/v1/catalog/models/{PRIVATE_ALIAS}/offers", 200, headers=auth)
            assert owner_offers["resolved_model"] == PRIVATE
            call(port, f"/v1/catalog/models/{PRIVATE_ALIAS}/offers", 404, headers=sibling_auth)
            call(port, CHAT, 404, method="POST", headers=sibling_auth, body=dict(chat, model=PRIVATE_ALIAS))

            original_quote = quote()
            assert original_quote["input"]["model"] == ALIAS and original_quote["resolved_model"] == V1
            original_native = submit(original_quote, "release-native-first")
            assert wait_for_status(port, original_native, auth, "succeeded", 10)["quote"]["resolved_model"] == V1
            first, first_headers = send(CHAT, chat, "release-initial-buffered")
            assert first["model"] == V1 and first["choices"][0]["message"]["content"] == V1
            streamed = post_stream(port, auth, "release-initial-stream", responses, RESPONSES)
            assert streamed[1][0]["response"]["model"] == V1
            assert streamed[1][-1]["response"]["model"] == V1
            cached_v1, cold_headers = cached_chat()
            assert cached_v1["model"] == V1 and cold_headers["TokenCraft-Cache-Status"] == "MISS"
            cache_hit, warm_headers = cached_chat()
            assert cache_hit == cached_v1 and warm_headers["TokenCraft-Cache-Status"] == "HIT"

        promote(V2)
        with service("release-alias-promoted", [gateway], directory, env, lambda: ready(port)):
            verify_offers(V2, 2000)
            assert len(provider.requests) == 4
            replay, replay_headers = send(CHAT, chat, "release-initial-buffered")
            assert replay == first and replay_headers["TokenCraft-Request-Id"] == first_headers["TokenCraft-Request-Id"]
            assert post_stream(port, auth, "release-initial-stream", responses, RESPONSES) == streamed
            assert submit(original_quote, "release-native-first", 200) == original_native
            submit(original_quote, "release-native-stale", 409)
            assert len(provider.requests) == 4
            # An earlier revision can occupy the same cache slot after promotion.
            # A different TTL gives the fresh revision another slot to try.
            for ttl in range(300, 291, -1):
                previous_requests = len(provider.requests)
                cached_v2, new_headers = cached_chat(ttl)
                cache_status = new_headers["TokenCraft-Cache-Status"]
                assert cache_status in ("MISS", "BYPASS"), cache_status
                assert cached_v2["model"] == V2, cached_v2["model"]
                assert cached_v2["choices"][0]["message"]["content"] == V2
                assert cached_v2["id"] != cached_v1["id"]
                assert provider.requests[previous_requests:] == [V2]
                if cache_status == "MISS":
                    break
            else:
                raise AssertionError("Promoted model could not reserve a cache slot")
            cache_hit, warm_headers = cached_chat(ttl)
            assert cache_hit == cached_v2 and warm_headers["TokenCraft-Cache-Status"] == "HIT"
            assert len(provider.requests) == previous_requests + 1

            fresh_quote = quote()
            assert fresh_quote["resolved_model"] == V2 and fresh_quote["catalog_revision"] != original_quote["catalog_revision"]
            assert fresh_quote["candidates"][0]["estimated_usd_nanos"] == 2 * original_quote["candidates"][0]["estimated_usd_nanos"]
            promoted, promoted_headers = send(CHAT, chat, "release-promoted-buffered")
            assert promoted["model"] == V2 and promoted["choices"][0]["message"]["content"] == V2
            request, _ = call(port, promoted_headers["Location"], 200, headers=auth)
            assert request["quote"]["input"]["model"] == ALIAS and request["quote"]["resolved_model"] == V2
            generation, _ = call(port, f"/v1/generations/{promoted['id']}", 200, headers=auth)
            assert generation["route"]["requested_model"] == ALIAS and generation["route"]["resolved_model"] == V2
            assert generation["route"]["model"] == V2
            _, frames = post_stream(port, auth, "release-promoted-stream", dict(chat, stream=True))
            assert frames[-1] == "[DONE]" and all(frame["model"] == V2 for frame in frames[:-1])
            pinned, _ = send(CHAT, dict(chat, model=V1), "release-explicit-pin")
            assert pinned["model"] == V1 and pinned["choices"][0]["message"]["content"] == V1

            fallback = {"models": [ALIAS, V1], "messages": [{"role": "user", "content": "Exercise ordered fallback."}]}
            finished, fallback_headers = send(CHAT, fallback, "release-cross-model-fallback")
            assert finished["model"] == V1 and provider.requests[-2:] == [V2, V1]
            result, _ = call(port, fallback_headers["Location"], 200, headers=auth)
            assert result["quote"]["model_order"] == [ALIAS, V1]
            assert result["quote"]["resolved_model_order"] == [V2, V1]
            send(CHAT, dict(fallback, models=[ALIAS, V2]), "release-duplicate-target", 400)
            sibling_result, sibling_headers = call(port, CHAT, 200, method="POST", headers=sibling_auth,
                body={"models": [PRIVATE_ALIAS, V1], "messages": messages})
            assert sibling_result["model"] == V1
            sibling_receipt, _ = call(port, sibling_headers["Location"], 200, headers=sibling_auth)
            assert PRIVATE not in json.dumps(sibling_receipt)
            print("PASS release alias promotion, scoped discovery and pricing, pinned fallback, and durable replay", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-release-aliases-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify)
