"""Exercise scoped client reservation windows across disposable API replicas."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory
from threading import Barrier

from postgres_tools import postgres_bin
from smoke_workflow_contract import (assert_private_response, call, command, loopback_port, provision, ready,
                                     rehearse, service, setup_api, wait_for_run)


def verify(gateway, directory, settings, session, account, project, *, owner):
    query = f"?account_id={account}"
    client = "calendar-customer"
    unrelated = "another-customer"
    project_path = f"/v1/projects/{project}"
    budgets = project_path + "/client-budgets"
    alert_path = f"/v1/usage/budget-alerts{query}&project_id={project}"
    workload = {"kind": "image", "count": 1, "aspect_ratio": "4:3"}

    with setup_api(gateway, directory, settings) as (port, _), setup_api(gateway, directory, settings) as (peer, _):
        def identity(reference):
            record, _ = call(port, project_path + "/service-principals" + query, 201, method="POST", headers=session,
                             body={"name": reference + " " + token_hex(3), "client_ref": reference,
                                   "scopes": ["requests:submit", "requests:read", "requests:cancel"]})
            return {"Authorization": "Bearer " + record["token"]}

        def read(reference=client, base=budgets):
            result, headers = call(peer, f"{base}/{reference}{query}", 200, headers=session)
            assert_private_response(headers)
            return result

        def save(reference, revision, monthly=None, expected=200, **fields):
            return call(port, f"{budgets}/{reference}{query}", expected, method="PUT", headers=session,
                        body={"expected_revision": revision, "limit_usd_nanos": monthly, **fields})[0]

        def quote(auth):
            return call(port, "/v1/quotes/scoped", 200, method="POST", headers=auth,
                        body={"model": "runtime_image", "workload": workload})[0]

        def submit(target, auth, quoted, key, expected):
            return call(target, "/v1/requests", expected, method="POST",
                        headers={**auth, "Idempotency-Key": key},
                        body={"quote_id": quoted["id"], "input": quoted["input"]})[0]

        def retime(admitted):
            command(postgres_bin() / "psql", "-Xqw", "-v", "ON_ERROR_STOP=1", "-v", f"request={admitted}",
                    owner["DATABASE_URL"], cwd=directory, env=owner, stdin="""
                        UPDATE gateway_requests SET created_at = date_trunc('week', now(), 'UTC') - interval '1 second'
                        WHERE id = :'request';
                    """)

        def windows(result=None):
            return {row["period"]: row for row in (read() if result is None else result)["periods"]}

        def alerts():
            return call(port, alert_path, 200, headers=session)[0]["alerts"]

        auth = identity(client)
        sibling = identity(client)
        other = identity(unrelated)
        quoted = quote(auth)
        candidate, = [row for row in quoted["candidates"] if row["offer_id"] == quoted["selected_offer_id"]]
        estimate = quoted.get("fallback_max_estimated_usd_nanos", candidate["estimated_usd_nanos"])
        assert estimate > 0
        assert read()["periods"] == []
        save(client, 0, expected=400, daily_limit_usd_nanos=-1)
        configured = save(client, 0, daily_limit_usd_nanos=estimate, weekly_limit_usd_nanos=2 * estimate,
                          lifetime_limit_usd_nanos=2 * estimate)
        assert configured["revision"] == 1 and configured["limit_usd_nanos"] is None
        observed = windows(configured)
        now = datetime.now(timezone.utc)
        end_day = (now + timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
        end_week = end_day + timedelta(days=6 - now.weekday())
        assert datetime.fromisoformat(observed["daily"]["resets_at"].replace("Z", "+00:00")) == end_day
        assert datetime.fromisoformat(observed["weekly"]["resets_at"].replace("Z", "+00:00")) == end_week
        assert observed["lifetime"]["resets_at"] is None
        updated = save(client, 1, 10 * estimate)
        assert updated["revision"] == 2 and updated["periods"] == configured["periods"]
        assert save(client, 1, expected=409, daily_limit_usd_nanos=None)["error"]["code"] == "conflict"
        assert save(client, 2)["periods"] == configured["periods"]
        listed, _ = call(port, budgets + query, 200, headers=session)
        assert listed["budgets"][0]["client_ref"] == client and listed["budgets"][0]["limit_usd_nanos"] is None
        call(port, f"{budgets}/{client}{query}", 401, headers=auth)
        outsider, _, _ = provision(port)
        call(port, f"{budgets}/{client}{query}", 404, headers=outsider)
        distinct, _ = call(port, "/v1/projects" + query, 201, method="POST", headers=session,
                           body={"name": "Isolated budget project"})
        assert read(base=f"/v1/projects/{distinct['id']}/client-budgets")["periods"] == []

        request_keys = [token_hex(16), token_hex(16)]
        cohort = [(port, auth, quote(auth), request_keys[0]), (peer, sibling, quote(sibling), request_keys[1])]
        barrier = Barrier(2, timeout=5)

        def race(args):
            barrier.wait()
            return submit(*args, (202, 409))

        with ThreadPoolExecutor(max_workers=2) as threads:
            results = list(threads.map(race, cohort))
        winner, = [index for index, result in enumerate(results) if "id" in result]
        initial = results[winner]
        assert results[1 - winner]["error"]["code"] == "client_budget_exceeded"
        assert submit(*cohort[winner], 200) == initial
        first_alerts = alerts()
        assert {alert["threshold_percent"] for alert in first_alerts} == {80, 100}
        assert all(alert["scope"] == "client" and alert["period"] == "daily" and alert["subject_ref"] == client
                   and alert["reserved_usd_nanos"] == str(estimate) for alert in first_alerts)
        submit(peer, other, quote(other), token_hex(16), 202)
        assert all(row["reserved_usd_nanos"] == str(estimate) for row in windows().values())
        call(peer, initial["status_url"] + "/cancel", 200, method="POST", headers=cohort[winner][1], body={})
        assert all(row["reserved_usd_nanos"] == "0" for row in windows().values())
        restored = submit(port, auth, quote(auth), token_hex(16), 202)
        assert alerts() == first_alerts

        retime(restored["id"])
        rolled = windows()
        assert rolled["daily"]["reserved_usd_nanos"] == rolled["weekly"]["reserved_usd_nanos"] == "0"
        assert rolled["lifetime"]["reserved_usd_nanos"] == str(estimate)
        save(client, 3, daily_limit_usd_nanos=None)
        new = submit(peer, auth, quote(auth), token_hex(16), 202)
        assert submit(peer, auth, quote(auth), token_hex(16), 409)["error"]["code"] == "client_budget_exceeded"
        observed = windows()
        assert observed["weekly"]["reserved_usd_nanos"] == str(estimate)
        assert observed["lifetime"]["reserved_usd_nanos"] == str(2 * estimate)
        assert {alert["period"] for alert in alerts()} == {"daily", "lifetime"}

        save(client, 4, weekly_limit_usd_nanos=estimate, lifetime_limit_usd_nanos=None)
        assert submit(port, auth, quote(auth), token_hex(16), 409)["error"]["code"] == "client_budget_exceeded"
        call(port, new["status_url"] + "/cancel", 200, method="POST", headers=auth, body={})
        submit(port, auth, quote(auth), token_hex(16), 202)
        assert {alert["period"] for alert in alerts()} == {"daily", "weekly", "lifetime"}
        assert read(unrelated)["periods"] == []
        verify_workflow(gateway, directory, settings, session, query, project_path, port, read, save, windows, estimate)
    print("PASS concurrent client caps, scoped attribution, calendar reset, lifetime totals, workflow transfer and alerts")


def verify_workflow(gateway, directory, settings, session, query, base, port, read, save, windows, estimate):
    def worker():
        worker_port = loopback_port()
        return service(f"client-period-worker-{worker_port}", [gateway], directory,
                       dict(settings, TOKENCRAFT_PROCESS_ROLE="worker", API_GATEWAY_PORT=str(worker_port)),
                       lambda: ready(worker_port))

    reserve = 3 * estimate
    draft, _ = call(port, base + "/workflows" + query, 201, method="POST", headers=session, body={
        "schema": 1, "title": "Periodic customer workflow", "max_usd_nanos": reserve, "inputs": {},
        "nodes": [{"id": "generate", "title": "Generate", "kind": "image", "model": "runtime_image",
                   "max_usd_nanos": reserve, "settings": {
                       "prompt": {"source": "fixed", "value": "Synthetic customer image"},
                       "aspect_ratio": {"source": "fixed", "value": "4:3"},
                   }}],
        "outputs": {"image": "generate"},
    })
    manage = base + f"/workflows/{draft['id']}"
    invoke = base + f"/workflow-endpoints/{draft['id']}/runs"
    with worker():
        trial, _ = call(port, manage + "/test-runs" + query, 202, method="POST",
                        body={"inputs": {}, "revision": draft["revision"]},
                        headers={**session, "Idempotency-Key": token_hex(16)})
        wait_for_run(port, trial, session)
    call(port, manage + "/versions" + query, 200, method="POST", headers=session,
         body={"revision": draft["revision"], "active_version": None})
    app, _ = call(port, manage + "/apps" + query, 201, method="POST", headers=session,
                  body={"name": "Periodic app", "days": 1, "scopes": ["runs:submit", "runs:read"]})
    ref = "calendar-workflow-customer"
    save(ref, 0, daily_limit_usd_nanos=reserve)
    save(app["app_id"], 0, lifetime_limit_usd_nanos=reserve)
    header = {"Authorization": "Bearer " + app["secret"], "Idempotency-Key": token_hex(16)}
    request = {"inputs": {}, "client_ref": ref}
    accepted, _ = call(port, invoke, 202, method="POST", headers=header, body=request)
    assert windows(read(ref))["daily"]["reserved_usd_nanos"] == str(reserve)
    assert windows(read(app["app_id"]))["lifetime"]["reserved_usd_nanos"] == str(reserve)
    replay, _ = call(port, invoke, 200, method="POST", headers=header, body=request)
    assert replay == {**accepted, "replayed": True}
    denied, _ = call(port, invoke, 409, method="POST", body={"inputs": {}, "client_ref": "other-workflow-customer"},
                     headers={**header, "Idempotency-Key": token_hex(16)})
    assert denied["error"]["code"] == "client_budget_exceeded"
    with worker():
        run, _ = wait_for_run(port, accepted, header)
        assert run["status"] == "succeeded"
    assert windows(read(ref))["daily"]["reserved_usd_nanos"] == str(estimate)
    assert windows(read(app["app_id"]))["lifetime"]["reserved_usd_nanos"] == str(estimate)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-client-budget-periods-") as work:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(work),
                 verification=verify, with_owner=True)
