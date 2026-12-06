"""Exercise model retirement discovery, receipt replay, and the pre-send cutoff."""

import argparse
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from time import sleep

from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_stream_failover import CHAT, MODEL, RESPONSES, Inference, configure_chat
from smoke_workflow_contract import assert_private_response, call, ready, rehearse, service


ALIAS = "fixture-latest"
REPLACEMENT = "fixture-private-upgrade"
BACKUP = "fixture-public-backup"


def verify(gateway, directory, settings, session, account, project):
    port = int(settings["API_GATEWAY_PORT"])
    query = f"?account_id={account}"
    control = f"/v1/operations/dispatch{query}"

    def key(project_id, scopes=None, **fields):
        grant, _ = call(port, f"/v1/projects/{project_id}/service-principals{query}", 201, method="POST",
                        headers=session, body={"name": "Model migration", "scopes": scopes or ["requests:submit", "requests:read"],
                                               **fields})
        return {"Authorization": "Bearer " + grant["token"]}

    with service("retirement-setup", [gateway], directory, settings, lambda: ready(port)):
        sibling, _ = call(port, f"/v1/projects{query}", 201, method="POST", headers=session,
                          body={"name": "Private replacement"})
        auth = key(project)
        sibling_auth = key(sibling["id"])
        client_auth = key(project, client_ref="retirement-fixture-client")
        submit_only = key(project, ["requests:submit"])

    with serve(Inference()) as provider:
        provider.buffered_release.set()
        env = dict(settings, **configure_chat(directory, provider.server_port), TOKENCRAFT_PROCESS_ROLE="combined")
        path = Path(env["TOKENCRAFT_CORE_CATALOG"])
        catalog = json.loads(path.read_text())
        base, = catalog["offers"]
        catalog["offers"] += [
            {**base, "id": BACKUP, "model": BACKUP},
            {**base, "id": REPLACEMENT, "model": REPLACEMENT, "local_binding": "fixture-retirement-replacement"},
        ]
        catalog["model_aliases"] = {ALIAS: MODEL}
        catalog["connection_access"] = {"self_hosted/openai_compatible_chat/fixture-retirement-replacement": {
            "account": account, "projects": [sibling["id"]],
        }}
        binding_path = Path(env["TOKENCRAFT_LOCAL_CHAT_BINDINGS"])
        bindings = json.loads(binding_path.read_text())
        bindings["bindings"].append({**bindings["bindings"][0], "name": "fixture-retirement-replacement"})
        binding_path.write_text(json.dumps(bindings))
        now = datetime.now(timezone.utc).replace(microsecond=0)
        upcoming = (now + timedelta(minutes=2)).isoformat()
        catalog["model_retirements"] = [{"model": MODEL, "retire_at": upcoming, "replacement_model": REPLACEMENT}]
        path.write_text(json.dumps(catalog))

        def quote(model):
            result, _ = call(port, "/v1/quotes/scoped", 200, method="POST", headers=auth, body={
                "model": model, "workload": {"kind": "text", "max_input_tokens": 128, "max_output_tokens": 32},
            })
            return result

        def begin(idempotency_key, expected=202, caller=None):
            return call(port, RESPONSES, expected, method="POST", body={
                "model": ALIAS, "input": "Synthetic model retirement fixture", "max_output_tokens": 32, "background": True,
            }, headers={**(caller or auth), "Idempotency-Key": idempotency_key})[0]

        def schedule(headers=None, scoped=False):
            route = "/v1/catalog/retirements" + ("/scoped" if scoped else "")
            body, response = call(port, route, 200, headers=headers)
            assert_private_response(response)
            notice, = body["retirements"]
            assert notice["model"] == MODEL and notice["aliases"] == [ALIAS]
            return notice

        def pause(revision, value):
            call(port, control, 200, method="PUT", headers=session, body={
                "expected_revision": revision, "pause_all": value, "paused_providers": [],
            })

        def impact(headers, expected=200, model=MODEL, period="7d"):
            response, wire = call(port, f"/v1/catalog/retirements/scoped/{model}/impact?range={period}", expected, headers=headers)
            assert_private_response(wire)
            return response

        with service("retirement-upcoming", [gateway], directory, env, lambda: ready(port)):
            call(port, "/v1/catalog/retirements/scoped", 401)
            public = schedule()
            assert not public["retired"] and "replacement_model" not in public
            assert "replacement_model" not in schedule(auth, scoped=True)
            assert schedule(sibling_auth, scoped=True)["replacement_model"] == REPLACEMENT
            impact({}, 401)
            impact(submit_only, 403)
            impact(auth, 404, model=ALIAS)
            impact(auth, 400, period="90d")
            empty = impact(sibling_auth, period="30d")
            assert empty["retirement"]["replacement_model"] == REPLACEMENT and empty["requests"] == 0
            assert empty["last_admitted_at"] is None and empty["last_send_authorized_at"] is None
            assert empty["project_id"] == sibling["id"] and empty["account_id"] == account
            first_quote = quote(ALIAS)
            assert first_quote["selected_offer_id"] == MODEL
            cutoff = datetime.fromisoformat(upcoming)
            assert datetime.fromisoformat(first_quote["expires_at"]) == cutoff
            candidate, = first_quote["candidates"]
            assert datetime.fromisoformat(candidate["model_retire_at"]) == cutoff
            compatible, _ = call(port, "/v1/models", 200, headers=auth)
            pinned = {row["id"]: row.get("expiration_date") for row in compatible["data"]}
            assert datetime.fromisoformat(pinned[MODEL]) == datetime.fromisoformat(pinned[ALIAS]) == cutoff

            earlier = begin("retirement-earlier")
            wait_for_status(port, earlier, auth, "succeeded", 12)
            succeeded, _ = call(port, f"/v1/generations/{earlier['request_id']}", 200, headers=auth)
            assert provider.submissions == 1
            pause(0, True)
            pending = begin("retirement-queued")
            wait_for_status(port, pending, auth, "queued", 6)
            bound = begin("retirement-client-queued", caller=client_auth)
            wait_for_status(port, bound, client_auth, "queued", 6)
            report = impact(auth)
            assert report["requests"] == 3 and report["send_authorized_requests"] == 1 and not report["truncated"]
            assert report["retirement"] == schedule(auth, scoped=True)
            assert report["project_id"] == project and report["client_ref"] is None
            assert datetime.fromisoformat(report["last_admitted_at"]) > datetime.fromisoformat(succeeded["timing"]["admitted_at"])
            assert report["last_send_authorized_at"] == succeeded["timing"]["sent_at"]
            assert datetime.fromisoformat(report["as_of"]) >= datetime.fromisoformat(report["last_admitted_at"])
            assert (datetime.fromisoformat(report["to"]) - datetime.fromisoformat(report["from"])).days == 7
            limited = impact(client_auth)
            assert limited["requests"] == 1 and limited["client_ref"] == "retirement-fixture-client"
            assert limited["send_authorized_requests"] == 0 and limited["last_send_authorized_at"] is None
            explicit = impact({**auth, "X-TokenCraft-Client-Ref": "retirement-fixture-client"})
            assert explicit["requests"] == 1 and explicit["last_admitted_at"] == limited["last_admitted_at"]
            impact({**client_auth, "X-TokenCraft-Client-Ref": "different-client"}, 404)

        # Load the same reviewed bindings with an already elapsed deadline.
        catalog["model_retirements"][0]["retire_at"] = (now - timedelta(minutes=1)).isoformat()
        path.write_text(json.dumps(catalog))
        with service("retirement-elapsed", [gateway], directory, env, lambda: ready(port)):
            assert schedule()["retired"]
            assert schedule(sibling_auth, scoped=True)["replacement_model"] == REPLACEMENT
            assert impact(auth)["retirement"]["retired"] and impact(auth)["requests"] == 3
            for route, headers, rows in (("/v1/catalog/models", {}, "models"), ("/v1/models", auth, "data")):
                available, _ = call(port, route, 200, headers=headers)
                assert {row["id"] for row in available[rows]} == {BACKUP}
            call(port, f"/v1/catalog/models/{ALIAS}/offers", 404, headers=auth)
            retired_quote = quote(ALIAS)
            assert retired_quote["selected_offer_id"] is None
            assert [row["reason"] for row in retired_quote["candidates"]] == ["model_retired"]
            assert "scheduled retirement" in json.dumps(begin("retirement-new", 400))
            assert begin("retirement-earlier", 200)["id"] == earlier["id"]
            assert begin("retirement-queued", 200)["id"] == pending["id"]
            pause(1, False)
            failed = wait_for_status(port, pending, auth, "failed", 10)
            assert failed["upstream"]["error_code"] == "provider_model_retired"
            assert wait_for_status(port, bound, client_auth, "failed", 10)["upstream"]["error_code"] == "provider_model_retired"
            assert provider.submissions == 1

            alternate, _ = call(port, CHAT, 200, method="POST", headers={**auth, "Idempotency-Key": "retirement-fallback"},
                                body={"models": [ALIAS, BACKUP], "max_tokens": 32,
                                      "messages": [{"role": "user", "content": "Explicit backup model"}]})
            assert alternate["model"] == BACKUP and provider.submissions == 2

        # Warm a cache entry and cross its deadline without changing the catalog revision.
        cutoff = datetime.now(timezone.utc) + timedelta(seconds=8)
        catalog["model_retirements"].append({"model": BACKUP, "retire_at": cutoff.isoformat()})
        path.write_text(json.dumps(catalog))
        cached_headers = {**auth, "X-TokenCraft-Cache": "true"}
        cached_body = {"model": BACKUP, "max_tokens": 32,
                       "messages": [{"role": "user", "content": "Check model retirement on the cache boundary"}]}
        with service("retirement-cache-cutoff", [gateway], directory, env, lambda: ready(port)):
            _, warm = call(port, CHAT, 200, method="POST", headers=cached_headers, body=cached_body)
            _, reused = call(port, CHAT, 200, method="POST", headers=cached_headers, body=cached_body)
            assert warm["TokenCraft-Cache-Status"] == "MISS" and reused["TokenCraft-Cache-Status"] == "HIT"
            assert provider.submissions == 3
            sleep(max(0, (cutoff - datetime.now(timezone.utc)).total_seconds()) + 0.05)
            error, _ = call(port, CHAT, 400, method="POST", headers=cached_headers, body=cached_body)
            assert "scheduled retirement" in error["error"]["message"] and provider.submissions == 3

    print("PASS scoped retirement impact, quote and cache cutoff, exact replay, worker recheck, and ordered alternate")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-retirements-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
