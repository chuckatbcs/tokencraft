"""Verify scoped two-dimension Usage reports and complete, safe CSV exports."""

import argparse
import csv
from io import StringIO
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlencode

from smoke_account_usage import bearer, project_fixture_database
from smoke_workflow_contract import assert_private_response, call, rehearse, setup_api


WINDOW = {"from": "2025-10-06", "to": "2025-10-08"}
EXACT = "9007199254740995"


def admit_usage_donor(port, credential):
    quote, _ = call(port, "/v1/quotes/scoped?client_ref=client-a", 200, headers=credential, method="POST",
                    body={"model": "runtime_image", "workload": {"kind": "image", "count": 1, "aspect_ratio": "4:3"}})
    donor, _ = call(port, "/v1/requests", 202, method="POST",
                    headers=credential | {"Idempotency-Key": "usage-drivers-fixture"},
                    body={"quote_id": quote["id"], "input": quote["input"], "client_ref": "client-a"})
    return donor["id"]


def seed(sql, account, project, sibling, key, apostrophe_key, donor):
    sql("""
        WITH fixtures(n, project_id, client, app, keyed, estimated, day) AS (
            VALUES (1, :'project', NULL, NULL, false, 100, '2025-10-06'::date),
                   (2, :'project', NULL, 'app-a', false, 100, '2025-10-06'::date),
                   (3, :'project', 'client-a', NULL, true, 100, '2025-10-07'::date),
                   (4, :'project', 'client-a', 'app-a', true, 9007199254740995, '2025-10-06'::date),
                   (5, :'project', 'client-a', 'app-a', true, 1, '2025-10-07'::date),
                   (6, :'project', 'client-b', 'app-z', false, 100, '2025-10-07'::date),
                   (7, :'sibling', 'client-a', 'app-a', false, 99999, '2025-10-07'::date),
                   (8, :'project', 'client-a', 'app-a', true, 9007199254740995, '2025-10-05'::date),
                   (9, :'project', 'client-a', 'retired-app', true, 40, '2025-10-04'::date)
        )
        INSERT INTO gateway_requests (
            id, account_id, project_id, actor_id, idempotency_digest, intent_digest, admitting_key_id,
            client_ref, app_ref, model, offer_id, provider, quote, adapter, estimated_usd_nanos,
            created_at, dispatched_at, succeeded_at
        )
        SELECT 'req_' || lpad(n::text, 26, '0'), :'account', project_id,
               CASE WHEN n = 6 THEN :'apostrophe_principal' WHEN keyed THEN :'principal' ELSE 'fixture_browser_actor' END,
               lpad(n::text, 64, '0'), repeat('a', 64),
               CASE WHEN n = 6 THEN :'apostrophe_credential' WHEN keyed THEN :'credential' END,
               client, app, 'runtime_image', 'runtime_image', 'self_hosted', donor.quote, 'connector_queue', estimated,
               day::timestamp AT TIME ZONE 'UTC', day::timestamp AT TIME ZONE 'UTC',
               (day::timestamp AT TIME ZONE 'UTC') + interval '1 second'
        FROM fixtures CROSS JOIN (SELECT quote FROM gateway_requests WHERE id = :'donor') donor;
        INSERT INTO gateway_usage_observations (
            account_id, request_id, attempt_number, source, amount_usd_nanos, output_count, reported_at,
            charge_unit, charge_quantity
        )
        SELECT :'account', 'req_' || lpad(n::text, 26, '0'), 1, source, amount, outputs, now(), unit, quantity
        FROM (VALUES
            (1, 'connector_charge', NULL, 0, 'credit', 3.25),
            (2, 'connector_charge', NULL, 0, 'credit', 0.00),
            (4, 'connector_charge', NULL, 0, 'credit', 1.50),
            (5, 'connector_charge', NULL, 0, 'credit', 2.50),
            (4, 'connector_result', 9007199254740995, 1, NULL, NULL),
            (5, 'connector_result', 0, 1, NULL, NULL)
        ) AS evidence(n, source, amount, outputs, unit, quantity)
    """, account=account, project=project, sibling=sibling, principal=key["principal_id"], credential=key["id"],
        apostrophe_principal=apostrophe_key["principal_id"], apostrophe_credential=apostrophe_key["id"], donor=donor)


def verify(gateway, directory, settings, session, account, project):
    sql, _, _ = project_fixture_database(directory, settings)
    with setup_api(gateway, directory, settings) as (port, _):
        scope = {"account_id": account, "project_id": project}
        project_path = f"/v1/projects/{project}"
        session_query = "?" + urlencode({"account_id": account})
        other, _ = call(port, "/v1/projects" + session_query, 201, method="POST", headers=session,
                        body={"name": "Secondary usage isolation fixture"})

        def issue(name, scopes, client="client-a"):
            return call(port, f"{project_path}/service-principals{session_query}", 201, method="POST", headers=session,
                        body={"name": name, "scopes": scopes, "client_ref": client, "attach": False})[0]

        name = '＝2+2, "visible label"'
        key = issue(name, ["usage:read", "requests:submit"])
        denied = issue("No usage scope", ["requests:read"])
        apostrophe_label = "'=2+2"
        apostrophe_key = issue(apostrophe_label, ["usage:read"], "client-b")
        credential = bearer(key)
        donor = admit_usage_donor(port, credential)
        seed(sql, account, project, other["id"], key, apostrophe_key, donor)

        def request(filters=None, *, expected=200, auth=session, csv_export=False, target_scope=scope):
            query = urlencode({**target_scope, **WINDOW, **(filters or {})})
            suffix = ".csv" if csv_export else ""
            body, headers = call(port, f"/v1/usage{suffix}?{query}", expected, headers=auth)
            assert_private_response(headers)
            return body, headers

        paired = {"group_by": "client", "secondary_group_by": "app"}
        groups = []
        cursor = None
        expected_groups = [(None, None), (None, "app-a"), ("client-a", None), ("client-a", "app-a"), ("client-b", "app-z")]
        for index, pair in enumerate(expected_groups):
            filters = dict(paired, limit=1, **({"after": cursor} if cursor else {}))
            report, _ = request(filters)
            assert report["totals"]["requests"] == 6 and report["secondary_group_by"] == "app"
            assert report["totals"]["provider_charges"] == [{
                "provider": "self_hosted", "unit": "credit", "quantity": "7.25", "observations": 4,
            }]
            [row] = report["groups"]
            assert (row["key"], row["secondary_key"]) == pair
            groups.append(row)
            cursor = report["next_after"]
            if index < len(expected_groups) - 1:
                assert cursor.startswith("g2~")
                if index == 0:
                    request({"group_by": "app", "secondary_group_by": "client", "after": cursor}, expected=400)
                    request({"group_by": "client", "after": cursor}, expected=400)
            else:
                assert cursor is None
        assert not groups[2].get("provider_charges")
        assert groups[3]["provider_charges"][0]["quantity"] == "4.00" and groups[3]["requests"] == 2
        request({"group_by": "app", "secondary_group_by": "app"}, expected=400)
        single, _ = request({"group_by": "client", "limit": 1})
        assert single["next_after"] == "!" and "secondary_group_by" not in single
        assert "secondary_key" not in single["groups"][0]
        single, _ = request({"group_by": "client", "limit": 1, "after": "!"})
        assert single["groups"][0]["key"] == "client-a"

        # The change investigation uses the same filtered aggregation and receipt cohorts for each period.
        preceding = {"from": "2025-10-04", "to": WINDOW["from"]}
        driver_scope = {"client_ref": "client-a", "provider": "self_hosted"}

        def app_groups(window, expected_keys):
            primary = window | driver_scope | {"group_by": "app", "limit": 1}
            first, _ = request(primary)
            second, _ = request(primary | {"after": first["next_after"]})
            rows = first["groups"] + second["groups"]
            assert [row["key"] for row in rows] == expected_keys and second["next_after"] is None
            assert sum(row["requests"] for row in rows) == first["totals"]["requests"]
            assert sum(int(row["estimated_usd_nanos"]) for row in rows) == int(first["totals"]["estimated_usd_nanos"])
            return {row["key"]: row for row in rows}

        selected = app_groups(WINDOW, [None, "app-a"])
        prior = app_groups(preceding, ["app-a", "retired-app"])
        assert int(selected["app-a"]["estimated_usd_nanos"]) - int(prior["app-a"]["estimated_usd_nanos"]) == 1
        assert selected["app-a"]["provider_reported_usd_nanos"] == EXACT and prior["app-a"]["provider_reported_usd_nanos"] is None
        for window, app_filter, count in [(WINDOW, {"app_ref": "app-a"}, 2), (preceding, {"app_ref": "app-a"}, 1),
                                           (WINDOW, {"app_unattributed": "true"}, 1), (preceding, {"app_ref": "retired-app"}, 1)]:
            page, _ = call(port, "/v1/model-requests?" + urlencode(scope | driver_scope | window | app_filter), 200, headers=session)
            assert len(page["requests"]) == count and page["next_after"] is None
        sql("""
            INSERT INTO gateway_usage_observations (account_id, request_id, attempt_number, source, amount_usd_nanos, output_count, reported_at)
            VALUES (:'account', 'req_' || lpad('8', 26, '0'), 1, 'connector_result', 7, 1, now())
        """, account=account)
        assert app_groups(preceding, ["app-a", "retired-app"])["app-a"]["provider_reported_usd_nanos"] == "7"

        def export(filters=None, **kwargs):
            body, headers = request(filters, csv_export=True, **kwargs)
            assert headers.get_content_type() == "text/csv"
            assert headers["Content-Disposition"] == 'attachment; filename="tokencraft-usage-2025-10-06.csv"'
            assert body.endswith(b"\r\n")
            return list(csv.DictReader(StringIO(body.decode("utf-8"), newline="")))

        rows = export(paired)
        assert len(rows) == len(expected_groups) + 1
        assert [(row["key"], row["secondary_key"]) for row in rows[1:]] == [(a or "", b or "") for a, b in expected_groups]
        assert rows[0]["row_type"] == "total" and rows[0]["requests"] == "6"
        assert rows[1]["provider_reported_usd_nanos"] == ""
        assert all(row["project_id"] == project and row["as_of_utc"] == rows[0]["as_of_utc"] for row in rows)

        filtered = {"group_by": "day", "secondary_group_by": "api_key", "credential_id": key["id"], "app_ref": "app-a"}
        rows = export(filtered, auth=bearer(key), target_scope={})
        assert [row["row_type"] for row in rows] == ["total", "group", "group"]
        assert rows[0]["provider_reported_usd_nanos"] == EXACT and rows[0]["requests"] == "2"
        assert rows[1]["estimated_usd_nanos"] == EXACT and rows[2]["provider_reported_usd_nanos"] == "0"
        assert rows[1]["secondary_key"] == key["principal_id"] and rows[1]["secondary_key_label"] == "text:" + name
        assert rows[1]["filter_client_ref"] == "client-a" and rows[1]["filter_credential_id"] == key["id"]
        assert rows[1]["filter_app_ref"] == "app-a" and json.loads(rows[1]["provider_charges_json"])[0]["quantity"] == "1.50"
        apostrophe_rows = export({"group_by": "api_key"}, auth=bearer(apostrophe_key), target_scope={})
        assert apostrophe_rows[1]["key_label"] == "text:" + apostrophe_label
        assert export({"model": "nothing-in-scope"})[0]["requests"] == "0"
        request({"limit": 1}, csv_export=True, expected=400)
        request(paired, csv_export=True, expected=403, auth=bearer(denied), target_scope={})
        request(dict(paired, client_ref="client-b"), csv_export=True, expected=404, auth=bearer(key), target_scope={})
        request(paired, csv_export=True, expected=404, auth=bearer(key), target_scope={"project_id": other["id"]})
        call(port, f"{project_path}/keys/{key['id']}{session_query}", 204, method="DELETE", headers=session)
        request(paired, csv_export=True, expected=401, auth=bearer(key), target_scope={})
    print("PASS paired Usage groups and null cursors, exact period changes and receipt cohorts, late reports, scoped CSV, safe labels, and credential isolation")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-usage-explore-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
