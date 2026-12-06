"""Verify full-window request histogram counts and scope with disposable PostgreSQL."""

import argparse
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlencode

from smoke_account_usage import bearer, project_fixture_database
from smoke_workflow_contract import assert_private_response, call, rehearse, setup_api


WINDOW = {"from": "2025-10-06", "to": "2025-10-09"}


def seed(sql, donor, sibling):
    sql(r"""
        WITH source AS (
            SELECT r.*, n, 'req_' || lpad(n::text, 26, '0') AS fixture_id,
                   CASE WHEN n = 31 THEN timestamptz '2025-10-08 00:00:00Z'
                        WHEN n = 32 THEN timestamptz '2025-10-09 00:00:00Z'
                        ELSE timestamptz '2025-10-06 00:00:00Z' END AS admitted
            FROM gateway_requests r CROSS JOIN generate_series(1, 36) n WHERE r.id = :'donor'
        )
        INSERT INTO gateway_requests (
            id, account_id, project_id, actor_id, admitting_key_id, client_ref, app_ref,
            idempotency_digest, intent_digest, model, offer_id, provider, quote, adapter,
            estimated_usd_nanos, created_at, dispatched_at, succeeded_at, failed_at, canceled_at, uncertain_at
        )
        SELECT fixture_id, account_id,
               CASE WHEN n = 35 THEN :'sibling' ELSE project_id END,
               CASE WHEN n IN (33, 34, 35) THEN 'fixture_browser_actor' ELSE actor_id END,
               CASE WHEN n NOT IN (33, 34, 35) THEN admitting_key_id END,
               CASE WHEN n = 33 THEN 'client-b' WHEN n <> 34 THEN client_ref END,
               CASE WHEN n = 36 THEN 'app-other' WHEN n <> 34 THEN app_ref END,
               lpad(n::text, 64, '0'), repeat('f', 64), model, offer_id, provider, quote, 'connector_queue',
               estimated_usd_nanos, admitted,
               CASE WHEN n NOT IN (28, 30) THEN admitted + interval '1 second' END,
               CASE WHEN n NOT BETWEEN 25 AND 30 THEN admitted + interval '2 seconds' END,
               CASE WHEN n IN (25, 26) THEN admitted + interval '2 seconds' END,
               CASE WHEN n = 28 THEN admitted + interval '2 seconds' END,
               CASE WHEN n = 27 THEN admitted + interval '2 seconds' END
        FROM source ORDER BY n;
        INSERT INTO gateway_usage_observations (
            account_id, request_id, attempt_number, source, amount_usd_nanos, input_tokens, output_count, reported_at
        )
        SELECT account_id, id, 1, 'connector_result', 12, 2, 1, created_at + interval '2 seconds'
        FROM gateway_requests WHERE id = 'req_00000000000000000000000001';
    """, donor=donor, sibling=sibling)


def verify(gateway, directory, settings, session, account, project):
    sql, _, _ = project_fixture_database(directory, settings)
    with setup_api(gateway, directory, settings) as (port, _):
        scope = {"account_id": account, "project_id": project}
        sibling, _ = call(port, f"/v1/projects?account_id={account}", 201, headers=session, method="POST",
                          body={"name": "Histogram sibling project"})

        def issue(name, client, scopes):
            result, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                             headers=session, method="POST", body={"name": name, "client_ref": client, "scopes": scopes})
            return result

        key = issue("Histogram main client", "client-a", ["requests:read", "requests:submit"])
        other = issue("Histogram client B", "client-b", ["requests:read"])
        denied = issue("Histogram billing", "client-a", ["usage:read"])
        auth = bearer(key)
        quote, _ = call(port, "/v1/quotes/scoped?client_ref=client-a", 200, headers=auth, method="POST",
                        body={"model": "runtime_image", "workload": {"kind": "image", "count": 1, "aspect_ratio": "4:3"}})
        admitted, _ = call(port, "/v1/requests", 202, method="POST",
                           headers={**auth, "Idempotency-Key": "histogram-fixture"},
                           body={"quote_id": quote["id"], "input": quote["input"],
                                 "client_ref": "client-a", "app_ref": "histogram-app"})
        seed(sql, admitted["id"], sibling["id"])

        def histogram(filters=None, *, headers=session, target=scope, window=WINDOW, expected=200):
            report, response = call(port, "/v1/requests/histogram?" + urlencode(target | window | (filters or {})),
                                    expected, headers=headers)
            if expected == 200:
                assert_private_response(response)
            return report

        all_requests = histogram()
        assert all_requests["project_id"] == project and all_requests["client_ref"] is None
        assert (all_requests["from"], all_requests["to"], all_requests["total"]) == (WINDOW["from"], WINDOW["to"], 34)
        assert [row["day"] for row in all_requests["buckets"]] == ["2025-10-06", "2025-10-07", "2025-10-08"]
        first, gap, last = all_requests["buckets"]
        assert first == {
            "day": "2025-10-06", "total": 33, "succeeded": 27, "failed": 2, "canceled": 1,
            "running": 1, "queued": 1, "awaiting_reconciliation": 1,
        }, first
        assert all(value == 0 for field, value in gap.items() if field != "day"), gap
        assert last["total"] == last["succeeded"] == 1
        assert histogram({"client_ref": "client-a"})["total"] == 32
        assert histogram({"client_ref": "client-a", "app_ref": "histogram-app", "api_key_ref": key["principal_id"],
                          "credential_id": key["id"], "model": "runtime_image", "provider": "self_hosted"})["total"] == 31
        assert histogram({"diagnostic": "warnings"})["total"] == 1
        assert histogram({"diagnostic": "failed_or_warning"})["total"] == 3
        assert histogram({"status": "failed"})["total"] == 2
        assert histogram({"cost_state": "provider_reported"})["total"] == 1
        assert histogram({"cost_state": "estimated"})["total"] == 33
        assert histogram({"client_unattributed": "true", "api_key_unattributed": "true", "app_unattributed": "true"})["total"] == 1

        query = scope | WINDOW | {"client_ref": "client-a"}
        first_page, _ = call(port, "/v1/model-requests?" + urlencode(query), 200, headers=session)
        assert len(first_page["requests"]) == 25 and first_page["next_after"]
        second_page, _ = call(port, "/v1/model-requests?" + urlencode(query | {"after": first_page["next_after"]}), 200, headers=session)
        assert len(second_page["requests"]) == 7 and second_page["next_after"] is None
        for status in ("succeeded", "failed", "canceled", "running", "queued", "awaiting_reconciliation"):
            displayed = sum(row["status"] == status for page in (first_page, second_page) for row in page["requests"])
            assert histogram(query | {"status": status})["total"] == displayed, status

        bound = histogram(headers=auth, target={})
        assert bound["client_ref"] == "client-a" and bound["total"] == 32
        assert histogram(headers=bearer(other), target={})["total"] == 1
        histogram({"client_ref": "client-b"}, headers=auth, target={}, expected=404)
        histogram(headers=bearer(denied), target={}, expected=403)
        assert histogram(target=scope | {"project_id": sibling["id"]})["total"] == 1
        histogram(target={"project_id": sibling["id"]}, headers=auth, expected=404)
        histogram({"after": first_page["next_after"]}, expected=400)
        histogram(window={"from": WINDOW["from"]}, expected=400)
        histogram(window={"from": "2025-01-01", "to": "2025-04-04"}, expected=400)
        default = histogram(window={})
        assert len(default["buckets"]) == 7
        assert [row["day"] for row in default["buckets"]] == sorted(row["day"] for row in default["buckets"])
        print("PASS request histogram counts full scoped history, lifecycle states and empty UTC days", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-request-histogram-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify)
