"""Check durable Responses admission, scope, replay, cancellation, and result retention."""

import argparse
from contextlib import ExitStack
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic, sleep
from urllib.parse import parse_qs, urlencode, urlsplit

from smoke_workflow_contract import (
    assert_private_response, call, command, loopback_port, postgres_bin, ready, rehearse, service,
)


def verify(gateway, directory, settings, session, account, project, *, owner):
    catalog = json.loads(Path(settings["TOKENCRAFT_CORE_CATALOG"]).read_bytes())
    seed = next(row for row in catalog["offers"] if row["id"] == "fixture-chat")
    paid = dict(seed, id="background-chat", model="background-chat", pricing={
        "kind": "text", "usd_nanos_per_1000_input_tokens": 100_000,
        "usd_nanos_per_1000_output_tokens": 100_000,
    })
    catalog["offers"].append(paid)
    catalog_file = directory / "background-catalog.json"
    catalog_file.write_text(json.dumps(catalog))
    env = dict(settings, TOKENCRAFT_CORE_CATALOG=str(catalog_file))
    port = int(settings["API_GATEWAY_PORT"])
    root = "/v1/responses"
    client = "writing:background"
    scope = "?" + urlencode({"account_id": account, "project_id": project})
    client_scope = scope + "&" + urlencode({"client_ref": client})
    control = f"/v1/projects/{project}"
    admin_scope = f"?account_id={account}"

    with ExitStack() as stack:
        stack.enter_context(service("responses-api", [gateway], directory, env, lambda: ready(port)))

        def principal(name, scopes, reference=client, project_id=project):
            value, _ = call(port, f"/v1/projects/{project_id}/service-principals{admin_scope}", 201, method="POST",
                            body={"name": name, "client_ref": reference, "scopes": scopes}, headers=session)
            return value, {"Authorization": "Bearer " + value["token"]}

        scopes = ["requests:submit", "requests:read", "requests:cancel"]
        credential, auth = principal("Background", scopes)
        _, sibling = principal("Other client", scopes, "writing:other")
        _, submit_only = principal("Submit only", ["requests:submit"])
        _, read_only = principal("Read only", ["requests:read"])
        foreign, _ = call(port, "/v1/projects" + admin_scope, 201, method="POST",
                          body={"name": "Other Responses"}, headers=session)
        _, foreign_auth = principal("Other project", scopes, project_id=foreign["id"])

        body = {"model": "background-chat", "input": "Synthetic exact background intent", "max_output_tokens": 48,
                "background": True, "store": False}
        cost = {"X-TokenCraft-Max-Cost-Nanos": "150000", "X-TokenCraft-App-Ref": "background-smoke"}

        def submit(payload, key, status=202, *, headers=auth, path=root, cap=cost):
            return call(port, path, status, method="POST", body=payload, timeout=4, headers={
                **headers, **cap, **({"Idempotency-Key": key} if key else {}),
            })

        def inspect(receipt, status=200, *, headers=auth):
            return call(port, receipt["response_url"], status, headers=headers)

        def cancel(receipt, status=200, *, headers=auth):
            url, _, query = receipt["response_url"].partition("?")
            return call(port, url + "/cancel" + ("?" + query if query else ""), status, method="POST", headers=headers)

        submit(body, None, 400)
        submit(dict(body, stream=True), "invalid-stream-background", 400)
        submit(dict(body, store=True, input=[{"role": "user", "content": "Unsupported stateful item input."}]),
               "invalid-store-background", 400)
        submit(body, "price-cap-background", 400, cap={"X-TokenCraft-Max-Cost-Nanos": "0"})
        submit(body, "conflicting-client-background", 400,
               path=root + "?" + urlencode({"client_ref": client}), headers={**auth, "X-TokenCraft-Client-Ref": "writing:other"})
        submit(dict(body, background=False), "console-sync-denied", 401, headers=session, path=root + client_scope)

        start = monotonic()
        receipt, response = submit(body, "durable-responses-one")
        assert_private_response(response)
        assert monotonic() - start < 4
        assert receipt["id"] == "resp_" + receipt["request_id"][4:]
        assert receipt["status"] == "queued" and receipt["background"] and receipt["object"] == "response"
        assert response["Location"] == receipt["response_url"] and response["TokenCraft-Request-Id"] == receipt["request_id"]
        assert receipt["status_url"].startswith("/v1/requests/")
        assert parse_qs(urlsplit(receipt["response_url"]).query) == {"client_ref": [client]}
        assert submit(dict(body, stream=False), "durable-responses-one", 200)[0] == receipt
        submit(dict(body, input="Changed synthetic input"), "durable-responses-one", 409)
        submit(dict(body, background=False), "durable-responses-one", 409)
        view, poll = inspect(receipt)
        assert view["status"] == view["request_status"] == "queued" and view["can_cancel"]
        assert not view["output"] and view["usage"] is None and poll["Retry-After"]
        inspect(receipt, 304, headers={**auth, "If-None-Match": poll["ETag"]})
        inspect(receipt, 404, headers=sibling)
        inspect(receipt, 404, headers=foreign_auth)
        inspect(receipt, 403, headers=submit_only)
        assert inspect(receipt, headers=read_only)[0]["request_id"] == receipt["request_id"]
        cancel(receipt, 403, headers=read_only)
        recovered, _ = call(port, "/v1/requests/receipt", 200, headers={**auth, "Idempotency-Key": "durable-responses-one"})
        assert recovered["id"] == receipt["request_id"]
        native, _ = call(port, receipt["status_url"], 200, headers=auth)
        assert native["app_ref"] == "background-smoke" and native["client_ref"] == client
        assert native["quote"]["responses_background"] is True

        browser, _ = submit(dict(body, input="Synthetic browser job"), "durable-responses-browser", headers=session, path=root + client_scope)
        assert parse_qs(urlsplit(browser["response_url"]).query) == parse_qs(client_scope[1:])
        assert parse_qs(urlsplit(browser["status_url"]).query) == parse_qs(scope[1:])
        recovered, _ = call(port, "/v1/requests/receipt" + scope, 200, headers={**session, "Idempotency-Key": "durable-responses-browser"})
        assert recovered["id"] == browser["request_id"]
        cancel(browser, headers=session)
        cancelled, _ = inspect(browser, headers=session)
        assert cancelled["status"] == "cancelled" and cancelled["request_status"] == "canceled"
        assert not cancelled["output"] and not cancelled["can_cancel"]
        assert submit(dict(body, input="Synthetic browser job"), "durable-responses-browser", 200, headers=session, path=root + client_scope)[0] == browser

        # A paid native dispatch fence blocks cancellation even while a provider outcome is pending.
        busy, _ = submit(dict(body, input="Synthetic paid-dispatch fixture"), "durable-responses-fenced")
        statement = directory / "mark-dispatch.sql"
        statement.write_text("""
          UPDATE gateway_requests SET dispatched_at = clock_timestamp(), billable_dispatch_at = clock_timestamp()
          WHERE id = :'request';
        """)
        command(postgres_bin() / "psql", "-Xw", owner["DATABASE_URL"], "-v", "ON_ERROR_STOP=1",
                "-v", f"request={busy['request_id']}", "-f", statement, cwd=directory, env=owner)
        cancel(busy, 409)

        worker_port = loopback_port()
        stack.enter_context(service("responses-worker", [gateway], directory,
            dict(env, TOKENCRAFT_PROCESS_ROLE="worker", API_GATEWAY_PORT=str(worker_port)), lambda: ready(worker_port)))
        for _ in range(70):
            view, _ = inspect(receipt)
            if view["request_status"] == "succeeded":
                break
            assert view["request_status"] in ("queued", "running"), view
            sleep(0.1)
        assert view["status"] == "completed" and view["result_status"] == "available", view
        assert view["model"] == "background-chat" and view["created_at"] <= view["completed_at"] and view["result_expires_at"]
        assert view["usage"]["input_tokens"] == 2 and view["usage"]["output_tokens"] == 1
        assert view["output"][0]["type"] == "message" and view["output"][0]["content"][0]["text"] == "standby"
        cancel(receipt, 409)
        sync, sync_headers = call(port, root, 200, method="POST", headers=auth, body={"model": "background-chat", "input": "Synthetic synchronous response"})
        assert sync["status"] == "completed" and not sync["background"] and sync_headers["Location"].startswith("/v1/requests/")
        call(port, f"{root}/{sync['id']}", 404, headers=auth)
        call(port, f"{root}/{sync['id']}/cancel", 404, method="POST", headers=auth)

        statement.write_text("""
          UPDATE gateway_provider_runs SET result_expires_at = clock_timestamp() - interval '1 second'
          WHERE request_id = :'request';
        """)
        command(postgres_bin() / "psql", "-Xw", owner["DATABASE_URL"], "-v", "ON_ERROR_STOP=1",
                "-v", f"request={receipt['request_id']}", "-f", statement, cwd=directory, env=owner)
        expired, _ = inspect(receipt)
        assert expired["status"] == "completed" and expired["result_status"] == "expired"
        assert not expired["output"] and expired["usage"] is None

        call(port, f"{control}/requests/{receipt['request_id']}/content{admin_scope}", 200, method="DELETE", headers=session)
        removed, _ = inspect(receipt)
        assert removed["status"] == "completed" and removed["result_status"] == "removed"
        assert not removed["output"] and removed["usage"] is None
        assert submit(body, "durable-responses-one", 200)[0] == receipt
        call(port, f"{control}/keys/{credential['id']}{admin_scope}", 204, method="DELETE", headers=session)
        inspect(receipt, 401)
        print("PASS background admission without a worker, exact replay and recovery, scoped cancellation and paid fence")
        print("PASS worker completion, provider evidence, separate synchronous receipts, expiry/removal, and current authorization")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-background-responses-") as folder:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(folder), verification=verify, with_owner=True)
