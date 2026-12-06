"""Verify exact project/offer dispatch holds, a raced worker claim, and automatic resume."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from time import sleep

from smoke_cell_faults import eventually, serve
from smoke_connector_recovery import wait_for_status
from smoke_provider_credentials import hold_dispatch_boundary
from smoke_stream_failover import CHAT, MODEL, RESPONSES, Inference, configure_chat
from smoke_workflow_contract import HOST, assert_private_response, call, ready, rehearse, service


ALTERNATE = "fixture-hold-alternate"


def verify(gateway, directory, settings, session, account, project):
    port = int(settings["API_GATEWAY_PORT"])
    scope = f"?account_id={account}"
    controls = f"/v1/operations/dispatch{scope}"
    holds = f"/v1/operations/offer-holds{scope}"

    def key(project_id):
        grant, _ = call(port, f"/v1/projects/{project_id}/service-principals{scope}", 201, method="POST", headers=session,
                        body={"name": "Offer hold fixture", "scopes": ["requests:submit", "requests:read"]})
        return {"Authorization": "Bearer " + grant["token"]}

    def update(revision, rows, expected=200):
        return call(port, holds, expected, method="PUT", headers=session, timeout=12,
                    body={"expected_revision": revision, "holds": rows})[0]

    def quote(headers, provider=None):
        body = {"model": MODEL, "workload": {"kind": "text", "max_input_tokens": 128, "max_output_tokens": 20}}
        if provider:
            body["provider"] = provider
        return call(port, "/v1/quotes/scoped", 200, method="POST", headers=headers, body=body)[0]

    def start(idempotency):
        return call(port, RESPONSES, 202, method="POST", headers={**auth, "Idempotency-Key": idempotency}, body={
            "model": MODEL, "input": "Synthetic offer hold fixture", "max_output_tokens": 20, "background": True,
        })[0]

    def chat(headers, idempotency):
        return call(port, CHAT, 200, method="POST", headers={**headers, "Idempotency-Key": idempotency}, body={
            "model": MODEL, "max_tokens": 20, "messages": [{"role": "user", "content": "Synthetic unaffected scoped route"}],
        })[0]

    with service("hold-setup", [gateway], directory, settings, lambda: ready(port)):
        sibling, _ = call(port, f"/v1/projects{scope}", 201, method="POST", headers=session,
                          body={"name": "Other offer hold scope"})
        auth, other = key(project), key(sibling["id"])

    with serve(Inference()) as primary, serve(Inference()) as alternate:
        primary.buffered_release.set()
        alternate.buffered_release.set()
        env = dict(settings, **configure_chat(directory, primary.server_port), TOKENCRAFT_PROCESS_ROLE="combined")
        catalog_path = Path(env["TOKENCRAFT_CORE_CATALOG"])
        file = json.loads(catalog_path.read_text())
        entry, = file["offers"]
        file["offers"].append({**entry, "id": ALTERNATE, "provider": "openrouter", "local_binding": ALTERNATE,
                               "pricing": {**entry["pricing"], "usd_nanos_per_1000_input_tokens": 500}})
        catalog_path.write_text(json.dumps(file))
        bindings_path = Path(env["TOKENCRAFT_LOCAL_CHAT_BINDINGS"])
        bindings = json.loads(bindings_path.read_text())
        bindings["bindings"].append({"name": ALTERNATE, "endpoint": f"http://{HOST}:{alternate.server_port}{CHAT}"})
        bindings_path.write_text(json.dumps(bindings))

        with service("provider-offer-holds", [gateway], directory, env, lambda: ready(port)):
            call(port, holds, 401)
            call(port, holds, (401, 403), headers={**session, **auth})
            state, headers = call(port, holds, 200, headers=session)
            assert_private_response(headers)
            assert state == {"revision": 0, "holds": []}
            assert quote(auth)["selected_offer_id"] == MODEL
            deadline = datetime.now(timezone.utc) + timedelta(minutes=1)
            hold = {"offer_id": MODEL, "project_id": project, "resume_at": deadline.isoformat()}
            update(0, [hold, hold], 400)
            update(0, [{**hold, "project_id": "proj_00000000000000000000000000"}], 404)

            # Queue the operator write first and let the worker claim the request while both await the same boundary.
            with ThreadPoolExecutor(max_workers=1) as executor:
                with hold_dispatch_boundary(directory, settings, account) as blocked:
                    change = executor.submit(update, 0, [hold])
                    eventually(blocked, "operator write waiting on the dispatch boundary", timeout=6)
                    request = start("same-offer-before-hold")
                    eventually(lambda: call(port, request["status_url"], 200, headers=auth)[0]["status"] == "running",
                               "worker claim awaiting paid send authorization", timeout=6)
                    assert primary.submissions == alternate.submissions == 0
                assert change.result(timeout=8)["revision"] == 1

            paused = wait_for_status(port, request, auth, "queued", 10)
            assert paused["dispatch_paused"] is True
            assert primary.submissions == alternate.submissions == 0
            assert quote(auth)["selected_offer_id"] == ALTERNATE
            pinned = quote(auth, "self_hosted")
            assert pinned["selected_offer_id"] is None
            candidate, = (row for row in pinned["candidates"] if row["offer_id"] == MODEL)
            assert candidate["reason"] == "offer_dispatch_held"
            assert datetime.fromisoformat(candidate["available_after"]) == deadline
            assert quote(other)["selected_offer_id"] == MODEL
            chat(other, "other-project-unaffected")
            chat(auth, "alternate-within-project")
            assert primary.submissions == alternate.submissions == 1

            # A provider-wide control write preserves exact holds and shares the revision fence.
            call(port, controls, 200, method="PUT", headers=session,
                 body={"expected_revision": 1, "pause_all": False, "paused_providers": ["fal"]})
            update(1, [], 409)
            current, _ = call(port, holds, 200, headers=session)
            assert current["revision"] == 2 and current["holds"][0]["offer_id"] == MODEL
            assert update(2, [])["holds"] == []
            wait_for_status(port, request, auth, "succeeded", 10)
            assert primary.submissions == 2

            # Install an organization-wide hold while an already authorized provider call is in flight.
            primary.buffered_started.clear()
            primary.buffered_release.clear()
            accepted = start("accepted-before-organization-hold")
            assert primary.buffered_started.wait(6)
            cutoff = datetime.now(timezone.utc) + timedelta(seconds=8)
            hold = {"offer_id": MODEL, "resume_at": cutoff.isoformat()}
            update(3, [hold])
            assert quote(auth)["selected_offer_id"] == quote(other)["selected_offer_id"] == ALTERNATE
            primary.buffered_release.set()
            wait_for_status(port, accepted, auth, "succeeded", 10)
            assert primary.submissions == 3

            sleep(max(0, (cutoff - datetime.now(timezone.utc)).total_seconds()) + 0.05)
            assert quote(auth)["selected_offer_id"] == quote(other)["selected_offer_id"] == MODEL
            current, _ = call(port, holds, 200, headers=session)
            assert current == {"revision": 4, "holds": []}
            assert call(port, controls, 200, headers=session)[0]["paused_providers"] == ["fal"]

    print("PASS scoped offer hold, final send fence, unaffected projects, safe alternate, revision conflict, and automatic resume")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-offer-holds-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
