"""Exercise scoped upstream history and evidence against a disposable gateway."""

import argparse
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlencode

from smoke_cell_faults import serve
from smoke_compatible_rerank import RankingProvider
from smoke_plugin_inference import config
from smoke_provider_throttle import database_fixture
from smoke_workflow_contract import HOST, call, loopback_port, ready, rehearse, service


def specimen(number):
    return f"req_{number:026d}"


def seed(query, donor):
    query(r"""
        WITH specimens AS MATERIALIZED (
            SELECT n, 'req_' || lpad(n::text, 26, '0') AS request_id,
                   r.account_id, r.project_id, r.actor_id, r.admitting_key_id, r.client_ref,
                   r.model, r.offer_id, r.provider, r.quote, r.adapter, r.estimated_usd_nanos,
                   p.binding_digest, p.upstream_model,
                   date_trunc('day', statement_timestamp(), 'UTC') - interval '1 hour' AS created
            FROM gateway_requests r JOIN gateway_provider_runs p ON p.request_id = r.id
            CROSS JOIN generate_series(1, 29) n WHERE r.id = :'donor'
        ), inserted AS (
            INSERT INTO gateway_requests (id, account_id, project_id, actor_id, admitting_key_id, client_ref,
                       idempotency_digest, intent_digest, model, offer_id, provider, quote, adapter,
                       estimated_usd_nanos, created_at, dispatched_at, provider_submit_started_at, failed_at)
            SELECT request_id, account_id, project_id, actor_id, admitting_key_id,
                   CASE WHEN n = 29 THEN 'upstream-sibling' ELSE client_ref END,
                   lpad(request_id, 64, '0'), repeat('f', 64), model, offer_id, provider, quote,
                   CASE WHEN n IN (24, 25) THEN 'openai_compatible_chat' ELSE adapter END,
                   estimated_usd_nanos, created,
                   CASE WHEN n <> 26 THEN created + interval '1 second' END,
                   CASE WHEN n NOT IN (26, 27) THEN created + interval '1 second' END,
                   created + interval '3 seconds'
            FROM specimens ORDER BY n RETURNING id
        )
        INSERT INTO gateway_provider_runs (request_id, binding_digest, upstream_model, route_retries, compute_attempts)
        SELECT i.id, binding_digest, upstream_model,
               CASE WHEN n = 26 THEN jsonb_build_array(jsonb_build_object(
                   'kind', 'offer_fallback', 'at', created + interval '2 seconds',
                   'decision', jsonb_build_object('offer_id', offer_id, 'previous_provider', 'self_hosted')))
               ELSE '[]'::jsonb END,
               CASE WHEN n IN (24, 25) THEN jsonb_build_array(jsonb_build_object(
                   'started_at', created + interval '1 second',
                   'selection', '{"home_cell":"home","stack":"chat","target":"primary","cloud":"local","region":"fixture","zone":"a","priority":1}'::jsonb,
                   'result', jsonb_build_object('status', CASE WHEN n = 24 THEN 'transport_unconfirmed' ELSE 'deadline_before_send' END,
                                                'observed_at', created + interval '1300 milliseconds')))
               ELSE '[]'::jsonb END
        FROM inserted i JOIN specimens s ON s.request_id = i.id
    """, donor=donor)


def verify(gateway, directory, settings, session, account, project):
    _, _, query = database_fixture(directory, settings)
    with serve(ThreadingHTTPServer((HOST, 0), RankingProvider)) as supplier:
        supplier.jobs, supplier.release = {}, True
        port = loopback_port()
        env = dict(config(directory, supplier.server_port, settings), API_GATEWAY_PORT=str(port))
        with service("upstream-history", [gateway], directory, env, lambda: ready(port)):
            def credential(client, scopes):
                issued, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                                 headers=session, method="POST", body={"name": client, "client_ref": client, "scopes": scopes})
                return {"Authorization": f"Bearer {issued['token']}"}

            auth = credential("upstream-fixture", ["requests:read", "requests:submit"])
            sibling = credential("upstream-sibling", ["requests:read"])
            write_only = credential("upstream-writer", ["requests:submit"])
            _, headers = call(port, "/v1/rerank", 200, method="POST", timeout=15,
                              headers={**auth, "Idempotency-Key": "upstream-history-fixture"},
                              body={"model": "rerank", "query": "Synthetic fixture", "documents": ["one", "two"]})
            donor = headers["TokenCraft-Request-Id"]
            seed(query, donor)
            today = datetime.now(timezone.utc).date()
            window = {"from": str(today - timedelta(days=1)), "to": str(today + timedelta(days=1))}

            def history(headers=auth, expected=200, **filters):
                page, response = call(port, "/v1/upstream-requests?" + urlencode(window | filters), expected, headers=headers)
                assert response["Cache-Control"] == "private, no-store"
                return page

            first = history()
            assert len(first["requests"]) == 25 and first["next_after"] == specimen(2), first["next_after"]
            assert first["requests"][0]["id"] == specimen(28)
            by_id = {row["id"]: row for row in first["requests"]}
            assert specimen(25) not in by_id and specimen(27) not in by_id and specimen(29) not in by_id
            retry, = by_id[specimen(26)]["evidence"]
            assert retry["kind"] == "route_retry" and retry["outcome"] == "rejected_before_acceptance"
            assert by_id[specimen(24)]["evidence"][0]["transport_observation_ms"] == 300
            assert by_id[specimen(28)]["request_elapsed_ms"] == 3000
            assert by_id[specimen(28)]["evidence"][0]["authorization_to_acknowledgement_ms"] is None
            second = history(after=first["next_after"])
            assert [row["id"] for row in second["requests"]] == [specimen(1), donor], second
            row = second["requests"][1]
            assert row["provider"] == "self_hosted" and row["status"] == "succeeded"
            evidence, = row["evidence"]
            assert evidence["provider_response_observed"] and evidence["authorization_to_acknowledgement_ms"] >= 0
            assert history(request_id=donor, credential_id=row["credential_id"], status="succeeded", model="rerank")["requests"] == [row]
            assert history(headers=session, account_id=account, project_id=project, client_ref="upstream-fixture", request_id=donor)["requests"] == [row]
            assert history(headers=sibling, request_id=donor)["requests"] == []
            assert history(headers=sibling, after=first["next_after"])["requests"] == []
            history(headers=sibling, expected=404, client_ref="upstream-fixture")
            history(headers=write_only, expected=403)
            history(expected=400, **{"from": "2000-01-01"})
            other, _ = call(port, f"/v1/projects?account_id={account}", 201, headers=session, method="POST",
                            body={"name": "Upstream sibling project"})
            assert history(headers=session, account_id=account, project_id=other["id"], request_id=donor)["requests"] == []
            history(expected=404, project_id=other["id"])
            assert len(supplier.jobs) == 1
            print("PASS upstream history scopes and paginates durable transport, retry, and receipt evidence", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-upstream-history-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify)
