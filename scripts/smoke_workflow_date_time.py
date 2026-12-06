"""Verify the workflow's sealed clock across queued execution and receipt replay."""

import argparse
from contextlib import ExitStack
from datetime import datetime
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory
from time import sleep
from zoneinfo import ZoneInfo

from smoke_provider_throttle import database_fixture
from smoke_workflow_contract import call, loopback_port, ready, rehearse, service, wait_for_run


def fixed(value):
    return {"source": "fixed", "value": value}


def step(id_, format_, zone="America/Chicago"):
    return {"id": id_, "title": id_.title(), "kind": "date_time", "model": "", "max_usd_nanos": 0,
            "settings": {"timezone": fixed(zone), "format": fixed(format_)}}


def verify(gateway, directory, settings, session, account, project):
    _, _, sql = database_fixture(directory, settings)
    query = f"?account_id={account}"
    project_path = f"/v1/projects/{project}"
    graph = {"schema": 1, "title": "Workflow clock smoke", "max_usd_nanos": 0, "inputs": {},
             "nodes": [step("stamp", "rfc3339"), step("local_day", "date"), step("epoch", "unix_seconds"),
                       {"id": "has_time", "title": "Has time separator", "kind": "condition", "model": "", "max_usd_nanos": 0,
                        "condition": "text_contains", "settings": {"left": {"source": "step", "step": "stamp"}, "right": fixed("T")}}],
             "outputs": {name: name for name in ("stamp", "local_day", "epoch", "has_time")}}

    with ExitStack() as apps:
        def launch(name, role):
            port = loopback_port()
            config = dict(settings, API_GATEWAY_PORT=str(port), APP_BASE_URL=f"http://localhost:{port}", TOKENCRAFT_PROCESS_ROLE=role)
            apps.enter_context(service(name, [gateway], directory, config, lambda: ready(port)))
            return port

        api = launch("clock-api", "api")
        peer = launch("clock-peer", "api")
        capabilities, _ = call(api, f"/v1/workflows/capabilities{query}&project_id={project}", 200, headers=session)
        assert capabilities["date_time_step"] is True

        invalid = {**graph, "nodes": [step("stamp", "rfc3339", "unknown/zone"), *graph["nodes"][1:]]}
        draft, _ = call(api, project_path + "/workflows" + query, 201, method="POST", body=invalid, headers=session)
        manage = project_path + f"/workflows/{draft['id']}"
        error, _ = call(api, manage + "/test-runs" + query, 400, method="POST",
                        headers={**session, "Idempotency-Key": token_hex(16)}, body={"revision": draft["revision"], "inputs": {}})
        assert "valid IANA time zone" in error["error"]["message"]
        draft, _ = call(api, manage + query, 200, method="PUT", body={"revision": draft["revision"], "graph": graph}, headers=session)
        test_headers = {**session, "Idempotency-Key": token_hex(16)}
        test_input = {"revision": draft["revision"], "inputs": {}}
        trial, _ = call(api, manage + "/test-runs" + query, 202, method="POST", body=test_input, headers=test_headers)
        pending, _ = call(peer, trial["status_url"], 200, headers=session)
        assert pending["status"] == "queued"
        # Cross a wall-clock second so an execution-time clock would return a different value.
        sleep(1.1)
        launch("clock-worker", "worker")

        def check(receipt, auth):
            state, _ = wait_for_run(peer, receipt, auth)
            instant = datetime.fromisoformat(state["created_at"].replace("Z", "+00:00"))
            local = instant.astimezone(ZoneInfo("America/Chicago"))
            assert state["outputs"] == {
                "stamp": {"type": "text", "text": local.isoformat(timespec="seconds")},
                "local_day": {"type": "text", "text": local.date().isoformat()},
                "epoch": {"type": "text", "text": str(int(instant.timestamp()))},
                "has_time": {"type": "boolean", "value": True},
            }
            assert not state["steps"]
            assert sql("SELECT count(*) FROM gateway_requests WHERE actor_id = :'run'", run=receipt["id"]) == "0"
            return state

        first = check(trial, session)
        assert first["created_at"] == pending["created_at"]
        evidence, _ = call(peer, trial["status_url"] + "&include_execution=true", 200, headers=session)
        clocks = [node for node in evidence["execution"]["nodes"] if node["kind"] == "date_time"]
        assert len(clocks) == 3 and all(node["status"] == "succeeded" and node["request"] is None for node in clocks)

        publish = {"revision": draft["revision"], "active_version": None}
        call(api, manage + "/versions" + query, 200, method="POST", headers=session, body=publish)
        app, _ = call(api, manage + "/apps" + query, 201, method="POST", headers=session, body={
            "name": "Clock fixture", "days": 1, "scopes": ["runs:submit", "runs:read", "outputs:read"],
        })
        endpoint = project_path + f"/workflow-endpoints/{draft['id']}"
        invoke = {"Authorization": "Bearer " + app["secret"], "Idempotency-Key": token_hex(16)}
        receipt, _ = call(api, endpoint + "/runs", 202, method="POST", body={"inputs": {}}, headers=invoke)
        state = check(receipt, invoke)
        replay, _ = call(peer, endpoint + "/runs", 200, method="POST", body={"inputs": {}}, headers=invoke)
        assert replay == {**receipt, "replayed": True}
        assert check(replay, invoke)["outputs"] == state["outputs"]
    print("PASS workflow clock uses receipt admission time, IANA offsets and typed local outputs with zero provider calls")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-workflow-date-time-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
