"""Exercise organization credential lifetime with the restricted PostgreSQL gateway role."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from tempfile import TemporaryDirectory

from postgres_tools import hold_database_locks
from smoke_cell_faults import eventually
from smoke_current_api_key import bearer
from smoke_provider_throttle import database_fixture
from smoke_workflow_contract import assert_private_response, call, provision, rehearse, setup_api


def verify(gateway, directory, settings, session, account, project, *, owner):
    psql, pg_env, sql = database_fixture(directory, owner)
    path = f"/v1/organizations/{account}/key-lifetime"
    inventory = f"/v1/organizations/{account}/credential-inventory?review=lifetime_blocked"
    project_base = f"/v1/projects/{project}"
    scope = f"?account_id={account}"

    with setup_api(gateway, directory, settings) as (port, _):
        def request(path, status=200, *, auth=session, **settings):
            return call(port, path, status, headers=auth, **settings)[0]

        def account_key(name, *, target=account, auth=session):
            issued = request(f"/v1/accounts/{target}/api_keys", auth=auth, method="POST", body={"title": name})
            return issued["api_key"], bearer(issued["secret"])

        def project_key(name, *, base=project_base):
            issued = request(base + "/service-principals" + scope, 201, method="POST", body={
                "name": name, "scopes": ["requests:submit", "requests:read", "usage:read"], "expires_in_days": 90,
            })
            return issued, bearer(issued["token"])

        def management_key(name, nonce):
            issued = request(project_base + "/management-keys" + scope, 201, method="POST", auth={
                **session, "Idempotency-Key": nonce,
            }, body={"name": name, "purpose": "chat_presets", "access": "read_only", "expires_in_days": 90})
            return issued, bearer(issued["token"])

        def update(expected, days, status=200):
            return request(path, status, method="PUT", body={"expected_revision": expected, "maximum_days": days})

        def assert_policy(revision, days):
            policy, headers = call(port, path, 200, headers=session)
            assert_private_response(headers)
            assert policy == {"account_id": account, "revision": revision, "maximum_days": days}, policy
            return policy

        old_account, account_auth = account_key("Indefinite organization fixture")
        old_project, project_auth = project_key("Original project fixture")
        old_manager, management_auth = management_key("Original management fixture", "lifetime-old-management")
        second = request("/v1/projects" + scope, 201, method="POST", body={"name": "Another project fixture"})
        second_project, second_auth = project_key("Sibling project fixture", base=f"/v1/projects/{second['id']}")
        foreign_session, foreign_account, _ = provision(port)
        _, foreign_auth = account_key("Foreign organization fixture", target=foreign_account, auth=foreign_session)

        assert old_account["expires_at"] is None
        assert_policy(0, None)
        request(path, 401, auth=account_auth)
        request(path, (403, 404), auth=foreign_session)
        request(path + "?preview_days=0", 400)
        request(path, 422, method="PUT", body={"expected_revision": 0})
        preview = request(path + "?preview_days=7")["preview"]
        assert preview == {"maximum_days": 7, "as_of": preview["as_of"], "account_keys": 1,
                           "project_keys": 2, "management_keys": 1}, preview
        assert_policy(0, None)
        for auth in (account_auth, project_auth, second_auth, foreign_auth):
            request("/v1/key", auth=auth)
        request("/v1/management/presets", auth=management_auth)

        quote = request("/v1/quotes/scoped", auth=project_auth, method="POST", body={
            "model": "runtime_image", "workload": {"kind": "image", "count": 1, "aspect_ratio": "4:3"},
        })
        # The read-only JWT/key check sees the old cap before the concurrent transaction commits.
        # Admission must acquire a current account fence and reject that in-flight credential.
        with ThreadPoolExecutor(max_workers=1) as callers:
            with hold_database_locks((*psql, "-q", "-v", f"account={account}"), directory, pg_env, """
                UPDATE accounts SET gateway_key_lifetime_days = 7 WHERE id = :'account';
            """, commit=True):
                pending = callers.submit(request, "/v1/requests", 401, method="POST", auth={
                    **project_auth, "Idempotency-Key": "lifetime-admission-fence",
                }, body={"quote_id": quote["id"], "input": quote["input"]}, timeout=5)
                eventually(lambda: sql("""SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                    WHERE wait_event_type = 'Lock' AND query ILIKE '%FOR SHARE%'
                      AND query ILIKE '%FROM accounts%')""") == "t", "admission waits for lifetime policy writer")
            pending.result(timeout=5)
        sql("UPDATE accounts SET gateway_key_lifetime_days = NULL WHERE id = :'account'", account=account)

        assert update(0, 7) == assert_policy(1, 7)
        assert update(0, 7) == assert_policy(1, 7)
        update(0, 14, 409)
        for auth in (account_auth, project_auth, second_auth):
            request("/v1/key", 401, auth=auth)
        request("/v1/management/presets", 401, auth=management_auth)
        request("/v1/key", auth=foreign_auth)
        blocked = request(inventory)["credentials"]
        assert {row["id"] for row in blocked} == {old_account["id"], old_project["id"], second_project["id"], old_manager["id"]}
        assert all(row["status"] == "active" and row["lifetime_policy_blocked"] for row in blocked)

        new_account, new_account_auth = account_key("Capped organization fixture")
        new_project, new_project_auth = project_key("Capped project fixture")
        new_manager, new_manager_auth = management_key("Capped management fixture", "lifetime-new-management")
        for table, issued in (("api_keys", new_account), ("gateway_project_keys", new_project),
                              ("gateway_management_keys", new_manager)):
            # Table identifiers come only from the fixed tuple above.
            assert sql(f"""SELECT expires_at - created_at = interval '168 hours'
                          AND expires_at = :'expiry'::timestamptz FROM {table} WHERE id = :'id'""",
                       id=issued["id"], expiry=issued["expires_at"]) == "t"
        for auth in (new_account_auth, new_project_auth):
            request("/v1/key", auth=auth)
        request("/v1/management/presets", auth=new_manager_auth)

        assert update(1, None) == assert_policy(2, None)
        assert request(inventory)["credentials"] == []
        for auth in (account_auth, project_auth, second_auth, new_account_auth, new_project_auth):
            request("/v1/key", auth=auth)
        for auth in (management_auth, new_manager_auth):
            request("/v1/management/presets", auth=auth)
        assert sql("SELECT count(*) FROM gateway_project_keys WHERE id = :'id' AND expires_at = :'expiry'::timestamptz",
                   id=new_project["id"], expiry=new_project["expires_at"]) == "1"

    print("PASS lifetime preview, isolated organization policy, three key families, concurrent admission, and recovery")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-key-lifetime-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify, with_owner=True)
