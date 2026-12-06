"""Rehearse organization and project reservation windows across gateway replicas."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory
from threading import Barrier

from postgres_tools import postgres_bin
from smoke_workflow_contract import (
    assert_private_response, call, command, loopback_port, provision, ready, rehearse, service, setup_api, wait_for_run,
)


def verify(gateway, directory, settings, session, account, project, *, owner):
    query = f"?account_id={account}"
    policy = "/v1/routing-policy" + query
    limits_key = "periodic_estimated_budgets_usd_nanos"
    month_key = "monthly_estimated_budget_usd_nanos"
    workload = {"kind": "image", "count": 1, "aspect_ratio": "4:3"}

    def project_policy(target):
        return policy + f"&project_id={target}" if target else policy

    with setup_api(gateway, directory, settings) as (port, _), setup_api(gateway, directory, settings) as (peer, _):
        def identity(target):
            record, _ = call(port, f"/v1/projects/{target}/service-principals{query}", 201, method="POST", headers=session,
                             body={"name": "Calendar admission fixture",
                                   "scopes": ["requests:submit", "requests:read", "requests:cancel"]})
            return {"Authorization": "Bearer " + record["token"]}

        def read(target=None):
            view, headers = call(peer, project_policy(target), 200, headers=session)
            assert_private_response(headers)
            return view

        def update(target, fields, expected=200, *, revision=None):
            previous = read(target)["revision"] if revision is None else revision
            return call(port, project_policy(target), expected, method="PUT", headers=session,
                        body={"expected_revision": previous, "policy": fields})[0]

        def windows(target=None):
            return {entry["period"]: entry for entry in read(target).get("budget_windows", [])}

        def reserve_amounts(target=None):
            return {name: int(window["reserved_usd_nanos"]) for name, window in windows(target).items()}

        def quote(auth):
            return call(port, "/v1/quotes/scoped", 200, method="POST", headers=auth,
                        body={"model": "runtime_image", "workload": workload})[0]

        def submit(replica, auth, estimate, key, expected):
            return call(replica, "/v1/requests", expected, method="POST", headers={**auth, "Idempotency-Key": key},
                        body={"quote_id": estimate["id"], "input": estimate["input"]})[0]

        def new_auth(name):
            value, _ = call(port, "/v1/projects" + query, 201, headers=session, method="POST", body={"name": name})
            return value["id"], identity(value["id"])

        def cancel(receipt, auth):
            call(peer, receipt["status_url"] + "/cancel", 200, method="POST", headers=auth, body={})

        def sql(statement, **variables):
            binds = [argument for name, value in variables.items() for argument in ("-v", f"{name}={value}")]
            return command(postgres_bin() / "psql", "-Xqw", "-v", "ON_ERROR_STOP=1", *binds,
                           owner["DATABASE_URL"], cwd=directory, env=owner, stdin=statement)

        auth_a = identity(project)
        sibling, auth_b = new_auth("Separate reservation project")
        initial = quote(auth_a)
        charge = next(row["estimated_usd_nanos"] for row in initial["candidates"] if row["offer_id"] == initial["selected_offer_id"])
        assert charge > 0
        assert read().get("budget_windows") is None
        assert read(project).get("budget_windows") is None
        update(None, {limits_key: {"weekly": -1}}, 400)
        update(None, {limits_key: {"monthly": charge}}, 422)
        org_caps = {"daily": charge, "weekly": 2 * charge, "lifetime": 4 * charge}
        original = update(None, {limits_key: org_caps, month_key: 8 * charge})
        assert original["policy"][limits_key] == org_caps
        assert update(None, {month_key: 8 * charge})["policy"][limits_key] == org_caps
        assert update(None, {limits_key: {}}, 409, revision=original["revision"])["error"]["code"] == "conflict"
        now = datetime.now(timezone.utc)
        end_of_day = (now + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
        end_of_week = end_of_day + timedelta(days=6 - now.weekday())
        snapshots = windows()
        for period, deadline in (("daily", end_of_day), ("weekly", end_of_week)):
            assert datetime.fromisoformat(snapshots[period]["resets_at"].replace("Z", "+00:00")) == deadline
        assert snapshots["lifetime"]["resets_at"] is None
        assert read()["monthly_budget"]["limit_usd_nanos"] == 8 * charge
        call(port, project_policy(project), 401, headers=auth_a)
        outsider, _, _ = provision(port)
        call(port, project_policy(project), 404, headers=outsider)

        # Replicas and projects share one organization-level daily reservation fence.
        contenders = [(port, auth_a, quote(auth_a), token_hex(16)), (peer, auth_b, quote(auth_b), token_hex(16))]
        barrier = Barrier(2, timeout=5)

        def race(intent):
            barrier.wait()
            return submit(*intent, (202, 409))

        with ThreadPoolExecutor(max_workers=2) as threads:
            results = list(threads.map(race, contenders))
        winner, = [index for index, receipt in enumerate(results) if "id" in receipt]
        assert results[1 - winner]["error"]["code"] == "scope_budget_exceeded"
        committed = results[winner]
        assert submit(*contenders[winner], 200) == committed
        assert reserve_amounts() == {"daily": charge, "weekly": charge, "lifetime": charge}
        alerts_path = f"/v1/usage/budget-alerts{query}"
        alerts = call(peer, alerts_path, 200, headers=session)[0]["alerts"]
        assert len(alerts) == 2 and {entry["threshold_percent"] for entry in alerts} == {80, 100}
        assert all(entry["scope"] == "organization" and entry["period"] == "daily" for entry in alerts)
        cancel(committed, contenders[winner][1])
        assert reserve_amounts() == {"daily": 0, "weekly": 0, "lifetime": 0}

        carried = submit(port, auth_a, quote(auth_a), token_hex(16), 202)
        sql("""
            UPDATE gateway_requests SET created_at = date_trunc('week', now(), 'UTC') - interval '1 second'
            WHERE id = :'request';
        """, request=carried["id"])
        assert reserve_amounts() == {"daily": 0, "weekly": 0, "lifetime": charge}
        update(None, {limits_key: {"weekly": 2 * charge, "lifetime": 4 * charge}, month_key: 8 * charge})
        update(project, {limits_key: {"weekly": charge, "lifetime": 8 * charge}})
        submit(port, auth_a, quote(auth_a), token_hex(16), 202)
        denied = submit(peer, auth_a, quote(auth_a), token_hex(16), 409)
        assert denied["error"]["code"] == "scope_budget_exceeded"
        assert reserve_amounts(project) == {"weekly": charge, "lifetime": 2 * charge}
        assert reserve_amounts(sibling) == {}
        submit(peer, auth_b, quote(auth_b), token_hex(16), 202)
        assert submit(peer, auth_b, quote(auth_b), token_hex(16), 409)["error"]["code"] == "scope_budget_exceeded"
        assert reserve_amounts() == {"weekly": 2 * charge, "lifetime": 3 * charge}
        project_alerts = call(port, alerts_path + f"&project_id={project}", 200, headers=session)[0]["alerts"]
        assert any(alert["scope"] == "project" and alert["period"] == "weekly" for alert in project_alerts)
        assert all(alert["project_id"] in (None, project) for alert in project_alerts)

        # An older outstanding run occupies the current short window while its
        # child is queued for admission. Completion leaves just the child amount.
        update(None, {limits_key: {}})
        assert update(project, {limits_key: {}}).get("budget_windows") is None
        isolated, _ = new_auth("Workflow reservation project")
        reserve = 3 * charge
        update(isolated, {limits_key: {"daily": reserve, "weekly": reserve, "lifetime": reserve}})
        base = f"/v1/projects/{isolated}/workflows"
        draft, _ = call(port, base + query, 201, method="POST", headers=session, body={
            "schema": 1, "title": "Scope budget transfer", "max_usd_nanos": reserve, "inputs": {},
            "nodes": [{"id": "generate", "title": "Generate", "kind": "image", "model": "runtime_image",
                       "max_usd_nanos": reserve, "settings": {
                           "prompt": {"source": "fixed", "value": "Synthetic scope reservation"},
                           "aspect_ratio": {"source": "fixed", "value": "4:3"},
                       }}],
            "outputs": {"image": "generate"},
        })
        test_path = f"{base}/{draft['id']}/test-runs{query}"
        graph = {"inputs": {}, "revision": draft["revision"]}
        header = {**session, "Idempotency-Key": token_hex(16)}
        accepted, _ = call(port, test_path, 202, method="POST", body=graph, headers=header)
        assert reserve_amounts(isolated) == {"daily": reserve, "weekly": reserve, "lifetime": reserve}
        sql("""
            UPDATE workflow_runs SET created_at = date_trunc('week', now(), 'UTC') - interval '1 second'
            WHERE id = :'run';
        """, run=accepted["id"])
        assert reserve_amounts(isolated) == {"daily": reserve, "weekly": reserve, "lifetime": reserve}
        repeated, _ = call(peer, test_path, 200, method="POST", body=graph, headers=header)
        assert repeated == {**accepted, "replayed": True}
        blocked, _ = call(peer, test_path, 409, method="POST", body=graph,
                          headers={**session, "Idempotency-Key": token_hex(16)})
        assert blocked["error"]["code"] == "scope_budget_exceeded"
        worker_port = loopback_port()
        with service("scope-window-worker", [gateway], directory,
                     dict(settings, TOKENCRAFT_PROCESS_ROLE="worker", API_GATEWAY_PORT=str(worker_port)),
                     lambda: ready(worker_port)):
            run, _ = wait_for_run(port, accepted, session)
            assert run["status"] == "succeeded"
        assert reserve_amounts(isolated) == {"daily": charge, "weekly": charge, "lifetime": charge}
    print("PASS organization and project caps, replica race, replay, UTC windows, workflow transfer, and alert scopes")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-scope-budgets-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory),
                 verification=verify, with_owner=True)
