"""Measure admitted routing work while keeping admission waits, queue time, and dispatch separate."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from http.client import HTTPConnection
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic_ns, sleep

from postgres_tools import hold_database_locks
from smoke_cell_faults import eventually
from smoke_connector_recovery import connector_server
from smoke_provider_throttle import database_fixture
from smoke_stream_failover import CHAT, RESPONSES
from smoke_workflow_contract import HOST, ROOT, call, ready, rehearse, service


SOURCE = "gateway_admission_monotonic"
LEGACY = "req_" + "0" * 26
PROMPT = "Describe a synthetic routing timing fixture."
CHAT_BODY = {"model": "fixture-partner", "stream": True, "max_completion_tokens": 8,
             "messages": [{"role": "user", "content": PROMPT}]}


def streaming_receipt(port, path, auth, idem, body):
    start = monotonic_ns()
    connection = HTTPConnection(HOST, port, timeout=12)
    try:
        connection.request("POST", path, json.dumps(body), {
            **auth, "Idempotency-Key": idem, "Content-Type": "application/json",
        })
        response = connection.getresponse()
        assert response.status == 200, (response.status, response.read())
        assert response.headers.get_content_type() == "text/event-stream"
        request = response.getheader("TokenCraft-Request-Id")
        assert request and response.getheader("Location")
        return request, (monotonic_ns() - start) // 1000
    finally:
        connection.close()


def verify(gateway, directory, settings, session, account, project):
    port = int(settings["API_GATEWAY_PORT"])
    psql, pg_env, sql = database_fixture(directory, settings)
    principal_path = f"/v1/projects/{project}/service-principals?account_id={account}"
    api = dict(settings, TOKENCRAFT_PROCESS_ROLE="api")

    def credential(name, client, scopes=("requests:submit", "requests:read")):
        issued, _ = call(port, principal_path, 201, method="POST", headers=session,
                         body={"name": name, "client_ref": client, "scopes": list(scopes)})
        return issued["principal_id"], {"Authorization": "Bearer " + issued["token"]}

    def observation(request, auth, *, present=True):
        trace_path = f"/v1/requests/{request}/trace"
        trace, headers = call(port, trace_path, 200, headers=auth)
        call(port, trace_path, 304, headers={**auth, "If-None-Match": headers["ETag"]})
        generation, _ = call(port, f"/v1/generations/{request}", 200, headers=auth)
        # These processes have no workers. Verify queue time remains unrecorded.
        timing = generation["timing"]
        assert "sent_at" not in timing and "time_to_send_ms" not in timing
        if not present:
            assert "routing_decision" not in timing and "routing_decision" not in trace["evidence"]
            return None
        recorded = trace["evidence"]["routing_decision"]
        assert recorded == timing["routing_decision"]
        assert recorded["source"] == SOURCE and 0 <= recorded["duration_us"] <= 120_000_000
        assert any(field["label"] == "Routing decision (µs)" and field["value"] == str(recorded["duration_us"])
                   for step in trace["evidence"]["steps"] if step["id"] == "routing" for field in step["attributes"])
        persisted = sql("""
            SELECT json_build_object('duration_us', routing_decision_us, 'source', routing_decision_source)
            FROM gateway_requests WHERE id = :'id'
        """, id=request)
        assert json.loads(persisted) == recorded
        return recorded

    with service("routing-timing-api", [gateway], directory, api, lambda: ready(port)):
        actor, auth = credential("Routing timing fixture", "timing-fixture")
        _, sibling = credential("Different client", "timing-other")
        _, submit_only = credential("Submit only", "timing-fixture", ("requests:submit",))
        affinity = {**CHAT_BODY, "session_id": "timing-routes-fixture"}

        # Block the affinity lookup after core quotation. This wait belongs to the measured route.
        with ThreadPoolExecutor(max_workers=1) as tasks:
            with hold_database_locks(psql, directory, pg_env,
                                     "LOCK TABLE public.gateway_chat_session_routes IN ACCESS EXCLUSIVE MODE;"):
                pending = tasks.submit(streaming_receipt, port, CHAT, auth, "timing-session-lookup", affinity)
                eventually(lambda: sql("""
                    SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock'
                                  AND query LIKE '%FROM gateway_chat_session_routes%')
                """) == "t", "blocked session routing lookup", timeout=4)
                sleep(0.28)
            streamed, elapsed = pending.result(timeout=12)
        original = observation(streamed, auth)
        assert 260_000 <= original["duration_us"] <= elapsed
        call(port, f"/v1/requests/{streamed}/trace", 404, headers=sibling)
        call(port, f"/v1/generations/{streamed}", 403, headers=submit_only)

        # Admission-key contention precedes the route measurement.
        idem = "timing-outer-admission-lock"
        digest = sha256(idem.encode()).hexdigest()
        lock = r"""
            SELECT pg_advisory_xact_lock(hashtextextended('gateway_request_admission:' ||
                jsonb_build_array(:'account'::text, :'project'::text, :'actor'::text, :'digest'::text)::text, 0))
            AS timing_locked \gset
        """
        lock_args = [argument for name, value in (("account", account), ("project", project),
                                                    ("actor", actor), ("digest", digest))
                     for argument in ("-v", f"{name}={value}")]
        response = {"model": "fixture-partner", "input": PROMPT, "max_output_tokens": 8, "stream": True}
        with ThreadPoolExecutor(max_workers=1) as tasks:
            with hold_database_locks((*psql, *lock_args), directory, pg_env, lock):
                pending = tasks.submit(streaming_receipt, port, RESPONSES, auth, idem, response)
                eventually(lambda: sql("""
                    SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE wait_event = 'advisory'
                                  AND query LIKE '%gateway_request_admission%')
                """) == "t", "blocked admission key", timeout=4)
                sleep(0.28)
            response_id, elapsed = pending.result(timeout=12)
        measured = observation(response_id, auth)
        assert elapsed - measured["duration_us"] >= 260_000

        quote, _ = call(port, "/v1/quotes/scoped", 200, method="POST", headers=auth, body={
            "model": "fixture-partner", "workload": {"kind": "text", "max_input_tokens": 128, "max_output_tokens": 8},
        })
        assert "routing_decision" not in quote
        native, _ = call(port, "/v1/requests", 202, method="POST", headers={**auth, "Idempotency-Key": "timing-native"},
                         body={"quote_id": quote["id"], "input": quote["input"],
                               "messages": [{"role": "user", "content": PROMPT}]})
        assert observation(native["id"], auth)
        admitted, _ = call(port, native["status_url"], 200, headers=auth)
        assert admitted["quote"]["id"] == quote["id"] and "routing_decision" not in admitted["quote"]

        sql("""
            INSERT INTO gateway_requests (id, account_id, project_id, actor_id, idempotency_digest, intent_digest,
                client_ref, model, offer_id, provider, quote, adapter, mock_latency_ms, estimated_usd_nanos)
            SELECT :'legacy', account_id, project_id, actor_id, repeat('a', 64), repeat('b', 64),
                client_ref, model, offer_id, provider, quote, adapter, mock_latency_ms, estimated_usd_nanos
            FROM gateway_requests WHERE id = :'native'
        """, legacy=LEGACY, native=native["id"])
        observation(LEGACY, auth, present=False)

    with service("routing-timing-restart", [gateway], directory, api, lambda: ready(port)):
        with hold_database_locks(psql, directory, pg_env,
                                 "LOCK TABLE public.gateway_chat_session_routes IN ACCESS EXCLUSIVE MODE;"):
            # A replay remains available while the same routing lookup would be blocked.
            replay, _ = streaming_receipt(port, CHAT, auth, "timing-session-lookup", affinity)
        assert replay == streamed and observation(replay, auth) == original
        reread, _ = streaming_receipt(port, RESPONSES, auth, idem, response)
        assert reread == response_id and observation(reread, auth) == measured

    token = "g" * 64
    with connector_server(token) as connector:
        bindings = directory / "routing-timing-connector.json"
        bindings.write_text(json.dumps({"version": 1, "bindings": [{
            "name": "example", "revision": "routing-timing", "origin": f"http://{HOST}:{connector.server_port}/",
            "token_env": "TOKENCRAFT_CONNECTOR_TOKEN_EXAMPLE",
        }]}))
        media = dict(api, TOKENCRAFT_CORE_CATALOG=str(ROOT / "examples/connector/catalog.json"),
                     TOKENCRAFT_CONNECTORS=str(bindings), TOKENCRAFT_CONNECTOR_TOKEN_EXAMPLE=token)
        media.pop("TOKENCRAFT_LOCAL_CHAT_BINDINGS")
        with service("routing-timing-media", [gateway], directory, media, lambda: ready(port)):
            admitted, _ = call(port, "/v1/image", 202, method="POST",
                               headers={**auth, "Idempotency-Key": "timing-image"},
                               body={"model": "example_image", "task": "text_to_image",
                                     "count": 1, "aspect_ratio": "1:1", "prompt": PROMPT})
            assert observation(admitted["id"], auth)
            assert not connector.submissions

    print("PASS measured routing timing survives replays and excludes admission locks, queue time, and provider dispatch")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-routing-timing-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
