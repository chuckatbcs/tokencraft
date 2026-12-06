"""Exercise pinned and current preset aliases through a synthetic chat provider."""

import argparse
import json
from concurrent.futures import ThreadPoolExecutor
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Barrier

from smoke_account_usage import project_fixture_database
from smoke_cell_faults import serve
from smoke_multimodal_chat import Fixture, USAGE
from smoke_stream_failover import MODEL, configure_chat
from smoke_workflow_contract import HOST, assert_private_response, call, loopback_port, provision, ready, rehearse, service


PRIMARY = "fixture-preset-primary"
BACKUP = "fixture-preset-backup"
LAST = "fixture-preset-last"


class PresetProvider(Fixture):
    def do_POST(self):
        assert self.path == "/v1/chat/completions"
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert body["model"] in (MODEL, PRIMARY, BACKUP, LAST)
        self.server.requests.append(body)
        if body["model"] == PRIMARY:
            self.send_error(429)
            return
        if body.get("stream"):
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.frame({"content": "Synthetic streamed preset."})
            self.frame({}, "stop")
            self.frame(None, usage=USAGE)
            self.wfile.write(b"data: [DONE]\n\n")
            return
        self.buffered("Synthetic preset completion.")


def configure_presets(directory, port):
    settings = configure_chat(directory, port)
    catalog_path = Path(settings["TOKENCRAFT_CORE_CATALOG"])
    catalog = json.loads(catalog_path.read_text())
    offer = catalog["offers"][0]
    for model in (PRIMARY, BACKUP, LAST):
        catalog["offers"].append(dict(offer, id=model, model=model, upstream_model=model, quantization="fp8",
                                      pricing=dict(offer["pricing"], usd_nanos_per_1000_input_tokens=2000,
                                                   usd_nanos_per_1000_output_tokens=2000)))
    catalog_path.write_text(json.dumps(catalog))
    return settings


def verify_routed(port, provider, account, api, session, auth, sql):
    slug = "routed-preset"
    path = f"{api}/{slug}?account_id={account}"
    alias = f"@preset/{slug}"
    route = {"only": ["self_hosted"], "ignore": ["fixture-excluded"], "sort": "price",
             "quantizations": ["fp8"], "max_price": {"prompt": "0.002", "completion": "0.002"}}
    config = {"model": PRIMARY, "fallback_models": [BACKUP, LAST], "provider": route,
              "system_message": "Synthetic restore instruction.", "temperature": 0.0}
    for invalid, status in [
        (dict(config, fallback_models=[PRIMARY]), 400),
        (dict(config, fallback_models=[BACKUP, "auto-code"]), 400),
        (dict(config, provider={"only": ["self_hosted"], "ignore": ["self_hosted"]}), 400),
        (dict(config, provider={"order": ["self_hosted"], "sort": "price"}), 400),
        (dict(config, provider={"sort": "tool_quality"}), 422),
    ]:
        call(port, f"{api}?account_id={account}", status, method="POST", headers=session, body={"slug": slug, "config": invalid})
    first, _ = call(port, f"{api}?account_id={account}", 201, method="POST", headers=session, body={"slug": slug, "config": config})
    assert first["config"] == config and first["revision"] == 1
    # The model column used by an older binary must reject this revision during the overlap.
    assert sql("SELECT model = '' FROM gateway_chat_preset_versions WHERE account_id = :'account' AND slug = :'slug' AND revision = 1",
               account=account, slug=slug) == "t"

    body = {"model": f"{alias}@1", "messages": [{"role": "user", "content": "Test ordered fallbacks."}], "max_tokens": 32}
    idem = auth | {"Idempotency-Key": "preset-routed-first"}
    before = len(provider.requests)
    call(port, "/v1/chat/completions", 400, headers=idem, method="POST", body=dict(body, provider={"only": ["other"]}))
    call(port, "/v1/chat/completions", 400, headers=idem | {"X-TokenCraft-Provider": "other"}, method="POST", body=body)
    call(port, "/v1/chat/completions", 400, headers=idem | {"X-TokenCraft-Max-Cost-Nanos": "0"}, method="POST", body=body)
    assert len(provider.requests) == before
    picked, headers = call(port, "/v1/chat/completions", 200,
                           headers=idem | {"X-TokenCraft-Max-Cost-Nanos": "10000"}, method="POST", body=body, timeout=15)
    assert picked["model"] == BACKUP and headers["TokenCraft-Chat-Preset"] == f"{alias}@1"
    assert [request["model"] for request in provider.requests[before:]] == [PRIMARY, BACKUP]
    receipt, _ = call(port, headers["Location"], 200, headers=auth)
    assert receipt["active_model"] == BACKUP and receipt["quote"]["model_order"] == [PRIMARY, BACKUP, LAST]
    assert receipt["quote"]["chat_preset"] == {"slug": slug, "revision": 1}
    assert receipt["quote"]["provider_routing"] == route | {"allow_fallbacks": True}
    trace, _ = call(port, headers["Location"] + "/trace", 200, headers=auth)
    assert [(item["catalog_model"], item["state"]) for item in trace["provider_path"]["attempts"]] == [(PRIMARY, "failed"), (BACKUP, "succeeded")]

    updated, _ = call(port, path, 200, method="PUT", headers=session, body={"expected_revision": 1, "config": {"model": MODEL}})
    assert updated["revision"] == 2 and updated["config"] == {"model": MODEL}
    original, _ = call(port, f"{api}/{slug}/versions/1", 200, headers=auth)
    assert original == first
    replay, replay_headers = call(port, "/v1/chat/completions", 200,
                                  headers=idem | {"X-TokenCraft-Max-Cost-Nanos": "10000"}, method="POST", body=body)
    assert replay["id"] == picked["id"] and replay["model"] == BACKUP
    assert replay_headers["TokenCraft-Chat-Preset"] == f"{alias}@1" and len(provider.requests) == before + 2
    current, current_headers = call(port, "/v1/responses", 200, headers=auth, method="POST",
                                    body={"model": alias, "input": "Test the new revision."}, timeout=12)
    assert current["model"] == MODEL and current_headers["TokenCraft-Chat-Preset"] == f"{alias}@2"

    restore = f"{api}/{slug}/versions/1/restore?account_id={account}"
    intent = {"expected_revision": 2}
    sent = len(provider.requests)
    call(port, restore, 401, method="POST", headers=auth, body=intent)
    other_session, _, _ = provision(port)
    call(port, restore, 404, method="POST", headers=other_session, body=intent)
    other, _ = call(port, f"/v1/projects?account_id={account}", 201, method="POST", headers=session,
                    body={"name": "Isolated restore fixture"})
    call(port, restore.replace(api, f"/v1/projects/{other['id']}/presets"), 404, method="POST", headers=session, body=intent)
    call(port, restore, 400, method="POST", headers=session, body={"expected_revision": 1})
    call(port, restore, 422, method="POST", headers=session, body={**intent, "config": {"model": MODEL}})
    callers_ready = Barrier(2, timeout=5)

    def concurrent_restore():
        callers_ready.wait()
        receipt, response_headers = call(port, restore, (201, 200), method="POST", headers=session, body=intent)
        assert_private_response(response_headers)
        return receipt

    with ThreadPoolExecutor(max_workers=2) as pool:
        operations = [pool.submit(concurrent_restore) for _ in range(2)]
        published, repeated = [operation.result() for operation in operations]
    assert published == repeated
    assert published["restored_from_revision"] == 1 and published["current_revision"] == published["preset"]["revision"] == 3
    assert published["preset"]["config"] == config
    assert len(provider.requests) == sent
    assert sql("""SELECT count(*) FROM account_audit_logs WHERE account_id = :'account' AND target_id = :'slug'
                    AND event = 'gateway_chat_preset_restored' AND actor_user_id IS NOT NULL
                    AND data @> '{"revision":3,"restored_from_revision":1,"expected_revision":2}'::jsonb""",
               account=account, slug=slug) == "1"
    assert sql("SELECT model = '' FROM gateway_chat_preset_versions WHERE account_id = :'account' AND slug = :'slug' AND revision = 3",
               account=account, slug=slug) == "t"
    latest, _ = call(port, path, 200, headers=auth)
    assert latest == published["preset"]
    assert call(port, f"{api}/{slug}/versions/1", 200, headers=auth)[0] == first
    assert call(port, f"{api}/{slug}/versions/2", 200, headers=auth)[0] == updated
    response, recorded = call(port, "/v1/chat/completions", 200, method="POST", headers=auth,
                              body=dict(body, model=alias), timeout=15)
    assert response["model"] == BACKUP and recorded["TokenCraft-Chat-Preset"] == f"{alias}@3"
    assert provider.requests[-1]["messages"][0]["content"] == config["system_message"]
    assert provider.requests[-1]["temperature"] == 0.0
    next_edit, _ = call(port, path, 200, method="PUT", headers=session,
                        body={"expected_revision": 3, "config": {"model": MODEL}})
    assert next_edit["revision"] == 4
    assert call(port, restore, 200, method="POST", headers=session, body=intent)[0] == {**published, "current_revision": 4}
    call(port, restore.replace("/versions/1/", "/versions/2/"), 409, method="POST", headers=session, body={"expected_revision": 3})
    assert call(port, path, 200, headers=auth)[0] == next_edit
    print("PASS audited preset restore, exact config and pinned versions, concurrent replay, later edits and live alias")


def verify(gateway, directory, settings, session, account, project):
    sql, _, _ = project_fixture_database(directory, settings)
    with serve(ThreadingHTTPServer((HOST, 0), PresetProvider)) as provider:
        provider.requests = []
        port = loopback_port()
        env = dict(settings, **configure_presets(directory, provider.server_port),
                   TOKENCRAFT_PROCESS_ROLE="combined", API_GATEWAY_PORT=str(port))
        with service("chat-preset-api", [gateway], directory, env, lambda: ready(port)):
            base = f"/v1/projects/{project}"
            keys = f"{base}/service-principals?account_id={account}"
            api = f"{base}/presets"
            scopes = ["requests:read", "requests:submit"]

            def key(name, **fields):
                value, _ = call(port, keys, 201, headers=session, method="POST",
                                body={"name": name, "scopes": scopes, **fields})
                return {"Authorization": "Bearer " + value["token"]}

            auth = key("Preset smoke")
            bound = key("Client smoke", client_ref="only-client")
            slug = "fixture-preset"
            config = {"model": MODEL, "system_message": "First synthetic instructions.", "temperature": 0.2, "top_p": 0.7}
            created, _ = call(port, f"{api}?account_id={account}", 201, method="POST", headers=session,
                              body={"slug": slug, "config": config})
            assert created["revision"] == 1 and created["config"] == config
            listed, _ = call(port, api, 200, headers=auth)
            assert listed["presets"] == [created]
            call(port, api, (403, 404), headers=bound)
            models, _ = call(port, f"/v1/catalog/models/scoped?q={MODEL}&output_modalities=text", 200, headers=auth)
            assert [model["id"] for model in models["models"]] == [MODEL]
            offers, _ = call(port, f"/v1/catalog/models/{MODEL}/offers", 200, headers=auth)
            assert offers["offers"][0]["provider"] == "self_hosted"

            chat = "/v1/chat/completions"
            pinned = f"@preset/{slug}@1"
            latest = f"@preset/{slug}"
            messages = [{"role": "user", "content": "Fixture message."}]
            idem = {**auth, "Idempotency-Key": "fixture-preset-exact-1"}
            provider_routing = {"only": ["self_hosted"], "allow_fallbacks": False}
            body = {"model": pinned, "messages": messages, "temperature": 0.4, "provider": provider_routing}
            _, first = call(port, chat, 200, headers=idem, method="POST", body=body, timeout=12)
            assert first["TokenCraft-Chat-Preset"] == pinned
            request, _ = call(port, first["Location"], 200, headers=auth)
            assert request["quote"]["chat_preset"] == {"slug": slug, "revision": 1}
            assert request["quote"]["provider_routing"] == provider_routing
            assert provider.requests[-1]["messages"] == [{"role": "system", "content": config["system_message"]}, *messages]
            assert (provider.requests[-1]["temperature"], provider.requests[-1]["top_p"]) == (0.4, 0.7)
            call(port, f"{api}?account_id={account}", 201, method="POST", headers=session,
                 body={"slug": "other-fixture-preset", "config": config})
            call(port, chat, 409, headers=idem, method="POST", body={**body, "model": "@preset/other-fixture-preset@1"})

            edited = {**config, "system_message": "Second synthetic instructions.", "temperature": 0.3}
            path = f"{api}/{slug}?account_id={account}"
            update = {"expected_revision": 1, "config": edited}
            updated, _ = call(port, path, 200, method="PUT", headers=session, body=update)
            assert updated["revision"] == 2
            call(port, path, 409, method="PUT", headers=session, body=update)
            version, _ = call(port, f"{api}/{slug}/versions/1", 200, headers=auth)
            assert version == created

            _, replay = call(port, chat, 200, method="POST", headers=idem, body=body, timeout=12)
            assert replay["TokenCraft-Request-Id"] == first["TokenCraft-Request-Id"] and len(provider.requests) == 1
            params = {"model": latest, "input": "Fixture Responses message."}
            response, receipt = call(port, "/v1/responses", 200, method="POST", headers=auth, body=params, timeout=12)
            assert receipt["TokenCraft-Chat-Preset"] == f"{latest}@2"
            assert response["temperature"] == 0.3 and response["top_p"] == 0.7
            assert provider.requests[-1]["messages"][0]["content"] == edited["system_message"]
            error, _ = call(port, chat, 400, method="POST", headers=idem, body={**body, "model": latest})
            assert error["error"]["code"] == "preset_revision_required"
            call(port, chat, 403, method="POST", headers=bound, body=body)
            call(port, chat, 403, method="POST", headers={**auth, "X-TokenCraft-Client-Ref": "another-client"}, body=body)
            assert len(provider.requests) == 2

            anthropic = {"x-api-key": auth["Authorization"].removeprefix("Bearer "), "anthropic-version": "2023-06-01"}
            message, receipt = call(port, "/v1/messages", 200, method="POST", headers=anthropic,
                                    body={"model": latest, "max_tokens": 64, "messages": messages}, timeout=12)
            assert receipt["TokenCraft-Chat-Preset"] == f"{latest}@2"
            assert message["content"][0]["text"] == "Synthetic preset completion."
            assert provider.requests[-1]["messages"][0]["content"] == edited["system_message"]

            frames, receipt = call(port, chat, 200, method="POST", headers=auth, body={**body, "stream": True}, timeout=12)
            assert receipt["TokenCraft-Chat-Preset"] == pinned
            assert b"Synthetic streamed preset." in frames and b"data: [DONE]" in frames
            assert len(provider.requests) == 4
            verify_routed(port, provider, account, api, session, auth, sql)
            print("PASS preset routing, exact fallback replay across edits, caps, streaming, compatible defaults and client isolation")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-chat-presets-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify)


if __name__ == "__main__":
    main()
