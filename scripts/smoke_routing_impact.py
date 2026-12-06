"""Verify read-only project routing impact against real scoped fixture receipts."""

import argparse
from contextlib import ExitStack
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory
from urllib.parse import urlencode

from smoke_account_usage import bearer, project_fixture_database
from smoke_cell_faults import serve
from smoke_multimodal_chat import Fixture
from smoke_stream_failover import CHAT, MODEL, configure_chat
from smoke_workflow_contract import HOST, assert_private_response, call, provision, ready, rehearse, service


BACKUP = "impact-backup"
PROVIDERS = {"first": "self_hosted", "second": "openrouter", "backup": "impact_fixture"}


class ImpactProvider(Fixture):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and request["model"] == MODEL and not request["stream"]
        self.server.calls += 1
        self.buffered(self.server.label)


def verify(gateway, directory, settings, session, account, project):
    sql, _, _ = project_fixture_database(directory, settings)
    with ExitStack() as services:
        remotes = {}
        for name in PROVIDERS:
            remote = services.enter_context(serve(ThreadingHTTPServer((HOST, 0), ImpactProvider)))
            remote.calls, remote.label = 0, name
            remotes[name] = remote
        config = configure_chat(directory, remotes["first"].server_port)
        catalog = Path(config["TOKENCRAFT_CORE_CATALOG"])
        template, = json.loads(catalog.read_text())["offers"]
        catalog.write_text(json.dumps({"version": 1, "offers": [
            dict(template, id=f"impact-{name}", local_binding=f"impact-{name}", provider=provider,
                 model=BACKUP if name == "backup" else MODEL, pricing={
                 "kind": "text", "usd_nanos_per_1000_input_tokens": index * 1_000,
                 "usd_nanos_per_1000_output_tokens": index * 1_000,
            })
            for index, (name, provider) in enumerate(PROVIDERS.items(), 1)
        ]}), encoding="utf-8")
        Path(config["TOKENCRAFT_LOCAL_CHAT_BINDINGS"]).write_text(json.dumps({"version": 1, "bindings": [
            {"name": f"impact-{name}", "endpoint": f"http://{HOST}:{remote.server_port}{CHAT}"}
            for name, remote in remotes.items()
        ]}), encoding="utf-8")
        port = int(settings["API_GATEWAY_PORT"])
        services.enter_context(service("routing-impact", [gateway], directory,
                                       dict(settings, **config, TOKENCRAFT_PROCESS_ROLE="combined"), lambda: ready(port)))
        other, _ = call(port, f"/v1/projects?account_id={account}", 201, headers=session, method="POST",
                        body={"name": "Impact isolation fixture"})

        def key(target, client):
            result, _ = call(port, f"/v1/projects/{target}/service-principals?account_id={account}", 201,
                             headers=session, method="POST", body={"name": client, "client_ref": client,
                             "scopes": ["requests:read", "requests:submit"]})
            return bearer(result)

        auth = key(project, "impact-client")
        sibling = key(other["id"], "impact-sibling")

        def run(credential=auth, **overrides):
            shape = {"model": MODEL} if "models" not in overrides else {}
            result, headers = call(port, CHAT, 200, method="POST", timeout=12,
                                   headers={**credential, "Idempotency-Key": token_hex(16)}, body={
                                       **shape, "messages": [{"role": "user", "content": "Synthetic impact fixture text."}],
                                       "max_completion_tokens": 32, **overrides,
                                   })
            assert result["choices"][0]["message"]["content"] == "first"
            return headers["TokenCraft-Request-Id"]

        plain = run()
        hard = run(provider={"only": [PROVIDERS["first"]]})
        fallback = run(models=[MODEL, BACKUP])
        sticky = run(session_id="policy-impact-fixture")
        unrelated = run(credential=sibling)
        outsider_session, outsider_account, outsider_project = provision(port)

        def snapshot():
            return sql("""
                SELECT (SELECT count(*) FROM gateway_requests WHERE account_id = :'account'),
                       (SELECT count(*) FROM gateway_routing_policies WHERE account_id = :'account')
            """, account=account), sum(remote.calls for remote in remotes.values())

        def impact(policy=None, *, expected=200, revision=0, days=7, headers=session, target=project, org=account):
            query = urlencode({"account_id": org, **({"project_id": target} if target else {})})
            result, response = call(port, f"/v1/routing-policy/impact?{query}", expected, headers=headers,
                                    method="POST", body={"expected_revision": revision, "policy": policy or {},
                                    "window_days": days})
            if expected == 200:
                assert_private_response(response)
            return result

        before = snapshot()
        report = impact({"allowed_providers": [PROVIDERS["second"], PROVIDERS["backup"]]})
        assert report["account_id"] == account and report["project_id"] == project and report["project_revision"] == 0
        assert report["summary"] == {
            "sampled": 4, "comparable": 2, "changed_routes": 2, "changed_models": 0,
            "changed_outputs": 0, "newly_rejected": 1,
            "current": {"selected": 3, "rejected": 0, "unknown": 1},
            "draft": {"selected": 2, "rejected": 1, "unknown": 1},
        }, report
        rows = {row["request_id"]: row for row in report["requests"]}
        assert set(rows) == {plain, hard, fallback, sticky} and unrelated not in rows
        assert rows[plain]["current"]["offer_id"] == "impact-first"
        assert rows[plain]["draft"]["offer_id"] == "impact-second" and rows[plain]["route_changed"]
        assert rows[hard]["draft"]["state"] == "rejected"
        assert rows[sticky]["draft"] == {"state": "unknown", "reason": "saved_workload_needs_additional_evidence"}
        paired = report["paired_estimates"]
        assert paired["pairs"] == 2
        assert int(paired["delta_usd_nanos"]) == int(paired["draft_usd_nanos"]) - int(paired["current_usd_nanos"]) > 0

        moved = impact({"allowed_providers": [PROVIDERS["backup"]]})
        assert moved["summary"]["changed_models"] == 1 and moved["summary"]["newly_rejected"] == 2
        changed, = [row for row in moved["requests"] if row["model_changed"]]
        assert changed["request_id"] == fallback and changed["draft"]["model"] == BACKUP
        assert changed["current"]["model"] == MODEL
        assert moved["paired_estimates"]["pairs"] == 1

        isolated = impact(target=other["id"])
        assert [row["request_id"] for row in isolated["requests"]] == [unrelated]
        empty = impact(headers=outsider_session, target=outsider_project, org=outsider_account)
        assert empty["summary"]["sampled"] == 0 and empty["paired_estimates"] is None
        impact(revision=1, expected=409)
        impact(days=1, expected=400)
        impact(target=None, expected=400)
        impact(headers=outsider_session, expected=(403, 404))
        impact(headers=auth, expected=401)
        assert snapshot() == before

        sql("""
            INSERT INTO gateway_requests (
                id, account_id, project_id, actor_id, client_ref, idempotency_digest, intent_digest,
                model, offer_id, provider, quote, adapter, estimated_usd_nanos, created_at, dispatched_at, succeeded_at
            )
            SELECT 'req_' || lpad(n::text, 26, '0'), r.account_id, r.project_id, r.actor_id, r.client_ref,
                lpad(n::text, 64, '0'), repeat('3', 64), r.model, r.offer_id, r.provider, r.quote,
                r.adapter, r.estimated_usd_nanos, statement_timestamp() - interval '1 hour' - (n * interval '1 second'),
                r.dispatched_at, r.succeeded_at
            FROM gateway_requests r CROSS JOIN generate_series(1, 12) n WHERE r.id = :'subject'
        """, subject=plain)
        before = snapshot()
        capped = impact()
        assert capped["sample_limit"] == capped["summary"]["sampled"] == 8
        assert {plain, hard, fallback, sticky} <= {row["request_id"] for row in capped["requests"]}
        assert capped["summary"]["changed_routes"] == capped["summary"]["changed_models"] == 0
        assert capped["paired_estimates"]["delta_usd_nanos"] == "0"
        assert snapshot() == before
        print("PASS policy impact compares bounded scoped receipts, isolates draft changes, and performs no writes or provider sends")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-routing-impact-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
