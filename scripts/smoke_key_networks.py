"""Rehearse credential network enforcement with direct and trusted proxy peers."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from postgres_tools import hold_database_locks
from smoke_cell_faults import eventually
from smoke_current_api_key import bearer
from smoke_provider_throttle import database_fixture
from smoke_workflow_contract import (
    MCP_FIXTURE_CLIENT, assert_private_response, call, loopback_port, mcp_oauth_fixture, provision, ready, rehearse, service,
    wait_for_run,
)
from smoke_workflow_date_time import step


def verify(gateway, directory, settings, session, account, project, *, owner):
    psql, pg_env, sql = database_fixture(directory, owner)
    path = f"/v1/organizations/{account}/key-networks"
    project_path = f"/v1/projects/{project}"
    query = f"?account_id={account}"
    api, proxy, worker = loopback_port(), loopback_port(), loopback_port()
    local = dict(settings, API_GATEWAY_PORT=str(api), APP_BASE_URL=f"http://localhost:{api}",
                 TOKENCRAFT_MCP_ORIGIN=f"http://localhost:{api}", TOKENCRAFT_MCP_CLIENTS=json.dumps([{
                     "client_id": MCP_FIXTURE_CLIENT, "name": "Network policy fixture",
                     "redirect_uris": ["http://127.0.0.1:9/callback"],
                 }]))
    local.pop("TOKENCRAFT_KEY_TRUSTED_PROXY_IPS", None)
    ingress = dict(local, API_GATEWAY_PORT=str(proxy), APP_BASE_URL=f"http://localhost:{proxy}",
                   TOKENCRAFT_KEY_TRUSTED_PROXY_IPS="127.0.0.1")
    worker_env = dict(local, API_GATEWAY_PORT=str(worker), TOKENCRAFT_PROCESS_ROLE="worker")
    with (service("direct-key-networks", [gateway], directory, local, lambda: ready(api)),
          service("trusted-key-networks", [gateway], directory, ingress, lambda: ready(proxy)),
          service("key-networks-worker", [gateway], directory, worker_env, lambda: ready(worker))):
        def request(target, target_path, status=200, *, auth=session, **kwargs):
            value, headers = call(target, target_path, status, headers=auth, **kwargs)
            assert_private_response(headers)
            return value

        def issue_account(target, auth):
            key = request(api, f"/v1/accounts/{target}/api_keys", auth=auth,
                          method="POST", body={"title": "Network policy fixture"})
            return bearer(key["secret"])

        def update(revision, networks, status=200):
            return request(api, path, status, method="PUT",
                           body={"expected_revision": revision, "networks": networks})

        account_auth = issue_account(account, session)
        foreign_session, foreign_account, _ = provision(api)
        foreign_auth = issue_account(foreign_account, foreign_session)
        service_key = request(api, project_path + "/service-principals" + query, 201, method="POST",
                              body={"name": "Networks inference fixture", "scopes": ["requests:submit", "requests:read"]})
        project_auth = bearer(service_key["token"])
        management = request(api, project_path + "/management-keys" + query, 201, method="POST",
                             auth={**session, "Idempotency-Key": "networks-management"},
                             body={"name": "Networks management fixture", "purpose": "chat_presets",
                                   "access": "read_only", "expires_in_days": 30})
        graph = {"schema": 1, "title": "Network policy clock", "max_usd_nanos": 0,
                 "nodes": [step("stamp", "rfc3339", "UTC")], "inputs": {}, "outputs": {"stamp": "stamp"}}
        draft = request(api, project_path + "/workflows" + query, 201, method="POST", body=graph)
        manage = project_path + f"/workflows/{draft['id']}"
        trial = request(api, manage + "/test-runs" + query, 202, method="POST",
                        auth={**session, "Idempotency-Key": "key-network-workflow-draft"},
                        body={"revision": draft["revision"], "inputs": {}})
        wait_for_run(api, trial, session)
        request(api, manage + "/versions" + query, method="POST", body={"revision": draft["revision"], "active_version": None})
        app = request(api, manage + "/apps" + query, 201, method="POST",
                      body={"name": "Networks workflow fixture", "days": 1, "scopes": ["runs:submit", "runs:read"]})
        workflow = project_path + f"/workflow-endpoints/{draft['id']}"
        _, issue_code, exchange, _ = mcp_oauth_fixture(api, session, account, project)
        mcp = bearer(exchange(issue_code(), 200)["access_token"])
        ping = {"jsonrpc": "2.0", "id": 1, "method": "ping"}

        def check_keys(port, status, forward=None):
            extra = {} if forward is None else {"X-Forwarded-For": forward}
            for credential in (account_auth, project_auth):
                request(port, "/v1/key", status, auth={**credential, **extra})
            request(port, "/v1/management/presets", status, auth={**bearer(management["token"]), **extra})
            request(port, workflow + "/openapi.json", status, auth={**bearer(app["secret"]), **extra})
            call(port, "/mcp", status, method="POST", body=ping,
                 headers={**mcp, **extra, "Origin": local["TOKENCRAFT_MCP_ORIGIN"]})

        empty = request(api, path)
        assert empty == {"account_id": account, "revision": 0, "networks": [], "source_ip": "127.0.0.1", "source_allowed": True}
        request(api, path, 401, auth=account_auth)
        request(api, path, (403, 404), auth=foreign_session)
        update(0, ["192.0.2.4/24"], 400)
        update(0, ["::ffff:192.0.2.4"], 400)
        check_keys(api, 200)

        quote = request(api, "/v1/quotes/scoped", auth=project_auth, method="POST", body={
            "model": "runtime_image", "workload": {"kind": "image", "count": 1, "aspect_ratio": "4:3"},
        })
        with ThreadPoolExecutor(max_workers=1) as callers:
            with hold_database_locks((*psql, "-q", "-v", f"account={account}"), directory, pg_env, """
                    UPDATE accounts SET gateway_key_networks = ARRAY['192.0.2.0/24'::cidr] WHERE id = :'account';
                """, commit=True):
                pending = callers.submit(request, api, "/v1/requests", 403, method="POST",
                                         auth={**project_auth, "Idempotency-Key": "network-policy-admission-fence"},
                                         body={"quote_id": quote["id"], "input": quote["input"]}, timeout=7)
                eventually(lambda: sql("""SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                    WHERE wait_event_type = 'Lock' AND query ILIKE '%FOR SHARE%' AND query ILIKE '%FROM accounts%')""") == "t",
                           "in-flight request waits behind the account network policy")
            pending.result(timeout=8)

        networks = ["192.0.2.0/24", "2001:db8::/32"]
        restricted = update(0, networks)
        assert restricted["revision"] == 1 and restricted["networks"] == networks and not restricted["source_allowed"]
        assert update(0, list(reversed(networks))) == restricted
        update(0, ["127.0.0.1"], 409)
        check_keys(api, 403, "192.0.2.17")
        request(api, "/v1/key", auth=foreign_auth)
        check_keys(proxy, 200, "192.0.2.17")
        check_keys(proxy, 200, "2001:db8::1")
        check_keys(proxy, 403)
        check_keys(proxy, 403, "192.0.2.17, 127.0.0.1")
        check_keys(proxy, 403, "198.51.100.7")
        checked = request(proxy, path, auth={**session, "X-Forwarded-For": "192.0.2.17"})
        assert checked["source_ip"] == "192.0.2.17" and checked["source_allowed"]

        admitted = request(proxy, workflow + "/runs", 202, method="POST",
                           auth={**bearer(app["secret"]), "X-Forwarded-For": "192.0.2.17",
                                 "Idempotency-Key": "allowed-workflow-network"}, body={"inputs": {}})
        request(api, admitted["status_url"], 403, auth=bearer(app["secret"]))
        request(proxy, admitted["status_url"], auth={**bearer(app["secret"]), "X-Forwarded-For": "192.0.2.17"})
        assert update(1, []) == dict(empty, revision=2)
        check_keys(api, 200)
        assert sql("SELECT count(*) FROM gateway_requests WHERE account_id = :'account'", account=account) == "0"

    print("PASS verified direct and proxy IPs, IPv4 and IPv6 allowlists, five credential paths, cross-account isolation and admission recheck")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-key-networks-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory),
                 verification=verify, with_owner=True)
