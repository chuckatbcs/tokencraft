"""Exercise declared chat context and completion limits with disposable workers."""

import argparse
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_chat_session_affinity import SessionProvider
from smoke_connector_recovery import wait_for_status
from smoke_stream_failover import CHAT, RESPONSES
from smoke_workflow_contract import HOST, call, loopback_port, ready, rehearse, service


MODEL = "fixture-context"
SMALL = "fixture-small-context"
UNKNOWN = "fixture-undeclared-context"
SHORT = "Synthetic context fixture."
LONG = "Synthetic line. " * 60
CONTEXT = "context_length_exceeded"
COMPLETION = "max_completion_tokens_exceeded"


def messages(text):
    return [{"role": "user", "content": text}]


def verify(gateway, directory, settings, session, account, project):
    definitions = {
        "tight": (MODEL, "self_hosted", 100, {"context_length": 320, "max_completion_tokens": 48}),
        "roomy": (MODEL, "openrouter", 1000, {"context_length": 4096, "max_completion_tokens": 512}),
        "small-only": (SMALL, "self_hosted", 100, {"context_length": 320, "max_completion_tokens": 48}),
        "unknown": (UNKNOWN, "self_hosted", 100, None),
    }
    catalog_path = directory / "context-catalog.json"
    bindings_path = directory / "context-bindings.json"
    with ExitStack() as services:
        offers, bindings, upstreams = {}, [], {}
        for label, (model, provider, rate, limits) in definitions.items():
            upstream = services.enter_context(serve(ThreadingHTTPServer((HOST, 0), SessionProvider)))
            upstream.label, upstream.upstream, upstream.requests, upstream.throttled = label, model, 0, False
            upstreams[label] = upstream
            offers[label] = {"id": label, "model": model, "provider": provider, "adapter": "openai_compatible_chat",
                             "local_binding": label, "upstream_model": model,
                             "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": rate,
                                         "usd_nanos_per_1000_output_tokens": rate}}
            if limits is not None:
                offers[label]["chat_limits"] = limits
            bindings.append({"name": label, "endpoint": f"http://{HOST}:{upstream.server_port}{CHAT}"})
        bindings_path.write_text(json.dumps({"version": 1, "bindings": bindings}))

        def write_catalog():
            catalog_path.write_text(json.dumps({"version": 1, "offers": list(offers.values()), "connection_access": {
                "openrouter/openai_compatible_chat/roomy": {"account": account, "projects": [project]},
            }}))

        def gateway_service(name, port, role):
            env = dict(settings, API_GATEWAY_PORT=str(port), APP_BASE_URL=f"http://localhost:{port}",
                       TOKENCRAFT_PROCESS_ROLE=role, TOKENCRAFT_CORE_CATALOG=str(catalog_path),
                       TOKENCRAFT_LOCAL_CHAT_BINDINGS=str(bindings_path))
            return service(name, [gateway], directory, env, lambda: ready(port))

        def quote(port, input_tokens, output_tokens, *, model=MODEL, pin=None, fallback=None, status=200, path="/v1/quotes/scoped"):
            body = {"model": model, "workload": {"kind": "text", "max_input_tokens": input_tokens,
                                                 "max_output_tokens": output_tokens}}
            if fallback:
                body["fallback_offer_ids"] = [fallback]
            if pin:
                path += f"?pinned_offer_id={pin}"
            return call(port, path, status, method="POST", body=body,
                        headers=None if path == "/v1/catalog/quotes" else auth)[0]

        def complete(port, key, text, output=16, *, model=MODEL, fields=None, path=CHAT, status=200):
            body = ({"messages": messages(text), "max_completion_tokens": output} if path == CHAT
                    else {"input": text, "max_output_tokens": output})
            body.update(fields or {})
            if model:
                body["model"] = model
            return call(port, path, status, method="POST", body=body, timeout=12,
                        headers={**auth, "Idempotency-Key": key})

        write_catalog()
        port = loopback_port()
        with gateway_service("context-compatible", port, "combined"):
            issued, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                             method="POST", headers=session,
                             body={"name": "Context fixture", "scopes": ["requests:submit", "requests:read"]})
            auth = {"Authorization": "Bearer " + issued["token"]}
            scoped, _ = call(port, f"/v1/catalog/models/{MODEL}/offers", 200, headers=auth)
            assert {offer["id"]: offer["chat_limits"] for offer in scoped["offers"]} == {
                label: definitions[label][-1] for label in ("tight", "roomy")}
            unknown, _ = call(port, f"/v1/catalog/models/{UNKNOWN}/offers", 200, headers=auth)
            assert "chat_limits" not in unknown["offers"][0]
            public = quote(port, 305, 16, path="/v1/catalog/quotes")
            redacted, = public["candidates"]
            assert redacted["chat_limits"] == definitions["tight"][-1] and redacted["reason"] == CONTEXT
            assert "offer_id" not in redacted and "provider" not in redacted

            exact = quote(port, 304, 16)
            assert exact["selected_offer_id"] == "tight"
            larger = quote(port, 305, 16)
            assert larger["selected_offer_id"] == "roomy"
            too_small = next(offer for offer in larger["candidates"] if offer["offer_id"] == "tight")
            assert too_small["reason"] == CONTEXT and too_small["estimated_usd_nanos"] is None
            strict = quote(port, 305, 16, pin="tight")
            assert strict["selected_offer_id"] is None and strict["candidates"][0]["reason"] == CONTEXT
            bad_spare = quote(port, 305, 16, pin="roomy", fallback="tight", status=400)
            assert bad_spare["error"]["code"] == CONTEXT
            completion = quote(port, 64, 49, pin="tight")
            assert completion["candidates"][0]["reason"] == COMPLETION

            small, _ = complete(port, "context-short", SHORT)
            assert small["choices"][0]["message"]["content"] == "tight"
            large, routed = complete(port, "context-large", LONG, fields={
                "provider": {"order": ["self_hosted"], "allow_fallbacks": True},
            })
            assert large["choices"][0]["message"]["content"] == "roomy"
            status, _ = call(port, routed["Location"], 200, headers=auth)
            assert not status["quote"]["input"].get("fallback_offer_ids")
            assert status["quote"]["input"]["workload"]["max_input_tokens"] > 320

            rejected, _ = complete(port, "context-pinned", LONG, fields={"provider": {"only": ["self_hosted"]}}, status=400)
            assert rejected["error"]["code"] == CONTEXT
            rejected, _ = complete(port, "context-responses", SHORT, 49, model=SMALL, path=RESPONSES, status=400)
            assert rejected["error"]["code"] == COMPLETION
            rejected, _ = call(port, "/v1/requests", 400, method="POST",
                               body={"quote_id": strict["id"], "input": strict["input"],
                                     "pinned_offer_id": "tight", "messages": messages(SHORT)},
                               headers={**auth, "Idempotency-Key": "context-native"})
            assert rejected["error"]["code"] == CONTEXT, rejected

            streamed, _ = complete(port, "context-model-chain", LONG, model=None, fields={
                "models": [SMALL, MODEL], "stream": True,
            }, path=RESPONSES)
            assert b"event: response.completed" in streamed and b'"text":"roomy"' in streamed
            assert upstreams["small-only"].requests == 0
            undeclared, _ = complete(port, "context-unknown", LONG, 900, model=UNKNOWN)
            assert undeclared["choices"][0]["message"]["content"] == "unknown"

        cold_port = loopback_port()
        with gateway_service("context-queue", cold_port, "api"):
            def queue(key, reviewed, port=cold_port, expected=202):
                return call(port, "/v1/requests", expected, method="POST",
                            body={"quote_id": reviewed["id"], "input": reviewed["input"],
                                  "pinned_offer_id": reviewed["pinned_offer_id"], "messages": messages(SHORT)},
                            headers={**auth, "Idempotency-Key": key})[0]

            reviewed = quote(cold_port, 900, 16, pin="roomy")
            queued = queue("context-queued-shrink", reviewed)
            completion_queued = queue("context-queued-completion", quote(cold_port, 64, 16, model=SMALL, pin="small-only"))
            fallback_queued = queue("context-queued-fallback", quote(cold_port, 64, 16, pin="tight", fallback="roomy"))

        offers["roomy"]["chat_limits"] = {"context_length": 79, "max_completion_tokens": 48}
        offers["small-only"]["chat_limits"] = {"context_length": 320, "max_completion_tokens": 8}
        write_catalog()
        upstreams["tight"].throttled = True
        roomy_before = upstreams["roomy"].requests
        tight_before = upstreams["tight"].requests
        updated_port = loopback_port()
        with gateway_service("context-reconfigured", updated_port, "combined"):
            for receipt, code in [(queued, CONTEXT), (completion_queued, COMPLETION)]:
                failed = wait_for_status(updated_port, receipt, auth, "failed", 12)
                assert failed["upstream"]["error_code"] == f"provider_{code}", failed
            wait_for_status(updated_port, fallback_queued, auth, "failed", 12)
            assert upstreams["tight"].requests == tight_before + 1
            assert upstreams["roomy"].requests == roomy_before and upstreams["small-only"].requests == 0
            replay = queue("context-queued-shrink", reviewed, updated_port, 200)
            assert replay["id"] == queued["id"]

    print("PASS context and completion limits constrain quotes, routing, retries, and queued provider sends")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-chat-context-limits-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
