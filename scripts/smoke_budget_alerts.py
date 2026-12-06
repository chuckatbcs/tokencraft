"""Verify durable scoped budget alerts across concurrent API replicas."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory
from threading import Barrier
from urllib.parse import urlencode

from postgres_tools import postgres_bin
from smoke_provider_throttle import database_fixture
from smoke_workflow_contract import assert_private_response, call, command, provision, rehearse, setup_api


def verify(gateway, directory, settings, session, account, project, *, owner):
    _, _, db = database_fixture(directory, settings)
    assert db("SELECT has_table_privilege(current_user, 'gateway_budget_alerts', 'SELECT'), "
              "has_table_privilege(current_user, 'gateway_budget_alerts', 'INSERT'), "
              "has_table_privilege(current_user, 'gateway_budget_alerts', 'UPDATE,DELETE')") == "t|t|f"
    account_query = f"?account_id={account}"
    project_query = f"{account_query}&project_id={project}"
    alerts = "/v1/usage/budget-alerts"
    principals = f"/v1/projects/{project}/service-principals"

    with setup_api(gateway, directory, settings) as (port, _), setup_api(gateway, directory, settings) as (peer, _):
        client = "alerts-fixture"
        issued, _ = call(port, principals + account_query, 201, method="POST", headers=session,
                         body={"name": "Alerts fixture", "client_ref": client,
                               "scopes": ["requests:submit", "requests:read", "requests:cancel"]})
        bearer = {"Authorization": "Bearer " + issued["token"]}
        def estimate_request():
            return call(port, "/v1/quotes/scoped", 200, method="POST", headers=bearer, body={
                "model": "runtime_image", "workload": {"kind": "image", "count": 1, "aspect_ratio": "4:3"},
            })[0]

        quote = estimate_request()
        selected, = [candidate for candidate in quote["candidates"] if quote["selected_offer_id"] == candidate["offer_id"]]
        estimate = selected["estimated_usd_nanos"]
        cap = 5 * estimate

        def feed(query=project_query, *, target=port):
            result, headers = call(target, alerts + query, 200, headers=session)
            assert_private_response(headers)
            return result

        def save(path, body):
            return call(port, path, 200, method="PUT", headers=session, body=body)[0]

        def submit(target, key, status=202):
            return call(target, "/v1/requests", status, method="POST", headers={**bearer, "Idempotency-Key": key},
                        body={"quote_id": quote["id"], "input": quote["input"]})[0]

        for query in [account_query, project_query]:
            save(f"/v1/routing-policy{query}", {"expected_revision": 0, "policy": {"monthly_estimated_budget_usd_nanos": cap}})
        save(f"/v1/projects/{project}/client-budgets/{client}{account_query}",
             {"expected_revision": 0, "limit_usd_nanos": cap})
        principal = issued["principal_id"]
        principal_budget = f"{principals}/{principal}/budget{account_query}"
        save(principal_budget, {"expected_revision": 0, "limit_usd_nanos": 3 * estimate, "period": "lifetime"})
        quote = estimate_request()

        assert feed()["alerts"] == []
        call(port, alerts + project_query, 401, headers=bearer)
        call(port, alerts + project_query + "&before=invalid", 400, headers=session)
        outsider, _, _ = provision(port)
        call(port, alerts + project_query, 404, headers=outsider)

        for _ in range(3):
            submit(port, token_hex(16))
        initial = feed()["alerts"]
        assert {row["threshold_percent"] for row in initial} == {80, 100}
        assert all(row["scope"] == "principal" and row["subject_ref"] == principal and row["resets_at"] is None
                   and row["period"] == "lifetime" and row["reserved_usd_nanos"] == str(3 * estimate) for row in initial)
        assert submit(peer, token_hex(16), 409)["error"]["code"] == "principal_budget_exceeded"
        assert feed()["alerts"] == initial  # The later principal rejection rolled shared alerts back.

        save(principal_budget, {"expected_revision": 1, "limit_usd_nanos": cap})
        start = Barrier(2, timeout=5)
        keys = [token_hex(16), token_hex(16)]

        def concurrent_admit(target, key):
            start.wait()
            return submit(target, key)

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = [pool.submit(concurrent_admit, target, key) for target, key in zip((port, peer), keys)]
            admitted = [task.result() for task in results]

        recorded = feed(target=peer)["alerts"]
        assert len(recorded) == 8
        monthly = [row for row in recorded if row["period"] == "monthly"]
        for scope in ("organization", "project", "client"):
            by_threshold = {row["threshold_percent"]: row for row in monthly if row["scope"] == scope}
            assert set(by_threshold) == {80, 100}
            assert by_threshold[80]["reserved_usd_nanos"] == str(4 * estimate)
            assert by_threshold[100]["reserved_usd_nanos"] == str(cap)
            assert all(row["limit_usd_nanos"] == cap and row["resets_at"] for row in by_threshold.values())
        assert all(row["scope"] == "organization" for row in feed(account_query)["alerts"])
        other, _ = call(port, "/v1/projects" + account_query, 201, method="POST", headers=session,
                        body={"name": "Other alert scope"})
        assert feed(account_query + f"&project_id={other['id']}")["alerts"] == feed(account_query)["alerts"]

        assert submit(peer, keys[0], 200)["id"] == admitted[0]["id"]
        call(peer, admitted[0]["status_url"] + "/cancel", 200, method="POST", headers=bearer, body={})
        submit(port, token_hex(16))
        assert feed()["alerts"] == recorded

        # Equal timestamps exercise the secondary cursor key. Seed only this disposable project.
        command(postgres_bin() / "psql", "-Xqw", "-v", "ON_ERROR_STOP=1", "-v", f"account={account}",
                "-v", f"project={project}", owner["DATABASE_URL"], cwd=directory, env=owner, stdin="""
                INSERT INTO gateway_budget_alerts (account_id, project_id, scope, period, resets_at,
                    threshold_percent, limit_usd_nanos, reserved_usd_nanos, recorded_at)
                SELECT :'account', :'project', 'project', 'monthly',
                    '2020-01-01'::timestamptz + n * interval '1 month', 80, 10, 8, '2019-01-01'::timestamptz
                FROM generate_series(1, 30) AS windows(n);
                """)
        page = feed()
        assert page["account_id"] == account and page["project_id"] == project and len(page["alerts"]) == 25
        second = feed(project_query + "&" + urlencode({"before": page["next_before"]}))
        assert len(second["alerts"]) == 13 and second["next_before"] is None
        assert not ({row["id"] for row in page["alerts"]} & {row["id"] for row in second["alerts"]})
    print("PASS budget alert thresholds, rollback, key replay, independent scopes, and stable pagination")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-budget-alerts-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory),
                 verification=verify, with_owner=True)
