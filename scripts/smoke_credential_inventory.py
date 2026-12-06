"""Exercise evidence and access for the organization credential inventory."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from json import dumps
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory
from urllib.parse import urlencode

from postgres_tools import hold_database_locks
from smoke_cell_faults import eventually
from smoke_current_api_key import bearer, read_key
from smoke_provider_throttle import database_fixture
from smoke_workflow_contract import assert_private_response, call, provision, rehearse, setup_api


def verify(gateway, directory, settings, owner_session, account, project, *, owner):
    psql, pg_env, sql = database_fixture(directory, owner)
    scope = f"?account_id={account}"
    base = f"/v1/projects/{project}"
    inventory = f"/v1/organizations/{account}/credential-inventory"

    with setup_api(gateway, directory, settings) as (port, _):
        def read(expected_status=200, *, auth=owner_session, target=inventory, **filters):
            result, headers = call(port, target + ("?" + urlencode(filters) if filters else ""), expected_status, headers=auth)
            assert_private_response(headers)
            return result

        schema, _ = call(port, "/openapi.json", 200)
        endpoint = schema["paths"]["/v1/organizations/{account}/credential-inventory"]["get"]
        assert endpoint["security"] == [{"session_cookie": []}] and "post" not in schema["paths"]["/v1/organizations/{account}/credential-inventory"]
        for name in ("kind", "status", "review"):
            param = next(param for param in endpoint["parameters"] if param["name"] == name)
            component = param["schema"].get("$ref")
            if component:
                assert component.split("/")[-1] in schema["components"]["schemas"]

        def account_key(account_id, session, label):
            return call(port, f"/v1/accounts/{account_id}/api_keys", 200, method="POST",
                        headers=session, body={"title": label})[0]

        account_issued = account_key(account, owner_session, "Organization caller")
        account_id = account_issued["api_key"]["id"]
        account_auth = bearer(account_issued["secret"])

        def account_activity():
            # The opportunistic write can skip an individual authorization under load.
            read_key(port, account_auth)
            return any(row["last_activity_at"] for row in read(kind="account")["credentials"] if row["id"] == account_id)

        eventually(account_activity, "account credential use is stamped")
        call(port, f"/v1/accounts/{account}/api_keys/{account_id}/budget", 200, method="PUT", headers=owner_session,
             body={"expected_revision": 0, "limit_usd_nanos": 0, "period": "weekly"})

        def project_key(label):
            return call(port, base + "/service-principals" + scope, 201, method="POST", headers=owner_session,
                        body={"name": label, "client_ref": "inventory-fixture", "scopes": ["requests:submit"], "attach": False})[0]

        active = project_key("Exact activity")
        sibling = project_key("No exact activity")
        expired = project_key("Expired synthetic key")
        project_auth = bearer(active["token"])
        quote, _ = call(port, "/v1/quotes/scoped?client_ref=inventory-fixture", 200, method="POST", headers=project_auth,
                        body={"model": "runtime_image", "workload": {"kind": "image", "count": 1, "aspect_ratio": "4:3"}})
        receipt, _ = call(port, "/v1/requests", 202, method="POST",
                          headers={**project_auth, "Idempotency-Key": "inventory-exact-admission"},
                          body={"quote_id": quote["id"], "input": quote["input"], "client_ref": "inventory-fixture"})
        observed_at = sql(
            "SELECT to_json(created_at) FROM gateway_requests WHERE id = :'id'",
            id=receipt["status_url"].split("?")[0].rsplit("/", 1)[-1],
        )
        assert observed_at
        sql("UPDATE gateway_service_principals SET revoked_at = clock_timestamp() WHERE id = :'id'", id=sibling["principal_id"])
        sql("""UPDATE gateway_project_keys SET created_at = clock_timestamp() - interval '2 days',
               expires_at = clock_timestamp() - interval '1 day' WHERE id = :'id'""", id=expired["id"])

        management = call(port, base + "/management-keys" + scope, 201, method="POST",
                          headers={**owner_session, "Idempotency-Key": "inventory-preset-automation"},
                          body={"name": "Scoped presets", "purpose": "chat_presets", "access": "read_write"})[0]
        inference_manager = call(port, base + "/management-keys" + scope, 201, method="POST",
                                 headers={**owner_session, "Idempotency-Key": "inventory-inference-automation"},
                                 body={"name": "Scoped inference management", "access": "read_write",
                                       "allowed_scopes": ["requests:read"]})[0]
        preset_auth = bearer(management["token"])
        management_auth = bearer(inference_manager["token"])

        def management_stamp(key):
            return sql("SELECT coalesce(last_used_at::text, '') FROM gateway_management_keys WHERE id = :'id'", id=key["id"])

        call(port, "/v1/management/inference-keys", 403, headers=preset_auth)
        call(port, "/v1/management/presets/not-a-saved-preset", 404, headers=preset_auth)
        assert not management_stamp(management)
        with hold_database_locks(psql, directory, pg_env,
                                 "LOCK TABLE gateway_management_keys IN SHARE MODE;"):
            call(port, "/v1/management/presets", 200, headers=preset_auth)
            assert not management_stamp(management)
        eventually(lambda: call(port, "/v1/management/presets", 200, headers=preset_auth) and management_stamp(management),
                   "successful preset authorization is observable")
        first_stamp = management_stamp(management)
        call(port, "/v1/management/presets", 200, headers=preset_auth)
        assert management_stamp(management) == first_stamp
        issued, _ = call(port, "/v1/management/inference-keys", 201, method="POST",
                         headers={**management_auth, "Idempotency-Key": "inventory-observed-management-issue"},
                         body={"name": "Delegated fixture", "scopes": ["requests:read"]})
        eventually(lambda: management_stamp(inference_manager), "successful inference management write is observable")
        outsider, foreign_account, foreign_project = provision(port)
        foreign_key = account_key(foreign_account, outsider, "Foreign organization caller")
        read(404, auth=outsider)
        read(404, target=f"/v1/organizations/{foreign_account}/credential-inventory")
        read(401, auth=account_auth)
        read(401, auth=project_auth)
        read(401, auth=bearer(management["token"]))
        read(403, auth={**owner_session, "Authorization": "Bearer " + management["token"]})
        read(400, auth={**owner_session, "X-TokenCraft-Client-Ref": "inventory-fixture"})
        read(400, before="invalid")
        read(400, limit=51)
        read(400, inactivity_days=0)
        read(400, expiry_days=366)
        assert read(project_id=foreign_project)["credentials"] == []

        rows = read()["credentials"]
        by_id = {key["id"]: key for key in rows}
        expected = {account_id, active["id"], sibling["id"], expired["id"], management["id"], inference_manager["id"], issued["id"]}
        assert set(by_id) == expected and foreign_key["api_key"]["id"] not in by_id
        assert by_id[account_id]["activity_source"] == "account_key_stamp"
        assert by_id[account_id]["last_activity_at"] is not None
        assert by_id[account_id]["expires_at"] is None
        assert by_id[account_id]["budget"] == {"limit_usd_nanos": 0, "revision": 1, "period": "weekly"}
        assert by_id[active["id"]]["activity_source"] == "gateway_admission"
        assert datetime.fromisoformat(by_id[active["id"]]["last_activity_at"].replace("Z", "+00:00")) == datetime.fromisoformat(observed_at.strip('"'))
        assert by_id[active["id"]]["client_ref"] == "inventory-fixture"
        assert by_id[sibling["id"]]["last_activity_at"] is None
        assert by_id[sibling["id"]]["status"] == "revoked"
        assert by_id[sibling["id"]]["revoked_at"] is None and by_id[sibling["id"]]["principal_revoked_at"]
        assert by_id[expired["id"]]["status"] == "expired"
        assert by_id[management["id"]]["activity_source"] == "management_operation_stamp"
        assert by_id[management["id"]]["last_activity_at"] and by_id[management["id"]]["budget"] is None
        assert by_id[management["id"]]["activity_recency"] == "observed_recently"
        assert by_id[issued["id"]]["activity_recency"] == "no_evidence"
        assert by_id[management["id"]]["management_purpose"] == "chat_presets"
        assert by_id[management["id"]]["management_access"] == "read_write"
        serialized = dumps(rows)
        assert all(secret not in serialized for secret in (account_issued["secret"], active["token"], management["token"]))
        assert all(not {"token", "secret", "key_hash", "result", "input"} & row.keys() for row in rows)
        assert [entry["id"] for entry in read(has_budget="true")["credentials"]] == [account_id]
        assert set(entry["id"] for entry in read(project_id=project, has_budget="false")["credentials"]) == {
            active["id"], sibling["id"], expired["id"], issued["id"],
        }
        assert [entry["id"] for entry in read(kind="project", status="revoked")["credentials"]] == [sibling["id"]]
        assert [entry["id"] for entry in read(status="expired")["credentials"]] == [expired["id"]]
        assert [entry["id"] for entry in read(expires_before=(datetime.now(timezone.utc) + timedelta(days=1)).date().isoformat())["credentials"]] == [expired["id"]]
        assert [entry["id"] for entry in read(review="no_activity_evidence")["credentials"]] == [issued["id"]]
        assert [entry["id"] for entry in read(review="no_expiry")["credentials"]] == [account_id]
        assert {entry["id"] for entry in read(review="no_budget")["credentials"]} == {active["id"], issued["id"]}
        assert read(review="older_observation", inactivity_days=7)["credentials"] == []
        sql("""UPDATE gateway_management_keys SET created_at = clock_timestamp() - interval '120 days',
                last_used_at = clock_timestamp() - interval '45 days', expires_at = clock_timestamp() + interval '3 days'
                WHERE id = :'id'""", id=management["id"])
        old = read(review="older_observation", inactivity_days=30)
        assert [row["id"] for row in old["credentials"]] == [management["id"]]
        assert old["credentials"][0]["activity_recency"] == "older_observation"
        assert (datetime.fromisoformat(old["as_of"]) - datetime.fromisoformat(old["inactive_before"])).days == 30
        assert read(review="older_observation", inactivity_days=60)["credentials"] == []
        assert [row["id"] for row in read(review="expiring", expiry_days=7)["credentials"]] == [management["id"]]
        assert read(review="expiring", expiry_days=2)["credentials"] == []
        assert set(row["id"] for row in read(review="older_observation", inactivity_days=30, status="revoked")["credentials"]) == set()
        exact, _ = call(port, base + f"/management-keys{scope}&credential_id={management['id']}", 200, headers=owner_session)
        assert [entry["id"] for entry in exact["keys"]] == [management["id"]] and exact["next_before"] is None
        call(port, base + f"/management-keys{scope}&credential_id={management['id']}&before={inference_manager['id']}",
             400, headers=owner_session)
        exact_outside, _ = call(port, f"/v1/projects/{foreign_project}/management-keys?account_id={foreign_account}"
                                f"&credential_id={management['id']}", 200, headers=outsider)
        assert exact_outside["keys"] == []
        assert sql("""SELECT has_column_privilege('tokencraft_runtime', 'gateway_management_keys', 'last_used_at', 'UPDATE')
            AND NOT has_column_privilege('tokencraft_runtime', 'gateway_management_keys', 'key_hash', 'UPDATE')""") == "t"

        # A cursor must advance even when two different credential types share a creation time.
        sql("""UPDATE api_keys SET created_at = coalesce((SELECT created_at FROM gateway_management_keys WHERE id = :'management'), created_at)
               WHERE id = :'id'""", id=account_id, management=management["id"])
        ordered_ids = [entry["id"] for entry in read()["credentials"]]
        page = read(limit=1)
        seen = []
        while True:
            seen += [entry["id"] for entry in page["credentials"]]
            if not page["next_before"]:
                break
            assert len(seen) < len(expected)
            page = read(limit=1, before=page["next_before"])
        assert seen == ordered_ids and set(seen) == expected

        other_user = sql("SELECT user_id FROM account_members WHERE account_id = :'account' AND role = 'owner'",
                         account=foreign_account)
        sql("""INSERT INTO account_members (id, account_id, user_id, role)
               VALUES (:'id', :'account', :'user', 'member')""",
            id="mem_0" + token_hex(13)[:25], account=account, user=other_user)
        read(403, auth=outsider)
        sql("UPDATE account_members SET role = 'admin' WHERE account_id = :'account' AND user_id = :'user'",
            account=account, user=other_user)
        assert {row["id"] for row in read(auth=outsider)["credentials"]} == expected
        with ThreadPoolExecutor(max_workers=1) as pool:
            with hold_database_locks(psql, directory, pg_env, "LOCK TABLE gateway_management_keys IN ACCESS EXCLUSIVE MODE;"):
                waiting = pool.submit(read, 403, auth=outsider)
                eventually(lambda: sql("""SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                     WHERE wait_event_type = 'Lock' AND query LIKE 'WITH credentials AS%')""") == "t",
                           "credential inventory waits after the initial role check")
                sql("UPDATE account_members SET role = 'member' WHERE account_id = :'account' AND user_id = :'user'",
                    account=account, user=other_user)
            waiting.result(timeout=5)
    print("PASS admin-only credential safety, exact scoped management observations, risk filters, paging, and demotion fence")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-credential-inventory-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify, with_owner=True)
