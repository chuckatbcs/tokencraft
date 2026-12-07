"""Exercise saved Usage reports and Usage-backed analytics on disposable PostgreSQL."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from secrets import choice, token_hex
from tempfile import TemporaryDirectory
from urllib.parse import urlencode

from smoke_account_usage import bearer, project_fixture_database
from smoke_usage_explore import EXACT, WINDOW, seed
from smoke_workflow_contract import assert_private_response, call, provision, rehearse, setup_api


def verify(gateway, directory, settings, session, account, project):
    sql, _, _ = project_fixture_database(directory, settings)
    with setup_api(gateway, directory, settings) as (port, _):
        scope = {"account_id": account, "project_id": project}
        account_query = "?" + urlencode({"account_id": account})
        query = "?" + urlencode(scope)
        other, _ = call(port, "/v1/projects" + account_query, 201, method="POST", headers=session,
                        body={"name": "Separate reports fixture"})
        other_query = "?" + urlencode({**scope, "project_id": other["id"]})
        project_path = f"/v1/projects/{project}"

        def issue(client, scopes):
            return call(port, f"{project_path}/service-principals{account_query}", 201, method="POST", headers=session,
                        body={"name": "Analytics fixture", "client_ref": client, "scopes": scopes, "attach": False})[0]

        scoped_key = issue("client-a", ["usage:read", "requests:submit"])
        other_key = issue("client-b", ["usage:read"])
        submit_only = issue("client-a", ["requests:submit"])
        fixture_auth = bearer(scoped_key)
        quote, _ = call(port, "/v1/quotes/scoped?client_ref=client-a", 200, headers=fixture_auth, method="POST",
                        body={"model": "runtime_image", "workload": {"kind": "image", "count": 1, "aspect_ratio": "4:3"}})
        donor, _ = call(port, "/v1/requests", 202, method="POST",
                        headers=fixture_auth | {"Idempotency-Key": "analytics-report-fixture"},
                        body={"quote_id": quote["id"], "input": quote["input"], "client_ref": "client-a"})
        seed(sql, account, project, other["id"], scoped_key, other_key, donor["id"])

        email = f"analytics-{token_hex(8)}@example.test"
        member, _, _ = provision(port, email=email)
        invite, _ = call(port, f"/v1/accounts/{account}/invitations", 200, method="POST", headers=session,
                         body={"email": email, "role": "member"})
        call(port, f"/v1/invitations/{invite['invitation_id']}/accept", 200, method="POST", headers=member,
             body={"invitation": invite["code"]})
        user, _ = call(port, "/v1/auth/me", 200, headers=member)
        grant = f"{project_path}/grants/{user['user']['id']}{account_query}"
        call(port, grant, 204, method="PUT", headers=session, body={"role": "billing_viewer"})

        root = "/v1/analytics/reports"
        route = "/v1/analytics/query"
        spec = {
            "window": {"type": "fixed", **WINDOW},
            "filters": {"client_ref": "client-a", "app_ref": "app-a"},
            "group_by": "day", "secondary_group_by": "api_key",
            "chart": {"metric": "cached_input_tokens", "interval": "week", "compare_previous": True},
        }
        body = {"spec": spec, "visibility": "private", "label": "Usage review", "expected_revision": 0}

        def report_id():
            base32 = "0123456789abcdefghjkmnpqrstvwxyz"
            return "report_" + choice(base32[:8]) + "".join(choice(base32) for _ in range(25))

        def write(identifier, value, status, *, headers=session, target=query):
            result, response = call(port, f"{root}/{identifier}{target}", status, method="PUT",
                                    headers=headers, body=value)
            assert_private_response(response)
            return result

        def read(identifier, expected, *, headers=session, target=query):
            value, response = call(port, f"{root}/{identifier}{target}", expected, headers=headers)
            assert_private_response(response)
            return value

        private_id, shared_id = report_id(), "report_" + token_hex(16)
        private = write(private_id, body, 201)
        assert write(private_id, body, 200) == private
        assert read(private_id, 200) == private
        read(private_id, 404, headers=member)
        read(private_id, 404, target=other_query)
        write(private_id, dict(body, label="Conflicting first write"), 409)

        shared_body = dict(body, visibility="project", label="Weekly model evidence")
        shared = write(shared_id, shared_body, 201)
        page, _ = call(port, root + query, 200, headers=member)
        assert [item["id"] for item in page["reports"]] == [shared_id]
        peer = read(shared_id, 200, headers=member)
        assert peer["spec"] == spec and peer["can_edit"] is False and shared["can_edit"] is True
        write(shared_id, dict(shared_body, expected_revision=1), 403, headers=member)
        call(port, root, 403, headers=bearer(scoped_key))

        def concurrent(name):
            return call(port, f"{root}/{shared_id}{query}", (200, 409), method="PUT", headers=session,
                        body=dict(shared_body, label=name, expected_revision=1))

        with ThreadPoolExecutor(max_workers=2) as threads:
            outcomes = list(threads.map(concurrent, ["First change", "Second change"]))
        saved, = [value for value, _ in outcomes if value.get("revision") == 2]
        conflict, = [value for value, _ in outcomes if value.get("error")]
        assert conflict["error"]["code"] == "conflict"
        assert write(shared_id, dict(shared_body, label=saved["label"], expected_revision=1), 200) == saved

        metadata, _ = call(port, "/v1/analytics/meta", 200, headers=bearer(scoped_key))
        assert "cached_input_tokens" in metadata["chart_metrics"] and "day" in metadata["dimensions"]
        execution, _ = call(port, route, 200, method="POST", headers=bearer(scoped_key), body={"spec": spec, "limit": 1})
        assert execution["totals"]["provider_reported_usd_nanos"] == EXACT
        assert execution["totals"]["requests"] == 2 and execution["groups"][0]["key"] == WINDOW["from"]
        native, _ = call(port, "/v1/usage?" + urlencode({
            **WINDOW, **spec["filters"], "group_by": "day", "secondary_group_by": "api_key", "limit": "1",
        }), 200, headers=bearer(scoped_key))
        assert execution["totals"] == native["totals"] and execution["groups"] == native["groups"]
        page, _ = call(port, route, 200, method="POST", headers=bearer(scoped_key),
                       body={"spec": spec, "limit": 1, "after": execution["next_after"]})
        assert page["groups"][0]["provider_reported_usd_nanos"] == "0" and page["next_after"] is None
        call(port, route, 404, method="POST", headers=bearer(other_key), body={"spec": spec})
        call(port, route, 403, method="POST", headers=bearer(submit_only), body={"spec": spec})
        call(port, route, 400, method="POST", headers=bearer(scoped_key),
             body={"spec": dict(spec, window={"type": "rolling", "days": 93})})
        before = datetime.now(timezone.utc).date()
        rolling, _ = call(port, route + query, 200, method="POST", headers=member,
                          body={"spec": dict(spec, window={"type": "rolling", "days": 7})})
        after = datetime.now(timezone.utc).date()
        end = date.fromisoformat(rolling["window"]["to"])
        assert before + timedelta(days=1) <= end <= after + timedelta(days=1)
        assert end - date.fromisoformat(rolling["window"]["from"]) == timedelta(days=7)

        call(port, grant, 204, method="PUT", headers=session, body={"role": "client_viewer", "client_ref": "client-a"})
        read(shared_id, 404, headers=member)
        write(report_id(), shared_body, 403, headers=member)
        client_id = report_id()
        created = write(client_id, body, 201, headers=member)
        assert read(client_id, 200, headers=member) == created
        read(client_id, 404)

        for _ in range(2):
            call(port, f"{root}/{shared_id}{query}", 204, method="DELETE", headers=session, body={"expected_revision": 2})
        read(shared_id, 404)
        write(shared_id, shared_body, 409)
        print("PASS saved reports, project sharing, stale-write recovery, scoped client isolation, and exact analytics")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-analytics-reports-") as temp:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(temp), verification=verify)
