"""Verify scoped discovery, inherited routing limits, and the provider send fence."""

import argparse
import json
import os
import subprocess
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from hashlib import sha256
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event

from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_multimodal_chat import Fixture
from smoke_stream_failover import MODEL, configure_chat
from smoke_provider_throttle import RejectPaidChat
from smoke_workflow_contract import HOST, MEDIA, ROOT, call, compute_profile, loopback_port, ready, rehearse, service


OTHER_MODEL = "fixture-guardrail-other"


class Upstream(Fixture):
    def do_POST(self):
        self.server.sends += 1
        self.buffered("Synthetic guardrail response.")


def verify(gateway, directory, settings, session, account, project):
    port = int(settings["API_GATEWAY_PORT"])
    query = f"?account_id={account}"
    policy = f"/v1/routing-policy{query}&project_id={project}"
    principals = f"/v1/projects/{project}/service-principals"
    batch_path = "/v1/chat/batches"
    batch_body = {"requests": [{"custom_id": "guardrail-fence", "body": {
        "model": MODEL, "messages": [{"role": "user", "content": "Synthetic queued request."}],
    }}]}

    def models(auth):
        result, _ = call(port, "/v1/models", 200, headers=auth)
        return {model["id"] for model in result["data"]}

    def key(name):
        issued, _ = call(port, principals + query, 201, method="POST", headers=session,
                         body={"name": name, "scopes": ["requests:submit", "requests:read"]})
        return issued["principal_id"], {"Authorization": "Bearer " + issued["token"]}

    with serve(ThreadingHTTPServer((HOST, 0), Upstream)) as provider:
        provider.sends = 0
        env = dict(settings, **configure_chat(directory, provider.server_port))
        path = Path(env["TOKENCRAFT_CORE_CATALOG"])
        catalog = json.loads(path.read_text())
        offer, = catalog["offers"]
        data = {"processing_regions": ["us-east"], "retention_seconds": 0}
        offer["data_handling"] = data
        catalog["offers"].extend([
            {**offer, "id": "guardrail-alternate", "provider": "openrouter",
             "data_handling": {"processing_regions": ["eu-west"], "retention_seconds": 3600, "training_use": "allowed"}},
            {**offer, "id": "guardrail-model", "model": OTHER_MODEL,
             "data_handling": {"retention_seconds": 60, "training_use": "not_allowed"}},
        ])
        path.write_text(json.dumps(catalog))

        with service("guardrail-admission", [gateway], directory, env, lambda: ready(port)):
            principal, auth = key("Constrained worker")
            independent_principal, independent = key("Independent worker")
            principal_path = f"{principals}/{principal}"
            guardrail = f"{principal_path}/guardrail{query}"
            starts, _ = call(port, guardrail, 200, headers=session)
            assert starts["guardrail"] == {} and starts["revision"] == 0
            assert models(auth) == {MODEL, OTHER_MODEL}

            data_limit = {"allowed_regions": ["us-east"], "max_retention_seconds": 0}
            rules = {"allowed_models": [MODEL], "allowed_providers": ["self_hosted", "openrouter"],
                     "data_requirements": data_limit}

            def set_guardrail(revision, guard, status=200, *, headers=session):
                return call(port, guardrail, status, method="PUT", headers=headers,
                            body={"expected_revision": revision, "guardrail": guard})[0]

            set_guardrail(0, rules, 401, headers=auth)
            set_guardrail(0, {"allowed_models": ["auto"]}, 400)
            chosen = set_guardrail(0, rules)
            set_guardrail(0, {}, 409)
            assert chosen["eligible_models"] == [MODEL]
            assert chosen["eligible_providers"] == ["self_hosted"]
            assert chosen["effective_data_requirements"] == data_limit
            assert set_guardrail(chosen["revision"], rules) == chosen
            assert models(auth) == {MODEL} and models(independent) == {MODEL, OTHER_MODEL}

            fresh, _ = call(port, f"{principal_path}/keys{query}", 201, method="POST", body={}, headers=session)
            rotated = {"Authorization": "Bearer " + fresh["token"]}
            assert models(rotated) == {MODEL}

            def set_project_policy(revision, project_policy):
                return call(port, policy, 200, method="PUT", headers=session,
                            body={"expected_revision": revision, "policy": project_policy})[0]

            saved = set_project_policy(chosen["revision"], {"allowed_providers": []})
            assert "principal_guardrails" not in json.dumps(saved)
            restricted, _ = call(port, guardrail, 200, headers=session)
            assert restricted["eligible_models"] == [] and restricted["guardrail"] == chosen["guardrail"]
            set_project_policy(restricted["revision"], {})
            effective, _ = call(port, guardrail, 200, headers=session)
            assert effective["eligible_models"] == [MODEL] and effective["guardrail"] == chosen["guardrail"]

            headers = {**auth, "Idempotency-Key": "principal-guardrail-queued"}
            batch, _ = call(port, batch_path, 202, method="POST", body=batch_body, headers=headers)
            receipt, = batch["items"]
            independent_headers = {**independent, "Idempotency-Key": "principal-data-guardrail-queued"}
            batch, _ = call(port, batch_path, 202, method="POST", body=batch_body, headers=independent_headers)
            data_receipt, = batch["items"]
            assert receipt["status"] == "queued" and provider.sends == 0
            assert data_receipt["status"] == "queued"
            preview_path = f"/v1/requests/{receipt['request_id']}/route-preview{query}&project_id={project}"
            preview, _ = call(port, preview_path, 200, method="POST", body={}, headers=session)
            assert preview["recorded"]["routing"]["principal_guardrail"] is True
            assert preview["current"]["selected_offer_id"] == MODEL
            blocked = set_guardrail(effective["revision"], {**rules, "allowed_providers": []})
            assert blocked["eligible_providers"] == [] and models(rotated) == set()
            preview, _ = call(port, preview_path, 200, method="POST", body={}, headers=session)
            assert preview["recorded"]["selected_offer_id"] == MODEL
            assert not (preview["current"] or {}).get("selected_offer_id")
            data_guardrail = f"{principals}/{independent_principal}/guardrail{query}"
            data_blocked, _ = call(port, data_guardrail, 200, method="PUT", headers=session, body={
                "expected_revision": blocked["revision"],
                "guardrail": {"data_requirements": {"allowed_regions": ["unserved-region"]}},
            })
            assert data_blocked["eligible_providers"] == [] and models(independent) == set()

            _, training = key("Training policy fixture")
            training_headers = {**training, "Idempotency-Key": "queued-before-no-training"}
            batch, _ = call(port, batch_path, 202, method="POST", body=batch_body, headers=training_headers)
            training_receipt, = batch["items"]
            assert training_receipt["status"] == "queued"
            requires_training_exclusion = {"require_no_training": True}
            training_policy = set_project_policy(data_blocked["revision"], {"data_requirements": requires_training_exclusion})
            kept = set_project_policy(training_policy["revision"], {})
            assert kept["policy"]["data_requirements"] == requires_training_exclusion

            directory_view, _ = call(port, "/v1/catalog/providers/scoped", 200, headers=training)
            visible = {row["offer_id"]: row for row in directory_view["offers"]}
            assert directory_view["data_requirements"] == requires_training_exclusion
            assert visible[MODEL]["data_policy"] == "training_unmet" and "training_use" not in visible[MODEL]["data_handling"]
            assert visible["guardrail-alternate"]["data_policy"] == "training_unmet"
            assert visible["guardrail-alternate"]["data_handling"]["training_use"] == "allowed"
            assert visible["guardrail-model"]["data_policy"] == "meets_requirements"
            assert visible["guardrail-model"]["data_handling"] == {"retention_seconds": 60, "training_use": "not_allowed"}
            blocked_quote, _ = call(port, "/v1/quotes/scoped", 200, method="POST", headers=training, body={
                "model": MODEL, "workload": {"kind": "text", "max_input_tokens": 100, "max_output_tokens": 100},
                "data_requirements": {"require_no_training": False},
            })
            assert blocked_quote["routing"]["data_requirements"] == requires_training_exclusion
            assert blocked_quote["selected_offer_id"] is None
            assert next(row for row in blocked_quote["candidates"] if row["offer_id"] == MODEL)["reason"] == "provider_training_unmet"
            guarded_principal, guarded = key("Training-required principal")
            training_guard, _ = call(port, f"{principals}/{guarded_principal}/guardrail{query}", 200, method="PUT", headers=session, body={
                "expected_revision": kept["revision"], "guardrail": {"data_requirements": requires_training_exclusion},
            })
            assert training_guard["eligible_models"] == [OTHER_MODEL] and models(guarded) == {OTHER_MODEL}

        with service("guardrail-dispatch", [gateway], directory, dict(env, TOKENCRAFT_PROCESS_ROLE="combined"),
                     lambda: ready(port)):
            failed = wait_for_status(port, receipt, auth, "failed", 12)
            assert failed["upstream"]["error_code"] == "provider_blocked_by_principal_guardrail"
            data_failed = wait_for_status(port, data_receipt, independent, "failed", 12)
            assert data_failed["upstream"]["error_code"] == "provider_data_handling_blocked"
            training_failed = wait_for_status(port, training_receipt, training, "failed", 12)
            assert training_failed["upstream"]["error_code"] == "provider_data_handling_blocked"
            replay, _ = call(port, batch_path, 200, method="POST", body=batch_body, headers=headers)
            assert replay["items"][0]["request_id"] == receipt["request_id"] and provider.sends == 0
            chat, _ = call(port, "/v1/chat/completions", 200, method="POST", headers=training,
                           body={**batch_body["requests"][0]["body"], "model": OTHER_MODEL}, timeout=12)
            assert chat["model"] == OTHER_MODEL and provider.sends == 1
            disabled = set_project_policy(training_guard["revision"], {"data_requirements": {"require_no_training": False}})
            assert "data_requirements" not in disabled["policy"]
            assert models(guarded) == {OTHER_MODEL}
            cleared = set_guardrail(disabled["revision"], {})
            assert cleared["guardrail"] == {} and models(rotated) == {MODEL, OTHER_MODEL}
            audit, _ = call(port, f"/v1/accounts/{account}/audit_logs", 200, headers=session)
            changes = [item for item in audit["items"] if item["event"] == "gateway_routing_policy_changed"
                       and item["target_type"] == "gateway_service_principal"]
            assert sorted(item["target_id"] for item in changes) == sorted([principal] * 3 + [independent_principal, guarded_principal])
        verify_named(gateway, directory, env, session, account, project, provider)
    verify_exact_credentials(gateway, directory, settings, session, account, project)
    verify_retention_purpose(gateway, directory, settings, session, account, project)
    verify_processing_cell(gateway, directory, settings, session, account, project)
    print("PASS scoped training declarations, inherited no-training eligibility, policy changes before send, and principal restrictions")


def verify_named(gateway, directory, env, session, account, project, provider):
    port = int(env["API_GATEWAY_PORT"])
    query = f"?account_id={account}"
    project_path = f"/v1/projects/{project}"
    principal_path = project_path + "/service-principals"
    guardrails_path = project_path + "/routing-guardrails" + query
    policy_path = f"/v1/routing-policy{query}&project_id={project}"

    def issue(target, name):
        issued, _ = call(port, f"/v1/projects/{target}/service-principals{query}", 201, method="POST", headers=session,
                         body={"name": name, "client_ref": "guardrail-client", "scopes": ["requests:submit", "requests:read"]})
        return issued["principal_id"], {"Authorization": "Bearer " + issued["token"]}

    def get(path, status=200, *, headers=session):
        return call(port, path, status, headers=headers)[0]

    def put(path, body, status=200, *, headers=session):
        return call(port, path, status, method="PUT", body=body, headers=headers)[0]

    def change(revision, action, status=200, *, headers=session, **fields):
        return put(guardrails_path, {"expected_revision": revision, "change": {"action": action, **fields}},
                   status, headers=headers)

    def visible(headers):
        return {row["id"] for row in get("/v1/models", headers=headers)["data"]}

    name = "restricted-processing"
    rules = {"allowed_models": [OTHER_MODEL], "allowed_providers": ["openrouter", "self_hosted"],
             "data_requirements": {"max_retention_seconds": 120, "require_no_training": True}}
    batch_path = "/v1/chat/batches"
    batch_body = {"requests": [{"custom_id": "policy-update", "body": {
        "model": OTHER_MODEL, "messages": [{"role": "user", "content": "Synthetic queued named guardrail."}],
    }}]}
    initial_sends = provider.sends
    with service("named-guardrail-admission", [gateway], directory, env, lambda: ready(port)):
        first, first_key = issue(project, "Named guarded worker one")
        second, second_key = issue(project, "Named guarded worker two")
        sibling, _ = call(port, "/v1/projects" + query, 201, method="POST", headers=session,
                          body={"name": "Named guardrail sibling"})
        outside, outside_key = issue(sibling["id"], "Sibling worker")
        direct_path = f"{principal_path}/{first}/guardrail{query}"
        peer_path = f"{principal_path}/{second}/guardrail{query}"
        budget_path = f"{principal_path}/{first}/budget{query}"
        initial = get(guardrails_path)
        revision = initial["revision"]
        assert initial["guardrails"] == {"definitions": {}, "assignments": {}}
        get(guardrails_path, 401, headers=first_key)
        get(direct_path, 401, headers=first_key)
        change(revision, "save", 401, headers=first_key, name=name, guardrail=rules)
        change(revision, "save", 400, name=name, guardrail={})
        change(revision, "save", 400, name="invalid--name", guardrail=rules)
        saved = change(revision, "save", name=name, guardrail=rules)
        assert saved["revision"] == revision + 1
        assert change(saved["revision"], "save", name=name, guardrail=rules) == saved
        assert visible(first_key) == {MODEL, OTHER_MODEL}
        change(saved["revision"], "assign", 404, name=name, principal_id=outside)
        assigned = change(saved["revision"], "assign", name=name, principal_id=first)
        change(saved["revision"], "assign", 409, name=name, principal_id=second)
        assigned = change(assigned["revision"], "assign", name=name, principal_id=second)
        assert assigned["guardrails"]["assignments"] == {first: name, second: name}
        assert get(f"/v1/projects/{sibling['id']}/routing-guardrails{query}")["guardrails"]["definitions"] == {}
        assert visible(outside_key) == {MODEL, OTHER_MODEL}
        change(assigned["revision"], "delete", 409, name=name)
        budget = put(budget_path, {"expected_revision": 0, "limit_usd_nanos": 1_000_000, "period": "weekly"})

        direct = put(direct_path, {"expected_revision": assigned["revision"],
                                  "guardrail": {"allowed_providers": ["openrouter"]}})
        assert direct["assigned_guardrail"] == name and direct["eligible_models"] == [] and visible(first_key) == set()
        assert visible(second_key) == {OTHER_MODEL}
        direct = put(direct_path, {"expected_revision": direct["revision"],
                                  "guardrail": {"allowed_providers": ["self_hosted"],
                                                "data_requirements": {"max_retention_seconds": 90}}})
        assert direct["eligible_models"] == [OTHER_MODEL] and direct["eligible_providers"] == ["self_hosted"]
        assert direct["effective_data_requirements"] == {"max_retention_seconds": 90, "require_no_training": True}
        assert get(peer_path)["effective_data_requirements"] == rules["data_requirements"]
        replaced = put(policy_path, {"expected_revision": direct["revision"], "policy": {}})
        assert "project_guardrails" not in replaced["policy"]
        assert get(guardrails_path)["guardrails"] == assigned["guardrails"]

        queued = []
        for index, auth in enumerate((first_key, second_key)):
            request_headers = {**auth, "Idempotency-Key": f"named-guardrail-queued-{index}"}
            batch, _ = call(port, batch_path, 202, method="POST", headers=request_headers, body=batch_body)
            item, = batch["items"]
            assert item["status"] == "queued"
            queued.append((item, request_headers))
        assert provider.sends == initial_sends
        tightened = {**rules, "data_requirements": {"max_retention_seconds": 0}}
        with ThreadPoolExecutor(max_workers=2) as writers:
            edits = [writers.submit(change, replaced["revision"], "save", (200, 409), name=name, guardrail=tightened)
                     for _ in range(2)]
            results = [edit.result() for edit in edits]
        updated, = [row for row in results if "revision" in row]
        assert updated["revision"] == replaced["revision"] + 1
        tightened_data = {"max_retention_seconds": 0, "require_no_training": True}
        assert updated["guardrails"]["definitions"][name] == {**rules, "data_requirements": tightened_data}
        for path, auth in ((direct_path, first_key), (peer_path, second_key)):
            view = get(path)
            assert view["revision"] == updated["revision"]
            assert view["effective_data_requirements"] == tightened_data
            assert visible(auth) == set()
        current_budget = get(budget_path)
        assert {key: current_budget[key] for key in ("period", "revision", "limit_usd_nanos")} == {
            key: budget[key] for key in ("period", "revision", "limit_usd_nanos")}

    with service("named-guardrail-dispatch", [gateway], directory, dict(env, TOKENCRAFT_PROCESS_ROLE="combined"),
                 lambda: ready(port)):
        for receipt, request_headers in queued:
            failed = wait_for_status(port, receipt, request_headers, "failed", 12)
            assert failed["upstream"]["error_code"] == "provider_data_handling_blocked"
            replay, _ = call(port, batch_path, 200, method="POST", headers=request_headers, body=batch_body)
            assert replay["items"][0]["request_id"] == receipt["request_id"]
        assert provider.sends == initial_sends

        call(port, f"{principal_path}/{second}{query}", 204, method="DELETE", headers=session)
        get(peer_path, 404)
        change(updated["revision"], "assign", 404, name=name, principal_id=second)
        partial = change(updated["revision"], "unassign", principal_id=first)
        assert get(direct_path)["guardrail"] == direct["guardrail"]
        assert visible(first_key) == {MODEL, OTHER_MODEL}
        assert partial["guardrails"]["assignments"] == {second: name}
        change(partial["revision"], "delete", 409, name=name)
        cleared = change(partial["revision"], "unassign", principal_id=second)
        deleted = change(cleared["revision"], "delete", name=name)
        assert deleted["guardrails"] == initial["guardrails"]
        assert change(deleted["revision"], "delete", name=name) == deleted
    print("PASS shared named guardrail edits, scope, direct intersection, queue rechecks and revoked assignment cleanup")


def verify_exact_credentials(gateway, directory, settings, session, account, project):
    stage = directory / "exact-key"
    stage.mkdir()
    port, worker_port = int(settings["API_GATEWAY_PORT"]), loopback_port()
    scope = f"?account_id={account}"
    project_path = f"/v1/projects/{project}"
    principals = project_path + "/service-principals"
    guardrails = project_path + "/routing-guardrails" + scope
    name = "exact-key-policy"
    primary_id, alternate_id = "fixture-partner", "fixture-chat"

    def read(path, expected=200, *, headers=session):
        return call(port, path, expected, headers=headers)[0]

    def write(path, payload, expected=200, *, method="PUT", headers=session):
        return call(port, path, expected, method=method, headers=headers, body=payload)[0]

    def change(action, expected=200, **fields):
        revision = read(guardrails)["revision"]
        return write(guardrails, {"expected_revision": revision, "change": {"action": action, **fields}}, expected)

    def auth(key):
        return {"Authorization": "Bearer " + key["token"]}

    def admit(key, label, offer, fallback=None):
        requested = {"model": primary_id, "workload": {"kind": "text", "max_input_tokens": 64, "max_output_tokens": 16}}
        if fallback is not None:
            requested["fallback_offer_ids"] = [fallback]
        quote, _ = call(port, f"/v1/quotes/scoped?pinned_offer_id={offer}", 200, method="POST", headers=auth(key), body=requested)
        assert quote["selected_offer_id"] == offer
        payload = {"quote_id": quote["id"], "input": quote["input"], "pinned_offer_id": offer,
                   "messages": [{"role": "user", "content": "Synthetic exact guardrail dispatch."}]}
        headers = auth(key) | {"Idempotency-Key": f"exact-guardrail-{label}"}
        receipt = write("/v1/requests", payload, 202, method="POST", headers=headers)
        return receipt, quote, payload, headers

    with ExitStack() as stack:
        profile, servers = stack.enter_context(compute_profile(stage))
        primary, standby = servers["partner"], servers["standby"]
        primary.RequestHandlerClass = RejectPaidChat
        primary.started, primary.release = Event(), Event()
        stack.callback(primary.release.set)
        catalog_path, bindings_path = Path(profile["catalog"]), Path(profile["bindings"])
        catalog, bindings = json.loads(catalog_path.read_text()), json.loads(bindings_path.read_text())
        for offer in catalog["offers"]:
            if offer["id"] in (primary_id, alternate_id):
                offer["model"] = primary_id
                offer["data_handling"] = {
                    "retention_seconds": 60, "training_use": "not_allowed",
                    "retention_purpose": "abuse_prevention_only" if offer["id"] == primary_id else "general_purpose",
                }
        for binding in bindings["bindings"]:
            if binding["name"] == alternate_id:
                binding["targets"] = [target for target in binding["targets"] if target["id"] == "standby"]
        catalog_path.write_text(json.dumps(catalog))
        bindings_path.write_text(json.dumps(bindings))
        env = dict(settings, TOKENCRAFT_CORE_CATALOG=str(catalog_path), TOKENCRAFT_LOCAL_CHAT_BINDINGS=str(bindings_path))
        worker = dict(env, TOKENCRAFT_PROCESS_ROLE="worker", API_GATEWAY_PORT=str(worker_port))
        stack.enter_context(service("exact-key-guardrail-api", [gateway], stage, env, lambda: ready(port)))

        scopes = {"scopes": ["requests:submit", "requests:read"]}
        first = write(principals + scope, {"name": "Exact guardrail", **scopes}, 201, method="POST")
        key_path = f"{principals}/{first['principal_id']}/keys{scope}"
        sibling = write(key_path, {}, 201, method="POST")
        foreign_project = write("/v1/projects" + scope, {"name": "Exact guardrail sibling"}, 201, method="POST")
        foreign = write(f"/v1/projects/{foreign_project['id']}/service-principals{scope}",
                        {"name": "Other project", **scopes}, 201, method="POST")
        budget_path = f"{project_path}/keys/{first['id']}/budget{scope}"
        budget = write(budget_path, {"expected_revision": 0, "limit_usd_nanos": 100_000_000, "period": "daily"})
        principal_guard = f"{principals}/{first['principal_id']}/guardrail{scope}"
        write(principal_guard, {"expected_revision": read(guardrails)["revision"],
                                "guardrail": {"allowed_models": [primary_id], "data_requirements": {"max_retention_seconds": 90}}})

        rules = {"allowed_providers": ["openrouter", "self_hosted"], "data_requirements": {"max_retention_seconds": 120}}
        config = change("save", name=name, guardrail=rules)
        read(guardrails, 401, headers=auth(first))
        write(guardrails, {"expected_revision": config["revision"], "change": {
            "action": "assign_key", "name": name, "key_id": first["id"]}}, 401, headers=auth(first))
        change("assign_key", 404, name=name, key_id=foreign["id"])
        change("assign_key", 400, name=name, key_id="key_" + "1" * 26)
        assigned = change("assign_key", name=name, key_id=first["id"])
        assert assigned["guardrails"]["key_assignments"] == {first["id"]: name}
        assert assigned["guardrails"]["assignments"] == {}
        change("delete", 409, name=name)
        before = read(project_path + "/credentials" + scope)
        write(key_path, {"source_key_id": foreign["id"]}, 404, method="POST")
        assert read(project_path + "/credentials" + scope) == before
        rotated = write(key_path, {"source_key_id": first["id"]}, 201, method="POST")
        assert read(guardrails)["guardrails"]["key_assignments"] == {first["id"]: name, rotated["id"]: name}
        assert read(f"{project_path}/keys/{rotated['id']}/budget{scope}")["limit_usd_nanos"] == budget["limit_usd_nanos"]
        assert read(f"{project_path}/keys/{sibling['id']}/budget{scope}")["limit_usd_nanos"] is None

        receipt, quote, payload, headers = admit(first, "queued", alternate_id)
        assert quote["routing"]["principal_guardrail"] and quote["routing"]["credential_guardrail"]
        assert quote["routing"]["data_requirements"] == {"max_retention_seconds": 90}
        tight = {**rules, "allowed_providers": ["openrouter"]}
        change("save", name=name, guardrail=tight)
        preview, _ = call(port, f"/v1/requests/{receipt['id']}/route-preview{scope}&project_id={project}",
                          200, method="POST", body={}, headers=session)
        assert preview["recorded"]["selected_offer_id"] == alternate_id
        assert not (preview["current"] or {}).get("selected_offer_id")
        offers = read("/v1/models", headers=auth(rotated))["data"]
        assert {offer["provider"] for model in offers for offer in model["chat_offers"]} == {"openrouter"}

        stack.enter_context(service("exact-key-guardrail-worker", [gateway], stage, worker, lambda: ready(worker_port)))
        failed = wait_for_status(port, receipt, headers, "failed", 12)
        assert failed["upstream"]["error_code"] == "provider_blocked_by_credential_guardrail"
        assert (primary.requests, standby.requests) == (0, 0)
        replay = write("/v1/requests", payload, 200, method="POST", headers=headers)
        assert replay["id"] == receipt["id"]

        change("save", name=name, guardrail=rules)
        fallback, fallback_quote, _, fallback_headers = admit(first, "fallback", primary_id, alternate_id)
        assert fallback_quote["input"]["fallback_offer_ids"] == [alternate_id]
        assert primary.started.wait(timeout=8), "The primary fixture did not receive the original send."
        change("save", name=name, guardrail={**rules, "data_requirements": {
            **rules["data_requirements"], "require_abuse_prevention_only": True,
        }})
        primary.release.set()
        wait_for_status(port, fallback, fallback_headers, "failed", 12)
        assert (primary.requests, standby.requests) == (1, 0)

        independent, independent_quote, _, independent_headers = admit(sibling, "sibling", alternate_id)
        assert independent_quote["routing"]["principal_guardrail"]
        assert "credential_guardrail" not in independent_quote["routing"]
        wait_for_status(port, independent, independent_headers, "succeeded", 12)
        assert standby.requests == 1

        call(port, f"{project_path}/keys/{first['id']}{scope}", 204, method="DELETE", headers=session)
        change("assign_key", 404, name=name, key_id=first["id"])
        change("unassign_key", key_id=first["id"])
        change("delete", 409, name=name)
        change("unassign_key", key_id=rotated["id"])
        cleared = change("delete", name=name)
        assert "key_assignments" not in cleared["guardrails"]
        audits = read(f"/v1/accounts/{account}/audit_logs")["items"]
        assert any(item["event"] == "gateway_routing_policy_changed" and item["target_id"] == rotated["id"]
                   and item["target_type"] == "gateway_project_key" for item in audits)
    print("PASS exact inference key guardrails, atomic rotation, separate budgets, and retention-purpose tightening before fallback")


def verify_retention_purpose(gateway, directory, settings, session, account, project):
    stage = directory / "retention-purpose"
    stage.mkdir()
    port = int(settings["API_GATEWAY_PORT"])
    query = f"?account_id={account}&project_id={project}"
    policy_path = "/v1/routing-policy" + query
    purpose = {"require_abuse_prevention_only": True}
    abuse, general, unknown = "fixture-safety-retention", "fixture-general-retention", "fixture-unknown-purpose"
    declarations = {
        abuse: {"retention_seconds": 90, "retention_purpose": "abuse_prevention_only", "training_use": "not_allowed"},
        general: {"retention_seconds": 90, "retention_purpose": "general_purpose", "training_use": "not_allowed"},
        unknown: {"retention_seconds": 90, "training_use": "not_allowed"},
    }
    expected = {"zero": MODEL, "abuse_prevention_only": abuse, "general_purpose": general, "unknown": unknown}
    batch_path = "/v1/chat/batches"
    body = {"model": abuse, "provider": purpose, "messages": [{"role": "user", "content": "Synthetic retention check."}]}
    batch_body = {"requests": [{"custom_id": "retention-purpose", "body": body}]}

    def read(path, expected=200, *, headers=session):
        return call(port, path, expected, headers=headers)[0]

    def write(path, payload, expected=200, *, method="PUT", headers=session):
        return call(port, path, expected, method=method, headers=headers, body=payload)[0]

    def update_policy(data):
        current = read(policy_path)
        return write(policy_path, {"expected_revision": current["revision"], "policy": data})

    with serve(ThreadingHTTPServer((HOST, 0), Upstream)) as provider:
        provider.sends = 0
        env = dict(settings, **configure_chat(stage, provider.server_port))
        path = Path(env["TOKENCRAFT_CORE_CATALOG"])
        catalog = json.loads(path.read_text())
        zero, = catalog["offers"]
        zero["data_handling"] = {"retention_seconds": 0}
        for model, handling in declarations.items():
            catalog["offers"].append({**zero, "id": model, "model": model, "data_handling": handling})
        path.write_text(json.dumps(catalog))
        invalid = stage / "contradictory-catalog.json"
        for contradictory, expected_error in [
            ({"training_use": "allowed"}, "abuse_prevention_only requires training_use not_allowed"),
            ({"retention_seconds": 0}, "retention_purpose requires a positive retention_seconds bound"),
        ]:
            invalid.write_text(json.dumps({"version": 1, "offers": [{
                **zero, "data_handling": {**declarations[abuse], **contradictory},
            }]}))
            check = subprocess.run([gateway, "catalog", "check-bindings", "--catalog", invalid],
                                   env=os.environ | env, capture_output=True, text=True, timeout=10)
            assert check.returncode != 0 and expected_error in check.stderr, check.stderr

        with service("retention-purpose-admission", [gateway], stage, dict(env, TOKENCRAFT_PROCESS_ROLE="api"),
                     lambda: ready(port)):
            issued = write(f"/v1/projects/{project}/service-principals?account_id={account}",
                           {"name": "Retention purpose fixture", "scopes": ["requests:submit", "requests:read"]},
                           201, method="POST")
            auth = {"Authorization": "Bearer " + issued["token"]}
            headers = auth | {"Idempotency-Key": "retention-purpose-admitted"}
            foreign = write(f"/v1/projects?account_id={account}", {"name": "Retention purpose foreign"},
                            201, method="POST")["id"]
            read(f"/v1/catalog/providers/scoped?account_id={account}&project_id={foreign}&retention_tier=abuse_prevention_only",
                 404, headers=auth)

            for tier, model in expected.items():
                narrowed = read(f"/v1/models?retention_tier={tier}", headers=auth)
                assert [entry["id"] for entry in narrowed["data"]] == [model], narrowed
                directory_view = read(f"/v1/catalog/providers/scoped{query}&retention_tier={tier}")
                offer, = directory_view["offers"]
                assert (offer["offer_id"], offer["retention_tier"]) == (model, tier), offer
            assert read("/v1/models?zdr=true&retention_tier=abuse_prevention_only", headers=auth)["data"] == []

            for disallowed in (general, unknown):
                quote = write("/v1/quotes/scoped", {
                    "model": disallowed, "workload": {"kind": "text", "max_input_tokens": 24, "max_output_tokens": 12},
                    "data_requirements": purpose,
                }, method="POST", headers=auth)
                assert quote.get("selected_offer_id") is None
                candidate, = quote["candidates"]
                assert candidate["reason"] == "provider_retention_purpose_unmet", candidate

            saved = update_policy({"data_requirements": purpose})
            assert saved["policy"]["data_requirements"] == purpose
            assert update_policy({})["policy"]["data_requirements"] == purpose
            effective = read(f"/v1/catalog/providers/scoped{query}")
            assert effective["data_requirements"] == purpose
            assert next(offer for offer in effective["offers"]
                        if offer["offer_id"] == general)["data_policy"] == "retention_purpose_unmet"
            assert "data_requirements" not in update_policy({"data_requirements": {
                "require_abuse_prevention_only": False}})["policy"]

            batch = write(batch_path, batch_body, 202, method="POST", headers=headers)
            receipt, = batch["items"]
            assert receipt["status"] == "queued" and provider.sends == 0

        # A valid replacement still excludes training and keeps the same duration and binding.
        # The worker must use its current purpose declaration and the admitted caller restriction.
        declarations[abuse]["retention_purpose"] = "general_purpose"
        path.write_text(json.dumps(catalog))
        with service("retention-purpose-dispatch", [gateway], stage, dict(env, TOKENCRAFT_PROCESS_ROLE="combined"),
                     lambda: ready(port)):
            failed = wait_for_status(port, receipt, auth, "failed", 12)
            assert failed["upstream"]["error_code"] == "provider_data_handling_blocked", failed
            replay = write(batch_path, batch_body, method="POST", headers=headers)
            assert replay["items"][0]["request_id"] == receipt["request_id"] and provider.sends == 0
            completion = write("/v1/chat/completions", {**body, "model": MODEL}, method="POST", headers=auth)
            assert completion["model"] == MODEL and provider.sends == 1
    print("PASS scoped retention-purpose discovery, policy inheritance, withdrawal before send, and durable replay")


class UnlocatedTool(Upstream):
    def do_GET(self):
        self.server.lookups += 1
        self.send_error(404)

    def do_PUT(self):
        self.server.sends += 1
        self.send_error(400)


def verify_processing_cell(gateway, directory, settings, session, account, project):
    stage = directory / "processing-cell"
    stage.mkdir()
    port = int(settings["API_GATEWAY_PORT"])
    project_path = f"/v1/projects/{project}"
    query = f"?account_id={account}"
    scope = f"{query}&project_id={project}"
    public_path = "/v1/catalog/offers"
    foreign, multi, unknown = "fixture-us-only", "fixture-multi-region", "fixture-undeclared-region"
    tool_path = f"{project_path}/workflow-tools{query}"

    def read(path, expected=200, *, headers=session):
        return call(port, path, expected, headers=headers)[0]

    def post(path, payload, expected=200, *, headers=session):
        return call(port, path, expected, method="POST", headers=headers, body=payload)[0]

    def admit(auth, model, key):
        headers = auth | {"Idempotency-Key": key}
        body = {"requests": [{"custom_id": "region", "body": {
            "model": model, "messages": [{"role": "user", "content": "Synthetic regional request."}],
        }}]}
        batch = post("/v1/chat/batches", body, 202, headers=headers)
        receipt, = batch["items"]
        assert receipt["status"] == "queued"
        return receipt

    with serve(ThreadingHTTPServer((HOST, 0), Upstream)) as provider, \
            serve(ThreadingHTTPServer((HOST, 0), UnlocatedTool)) as tools:
        provider.sends = tools.sends = tools.lookups = 0
        registry = stage / "tool-registry.json"
        registry.write_text(json.dumps({"version": 1, "bindings": [{
            "name": "fixture-unlocated", "revision": "v1", "origin": f"http://{HOST}:{tools.server_port}/",
            "token_env": "TOKENCRAFT_CONNECTOR_TOKEN_FIXTURE_UNLOCATED", "manifest": str(MEDIA / "delivery.manifest.json"),
            "account": account, "projects": [project],
        }]}))
        env = dict(settings, **configure_chat(stage, provider.server_port),
                   TOKENCRAFT_WORKFLOW_TOOL_BINDINGS=str(registry),
                   TOKENCRAFT_CONNECTOR_TOKEN_FIXTURE_UNLOCATED="f" * 64)
        path = Path(env["TOKENCRAFT_CORE_CATALOG"])
        catalog = json.loads(path.read_text())
        original, = catalog["offers"]
        original["data_handling"] = {"processing_regions": ["eu-west"]}
        catalog["offers"] += [
            {**original, "id": foreign, "model": foreign, "data_handling": {"processing_regions": ["us-east"]}},
            {**original, "id": multi, "model": multi, "data_handling": {"processing_regions": ["eu-west", "us-east"]}},
            {**original, "id": unknown, "model": unknown, "data_handling": {"retention_seconds": 0}},
        ]
        invalid_path = stage / "invalid-boundary.json"
        for regions, message in [(None, "invalid demo catalog"), ([], "invalid cell_processing_regions"),
                                 (["eu-west", "eu-west"], "invalid cell_processing_regions")]:
            invalid_path.write_text(json.dumps(catalog | {"cell_processing_regions": regions}))
            invalid = subprocess.run([gateway, "catalog", "check-bindings", "--catalog", invalid_path],
                                     env=os.environ | env, capture_output=True, text=True, timeout=10)
            assert invalid.returncode != 0 and message in invalid.stderr, invalid.stderr
        path.write_text(json.dumps(catalog))

        with service("unbounded-cell-admission", [gateway], stage, env, lambda: ready(port)):
            issued = post(f"{project_path}/service-principals{query}",
                          {"name": "Processing region fixture", "scopes": ["requests:submit", "requests:read"]}, 201)
            auth = {"Authorization": "Bearer " + issued["token"]}
            assert "cell_processing_regions" not in read(public_path)
            assert {offer["id"] for offer in read(public_path)["offers"]} == {MODEL, foreign, multi, unknown}
            first = admit(auth, foreign, "queued-before-boundary")
            binding, = read(tool_path)
            draft = post(f"{project_path}/workflows{query}", {
                "schema": 1, "title": "Unlocated tool fixture", "max_usd_nanos": 0,
                "inputs": {"image": {"title": "Source image", "kind": "image"}},
                "outputs": {"fingerprint": "fingerprint"}, "nodes": [{
                    "id": "fingerprint", "title": "Fingerprint image", "kind": "tool",
                    "model": "delivery.fingerprint", "max_usd_nanos": 0,
                    "settings": {"source": {"source": "request", "field": "image"}},
                    "tool": {"binding_revision": binding["revision"], "revision": 1,
                             "inputs": {"source": "media"}, "output": "metadata", "parameters": {}},
                }],
            }, 201)
            upload_path = f"{project_path}/workflow-endpoints/{draft['id']}/uploads{query}"
            png = (ROOT / "frontend/public/brand/tokencraft-mark.png").read_bytes()
            upload = post(upload_path, png, 201, headers=session | {
                "Content-Type": "image/png", "X-TokenCraft-Content-Sha256": sha256(png).hexdigest(),
            })
            test_path = f"{project_path}/workflows/{draft['id']}/test-runs{query}"
            test_body = {"revision": draft["revision"], "inputs": {"image": {"upload_id": upload["upload_id"]}}}
            unlocated = post(test_path, test_body, 202, headers=session | {"Idempotency-Key": "tool-before-cell"})

        catalog["cell_processing_regions"] = ["eu-west"]
        path.write_text(json.dumps(catalog))
        with service("regional-cell-admission", [gateway], stage, env, lambda: ready(port)):
            visible = read(public_path)
            assert visible["cell_processing_regions"] == ["eu-west"]
            assert [offer["id"] for offer in visible["offers"]] == [MODEL]
            assert [entry["id"] for entry in read("/v1/models", headers=auth)["data"]] == [MODEL]
            directory = read(f"/v1/catalog/providers/scoped{scope}")
            assert directory["cell_processing_regions"] == ["eu-west"]
            assert [entry["offer_id"] for entry in directory["offers"]] == [MODEL]
            workload = {"model": MODEL, "workload": {"kind": "text", "max_input_tokens": 32, "max_output_tokens": 16}}
            quote = post("/v1/quotes/scoped", workload, headers=auth)
            assert quote["selected_offer_id"] == MODEL
            assert quote["routing"]["cell_processing_regions"] == ["eu-west"]
            assert quote["routing"]["data_requirements"]["allowed_regions"] == ["eu-west"]
            disjoint = post("/v1/quotes/scoped", {
                **workload, "data_requirements": {"allowed_regions": ["us-east"]},
            }, headers=auth)
            assert disjoint.get("selected_offer_id") is None
            assert disjoint["routing"]["data_requirements"]["allowed_regions"] == []
            assert disjoint["candidates"][0]["reason"] == "provider_region_unmet"
            second = admit(auth, MODEL, "queued-in-regional-cell")
            remainder = admit(auth, MODEL, "regional-cell-can-dispatch")
            assert read(tool_path) == []
            read(tool_path + "&verify=fixture-unlocated", 404)
            trial = post(test_path, test_body, 400, headers=session | {"Idempotency-Key": "tool-in-cell"})
            assert "unavailable in this processing-region cell" in trial["error"]["message"], trial
            assert tools.sends == tools.lookups == provider.sends == 0

        with service("regional-cell-dispatch", [gateway], stage, dict(env, TOKENCRAFT_PROCESS_ROLE="combined"),
                     lambda: ready(port)):
            blocked = wait_for_status(port, first, auth, "failed", 12)
            assert blocked["upstream"]["error_code"] == "provider_data_handling_blocked"
            wait_for_status(port, second, auth, "succeeded", 12)
            wait_for_status(port, remainder, auth, "succeeded", 12)
            wait_for_status(port, unlocated, session, "failed", 12)
            assert provider.sends == 2 and tools.lookups == 1 and tools.sends == 0

        # A later worker without a cell boundary still enforces the original receipt's region.
        with service("regional-queued-withdrawal", [gateway], stage, env, lambda: ready(port)):
            withdrew = admit(auth, MODEL, "regional-withdrawal")
            workflow = post(f"{project_path}/workflows{query}", {
                "schema": 1, "title": "Regional workflow fixture", "max_usd_nanos": 0, "inputs": {},
                "outputs": {"summary": "summarize"}, "nodes": [{
                    "id": "summarize", "title": "Summarize", "kind": "text", "model": MODEL, "max_usd_nanos": 0,
                    "settings": {"prompt": {"source": "fixed", "value": "Synthetic workflow request."},
                                 "max_output_tokens": {"source": "fixed", "value": 16}},
                }],
            }, 201)
            regional_workflow = post(f"{project_path}/workflows/{workflow['id']}/test-runs{query}",
                                     {"revision": workflow["revision"], "inputs": {}}, 202,
                                     headers=session | {"Idempotency-Key": "workflow-regional-origin"})
        del catalog["cell_processing_regions"]
        original["data_handling"] = {"processing_regions": ["us-east"]}
        path.write_text(json.dumps(catalog))
        with service("unbounded-cell-dispatch", [gateway], stage, dict(env, TOKENCRAFT_PROCESS_ROLE="combined"),
                     lambda: ready(port)):
            blocked = wait_for_status(port, withdrew, auth, "failed", 12)
            assert blocked["upstream"]["error_code"] == "provider_data_handling_blocked"
            workflow_blocked = wait_for_status(port, regional_workflow, session, "failed", 12)
            assert not workflow_blocked["steps"], workflow_blocked
            assert provider.sends == 2 and tools.sends == 0
    print("PASS cell processing boundary, public/private visibility, caller intersection, current/origin workers, and unlocated tools")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-principal-guardrails-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
