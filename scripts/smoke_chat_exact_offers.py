"""Verify exact compatible chat offer filters, ranking and durable failover."""

import argparse
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_chat_session_affinity import SessionProvider
from smoke_stream_failover import CHAT, RESPONSES
from smoke_workflow_contract import HOST, call, loopback_port, ready, rehearse, service


MODEL, ALIAS = "fixture-exact-chat", "fixture-stable-chat"
CHEAP, WARM, SPARE, PRIVATE = "fixture-east", "fixture-west", "fixture-central", "fixture-private"
PROVIDER = "self_hosted"


def verify(gateway, directory, settings, session, account, project):
    setup = int(settings["API_GATEWAY_PORT"])
    # rehearse closes its setup gateway first. Open the same managed scope to create an isolated sibling.
    with service("exact-offers-setup", [gateway], directory, settings, lambda: ready(setup)):
        sibling, _ = call(setup, f"/v1/projects?account_id={account}", 201, method="POST", headers=session,
                          body={"name": "Private offer sibling"})

    with ExitStack() as services:
        catalog, bindings, upstreams = [], [], {}
        for id_, rate, retention in [(CHEAP, 0, 0), (WARM, 100_000, 60), (SPARE, 200_000, 0), (PRIVATE, 0, 0)]:
            server = services.enter_context(serve(ThreadingHTTPServer((HOST, 0), SessionProvider)))
            server.label, server.upstream, server.requests, server.throttled = id_, MODEL, 0, False
            upstreams[id_] = server
            catalog.append({
                "id": id_, "model": MODEL, "provider": PROVIDER,
                "adapter": "openai_compatible_chat", "local_binding": id_, "upstream_model": MODEL,
                "data_handling": {"retention_seconds": retention},
                "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": rate,
                            "usd_nanos_per_1000_output_tokens": rate},
            })
            bindings.append({"name": id_, "endpoint": f"http://{HOST}:{server.server_port}{CHAT}"})
        catalog_path, binding_path = directory / "exact-catalog.json", directory / "exact-bindings.json"

        def publish():
            catalog_path.write_text(json.dumps({
                "version": 1, "model_aliases": {ALIAS: MODEL}, "offers": catalog,
                "connection_access": {
                    f"{PROVIDER}/openai_compatible_chat/{PRIVATE}": {"account": account, "projects": [sibling["id"]]},
                },
            }))
            binding_path.write_text(json.dumps({"version": 1, "bindings": bindings}))

        publish()
        port = loopback_port()
        env = dict(settings, API_GATEWAY_PORT=str(port), TOKENCRAFT_PROCESS_ROLE="combined",
                   TOKENCRAFT_CORE_CATALOG=str(catalog_path), TOKENCRAFT_LOCAL_CHAT_BINDINGS=str(binding_path))

        def start(name):
            return service(name, [gateway], directory, env, lambda: ready(port))

        def issue(project_id, title):
            issued, _ = call(port, f"/v1/projects/{project_id}/service-principals?account_id={account}", 201,
                             method="POST", headers=session, body={"name": title, "scopes": ["requests:submit", "requests:read"]})
            return {"Authorization": "Bearer " + issued["token"]}

        def complete(key, routing=None, *, path=CHAT, model=MODEL, status=200, cap=None, stream=False, credential=None):
            body = {"model": model}
            if path == CHAT:
                body.update(messages=[{"role": "user", "content": "Synthetic routing prompt."}], max_completion_tokens=16)
            else:
                body.update(input="Synthetic routing prompt.", max_output_tokens=16)
            if stream:
                body["stream"] = True
            if routing is not None:
                body["provider"] = routing
            headers = {**(credential if credential is not None else auth), "Idempotency-Key": key}
            if cap is not None:
                headers["X-TokenCraft-Max-Cost-Nanos"] = str(cap)
            return call(port, path, status, method="POST", headers=headers, body=body, timeout=12)

        def status(headers):
            return call(port, headers["Location"], 200, headers=auth)[0]

        def calls():
            return {id_: server.requests for id_, server in upstreams.items()}

        def output(body):
            return body["choices"][0]["message"]["content"]

        chain = {"only_offers": [WARM, SPARE], "order_offers": [WARM, SPARE]}
        filtered = {"only_offers": [WARM, CHEAP], "order_offers": [WARM, CHEAP]}
        with start("exact-offers"):
            auth = issue(project, "Exact offer fixture")
            other = issue(sibling["id"], "Private offer fixture")
            found, _ = call(port, f"/v1/catalog/models/{ALIAS}/offers", 200, headers=auth)
            assert {offer["id"] for offer in found["offers"]} == {CHEAP, WARM, SPARE}, found
            visible, _ = call(port, f"/v1/catalog/models/{ALIAS}/offers", 200, headers=other)
            assert PRIVATE in {offer["id"] for offer in visible["offers"]}

            default, default_headers = complete("exact-default")
            default_receipt = status(default_headers)
            assert output(default) == CHEAP
            assert not default_receipt["quote"]["input"].get("fallback_offer_ids")

            pinned, pinned_headers = complete("exact-pin", {"only_offers": [WARM], "only": [PROVIDER]}, model=ALIAS)
            assert output(pinned) == WARM and pinned["model"] == MODEL
            pinned_receipt = status(pinned_headers)
            assert pinned_receipt["quote"]["selected_offer_id"] == WARM
            assert not pinned_receipt["quote"]["input"].get("fallback_offer_ids")

            streamed, streamed_headers = complete("exact-order-responses", filtered, path=RESPONSES, stream=True)
            assert b"event: response.completed" in streamed and WARM.encode() in streamed
            quote = status(streamed_headers)["quote"]
            assert quote["selected_offer_id"] == WARM
            assert quote["input"]["fallback_offer_ids"] == [CHEAP]
            trace, _ = call(port, f"/v1/requests/{streamed_headers['TokenCraft-Request-Id']}/trace", 200, headers=auth)
            assert "Exact offer order" in json.dumps(trace)

            excluded, _ = complete("exact-exclusion", {"ignore_offers": [CHEAP]})
            assert output(excluded) == WARM
            before = calls()
            hidden, _ = complete("exact-sibling-denied", {"only_offers": [PRIVATE]}, status=404)
            unknown, _ = complete("exact-unknown", {"only_offers": ["unknown-analog"]}, status=404)
            assert hidden["error"] == unknown["error"], (hidden, unknown)
            cap_error, _ = complete("exact-cap", {"only_offers": [WARM]}, cap=0, status=400)
            assert "cost cap" in cap_error["error"]["message"]
            complete("exact-provider-and", {"only_offers": [WARM], "only": ["openrouter"]}, status=400)
            complete("exact-privacy-and", {"only_offers": [WARM], "zdr": True}, status=400)
            complete("exact-conflicting-order", {"order_offers": [WARM], "sort": "price"}, status=400)
            assert calls() == before

            upstreams[WARM].throttled = True
            fallback, fallback_headers = complete("exact-same-provider-fallback", chain)
            assert output(fallback) == SPARE, fallback
            route, _ = call(port, f"/v1/generations/{fallback_headers['TokenCraft-Request-Id']}", 200, headers=auth)
            assert route["route"]["initial_offer_id"] == WARM and route["route"]["offer_id"] == SPARE, route
            assert route["route"]["provider"] == PROVIDER and route["route"]["offer_switches"] == 1
            assert calls() == {**before, WARM: before[WARM] + 1, SPARE: before[SPARE] + 1}
            complete("exact-no-send-to-spare", {"order_offers": [WARM, SPARE], "allow_fallbacks": False}, status=502)
            assert calls()[SPARE] == before[SPARE] + 1

        # Replay after the selected catalog entry was removed, using the identical durable caller intent.
        catalog[:] = [offer for offer in catalog if offer["id"] != WARM]
        bindings[:] = [binding for binding in bindings if binding["name"] != WARM]
        publish()
        with start("exact-offers-retargeted"):
            before = calls()
            replay, replay_headers = complete("exact-same-provider-fallback", {**chain, "only_offers": [SPARE, WARM]})
            assert replay == fallback and replay_headers["TokenCraft-Request-Id"] == fallback_headers["TokenCraft-Request-Id"]
            complete("exact-same-provider-fallback", {**chain, "order_offers": [SPARE, WARM]}, status=409)
            complete("exact-pin-retired", {"only_offers": [WARM]}, status=404)
            assert calls() == before

    print("PASS exact offers constrain, order and safely retry separate endpoints of one provider")
    print("PASS exact offer routing preserves privacy, estimate caps, defaults and receipt replay after removal")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-chat-exact-offers-") as folder:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(folder), verification=verify)
