"""Verify reviewed same-organization policy promotion using disposable PostgreSQL."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory
from urllib.parse import urlencode

from smoke_account_usage import project_fixture_database
from smoke_workflow_contract import assert_private_response, call, provision, rehearse, setup_api


def verify(gateway, directory, settings, session, account, target):
    sql, _, _ = project_fixture_database(directory, settings)
    account_query = "?" + urlencode({"account_id": account})
    source_connection = "openrouter/openai_compatible_chat/fixture-partner"
    target_connection = "self_hosted/openai_compatible_chat/fixture-chat"

    with setup_api(gateway, directory, settings) as (port, _):
        def project(name):
            return call(port, "/v1/projects" + account_query, 201, method="POST", headers=session, body={"name": name})[0]["id"]

        source = project("Staging")
        unset = project("Unset")
        outside_session, outside_account, outside_project = provision(port)

        def policy_query(id=None):
            return "?" + urlencode({"account_id": account, **({"project_id": id} if id else {})})

        def update(id, rev, policy):
            return call(port, "/v1/routing-policy" + policy_query(id), 200, method="PUT", headers=session,
                        body={"expected_revision": rev, "policy": policy})[0]["revision"]

        def current(id=None):
            return call(port, "/v1/routing-policy" + policy_query(id), 200, headers=session)[0]

        def access(id, rev, connection, change):
            return call(port, "/v1/provider-access" + policy_query(id), 200, method="PUT", headers=session,
                        body={"expected_revision": rev, "connection_id": connection, "change": change})[0]["revision"]

        def snapshot():
            return sql("""
                SELECT (SELECT count(*) FROM gateway_routing_policies WHERE account_id = :'account' AND project_id = :'target'),
                       (SELECT count(*) FROM account_audit_logs WHERE account_id = :'account' AND target_id = :'target'
                        AND event = 'gateway_routing_policy_changed'),
                       (SELECT count(*) FROM gateway_requests WHERE account_id = :'account')
            """, account=account, target=target)

        def preview(source_id=source, target_id=target, organizer=account, auth=session, expected=200):
            path = f"/v1/projects/{target_id}/routing-policy/promotion/preview?" + urlencode({"account_id": organizer})
            result, headers = call(port, path, expected, method="POST", headers=auth, body={"source_project_id": source_id})
            assert_private_response(headers)
            return result

        def apply(review, *, expected=200, auth=session, **changes):
            body = {"source_project_id": review["source"]["project_id"], "expected_source_revision": review["source"]["revision"],
                    "expected_target_revision": review["target"]["revision"], "review_token": review["review_token"], **changes}
            path = f"/v1/projects/{target}/routing-policy/promotion" + account_query
            result, headers = call(port, path, expected, method="PUT", headers=auth, body=body)
            assert_private_response(headers)
            return result

        assert access(None, 0, target_connection, {"kind": "share", "projects": [target]}) == 1
        staging = {
            "defaults": {"max_relative_error_bps": 800, "max_total_usd_nanos": 2_000_000},
            "limits": {"max_total_usd_nanos": 5_000_000}, "route_ranking": "recent_reliability",
            "chat_provider_routing": {"sort": "latency", "enforce": False},
            "min_quality": 7, "advisor_enabled": True, "min_usage_accounts": 7,
            "output_defaults": {"image_to_video": {"format": "mp4"}},
            "preferred_providers": ["openrouter"], "monthly_estimated_budget_usd_nanos": 50_000_000,
            "data_requirements": {"max_retention_seconds": 43200},
            "chat_content_rules": [{"id": "staging", "pattern": "staging-secret-sentinel"}],
        }
        production = {
            "defaults": {"max_total_usd_nanos": 1_000_000}, "limits": {"max_total_usd_nanos": 1_500_000},
            "allowed_providers": ["self_hosted"], "preferred_providers": ["self_hosted"], "route_ranking": "price",
            "monthly_estimated_budget_usd_nanos": 30_000_000, "active_request_limits": {"total": 1},
            "data_requirements": {"max_retention_seconds": 3600},
            "chat_content_rules": [{"id": "production", "pattern": "production-secret-sentinel"}],
        }
        assert update(source, 0, staging) == 1
        assert update(target, 0, production) == 1
        assert access(source, 1, source_connection, {"kind": "exclude", "excluded": True}) == 2
        assert access(target, 1, target_connection, {"kind": "exclude", "excluded": True}) == 2
        compute, _ = call(port, "/v1/compute-providers" + policy_query(target), 200, method="PUT", headers=session,
                          body={"binding": "fixture-chat", "order": ["standby", "primary"], "expected_revision": 2})
        assert compute == 3

        preview(source_id=target, expected=400)
        preview(source_id=unset, expected=409)
        preview(source_id=outside_project, expected=404)
        preview(target_id=outside_project, expected=404)
        preview(organizer=outside_account, auth=outside_session, expected=404)
        preview(auth={}, expected=401)
        alias = {"email": f"promotion-admin-{token_hex(6)}@example.test", "password": token_hex(24)}
        invitation, _ = call(port, f"/v1/accounts/{account}/invitations", 200, method="POST", headers=session,
                             body={"email": alias["email"], "role": "admin"})
        _, headers = call(port, "/v1/auth/signup", 201, method="POST", body={**alias, "invitation": invitation["code"]})
        second_admin = {"Cookie": headers["Set-Cookie"].split(";", 1)[0]}

        before = snapshot()
        first = preview()
        assert first["source"]["revision"] == 2 and first["target"]["revision"] == 3
        assert first["review_token"].startswith("rpr_")
        fields = {change["field"] for change in first["changes"]}
        assert fields == {"defaults", "output_defaults", "route_ranking", "chat_provider_routing", "min_quality", "min_usage_accounts", "advisor_enabled"}
        assert "secret-sentinel" not in str(first) and source_connection not in str(first)
        assert preview(auth=second_admin)["changes"] == first["changes"]
        apply(first, auth=second_admin, expected=409)
        apply(first, review_token=first["review_token"] + "x", expected=409)
        assert snapshot() == before
        assert update(source, 2, {**staging, "min_quality": 8}) == 3
        stale_source = apply(first, expected=409)
        assert "source" in stale_source["error"]["message"]
        second = preview()
        assert update(target, 3, {**production, "monthly_estimated_budget_usd_nanos": 31_000_000}) == 4
        stale_target = apply(second, expected=409)
        assert "target" in stale_target["error"]["message"]

        reviewed = preview()
        source_before, target_before, organization_before = current(source), current(target), current()
        before = list(map(int, snapshot().split("|")))
        with ThreadPoolExecutor(max_workers=2) as tasks:
            outcomes = list(tasks.map(lambda _: apply(reviewed, expected=(200, 409)), range(2)))
        [result] = [entry for entry in outcomes if "revision" in entry]
        assert result["project_id"] == target and result["revision"] == 5 and result["changes"] == reviewed["changes"]
        target_after = current(target)
        assert target_after["revision"] == 5
        for change in reviewed["changes"]:
            if change["field"] == "defaults":
                assert {key: target_after["policy"]["defaults"].get(key) for key in change["proposed"]} == change["proposed"]
            else:
                assert target_after["policy"][change["field"]] == change["proposed"]
        for field, value in target_before["policy"].items():
            if field not in fields:
                assert target_after["policy"].get(field) == value, field
        assert target_after["policy"]["excluded_connections"] == [target_connection]
        assert target_after["policy"]["defaults"]["max_total_usd_nanos"] == 1_000_000
        assert target_after["policy"]["compute_order"] == {"fixture-chat": ["standby", "primary"]}
        assert current(source) == source_before and current() == organization_before
        assert list(map(int, snapshot().split("|"))) == [before[0] + 1, before[1] + 1, before[2]]
        empty = preview()
        assert empty["changes"] == [] and empty["review_token"] is None and empty["expires_at"] is None
        apply(reviewed, expected=409)
        assert current(target)["revision"] == 5
    print("PASS reviewed routing promotion protects scope, both revisions, target-owned settings and the audit transaction")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-routing-promotion-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
