"""Exercise provider prompt-cache grouping, isolation, fallback, and the worker fence."""

import argparse
from contextlib import ExitStack
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import re
from secrets import token_hex
from tempfile import TemporaryDirectory
from time import sleep

from smoke_cell_faults import eventually, serve
from smoke_connector_recovery import wait_for_status
from smoke_provider_throttle import database_fixture
from smoke_stream_failover import CHAT, MODEL, RESPONSES
from smoke_workflow_contract import ComputeFixture, HOST, call, command, ready, rehearse, service


GROUP = "fixture-reusable-prefix"
FALLBACK = "fixture-prompt-cache-alternate"
KEY = re.compile(r"[0-9a-f]{64}")
SAMPLING = ("frequency_penalty", "presence_penalty", "seed")


class Upstream(ComputeFixture):
    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and "prompt_cache_retention" not in data and "prompt_cache_options" not in data
        assert "provider" not in data and "quantizations" not in data and "max_price" not in data
        self.server.calls.append(data.get("prompt_cache_key"))
        sampling = {field: data[field] for field in SAMPLING if field in data}
        if sampling:
            self.server.sampling.append(sampling)
        if self.server.label == "primary" and data["messages"][-1]["content"] == "Synthetic failover":
            return self.json_reply(429, {"error": "synthetic provider capacity"})
        if not data["stream"]:
            return self.json_reply(200, {
                "id": "fixture-provider-prompt-key", "model": data["model"],
                "choices": [{"index": 0, "finish_reason": "stop", "message": {"content": self.server.label}}],
                "usage": {"prompt_tokens": 14, "completion_tokens": 5},
            })
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        for delta, reason in (({"content": self.server.label}, None), ({}, "stop")):
            frame = {"id": "fixture-provider-prompt-stream", "model": data["model"],
                     "choices": [{"index": 0, "delta": delta, "finish_reason": reason}]}
            self.wfile.write(b"data: " + json.dumps(frame).encode() + b"\n\n")
        self.wfile.write(b"data: [DONE]\n\n")


def verify(gateway, directory, settings, session, account, project):
    port = int(settings["API_GATEWAY_PORT"])
    _, _, query = database_fixture(directory, settings)
    project_keys = lambda target: f"/v1/projects/{target}/service-principals"
    account_query = f"?account_id={account}"
    with ExitStack() as providers:
        suppliers, offers, bindings = {}, [], []
        catalog = directory / "prompt-key-catalog.json"
        binding_file = directory / "prompt-key-bindings.json"
        for index, (label, provider, model, supports) in enumerate([
            ("plain", "openrouter", MODEL, False),
            ("primary", "self_hosted", MODEL, True),
            ("alternate", "fixture_alternate", FALLBACK, True),
        ], start=1):
            server = providers.enter_context(serve(ThreadingHTTPServer((HOST, 0), Upstream)))
            server.label, server.calls, server.sampling = label, [], []
            suppliers[label] = server
            offer_id = f"prompt-key-{label}"
            bindings.append({"name": offer_id, "endpoint": f"http://{HOST}:{server.server_port}{CHAT}"})
            offers.append({
                "id": offer_id, "provider": provider, "model": model,
                "upstream_model": model, "adapter": "openai_compatible_chat", "local_binding": offer_id,
                "capabilities": [{"kind": "chat", "features": ["text_output"] + (["prompt_cache_key"] if supports else []),
                                  "output": {"formats": ["json"]}}],
                "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": index * 1000,
                            "usd_nanos_per_1000_output_tokens": index * 1000},
            })
        offers[1]["quantization"] = "mxfp8"
        offers[2]["quantization"] = "fp8"
        offers[1]["capabilities"][0]["features"].extend(SAMPLING)
        offers[2]["capabilities"][0]["features"].append("seed")
        offers[0]["pricing"]["usd_nanos_per_1000_input_tokens"] = 1750
        offers[2]["pricing"]["usd_nanos_per_1000_output_tokens"] = 0
        rate_feed = directory / "prompt-key-rate-feed.json"

        def write_rates(*, changed=False):
            now = datetime.now(timezone.utc)
            base = json.loads(command(gateway, "catalog", "check-rate-feed", "--catalog", catalog,
                                      cwd=directory, env=base_env))["base_revision"]
            rates = {}
            for offer in offers:
                schedule = offer["pricing"].copy()
                expired = changed and offer["id"] == "prompt-key-alternate"
                if changed and offer["id"] == "prompt-key-plain":
                    schedule["usd_nanos_per_1000_input_tokens"] = 2001
                    # The fallback total can still fit its original reservation after this change.
                    schedule["usd_nanos_per_1000_output_tokens"] = 500
                if changed and offer["id"] == "prompt-key-primary":
                    schedule["usd_nanos_per_1000_output_tokens"] = 2001
                rates[offer["id"]] = {
                    "source_url": "https://price-fixture.example/text",
                    "observed_at": (now - timedelta(minutes=2 if expired else 1)).isoformat(),
                    "valid_until": (now + timedelta(minutes=-1 if expired else 20)).isoformat(),
                    "schedule": schedule,
                }
            rate_feed.write_text(json.dumps({"base_revision": base, "rates": rates}))

        catalog_data = {"version": 1, "rate_feed_offers": sorted(offer["id"] for offer in offers), "offers": offers}
        catalog.write_text(json.dumps(catalog_data))
        binding_file.write_text(json.dumps({"version": 1, "bindings": bindings}))
        archive = directory / "prompt-key-archive"
        archive.mkdir(mode=0o700)
        base_env = dict(settings, TOKENCRAFT_CORE_CATALOG=str(catalog), TOKENCRAFT_LOCAL_CHAT_BINDINGS=str(binding_file),
                        TOKENCRAFT_CHAT_ARCHIVE_DIR=str(archive))
        write_rates()
        env = dict(base_env, TOKENCRAFT_DEMO_RATE_FEED=str(rate_feed))
        command(gateway, "catalog", "check-bindings", "--catalog", str(catalog), cwd=directory, env=env)
        conflicting = directory / "conflicting-precision.json"
        duplicate_target = dict(offers[1], id="conflicting-precision", quantization="bf16")
        conflicting.write_text(json.dumps({"version": 1, "offers": offers + [duplicate_target]}))
        try:
            command(gateway, "catalog", "check-bindings", "--catalog", str(conflicting), cwd=directory, env=env)
        except RuntimeError as error:
            assert "must declare the same quantization" in str(error)
        else:
            raise AssertionError("Catalog accepted conflicting declarations for one binding and model")

        def issue(target, name):
            return call(port, project_keys(target) + account_query, 201, method="POST", headers=session, body={
                "name": name, "scopes": ["requests:read", "requests:submit"],
            })[0]

        def auth(token, client="client-a", app="app-a"):
            return {"Authorization": f"Bearer {token}", "X-TokenCraft-Client-Ref": client, "X-TokenCraft-App-Ref": app}

        def chat(prompt="Synthetic shared prefix", group=GROUP, **options):
            body = {"model": MODEL, "messages": [{"role": "user", "content": prompt}], "max_completion_tokens": 32, **options}
            if group is not None:
                body["prompt_cache_key"] = group
            return body

        def send(body, credential, *, path=CHAT, status=200, idem=None, extra=None, explicit=True):
            headers = {**credential, **(extra or {})}
            if explicit:
                headers["Idempotency-Key"] = idem or token_hex(16)
            for _ in range(4):
                result, response = call(port, path, (status, 429), method="POST", body=body, headers=headers, timeout=12)
                failure = result.get("error") if isinstance(result, dict) else None
                if not failure or failure["code"] != "submission_rate_limit":
                    return result, response
                pause = int(response["Retry-After"])
                assert 1 <= pause <= 5
                sleep(pause)
            raise AssertionError("Fixture exceeded the bounded backpressure retry")

        with service("prompt-key-live", [gateway], directory, dict(env, TOKENCRAFT_PROCESS_ROLE="combined"),
                     lambda: ready(port)):
            issued = issue(project, "Synthetic prompt partition")
            key = issued["token"]
            credential = auth(key)
            plain, _ = send(chat(group=None), credential)
            assert plain["choices"][0]["message"]["content"] == "plain" and suppliers["plain"].calls == [None]

            first, first_headers = send(chat(), credential, idem="prompt-key-durable")
            partition = suppliers["primary"].calls[-1]
            assert first["choices"][0]["message"]["content"] == "primary" and KEY.fullmatch(partition)
            assert partition != GROUP
            receipt = first_headers["Location"]
            view, _ = call(port, receipt, 200, headers=credential)
            assert view["quote"]["selected_offer_id"] == "prompt-key-primary"
            assert "prompt_cache_key" in view["quote"]["input"]["operation"]["features"]
            assert view["quote"]["candidates"][1]["reason"] == "operation_unsupported"
            for path in (receipt, receipt + "/trace", receipt + "/trace/otlp", receipt + "/content",
                         receipt + "/result", f"/v1/generations/{view['id']}"):
                evidence, _ = call(port, path, 200, headers=credential)
                evidence = json.dumps(evidence)
                assert GROUP not in evidence and partition not in evidence and "prompt_cache_namespace" not in evidence

            send(chat("Next message"), credential)
            assert suppliers["primary"].calls[-1] == partition
            response, _ = send({"model": MODEL, "input": "Responses group", "prompt_cache_key": GROUP},
                               credential, path=RESPONSES)
            assert response["output"][0]["content"][0]["text"] == "primary"
            assert suppliers["primary"].calls[-1] == partition
            streamed, _ = send(chat("Stream group", stream=True), credential)
            assert b"data: [DONE]" in streamed and suppliers["primary"].calls[-1] == partition
            _, whole_cache = send(chat(), credential, extra={"X-TokenCraft-Cache": "true"}, explicit=False)
            assert whole_cache["TokenCraft-Cache-Status"] == "BYPASS" and suppliers["primary"].calls[-1] == partition
            for alternate_body, alternate_credential in (
                (chat(group="fixture-other-group"), credential), (chat(), auth(key, client="client-b")),
                (chat(), auth(key, app="app-b")),
            ):
                send(alternate_body, alternate_credential)
                assert KEY.fullmatch(suppliers["primary"].calls[-1]) and suppliers["primary"].calls[-1] != partition
            other, _ = call(port, f"/v1/projects{account_query}", 201, method="POST", headers=session,
                            body={"name": "Separate cache grouping fixture"})
            send(chat(), auth(issue(other["id"], "Independent prompt partition")["token"]))
            assert suppliers["primary"].calls[-1] != partition

            rotated, _ = call(port, project_keys(project) + f"/{issued['principal_id']}/keys" + account_query,
                              201, method="POST", body={}, headers=session)
            rotated_credential = auth(rotated["token"])
            before = len(suppliers["primary"].calls)
            replayed, replay_headers = send(chat(), rotated_credential, idem="prompt-key-durable")
            assert replayed == first and replay_headers["Location"] == receipt and len(suppliers["primary"].calls) == before
            send(chat(group="changed-replay"), rotated_credential, status=409, idem="prompt-key-durable")
            send(chat(), rotated_credential)
            rotated_partition = suppliers["primary"].calls[-1]
            assert rotated_partition != partition

            models, _ = call(port, "/v1/models?supported_parameters=prompt_cache_key", 200, headers=rotated_credential)
            listed = {model["id"]: model for model in models["data"]}
            assert "prompt_cache_key" in listed[MODEL]["supported_parameters"]
            assert "prompt_cache_key" in listed[FALLBACK]["supported_parameters"]
            refused, _ = send(chat(provider={"only": ["openrouter"]}), rotated_credential, status=400)
            assert refused["error"]["code"] == "invalid_request" and suppliers["plain"].calls == [None]
            bad, _ = send(chat(group="invalid group"), rotated_credential, status=400)
            assert bad["error"]["param"] == "prompt_cache_key" and "invalid group" not in json.dumps(bad)

            fallback = chat("Synthetic failover")
            del fallback["model"]
            fallback["models"] = [MODEL, FALLBACK]
            fallback["provider"] = {"quantizations": ["fp8"]}
            served, switched = send(fallback, rotated_credential)
            fallback_key = suppliers["alternate"].calls[-1]
            assert KEY.fullmatch(fallback_key) and fallback_key != rotated_partition
            assert suppliers["primary"].calls[-1] == rotated_partition
            assert served["model"] == FALLBACK and served["choices"][0]["message"]["content"] == "alternate"
            active, _ = call(port, switched["Location"], 200, headers=rotated_credential)
            assert active["quote"]["selected_offer_id"] == "prompt-key-primary" and active["active_model"] == FALLBACK
            assert active["quote"]["provider_routing"]["quantizations"] == ["fp8"]
            precision, precision_headers = send(
                {"model": MODEL, "input": "Precision fixture", "provider": {"quantizations": ["fp8"]}},
                rotated_credential, path=RESPONSES,
            )
            assert precision["output"][0]["content"][0]["text"] == "primary"
            scoped, _ = call(port, precision_headers["Location"], 200, headers=rotated_credential)
            candidates = {offer["offer_id"]: offer for offer in scoped["quote"]["candidates"]}
            assert candidates["prompt-key-primary"]["quantization"] == "mxfp8"
            assert candidates["prompt-key-plain"]["reason"] == "quantization_unsupported"
            offers_view, _ = call(port, f"/v1/catalog/models/{MODEL}/offers", 200, headers=rotated_credential)
            declared = {offer["id"]: offer.get("quantization") for offer in offers_view["offers"]}
            assert declared == {"prompt-key-primary": "mxfp8", "prompt-key-plain": None}
            models, _ = call(port, "/v1/models?quantizations=fp8&supported_parameters=prompt_cache_key",
                             200, headers=rotated_credential)
            matches = {model["id"]: [offer["quantization"] for offer in model["chat_offers"]]
                       for model in models["data"]}
            assert matches == {MODEL: ["mxfp8"], FALLBACK: ["fp8"]}
            exact, _ = call(port, "/v1/models?quantizations=mxfp8", 200, headers=rotated_credential)
            assert [model["id"] for model in exact["data"]] == [MODEL]
            before = {label: list(server.calls) for label, server in suppliers.items()}
            refused, _ = send(chat(group=None, provider={"quantizations": ["int4"]}), rotated_credential, status=400)
            assert "requested quantization" in refused["error"]["message"]
            invalid, _ = send(chat(group=None, provider={"quantizations": ["fp8", "fp8"]}), rotated_credential, status=400)
            assert invalid["error"]["param"] == "provider.quantizations"
            exact_only = dict(fallback, provider={"quantizations": ["mxfp8"]})
            _, rejected = send(exact_only, rotated_credential, status=502)
            assert rejected["Location"] and suppliers["alternate"].calls == before["alternate"]
            query("UPDATE gateway_content_history SET archive_at = clock_timestamp() - interval '1 second' "
                  "WHERE request_id = :'id'", id=view["id"])
            eventually(lambda: call(port, receipt + "/content", 200, headers=rotated_credential)[0]["phase"] == "archived",
                       "archived grouped request", timeout=15)
            archived, _ = call(port, receipt + "/content/retrieve", 200, method="POST", headers=rotated_credential)
            archive_payload = json.dumps(archived)
            assert archived["input"]["messages"] == chat()["messages"]
            assert GROUP not in archive_payload and partition not in archive_payload and "prompt_cache_namespace" not in archive_payload

            rate = {"only": ["self_hosted"], "max_price": {"prompt": "0.002", "completion": 0.002}}
            limits = chat(provider=rate)
            capped, capped_headers = send(limits, rotated_credential, idem="unit-price-durable")
            cap_receipt, _ = call(port, capped_headers["Location"], 200, headers=rotated_credential)
            assert cap_receipt["quote"]["provider_routing"]["max_price"] == {
                "prompt": "0.002", "completion": "0.002",
            }
            equivalent = chat(provider=dict(rate, max_price={"prompt": 0.002, "completion": "0.002000"}))
            assert send(equivalent, rotated_credential, idem="unit-price-durable")[0] == capped
            different = chat(provider=dict(rate, max_price={"completion": "0.003"}))
            send(different, rotated_credential, idem="unit-price-durable", status=409)
            independent, _ = send(limits, rotated_credential, status=400, extra={"X-TokenCraft-Max-Cost-Nanos": "0"})
            assert "estimated cost cap" in independent["error"]["message"]

            zero, _ = send({"model": FALLBACK, "input": "Zero completion rate fixture",
                            "provider": {"max_price": {"completion": 0}}}, rotated_credential, path=RESPONSES)
            assert zero["output"][0]["content"][0]["text"] == "alternate"
            out, out_headers = send({"model": MODEL, "input": "Exact completion rate fixture",
                                     "provider": {"max_price": {"completion": 0.001}}},
                                    rotated_credential, path=RESPONSES)
            assert out["output"][0]["content"][0]["text"] == "plain"
            response_receipt, _ = call(port, out_headers["Location"], 200, headers=rotated_credential)
            reasons = {entry["offer_id"]: entry["reason"] for entry in response_receipt["quote"]["candidates"]}
            assert reasons["prompt-key-primary"] == "provider_unit_price_exceeded"
            before = {label: list(server.calls) for label, server in suppliers.items()}
            below, _ = send(chat(provider={"max_price": {"prompt": "0.001999"}}), rotated_credential, status=400)
            assert "unit price ceilings" in below["error"]["message"]
            for invalid in ({"prompt": "0.0000001"}, {"image": 0}, {"completion": None}, {}, None):
                send(chat(provider={"max_price": invalid}), rotated_credential, status=400)
            assert before == {label: server.calls for label, server in suppliers.items()}

            sampling = {"frequency_penalty": 0, "presence_penalty": -0.875, "seed": 0}
            sample_body = chat(group=None, **sampling)
            sample, sample_headers = send(sample_body, rotated_credential, idem="sampling-durable")
            assert sample["choices"][0]["message"]["content"] == "primary"
            assert suppliers["primary"].sampling == [sampling] and not suppliers["plain"].sampling
            sample_receipt, _ = call(port, sample_headers["Location"], 200, headers=rotated_credential)
            assert sample_receipt["quote"]["chat_options"] == sampling
            assert set(SAMPLING) <= set(sample_receipt["quote"]["input"]["operation"]["features"])
            sampled, _ = call(port, "/v1/models?supported_parameters=frequency_penalty,presence_penalty,seed",
                              200, headers=rotated_credential)
            assert [row["id"] for row in sampled["data"]] == [MODEL]
            assert [offer["offer_id"] for offer in sampled["data"][0]["chat_offers"]] == ["prompt-key-primary"]
            canonical_sample = dict(sample_body, frequency_penalty=-0.0)
            assert send(canonical_sample, rotated_credential, idem="sampling-durable")[0] == sample
            send(dict(sample_body, seed=1), rotated_credential, status=409, idem="sampling-durable")
            for invalid in ({"frequency_penalty": 2.000001}, {"presence_penalty": "0"}, {"seed": 1.5},
                            {"seed": 2_147_483_648}, {"seed": None}, {"presence_penalty": 0.0000001}):
                send(chat(group=None, **invalid), rotated_credential, status=400)
            refused, _ = send(dict(sample_body, provider={"only": ["openrouter"]}), rotated_credential, status=400)
            assert "sampling controls" in refused["error"]["message"]
            assert suppliers["primary"].sampling == [sampling]
            cached_body = dict(sample_body, frequency_penalty=0.000001)
            _, bypass = send(cached_body, rotated_credential, extra={"X-TokenCraft-Cache": "true"}, explicit=False)
            assert bypass["TokenCraft-Cache-Status"] == "BYPASS"
            assert suppliers["primary"].sampling[-1] == dict(sampling, frequency_penalty=0.000001)
            sample_stream, _ = send(dict(sample_body, stream=True), rotated_credential)
            assert b"data: [DONE]" in sample_stream and suppliers["primary"].sampling[-1] == sampling

            seeded = chat("Synthetic failover", group=None, seed=-2_147_483_648)
            del seeded["model"]
            seeded["models"] = [MODEL, FALLBACK]
            seeded_failover, _ = send(seeded, rotated_credential)
            assert seeded_failover["model"] == FALLBACK
            assert suppliers["alternate"].sampling == [{"seed": -2_147_483_648}]
            send(dict(seeded, presence_penalty=0), rotated_credential, status=502)
            assert suppliers["alternate"].sampling == [{"seed": -2_147_483_648}]

        with service("prompt-key-admission-only", [gateway], directory, env, lambda: ready(port)):
            batch, _ = send({"requests": [
                {"custom_id": "before-withdrawal", "body": chat()},
                {"custom_id": "before-retag", "body": chat(group=None, provider={"quantizations": ["fp8"]})},
                {"custom_id": "before-rate-increase", "body": chat(group=None, provider={
                    "only": ["self_hosted"], "max_price": {"completion": "0.002"},
                })},
                {"custom_id": "before-rate-expiry", "body": dict(chat(group=None, provider={
                    "max_price": {"prompt": "0.003"},
                }), model=FALLBACK)},
                {"custom_id": "before-fallback-rate-increase", "body": chat("Synthetic failover", group=None, provider={
                    "order": ["self_hosted", "openrouter"], "max_price": {"prompt": "0.002"},
                })},
                {"custom_id": "before-seed-withdrawal", "body": chat(group=None, seed=0)},
            ]},
                            rotated_credential, path="/v1/chat/batches", status=202)
            queued, precision_queued, raised, expired, fallback_raised, sampling_queued = batch["items"]
            assert all(item["status"] == "queued" for item in batch["items"])
        calls_before = {label: list(server.calls) for label, server in suppliers.items()}
        offers[1]["capabilities"][0]["features"].remove("prompt_cache_key")
        offers[1]["capabilities"][0]["features"].remove("seed")
        offers[1]["quantization"] = "bf16"
        catalog.write_text(json.dumps(catalog_data))
        write_rates(changed=True)
        with service("prompt-key-fence", [gateway], directory, dict(env, TOKENCRAFT_PROCESS_ROLE="combined"),
                     lambda: ready(port)):
            rejected = wait_for_status(port, queued, rotated_credential, "failed", 12)
            assert rejected["upstream"]["error_code"] == "provider_prompt_cache_key_unavailable"
            rejected_precision = wait_for_status(port, precision_queued, rotated_credential, "failed", 12)
            assert rejected_precision["upstream"]["error_code"] == "provider_quantization_unavailable"
            for item in (raised, expired):
                blocked = wait_for_status(port, item, rotated_credential, "failed", 12)
                assert blocked["upstream"]["error_code"] == "provider_unit_price_unavailable"
            blocked_fallback = wait_for_status(port, fallback_raised, rotated_credential, "failed", 12)
            assert blocked_fallback["quote"]["input"]["fallback_offer_ids"] == ["prompt-key-plain"]
            blocked_sampling = wait_for_status(port, sampling_queued, rotated_credential, "failed", 12)
            assert blocked_sampling["upstream"]["error_code"] == "provider_sampling_unavailable"
            assert suppliers["primary"].calls == calls_before["primary"] + [None]
            assert suppliers["plain"].calls == calls_before["plain"]
            assert suppliers["alternate"].calls == calls_before["alternate"]
            replay, replay_headers = send(limits, rotated_credential, idem="unit-price-durable")
            assert replay == capped and replay_headers["Location"] == capped_headers["Location"]
            replayed_sample, replayed_headers = send(sample_body, rotated_credential, idem="sampling-durable")
            assert replayed_sample == sample and replayed_headers["Location"] == sample_headers["Location"]
            assert suppliers["primary"].calls == calls_before["primary"] + [None]
    print("PASS provider grouping, precision, unit rates and sampling, durable replay, fallback and worker fences")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-provider-prompt-key-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
