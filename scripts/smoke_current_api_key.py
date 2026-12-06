"""Exercise current key metadata and exact-credential usage with disposable services."""

import argparse
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory
from urllib.parse import urlencode

from smoke_account_usage import project_fixture_database
from smoke_workflow_contract import call, rehearse, setup_api


def bearer(secret):
    return {"Authorization": "Bearer " + secret}


def read_key(port, auth):
    body, headers = call(port, "/v1/key", 200, headers=auth)
    assert headers.get_all("Cache-Control") == ["private, no-store"]
    data = body["data"]
    assert auth["Authorization"].removeprefix("Bearer ") not in json.dumps(data)
    assert not {"key_prefix", "key_hash", "token", "secret", "created_by_user_id"} & data.keys()
    return data


def assert_usage(data, requests, canceled):
    month = data["monthly_usage"]
    assert month["currency"] == "USD"
    today = datetime.fromisoformat(month["as_of"].replace("Z", "+00:00"))
    start = today.date().replace(day=1)
    end = start.replace(year=start.year + 1, month=1) if start.month == 12 else start.replace(month=start.month + 1)
    assert month["window"] == {"from": start.isoformat(), "to": end.isoformat()}
    assert month["totals"]["requests"] == requests and month["totals"]["canceled"] == canceled
    windows = data["usage_windows"]
    assert windows["currency"] == month["currency"] and windows["as_of"] == month["as_of"]
    assert windows["monthly"]["window"] == month["window"] and windows["monthly"]["totals"] == month["totals"]
    week = today.date() - timedelta(days=today.weekday())
    assert windows["weekly"]["window"] == {"from": week.isoformat(), "to": (week + timedelta(days=7)).isoformat()}
    assert windows["daily"]["window"] == {"from": today.date().isoformat(), "to": (today.date() + timedelta(days=1)).isoformat()}
    assert windows["lifetime"]["window"] is None


def seed_windows(sql, donor, rotated):
    """Add exact amounts and UTC edges, plus fixtures outside the credential scope."""
    seed = sql("""
        WITH fixtures(n, at, funding, other_client, other_credential, estimate) AS (VALUES
            (1, date_trunc('day', statement_timestamp(), 'UTC'), 'managed_credits', false, false, 9007199254740995::bigint),
            (2, date_trunc('day', statement_timestamp(), 'UTC') - interval '1 second', 'provider_account', false, false, 31),
            (3, date_trunc('week', statement_timestamp(), 'UTC') - interval '1 second', NULL, false, false, 7),
            (4, date_trunc('month', statement_timestamp(), 'UTC') - interval '1 second', NULL, false, false, 8),
            (5, statement_timestamp() - interval '400 days', NULL, false, false, 9),
            (6, statement_timestamp() + interval '50 days', 'managed_credits', false, false, 60000),
            (7, date_trunc('day', statement_timestamp(), 'UTC'), NULL, true, false, 70000),
            (8, date_trunc('day', statement_timestamp(), 'UTC'), NULL, false, true, 80000)
        ), inserted AS (
            INSERT INTO gateway_requests (id, account_id, project_id, actor_id, admitting_key_id, client_ref,
                idempotency_digest, intent_digest, model, offer_id, provider, quote, adapter, mock_latency_ms, estimated_usd_nanos,
                created_at, dispatched_at, succeeded_at)
            SELECT 'req_' || lpad(n::text, 26, '0'), r.account_id, r.project_id, r.actor_id,
                CASE WHEN other_credential THEN :'rotated' ELSE r.admitting_key_id END,
                CASE WHEN other_client THEN 'unrelated-client' ELSE r.client_ref END,
                lpad(n::text, 64, '0'), repeat('a', 64), r.model, r.offer_id, r.provider,
                CASE WHEN funding IS NULL THEN r.quote ELSE jsonb_set(r.quote, '{funding}', jsonb_build_object('mode', funding)) END,
                r.adapter, r.mock_latency_ms, estimate, at, at, at
            FROM fixtures CROSS JOIN gateway_requests r WHERE r.id = :'donor'
            RETURNING id, created_at, estimated_usd_nanos, canceled_at, quote
        ), expected AS (
            SELECT created_at, estimated_usd_nanos AS amount, canceled_at IS NOT NULL AS canceled, quote #>> '{funding,mode}' AS funding
            FROM inserted WHERE id < 'req_00000000000000000000000006'
            UNION ALL SELECT created_at, estimated_usd_nanos, canceled_at IS NOT NULL, NULL
            FROM gateway_requests WHERE id = :'donor'
        ) SELECT jsonb_agg(to_jsonb(expected)) FROM expected
    """, donor=donor, rotated=rotated)
    sql("""
        INSERT INTO gateway_usage_observations (account_id, request_id, attempt_number, source, amount_usd_nanos,
            output_count, reported_at, charge_unit, charge_quantity)
        SELECT r.account_id, r.id, 1, o.source, o.amount, o.outputs, now(), o.unit, o.quantity
        FROM gateway_requests r CROSS JOIN (VALUES
            ('connector_result', 79::bigint, 1, NULL, NULL::numeric),
            ('connector_charge', NULL, 0, 'credit', 1.25)
        ) o(source, amount, outputs, unit, quantity) WHERE r.id = 'req_00000000000000000000000001'
    """)
    return json.loads(seed)


def assert_seeded_windows(data, receipts):
    windows = data["usage_windows"]
    assert data["monthly_usage"]["as_of"] == windows["as_of"]
    assert data["monthly_usage"]["totals"] == windows["monthly"]["totals"]
    as_of = datetime.fromisoformat(windows["as_of"].replace("Z", "+00:00"))
    for name in ("daily", "weekly", "monthly", "lifetime"):
        period = windows[name]
        start = datetime.fromisoformat(period["window"]["from"]).replace(tzinfo=timezone.utc) if period["window"] else None
        expected = [row for row in receipts if start is None or datetime.fromisoformat(row["created_at"]) >= start]
        assert all(datetime.fromisoformat(row["created_at"]) < as_of for row in expected)
        totals = period["totals"]
        assert totals["requests"] == len(expected)
        assert totals["estimated_usd_nanos"] == str(sum(row["amount"] for row in expected))
        assert totals["canceled"] == sum(row["canceled"] for row in expected)
        assert totals["provider_reported_usd_nanos"] == "79"
        [charge] = totals["provider_charges"]
        assert (charge["unit"], charge["quantity"], charge["observations"]) == ("credit", "1.25", 1)
        funding = {}
        if any(row["funding"] for row in expected):
            for row in expected:
                key = row["funding"] or "unclassified"
                summary = funding.setdefault(key, {"requests": 0, "estimated_usd_nanos": "0"})
                summary["requests"] += 1
                summary["estimated_usd_nanos"] = str(int(summary["estimated_usd_nanos"]) + row["amount"])
        assert period.get("funding", {}) == funding


def verify(gateway, directory, settings, session, account, project):
    sql, _, _ = project_fixture_database(directory, settings)
    project_path = f"/v1/projects/{project}"
    query = f"?account_id={account}"
    with setup_api(gateway, directory, settings) as (port, _):
        call(port, "/v1/key", 401, headers=session)
        call(port, "/v1/key", 401)

        def principal(name, scopes, client=None):
            body = {"name": name, "scopes": scopes, "attach": False}
            if client:
                body["client_ref"] = client
            return call(port, project_path + "/service-principals" + query, 201, method="POST", headers=session, body=body)[0]

        def admit(auth):
            quote, _ = call(port, "/v1/quotes/scoped", 200, method="POST", headers=auth,
                            body={"model": "runtime_image", "workload": {"kind": "image", "count": 1, "aspect_ratio": "4:3"}})
            receipt, _ = call(port, "/v1/requests", 202, method="POST", headers={**auth, "Idempotency-Key": token_hex(16)},
                              body={"quote_id": quote["id"], "input": quote["input"]})
            return receipt["status_url"]

        client = "credential-fixture-client"
        scopes = ["requests:cancel", "requests:submit", "usage:read"]
        first = principal("Scoped fixture", scopes, client)
        second, _ = call(port, project_path + f"/service-principals/{first['principal_id']}/keys" + query,
                         201, method="POST", headers=session, body={})
        limited = principal("Submit only fixture", ["requests:submit"])
        limited_meta = read_key(port, bearer(limited["token"]))
        assert limited_meta["label"] == "Submit only fixture"
        assert not {"monthly_usage", "usage_windows"} & limited_meta.keys()
        readonly = principal("Usage-only fixture", ["usage:read"])
        empty = read_key(port, bearer(readonly["token"]))
        assert_usage(empty, 0, 0)
        for period in ("daily", "weekly", "monthly", "lifetime"):
            assert empty["usage_windows"][period]["totals"]["estimated_usd_nanos"] == "0"
        sql("UPDATE gateway_project_keys SET created_at = now() - interval '2 days', expires_at = now() - interval '1 day' WHERE id = :'id'",
            id=readonly["id"])
        call(port, "/v1/key", 401, headers=bearer(readonly["token"]))

        first_auth = bearer(first["token"])
        first_url = admit(first_auth)
        call(port, first_url + "/cancel", 200, method="POST", headers=first_auth, body={})
        second_auth = bearer(second["token"])
        admit(second_auth)
        first_meta = read_key(port, first_auth)
        second_meta = read_key(port, second_auth)
        for record, metadata in ((first, first_meta), (second, second_meta)):
            assert metadata["kind"] == "project" and metadata["credential_id"] == record["id"]
            assert metadata["label"] == "Scoped fixture"
            assert datetime.fromisoformat(metadata["expires_at"].replace("Z", "+00:00")) == datetime.fromisoformat(record["expires_at"].replace("Z", "+00:00"))
            assert metadata["principal_id"] == metadata["api_key_ref"] == first["principal_id"]
            assert metadata["project_id"] == project and metadata["account_id"] == account
            assert metadata["client_ref"] == client and set(metadata["scopes"]) == set(scopes)
        assert_usage(first_meta, 1, 1)
        assert_usage(second_meta, 1, 0)
        receipts = seed_windows(sql, first_url.rsplit("/", 1)[-1], second["id"])
        seeded = read_key(port, first_auth)
        assert_seeded_windows(seeded, receipts)
        month = seeded["monthly_usage"]
        historical, _ = call(port, "/v1/usage?" + urlencode(month["window"] | {"credential_id": first["id"]}), 200, headers=first_auth)
        assert historical["totals"] == month["totals"]
        call(port, "/v1/key?credential_id=" + second["id"], 400, headers=first_auth)
        call(port, project_path + f"/keys/{first['id']}" + query, 204, method="DELETE", headers=session)
        call(port, "/v1/key", 401, headers=first_auth)
        assert_usage(read_key(port, second_auth), 2, 0)

        account_path = f"/v1/accounts/{account}/api_keys"
        account_key, _ = call(port, account_path, 200, method="POST", headers=session, body={"title": "Account fixture"})
        account_auth = bearer(account_key["secret"])
        unassigned = read_key(port, account_auth)
        assert unassigned["project_id"] is None and not {"monthly_usage", "usage_windows"} & unassigned.keys()
        account_url = admit(account_auth)
        # Older account-key receipts carry the credential identity in actor_id alone.
        sql("UPDATE gateway_requests SET admitting_key_id = NULL WHERE id = :'id'", id=account_url.rsplit("/", 1)[-1])
        account_meta = read_key(port, account_auth)
        projects, _ = call(port, "/v1/projects" + query, 200, headers=session)
        [default] = [entry["id"] for entry in projects if entry["is_default"]]
        assert account_meta["kind"] == "account" and account_meta["label"] == "Account fixture"
        assert account_meta["account_id"] == account and account_meta["project_id"] == default and default != project
        assert account_meta["credential_id"] == account_meta["api_key_ref"] == account_key["api_key"]["id"]
        assert account_meta["principal_id"] is None and account_meta["client_ref"] is None
        assert_usage(account_meta, 1, 0)
        print("PASS exact credential usage windows, funding evidence, scope, read-only and expired keys, and account default behavior")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-current-key-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
