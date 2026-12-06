"""Exercise calendar and lifetime service principal budgets across disposable API replicas."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
import json
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory
from threading import Barrier

from postgres_tools import postgres_bin
from smoke_workflow_contract import assert_private_response, call, command, rehearse, setup_api


def verify(gateway, directory, settings, session, account, project, *, owner):
    query = f"?account_id={account}"
    projects = "/v1/projects"
    principals = f"{projects}/{project}/service-principals"
    workload = {"kind": "image", "count": 1, "aspect_ratio": "4:3"}
    catalog = json.loads(Path(settings["TOKENCRAFT_CORE_CATALOG"]).read_text())
    chat_offer, = [offer for offer in catalog["offers"] if offer["id"] == "fixture-partner"]
    chat_offer["pricing"].update(usd_nanos_per_1000_input_tokens=1_000_000,
                                 usd_nanos_per_1000_output_tokens=1_000_000)
    catalog_path = directory / "principal-budget-catalog.json"
    catalog_path.write_text(json.dumps(catalog))
    settings = dict(settings, TOKENCRAFT_CORE_CATALOG=str(catalog_path))

    with setup_api(gateway, directory, settings) as (port, _), setup_api(gateway, directory, settings) as (peer, _):
        def principal(name):
            return call(port, principals + query, 201, method="POST", headers=session, body={
                "name": name,
                "scopes": ["requests:submit", "requests:read", "requests:cancel", "usage:read"],
                "client_ref": "same-budget-fixture-client",
                "attach": False,
            })[0]

        def bearer(record):
            return {"Authorization": "Bearer " + record["token"]}

        def read(path, target=port):
            result, headers = call(target, path, 200, headers=session)
            assert_private_response(headers)
            return result

        def limit(path, revision, amount, expected=200, target=port, *, period=None):
            body = {"expected_revision": revision, "limit_usd_nanos": amount}
            if period is not None:
                body["period"] = period
            return call(target, path, expected, method="PUT", headers=session, body=body)[0]

        def retime(request, unit):
            command(postgres_bin() / "psql", "-Xqw", "-v", "ON_ERROR_STOP=1", "-v", f"request={request}",
                    "-v", f"unit={unit}", owner["DATABASE_URL"], cwd=directory, env=owner, stdin="""
                        UPDATE gateway_requests
                        SET created_at = date_trunc(:'unit', now(), 'UTC') - interval '1 second'
                        WHERE id = :'request';
                    """)

        def quote(auth):
            result, _ = call(port, "/v1/quotes/scoped", 200, method="POST", headers=auth,
                             body={"model": "runtime_image", "workload": workload})
            return result

        def submit(target, auth, quoted, key, expected):
            return call(target, "/v1/requests", expected, method="POST",
                        headers={**auth, "Idempotency-Key": key},
                        body={"quote_id": quoted["id"], "input": quoted["input"]})[0]

        first = principal("Shared guardrail fixture")
        independent = principal("Independent guardrail fixture")
        first_id = first["principal_id"]
        first_budget = f"{principals}/{first_id}/budget{query}"
        other_budget = f"{principals}/{independent['principal_id']}/budget{query}"
        initial = read(first_budget)
        assert initial == {"principal_id": first_id, "revision": 0, "limit_usd_nanos": None,
                           "reserved_usd_nanos": "0", "period": "monthly", "resets_at": initial["resets_at"]}
        reset = datetime.fromisoformat(initial["resets_at"].replace("Z", "+00:00"))
        now = datetime.now(timezone.utc)
        assert reset == datetime(now.year + (now.month == 12), now.month % 12 + 1, 1, tzinfo=timezone.utc)
        call(port, first_budget, 401, headers=bearer(first))
        other_project, _ = call(port, projects + query, 201, method="POST", headers=session,
                                body={"name": "Unrelated guardrail fixture"})
        wrong_project = f"{projects}/{other_project['id']}/service-principals/{first_id}/budget{query}"
        call(port, wrong_project, 404, headers=session)
        limit(wrong_project, 0, 0, expected=404)

        first_auth = bearer(first)
        first_quote = quote(first_auth)
        selected, = [row for row in first_quote["candidates"] if row["offer_id"] == first_quote["selected_offer_id"]]
        estimate = first_quote.get("fallback_max_estimated_usd_nanos", selected["estimated_usd_nanos"])
        assert estimate > 0
        original_key = token_hex(16)
        original = submit(port, first_auth, first_quote, original_key, 202)
        assert read(first_budget, peer)["reserved_usd_nanos"] == str(estimate)

        cap = 2 * estimate
        configured = limit(first_budget, 0, cap)
        assert configured["revision"] == 1 and configured["limit_usd_nanos"] == cap
        assert limit(first_budget, 1, cap, target=peer) == configured
        assert limit(first_budget, 0, 0, expected=409, target=peer)["error"]["code"] == "conflict"
        rotated, _ = call(peer, f"{principals}/{first_id}/keys{query}", 201, method="POST", headers=session, body={})
        rotated_auth = bearer(rotated)
        rotated_quote = quote(rotated_auth)
        simultaneous = Barrier(2, timeout=5)

        def admit(target, auth, quoted):
            simultaneous.wait()
            return submit(target, auth, quoted, token_hex(16), (202, 409))

        with ThreadPoolExecutor(max_workers=2) as clients:
            attempts = [clients.submit(admit, *args) for args in (
                (port, first_auth, first_quote), (peer, rotated_auth, rotated_quote),
            )]
            outcomes = [attempt.result() for attempt in attempts]
        admitted, = [outcome for outcome in outcomes if "id" in outcome]
        denied, = [outcome for outcome in outcomes if "error" in outcome]
        assert denied["error"]["code"] == "monthly_budget_exceeded"
        assert read(first_budget)["reserved_usd_nanos"] == str(cap)

        # Replay authenticates the new credential and returns the original request without reserving again.
        call(port, f"{projects}/{project}/keys/{first['id']}{query}", 204, method="DELETE", headers=session)
        assert submit(peer, rotated_auth, first_quote, original_key, 200) == original
        assert read(first_budget)["reserved_usd_nanos"] == str(cap)
        another_auth = bearer(independent)
        submit(peer, another_auth, quote(another_auth), token_hex(16), 202)
        assert read(other_budget)["reserved_usd_nanos"] == str(estimate)
        assert read(first_budget)["reserved_usd_nanos"] == str(cap)

        # A rejected compatibility request never reaches the synthetic provider.
        denied, _ = call(port, "/v1/responses", 409, method="POST", body={
            "model": "fixture-partner", "input": "Synthetic guardrail request", "max_output_tokens": 16,
        }, headers={**rotated_auth, "Idempotency-Key": token_hex(16)})
        assert denied["error"]["code"] == "monthly_budget_exceeded"

        call(peer, admitted["status_url"] + "/cancel", 200, method="POST", headers=rotated_auth, body={})
        assert read(first_budget)["reserved_usd_nanos"] == str(estimate)
        submit(port, rotated_auth, rotated_quote, token_hex(16), 202)
        cleared = limit(first_budget, 1, None)
        assert cleared["revision"] == 2 and cleared["limit_usd_nanos"] is None
        assert cleared["reserved_usd_nanos"] == str(cap)
        assert limit(first_budget, 1, cap, expected=409)["error"]["code"] == "conflict"
        submit(peer, rotated_auth, rotated_quote, token_hex(16), 202)
        assert read(first_budget)["reserved_usd_nanos"] == str(3 * estimate)

        retime(original["id"], "month")
        assert read(first_budget)["reserved_usd_nanos"] == str(cap)

        windowed = principal("Calendar guardrail fixture")
        window_budget = f"{principals}/{windowed['principal_id']}/budget{query}"
        window_auth = bearer(windowed)
        window_quote = quote(window_auth)
        daily = limit(window_budget, 0, estimate, period="daily")
        today = datetime.now(timezone.utc).replace(hour=0, minute=0, second=0, microsecond=0)
        assert daily["period"] == "daily" and daily["revision"] == 1
        assert datetime.fromisoformat(daily["resets_at"].replace("Z", "+00:00")) == today + timedelta(days=1)
        earlier_key = token_hex(16)
        earlier = submit(port, window_auth, window_quote, earlier_key, 202)
        retime(earlier["id"], "day")
        assert read(window_budget, peer)["reserved_usd_nanos"] == "0"
        submit(peer, window_auth, window_quote, token_hex(16), 202)
        assert submit(port, window_auth, window_quote, token_hex(16), 409)["error"]["code"] == "principal_budget_exceeded"

        weekly = limit(window_budget, 1, cap, period="weekly", target=peer)
        assert weekly["period"] == "weekly" and weekly["revision"] == 2
        assert datetime.fromisoformat(weekly["resets_at"].replace("Z", "+00:00")) == today + timedelta(days=7 - today.weekday())
        retime(earlier["id"], "week")
        assert read(window_budget)["reserved_usd_nanos"] == str(estimate)
        later = submit(port, window_auth, window_quote, token_hex(16), 202)
        assert submit(peer, window_auth, window_quote, token_hex(16), 409)["error"]["code"] == "principal_budget_exceeded"

        lifetime = limit(window_budget, 2, 3 * estimate, period="lifetime")
        assert lifetime["period"] == "lifetime" and lifetime["resets_at"] is None and lifetime["revision"] == 3
        assert lifetime["reserved_usd_nanos"] == str(3 * estimate)
        assert limit(window_budget, 3, 3 * estimate, target=peer) == lifetime
        assert submit(peer, window_auth, window_quote, earlier_key, 200)["id"] == earlier["id"]
        rejected_chat, _ = call(port, "/v1/chat/completions", 409, method="POST", body={
            "model": "fixture-partner", "messages": [{"role": "user", "content": "Synthetic budget check"}],
            "max_completion_tokens": 16,
        }, headers={**window_auth, "Idempotency-Key": token_hex(16)})
        assert rejected_chat["error"]["code"] == "principal_budget_exceeded"
        call(peer, later["status_url"] + "/cancel", 200, method="POST", headers=window_auth, body={})
        assert read(window_budget)["reserved_usd_nanos"] == str(cap)

        limit(first_budget, 2, 10 * estimate)
        client_budget = f"{projects}/{project}/client-budgets/same-budget-fixture-client{query}"
        limit(client_budget, 0, 3 * estimate)
        denied = submit(peer, rotated_auth, rotated_quote, token_hex(16), 409)
        assert denied["error"]["code"] == "monthly_budget_exceeded"
        limit(client_budget, 1, None)

        policy = f"/v1/routing-policy{query}&project_id={project}"
        current_policy, _ = call(port, policy, 200, headers=session)
        call(port, policy, 200, method="PUT", headers=session, body={
            "expected_revision": current_policy["revision"],
            "policy": {"monthly_estimated_budget_usd_nanos": 3 * estimate},
        })
        denied = submit(peer, rotated_auth, quote(rotated_auth), token_hex(16), 409)
        assert denied["error"]["code"] == "monthly_budget_exceeded"

        call(port, f"{principals}/{first_id}{query}", 204, method="DELETE", headers=session)
        call(peer, first_budget, 404, headers=session)
        print("PASS scoped daily, weekly, monthly and lifetime principal guardrails, concurrent cap, rotation, replay, compatible submissions and releases")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-principal-budget-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory),
                 verification=verify, with_owner=True)
