"""Exercise scoped receipt reuse through two replicas and a synthetic chat provider."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from time import sleep
from urllib.parse import urlencode, urlsplit

from smoke_account_usage import project_fixture_database
from smoke_cell_faults import eventually, serve
from smoke_chat_presets import PresetProvider
from smoke_stream_failover import MODEL, configure_chat
from smoke_workflow_contract import HOST, call, command, loopback_port, postgres_bin, ready, rehearse, service


class CacheProvider(PresetProvider):
    def do_POST(self):
        self.server.entered.set()
        sleep(self.server.reply_delay)
        super().do_POST()


def validate_lifetimes(first, second, key, auth, warm, complete, receipt, status, provider, body, sql, session, account, project):
    def ttl(headers, duration):
        return {"Authorization": headers["Authorization"], "X-TokenCraft-Cache-TTL": str(duration)}

    before = len(provider.requests)
    for duration in (0, 301, -1, "1.5", "2e1"):
        failure, _ = call(first, "/v1/chat/completions", 400, method="POST", headers=ttl(auth, duration), body=body)
        assert failure["error"]["code"] == "invalid_cache_option"
    failure, _ = call(first, "/v1/chat/completions", 400, method="POST", headers=auth | {"X-TokenCraft-Cache-TTL": "12"}, body=body)
    assert failure["error"]["code"] == "conflicting_parameters" and len(provider.requests) == before

    equivalent = complete(second, ttl(auth, 300))
    assert status(equivalent) == "HIT" and receipt(equivalent) == receipt(warm)
    shorter = complete(first, ttl(auth, 1))
    assert status(shorter) in ("MISS", "BYPASS") and receipt(shorter) != receipt(warm)

    custom = ttl(key("Custom cache fixture"), 5)
    before = len(provider.requests)
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda port: complete(port, custom), (first, second)))
    original = results[0]
    assert sorted(map(status, results)) in (["COALESCED", "MISS"], ["HIT", "MISS"])
    assert receipt(original) == receipt(results[1]) and len(provider.requests) == before + 1

    def expiry(id):
        return sql("""
            SELECT c.expires_at::text || '|' || extract(epoch from c.expires_at - r.created_at)::text || '|'
                || extract(epoch from c.expires_at - statement_timestamp())::text
            FROM gateway_chat_response_cache c
            JOIN gateway_requests r ON (r.account_id, r.project_id, r.actor_id, r.idempotency_digest)
                = (c.account_id, c.project_id, c.actor_id, c.admission_digest)
            WHERE r.id = :'id'
        """, id=id).split("|")

    deadline, lifetime, _ = expiry(receipt(original))
    assert 3 < float(lifetime) <= 5, lifetime
    hit = complete(second, custom)
    assert status(hit) == "HIT" and receipt(hit) == receipt(original)
    reread, _, remaining = expiry(receipt(hit))
    assert reread == deadline and len(provider.requests) == before + 1
    sleep(max(float(remaining), 0) + 0.1)
    after = complete(second, custom)
    assert status(after) == "MISS" and receipt(after) != receipt(original) and len(provider.requests) == before + 2

    constrained = ttl(key("Short TTL coalescing"), 1)
    before = len(provider.requests)
    provider.reply_delay = 2.5
    try:
        def short_call(port):
            return call(port, "/v1/chat/completions", (200, 409), method="POST", headers=constrained, body=body, timeout=10)

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(short_call, (first, second)))
    finally:
        provider.reply_delay = 0.3
    fresh, = [result for result in results if "choices" in result[0]]
    stale, = [result for result in results if "error" in result[0]]
    assert status(fresh) == "MISS" and stale[0]["error"]["code"] == "cache_invalidated"
    assert receipt(stale) == receipt(fresh) and len(provider.requests) == before + 1

    # Drop the response after the provider starts. Another replica shares the original receipt.
    lost = ttl(key("Custom TTL lost response"), 20)
    provider.entered.clear()
    before = len(provider.requests)
    connection = HTTPConnection(HOST, first, timeout=4)
    try:
        connection.request("POST", "/v1/chat/completions", body=json.dumps(body), headers=lost | {"Content-Type": "application/json"})
        assert provider.entered.wait(6), "the disconnected client never reached the provider"
    finally:
        connection.close()
    recovered = complete(second, lost)
    assert status(recovered) in ("COALESCED", "HIT") and len(provider.requests) == before + 1
    purge = f"/v1/projects/{project}/requests/{receipt(recovered)}/content?account_id={account}"
    call(first, purge, 200, headers=session, method="DELETE")
    next_result = complete(second, lost)
    assert status(next_result) == "MISS" and receipt(next_result) != receipt(recovered) and len(provider.requests) == before + 2


def verify(gateway, directory, settings, session, account, project, *, owner):
    with serve(ThreadingHTTPServer((HOST, 0), CacheProvider)) as provider:
        provider.requests = []
        provider.entered = Event()
        provider.reply_delay = 0.3
        first, second = loopback_port(), loopback_port()
        env = dict(settings, **configure_chat(directory, provider.server_port))
        with (
            service("chat-cache-primary", [gateway], directory,
                    dict(env, TOKENCRAFT_PROCESS_ROLE="combined", API_GATEWAY_PORT=str(first)), lambda: ready(first)),
            service("chat-cache-replica", [gateway], directory,
                    dict(env, TOKENCRAFT_PROCESS_ROLE="api", API_GATEWAY_PORT=str(second)), lambda: ready(second)),
        ):
            keys = f"/v1/projects/{project}/service-principals?account_id={account}"

            def key(name):
                value, _ = call(first, keys, 201, headers=session, method="POST", body={
                    "name": name, "scopes": ["requests:read", "requests:submit", "usage:read"],
                })
                return {"Authorization": "Bearer " + value["token"], "X-TokenCraft-Cache": "true"}

            auth = key("Cache fixture")
            other = key("Separate fixture")
            chat = "/v1/chat/completions"
            body = {"model": MODEL, "messages": [{"role": "user", "content": "A synthetic cache fixture."}]}

            def complete(port, auth=auth, payload=body):
                return call(port, chat, 200, method="POST", headers=auth, body=payload, timeout=12)

            def status(result):
                return result[1]["TokenCraft-Cache-Status"]

            def receipt(result):
                return result[1]["TokenCraft-Request-Id"]

            with ThreadPoolExecutor(max_workers=2) as pool:
                one, two = pool.map(complete, (first, second))
            assert sorted([status(one), status(two)]) in [["COALESCED", "MISS"], ["HIT", "MISS"]]
            assert receipt(one) == receipt(two) and len(provider.requests) == 1
            warm = complete(second)
            assert status(warm) == "HIT" and receipt(warm) == receipt(one) and warm[0] == one[0]
            assert len(provider.requests) == 1
            usage, _ = call(second, "/v1/usage", 200, headers=auth)
            assert usage["totals"]["requests"] == 1

            isolated = complete(second, other)
            assert status(isolated) == "MISS" and receipt(isolated) != receipt(one)
            attributed = complete(first, {**auth, "X-TokenCraft-App-Ref": "synthetic-application"})
            assert status(attributed) in ("MISS", "BYPASS") and receipt(attributed) != receipt(one)
            client = complete(first, {**auth, "X-TokenCraft-Client-Ref": "synthetic-client"})
            assert status(client) in ("MISS", "BYPASS") and receipt(client) != receipt(one)
            idem = {**auth, "Idempotency-Key": "response-cache-independent"}
            explicit = complete(first, idem)
            assert status(explicit) == "BYPASS" and receipt(explicit) != receipt(one)
            assert receipt(complete(second, idem)) == receipt(explicit)
            explicit_ttl = complete(second, {"Authorization": auth["Authorization"], "Idempotency-Key": idem["Idempotency-Key"],
                                             "X-TokenCraft-Cache-TTL": "1"})
            assert status(explicit_ttl) == "BYPASS" and receipt(explicit_ttl) == receipt(explicit)
            assert len(provider.requests) == 5

            path = f"/v1/projects/{project}/requests/{receipt(one)}/content?account_id={account}"
            call(first, path, 200, headers=session, method="DELETE")
            replacement = complete(second)
            assert status(replacement) == "MISS" and receipt(replacement) != receipt(one)

            policy_path = f"/v1/routing-policy?account_id={account}&project_id={project}"
            policy, _ = call(first, policy_path, 200, headers=session)
            call(first, policy_path, 200, headers=session, method="PUT", body={
                "expected_revision": policy["revision"], "policy": {**policy["policy"], "allowed_providers": ["self_hosted"]},
            })
            changed = complete(second)
            assert status(changed) == "MISS" and receipt(changed) != receipt(replacement)
            assert status(complete(first)) == "HIT" and len(provider.requests) == 7
            db = urlsplit(owner["DATABASE_URL"])
            command(postgres_bin() / "psql", "-Xqw", "-h", db.hostname, "-p", str(db.port), "-U", db.username, "-d", db.path.removeprefix("/"),
                    "-v", "ON_ERROR_STOP=1", "-c",
                    "UPDATE gateway_chat_response_cache SET expires_at = now() - interval '1 second'",
                    cwd=directory, env={**owner, "PGPASSWORD": db.password})
            expired = complete(first)
            assert status(expired) == "MISS" and receipt(expired) != receipt(changed) and len(provider.requests) == 8
            sql, _, _ = project_fixture_database(directory, owner)
            validate_lifetimes(first, second, key, auth, expired, complete, receipt, status, provider, body, sql, session, account, project)
            verify_activity(first, second, keys, session, account, project, provider, body,
                            complete, receipt, status, project_fixture_database(directory, owner))
            print("PASS cross-replica cache scope, frozen custom TTL, default equivalence, shorter-window isolation, disconnect, removal and policy invalidation")


def verify_activity(first, second, keys, session, account, project, provider, body, complete, receipt, status, postgres):
    sql, lock, _ = postgres
    client, app = "cache-activity-client", "cache-activity-app"

    def issue(name, scopes):
        key, _ = call(first, keys, 201, method="POST", headers=session,
                      body={"name": name, "client_ref": client, "scopes": scopes})
        return {"Authorization": "Bearer " + key["token"], "X-TokenCraft-Cache": "true", "X-TokenCraft-App-Ref": app}

    scopes = ["requests:submit", "requests:read", "usage:read"]
    auth = issue("Activity scoped credential", scopes)
    other = issue("Isolated usage credential", scopes)
    no_usage = issue("Without Usage access", ["requests:submit"])
    key = call(first, "/v1/key", 200, headers=auth)[0]["data"]
    other_key = call(first, "/v1/key", 200, headers=other)[0]["data"]

    def read(headers=auth, expected=200, **filters):
        root = "/v1/usage/response-cache"
        report, response = call(second, root + ("?" + urlencode(filters) if filters else ""), expected, headers=headers)
        assert response["Cache-Control"] == "private, no-store"
        if expected == 200:
            assert report["project_id"] == project
            assert report["as_of"].endswith("Z")
        return report

    def recorded(headers=auth, **filters):
        return read(headers, **filters)["totals"]

    zeros = {"hits": 0, "coalesced": 0}
    assert recorded() == zeros
    assert recorded(other) == zeros
    past = read(**{"from": "2000-01-01", "to": "2000-01-02"})
    assert past["coverage"] is None and past["totals"] is None
    read(no_usage, 403)
    read({}, 401)
    read(credential_id=other_key["credential_id"], expected=404)
    read(api_key_ref=other_key["api_key_ref"], expected=404)
    read(client_ref="another-client", expected=404)

    provider.entered.clear()
    provider.reply_delay = 1.0
    before_calls = len(provider.requests)
    try:
        with ThreadPoolExecutor(max_workers=2) as tasks:
            cold = tasks.submit(complete, first, auth, body)
            assert provider.entered.wait(5)
            waiting = tasks.submit(complete, second, auth, body)
            original, duplicate = cold.result(timeout=12), waiting.result(timeout=12)
    finally:
        provider.reply_delay = 0.3
    assert status(original) == "MISS" and status(duplicate) == "COALESCED"
    assert receipt(original) == receipt(duplicate) and len(provider.requests) == before_calls + 1
    assert recorded() == {"hits": 0, "coalesced": 1}

    warm = complete(second, auth, body)
    assert status(warm) == "HIT" and receipt(warm) == receipt(original)
    assert recorded() == {"hits": 1, "coalesced": 1}

    with lock("LOCK TABLE gateway_response_cache_activity IN ACCESS EXCLUSIVE MODE;"):
        independent = complete(first, auth, body)
        assert status(independent) == "HIT" and receipt(independent) == receipt(warm)
    assert recorded() == {"hits": 1, "coalesced": 1}

    with ThreadPoolExecutor(max_workers=8) as tasks:
        for _ in range(3):
            replies = list(tasks.map(lambda port: complete(port, auth, body), [first, second] * 4))
            assert all(status(reply) == "HIT" and receipt(reply) == receipt(warm) for reply in replies)
    totals = recorded()
    assert 1 < totals["hits"] <= 25 and totals["coalesced"] == 1
    assert len(provider.requests) == before_calls + 1
    base = {"account_id": account, "project_id": project}
    assert recorded(session, **base, app_ref=app, client_ref=client, api_key_ref=key["api_key_ref"],
                    credential_id=key["credential_id"], model=MODEL, provider="self_hosted") == totals
    assert recorded(session, **base, app_ref=app, client_ref="other") == zeros
    assert recorded(session, **base, app_ref=app, credential_id=other_key["credential_id"]) == zeros
    assert recorded(session, **base, app_ref="other") == zeros
    assert recorded(other) == zeros
    rows = int(sql("SELECT count(*) FROM gateway_response_cache_activity WHERE credential_id = :'id'",
                   id=key["credential_id"]))
    assert 1 <= rows <= 8, rows

    removal = f"/v1/projects/{project}/requests/{receipt(original)}/content?account_id={account}"
    call(first, removal, 200, method="DELETE", headers=session)
    purged = complete(second, auth, body)
    assert status(purged) == "MISS" and receipt(purged) != receipt(original)
    assert recorded() == totals
    policy_path = "/v1/routing-policy?" + urlencode(base)
    policy, _ = call(first, policy_path, 200, headers=session)
    call(first, policy_path, 200, headers=session, method="PUT", body={
        "expected_revision": policy["revision"], "policy": {**policy["policy"], "route_ranking": "price"},
    })
    changed = complete(second, auth, body)
    assert status(changed) == "MISS" and receipt(changed) != receipt(purged)
    assert recorded() == totals

    sql("""
        INSERT INTO gateway_response_cache_activity
           (account_id, project_id, day, credential_id, actor_id, client_ref, app_ref, provider, model, shard, hits, coalesced)
        SELECT account_id, project_id, day - 100, credential_id, actor_id, client_ref, app_ref,
               provider, model, shard, 9999, 0
        FROM gateway_response_cache_activity WHERE credential_id = :'id' LIMIT 1
    """, id=key["credential_id"])
    eventually(lambda: sql("SELECT count(*) FROM gateway_response_cache_activity WHERE hits = 9999") == "0", "expired counter pruning")
    assert recorded() == totals
    print("PASS cache activity measures successful scoped reuse, bounds contention and retention, and survives policy and content changes")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-chat-cache-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify, with_owner=True)


if __name__ == "__main__":
    main()
