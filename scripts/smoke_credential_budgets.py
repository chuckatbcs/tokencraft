"""Verify exact-key budgets, durable alerts, rollover, and concurrent reservations."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory
from threading import Barrier
from urllib.parse import urlencode

from postgres_tools import postgres_bin
from smoke_provider_throttle import database_fixture
from smoke_workflow_contract import assert_private_response, call, command, provision, rehearse, setup_api


def verify(gateway, directory, settings, session, account, project, *, owner):
    _, _, sql = database_fixture(directory, owner)
    query = f"?account_id={account}"
    organization = f"/v1/accounts/{account}/api_keys"
    base = f"/v1/projects/{project}"
    principals = base + "/service-principals"
    client = "credential-budget-fixture"
    scopes = ["requests:submit", "requests:read", "requests:cancel", "usage:read"]
    workload = {"kind": "image", "count": 1, "aspect_ratio": "4:3"}

    with setup_api(gateway, directory, settings) as (port, _), setup_api(gateway, directory, settings) as (peer, _):
        # The servers run without delivery workers. A broad synthetic subscription detects
        # accidental enqueue to a sink that existed before exact-key alerts were introduced.
        sql("""INSERT INTO gateway_webhook_subscriptions
               (id, account_id, project_id, name, destination_id, destination_url, format)
               VALUES ('whs_00000000000000000000000000', :'account', :'project', 'Budget fixture',
                       'fixture', 'https://example.invalid/unused-test-sink', 'budget')""", account=account, project=project)
        contract, _ = call(port, "/openapi.json", 200)
        for route in ("/v1/projects/{project}/keys/{key}/budget", "/v1/accounts/{account_id}/api_keys/{key_id}/budget"):
            methods = contract["paths"][route]
            body = methods["put"]["requestBody"]["content"]["application/json"]["schema"]
            response = methods["get"]["responses"]["200"]["content"]["application/json"]["schema"]
            assert body["$ref"] == "#/components/schemas/CredentialBudgetUpdate"
            assert response["$ref"] == "#/components/schemas/CredentialBudgetView"
        old = contract["paths"]["/v1/projects/{project}/client-budgets/{client_ref}"]["put"]
        assert old["requestBody"]["content"]["application/json"]["schema"]["$ref"] == "#/components/schemas/BudgetUpdate"

        def bearer(token):
            return {"Authorization": "Bearer " + token}

        def create(name, *, selected_scopes=scopes, **fields):
            return call(port, principals + query, 201, method="POST", headers=session, body={
                "name": name, "scopes": selected_scopes, "client_ref": client, "attach": False, **fields,
            })[0]

        def key_path(key):
            return base + f"/keys/{key['id']}/budget" + query

        def rotate(key, expected=201, source=None):
            return call(port, principals + f"/{key['principal_id']}/keys" + query, expected, method="POST", headers=session,
                        body={"source_key_id": (key if source is None else source)["id"], "expires_in_days": 10})[0]

        def get(path, target=port):
            result, headers = call(target, path, 200, headers=session)
            assert_private_response(headers)
            return result

        def alerts(key, *, selected_project=project, selected_account=account, target=peer, before=None):
            params = {"account_id": selected_account, "credential_id": key}
            if selected_project is not None:
                params["project_id"] = selected_project
            if before is not None:
                params["before"] = before
            page = get("/v1/usage/budget-alerts?" + urlencode(params), target)
            assert page["credential_id"] == key and page["project_id"] == selected_project
            return page["alerts"]

        def save(path, revision, limit, period=None, expected=200):
            body = {"expected_revision": revision, "limit_usd_nanos": limit}
            if period is not None:
                body["period"] = period
            return call(port, path, expected, method="PUT", headers=session, body=body)[0]

        def quote(auth, reference=None):
            query = "" if reference is None else f"?client_ref={reference}"
            return call(port, "/v1/quotes/scoped" + query, 200, method="POST", headers=auth,
                        body={"model": "runtime_image", "workload": workload})[0]

        def submit(target, auth, quoted, key, status=202, reference=None):
            body = {"quote_id": quoted["id"], "input": quoted["input"]}
            if reference is not None:
                body["client_ref"] = reference
            return call(target, "/v1/requests", status, method="POST", headers={**auth, "Idempotency-Key": key}, body=body)[0]

        def current(auth):
            result, headers = call(peer, "/v1/key", 200, headers=auth)
            assert_private_response(headers)
            return result["data"]

        def retime(request, unit):
            command(postgres_bin() / "psql", "-Xqw", "-v", "ON_ERROR_STOP=1", "-v", f"request={request}",
                    "-v", f"unit={unit}", owner["DATABASE_URL"], cwd=directory, env=owner, stdin="""
                        UPDATE gateway_requests SET created_at = date_trunc(:'unit', now(), 'UTC') - interval '1 second'
                        WHERE id = :'request';
                    """)

        baseline_key = create("Uncapped credential estimate")
        baseline_quote = quote(bearer(baseline_key["token"]))
        selected, = [row for row in baseline_quote["candidates"] if row["offer_id"] == baseline_quote["selected_offer_id"]]
        estimate = baseline_quote.get("fallback_max_estimated_usd_nanos", selected["estimated_usd_nanos"])
        assert estimate > 0 and "budget" not in current(bearer(baseline_key["token"]))

        first = create("Daily exact key", budget={"period": "daily", "limit_usd_nanos": 2 * estimate})
        path = key_path(first)
        first_auth = bearer(first["token"])
        recent = get(path)
        assert recent["period"] == "daily" and recent["revision"] == 1
        assert recent["credential_id"] == first["id"] and recent["limit_usd_nanos"] == 2 * estimate
        now = datetime.now(timezone.utc)
        midnight = (now + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
        assert datetime.fromisoformat(recent["resets_at"].replace("Z", "+00:00")) == midnight
        call(port, path, 401, headers=first_auth)
        outsider, _, _ = provision(port)
        call(port, path, 404, headers=outsider)
        other_project, _ = call(port, "/v1/projects" + query, 201, method="POST", headers=session, body={"name": "Other budget project"})
        call(port, path.replace(f"/projects/{project}/", f"/projects/{other_project['id']}/"), 404, headers=session)
        save(path, 0, estimate, "daily", expected=409)
        save(path, 1, -1, "daily", expected=400)
        assert get(path)["remaining_usd_nanos"] == str(2 * estimate)

        quoted = quote(first_auth)
        original_key = token_hex(16)
        original = submit(port, first_auth, quoted, original_key)
        sibling = rotate(first)
        sibling_auth = bearer(sibling["token"])
        sibling_path = key_path(sibling)
        assert get(sibling_path)["limit_usd_nanos"] == 2 * estimate
        assert get(sibling_path)["reserved_usd_nanos"] == "0"
        assert current(first_auth)["budget"]["reserved_usd_nanos"] == str(estimate)
        assert submit(peer, sibling_auth, quoted, original_key, 200) == original
        assert get(sibling_path)["reserved_usd_nanos"] == "0"
        rotate(first, 404, source=baseline_key)  # A different principal cannot supply the budget.

        race = Barrier(2, timeout=5)

        def reserve(target):
            race.wait()
            return submit(target, first_auth, quoted, token_hex(16), (202, 409))

        with ThreadPoolExecutor(max_workers=2) as workers:
            results = list(workers.map(reserve, (port, peer)))
        admitted, = [item for item in results if "id" in item]
        denied, = [item for item in results if "error" in item]
        assert denied["error"]["code"] == "credential_budget_exceeded"
        assert get(path, peer)["reserved_usd_nanos"] == str(2 * estimate)
        assert current(first_auth)["budget"]["remaining_usd_nanos"] == "0"
        recorded = alerts(first["id"])
        assert {row["threshold_percent"] for row in recorded} == {80, 100}
        assert all(row["scope"] == "credential" and row["subject_ref"] == first["id"]
                   and row["credential_client_ref"] == client and row["budget_revision"] == 1
                   and row["reserved_usd_nanos"] == str(2 * estimate) and row["resets_at"] == recent["resets_at"]
                   for row in recorded), recorded
        assert alerts(first["id"], before=f"{recorded[0]['recorded_at']}~{recorded[0]['id']}") == recorded[1:]
        assert alerts(sibling["id"]) == []
        assert alerts(first["id"], selected_project=other_project["id"]) == []
        project_feed = "/v1/usage/budget-alerts" + query + f"&project_id={project}"
        assert get(project_feed)["alerts"] == recorded
        exact_feed = project_feed + f"&credential_id={first['id']}"
        call(port, exact_feed, 401, headers=first_auth)
        call(port, exact_feed, 404, headers=outsider)
        call(port, "/v1/usage/budget-alerts" + query + f"&credential_id={first['id']}", 400, headers=session)

        shared = principals + f"/{first['principal_id']}/budget" + query
        save(shared, 0, 2 * estimate, "lifetime")
        assert submit(peer, sibling_auth, quote(sibling_auth), token_hex(16), 409)["error"]["code"] == "principal_budget_exceeded"
        call(peer, admitted["status_url"] + "/cancel", 200, method="POST", headers=first_auth, body={})
        assert get(path)["reserved_usd_nanos"] == str(estimate)
        sibling_request = submit(peer, sibling_auth, quote(sibling_auth), token_hex(16))
        assert get(sibling_path)["reserved_usd_nanos"] == str(estimate)
        assert get(path)["reserved_usd_nanos"] == str(estimate)
        save(shared, 1, None)

        # Tightening the cap applies to new admissions without changing a prior receipt.
        zero = save(path, 1, 0)
        assert zero["remaining_usd_nanos"] == "0" and zero["reserved_usd_nanos"] == str(estimate)
        assert submit(peer, first_auth, quoted, original_key, 200) == original
        assert submit(peer, first_auth, quote(first_auth), token_hex(16), 409)["error"]["code"] == "credential_budget_exceeded"

        retime(original["id"], "week")
        assert get(path)["reserved_usd_nanos"] == "0"
        weekly = save(path, 2, estimate, "weekly")
        assert weekly["reserved_usd_nanos"] == "0"
        monday = midnight + timedelta(days=6 - now.weekday())
        assert datetime.fromisoformat(weekly["resets_at"].replace("Z", "+00:00")) == monday
        lifetime = save(path, 3, estimate, "lifetime")
        assert lifetime["resets_at"] is None and lifetime["reserved_usd_nanos"] == str(estimate)
        assert submit(port, first_auth, quote(first_auth), token_hex(16), 409)["error"]["code"] == "credential_budget_exceeded"
        retime(original["id"], "month")
        monthly = save(path, 4, estimate, "monthly")
        assert monthly["reserved_usd_nanos"] == "0" and monthly["resets_at"] is not None

        limited = create("Metadata without Usage", selected_scopes=["requests:submit"], budget={"period": "lifetime", "limit_usd_nanos": 0})
        metadata = current(bearer(limited["token"]))
        assert metadata["budget"] == {"period": "lifetime", "limit_usd_nanos": 0, "resets_at": None}
        assert "monthly_usage" not in metadata
        assert submit(port, bearer(limited["token"]), quote(bearer(limited["token"])), token_hex(16), 409)["error"]["code"] == "credential_budget_exceeded"

        management, _ = call(port, base + "/management-keys" + query, 201, method="POST",
                             headers={**session, "Idempotency-Key": token_hex(16)}, body={
                                 "name": "Budget rotation", "access": "read_write", "client_ref": client,
                                 "allowed_scopes": scopes, "expires_in_days": 5,
                             })
        managed_path = "/v1/management/inference-keys"
        managed_h = {**bearer(management["token"]), "Idempotency-Key": token_hex(16)}
        managed_body = {"name": "Managed cap", "scopes": scopes, "budget": {"period": "weekly", "limit_usd_nanos": estimate}}
        before, _ = call(port, managed_path, 200, headers=managed_h)
        call(port, managed_path, 400, method="POST", headers=managed_h,
             body={**managed_body, "budget": {"period": "weekly", "limit_usd_nanos": -1}})
        assert call(port, managed_path, 200, headers=managed_h)[0] == before
        assert command(postgres_bin() / "psql", "-XqwAt", "-v", "ON_ERROR_STOP=1", "-v", f"project={project}",
                       owner["DATABASE_URL"], cwd=directory, env=owner,
                       stdin="SELECT count(*) FROM gateway_service_principals WHERE project_id = :'project' AND name = 'Managed cap';") == "0"
        managed, _ = call(port, managed_path, 201, method="POST", headers=managed_h, body=managed_body)
        managed_snapshot = get(key_path(managed))
        assert managed_snapshot["period"] == "weekly" and managed_snapshot["limit_usd_nanos"] == estimate
        recovered, _ = call(port, managed_path, 200, method="POST", headers=managed_h, body=managed_body)
        assert recovered == {field: value for field, value in managed.items() if field != "token"}
        call(port, managed_path, 409, method="POST", headers=managed_h,
             body={**managed_body, "budget": {"period": "weekly", "limit_usd_nanos": 2 * estimate}})
        replacement, _ = call(port, f"/v1/management/inference-keys/{sibling['id']}/rotate", 201, method="POST",
                              headers={**bearer(management["token"]), "Idempotency-Key": token_hex(16)}, body={})
        inherited = get(key_path(replacement))
        assert inherited["limit_usd_nanos"] == 2 * estimate and inherited["reserved_usd_nanos"] == "0"
        call(port, sibling_request["status_url"] + "/cancel", 200, method="POST", headers=sibling_auth, body={})
        assert get(sibling_path)["reserved_usd_nanos"] == "0"

        legacy, _ = call(port, organization, 200, method="POST", headers=session, body={"title": "Account key cap"})
        legacy_auth = bearer(legacy["secret"])
        legacy_path = organization + f"/{legacy['api_key']['id']}/budget"
        assert get(legacy_path)["limit_usd_nanos"] is None
        save(legacy_path, 0, estimate, "lifetime")
        legacy_quote = quote(legacy_auth, "customer-one")
        submit(port, legacy_auth, legacy_quote, token_hex(16), reference="customer-one")
        second_quote = quote(legacy_auth, "customer-two")
        assert submit(peer, legacy_auth, second_quote, token_hex(16), 409,
                      reference="customer-two")["error"]["code"] == "credential_budget_exceeded"
        assert get(legacy_path)["reserved_usd_nanos"] == str(estimate)
        assert current(legacy_auth)["budget"]["remaining_usd_nanos"] == "0"
        account_alerts = alerts(legacy["api_key"]["id"], selected_project=None)
        assert {row["threshold_percent"] for row in account_alerts} == {80, 100}
        assert all(row["subject_ref"] == legacy["api_key"]["id"] and row["resets_at"] is None
                   and row["period"] == "lifetime" and "credential_client_ref" not in row for row in account_alerts)
        assert get("/v1/usage/budget-alerts" + query)["alerts"] == []

        revised = create("Revised exact cap", budget={"period": "lifetime", "limit_usd_nanos": 5 * estimate})
        revised_auth = bearer(revised["token"])
        revised_quote = quote(revised_auth)
        for _ in range(4):
            submit(port, revised_auth, revised_quote, token_hex(16))
        warning, = alerts(revised["id"])
        assert warning["threshold_percent"] == 80 and warning["reserved_usd_nanos"] == str(4 * estimate)
        submit(port, revised_auth, revised_quote, token_hex(16))
        old_alerts = alerts(revised["id"])
        assert old_alerts[0]["threshold_percent"] == 100 and old_alerts[0]["reserved_usd_nanos"] == str(5 * estimate)
        assert old_alerts[1:] == [warning]
        save(key_path(revised), 1, 6 * estimate)
        nonce = token_hex(16)
        revised_quote = quote(revised_auth)
        accepted = submit(peer, revised_auth, revised_quote, nonce)
        assert submit(port, revised_auth, revised_quote, nonce, 200) == accepted
        changed = alerts(revised["id"])
        assert len(changed) == 4 and changed[2:] == old_alerts
        assert {row["threshold_percent"] for row in changed[:2]} == {80, 100}
        assert all(row["budget_revision"] == 2 and row["reserved_usd_nanos"] == str(6 * estimate) for row in changed[:2])
        assert sql("""SELECT count(*) FROM gateway_webhook_deliveries d JOIN gateway_budget_alerts a ON a.id = d.budget_alert_id
                      WHERE a.account_id = :'account' AND a.scope = 'credential'""", account=account) == "0"
        call(port, base + f"/keys/{first['id']}" + query, 204, method="DELETE", headers=session)
        call(port, path, 404, headers=session)
        call(port, "/v1/key", 401, headers=first_auth)
        assert alerts(first["id"]) == recorded  # Historical alerts outlive the credential and later cap changes.
    print("PASS exact budgets and private alerts, atomic reservation, rollover, revision replay, rotation and revocation")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-credential-budgets-") as work:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(work),
                 verification=verify, with_owner=True)
