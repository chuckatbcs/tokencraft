"""Verify preset-purpose management keys across PostgreSQL gateway replicas."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from postgres_tools import hold_database_locks
from smoke_cell_faults import eventually
from smoke_management_keys import AUTOMATION, bearer
from smoke_provider_throttle import database_fixture
from smoke_workflow_contract import assert_private_response, call, provision, rehearse, setup_api


PRESETS = "/v1/management/presets"
SLUG = "deployment-review"
INSTRUCTIONS = "Private synthetic preset instruction."


def verify(gateway, directory, settings, session, account, project, *, owner):
    psql, pg_env, sql = database_fixture(directory, owner)
    _, _, runtime = database_fixture(directory, settings)
    assert runtime("SELECT has_column_privilege(current_user, 'gateway_management_keys', 'purpose', 'UPDATE')") == "f"
    scope = f"?account_id={account}"
    base = f"/v1/projects/{project}"
    config = {"model": "fixture-chat", "system_message": INSTRUCTIONS}
    with setup_api(gateway, directory, settings) as (port, _), setup_api(gateway, directory, settings) as (peer, _):
        def issue(access, key, expected=201, *, purpose="chat_presets", query=scope,
                  target=project, auth=session, **other):
            value, headers = call(port, f"/v1/projects/{target}/management-keys{query}", expected, method="POST",
                                  headers={**auth, "Idempotency-Key": key},
                                  body={"name": "Preset automation", "access": access,
                                        **({"purpose": purpose} if purpose else {}), **other})
            assert_private_response(headers)
            return value

        def send(auth, expected, *, path=PRESETS, method="GET", body=None, server=port):
            value, headers = call(server, path, expected, headers=auth, method=method, body=body)
            if expected != 405:
                assert_private_response(headers)
            return value

        legacy = issue("read_only", "management-legacy-preset", purpose=None)
        assert legacy["purpose"] == "inference_credentials"
        assert issue("read_only", "management-legacy-preset", 200, purpose="inference_credentials")["id"] == legacy["id"]
        issue("read_only", "management-legacy-preset", 409)
        issue("read_only", "management-preset-client", 400, client_ref="narrow")
        issue("read_write", "management-preset-scope", 400, allowed_scopes=["requests:submit"])

        reader, writer = issue("read_only", "management-preset-reader"), issue("read_write", "management-preset-writer")
        assert all(key["purpose"] == "chat_presets" and not key["allowed_scopes"] and key["client_ref"] is None
                   for key in (reader, writer))
        assert "token" not in issue("read_write", "management-preset-writer", 200)
        assert sql("SELECT key_hash FROM gateway_management_keys WHERE id = :'id'", id=writer["id"]) != sha256(writer["token"].encode()).hexdigest()
        read_auth, write_auth = bearer(reader), bearer(writer)
        send(bearer(legacy), 403)
        for route in (AUTOMATION,):
            send(write_auth, 403, path=route)
            send(write_auth, 403, path=route, method="POST", body={"name": "Forbidden", "scopes": ["requests:submit"]})
            send(write_auth, 403, path=f"{route}/pkey_{'a' * 26}", method="DELETE")
        for route in ("/v1/key", "/v1/usage", "/v1/requests", f"{base}/presets{scope}", f"{base}/management-keys{scope}"):
            send(write_auth, 401, path=route)
        send(session, 401)
        send({**write_auth, "X-TokenCraft-Client-Ref": "narrow"}, 400)
        send(write_auth, 400, path=f"{PRESETS}{scope}")
        send(read_auth, 403, method="POST", body={"slug": SLUG, "config": config})

        created = send(write_auth, 201, method="POST", body={"slug": SLUG, "config": config})
        assert created["revision"] == 1 and created["config"]["system_message"] == INSTRUCTIONS
        assert send(read_auth, 200)["presets"] == [created]
        assert send(session, 200, path=f"{base}/presets/{SLUG}{scope}") == created
        send(write_auth, 409, method="POST", body={"slug": SLUG, "config": config})
        send(write_auth, 405, path=f"{PRESETS}/{SLUG}", method="DELETE")
        send(write_auth, 400, path=f"{PRESETS}/{SLUG}/versions/0")
        send(read_auth, 403, path=f"{PRESETS}/{SLUG}", method="PUT",
             body={"expected_revision": 1, "config": config})
        send(write_auth, 400, path=f"{PRESETS}/{SLUG}", method="PUT",
             body={"expected_revision": 1, "config": {**config, "temperature": 3}})

        def update(details):
            server, auth, endpoint = details
            value, response = call(server, endpoint, (200, 409), method="PUT", headers=auth,
                                   body={"expected_revision": 1, "config": {**config, "temperature": 0.5}})
            return response.get("Content-Type"), value

        with ThreadPoolExecutor(max_workers=2) as pool:
            candidates = list(pool.map(update, [(port, write_auth, f"{PRESETS}/{SLUG}"),
                                                (peer, session, f"{base}/presets/{SLUG}{scope}")]))
        assert [value.get("revision") for _, value in candidates].count(2) == 1
        assert sum("error" in value for _, value in candidates) == 1
        assert send(read_auth, 200, path=f"{PRESETS}/{SLUG}/versions/1") == created
        history = send(read_auth, 200, path=f"{PRESETS}/{SLUG}/versions?before=2")
        assert history["versions"] == [created]
        assert send(read_auth, 200, path=f"{PRESETS}/{SLUG}")["revision"] == 2

        malformed, _ = call(port, f"/v1/projects{scope}", 201, method="POST", headers=session,
                            body={"name": "Other preset project"})
        peer_key = issue("read_write", "management-preset-sibling", target=malformed["id"])
        foreign_session, foreign_account, foreign_project = provision(port)
        foreign_key = issue("read_only", "management-preset-foreign", target=foreign_project,
                            query=f"?account_id={foreign_account}", auth=foreign_session)
        for remote in (peer_key, foreign_key):
            send(bearer(remote), 404, path=f"{PRESETS}/{SLUG}/versions/1")
            assert send(bearer(remote), 200)["presets"] == []
        send(write_auth, 400, path=f"{PRESETS}?project_id={malformed['id']}")

        audit = json.loads(sql("""SELECT jsonb_agg(jsonb_build_object('actor', actor_user_id, 'data', data) ORDER BY sid)
            FROM account_audit_logs WHERE account_id = :'account' AND event = 'gateway_chat_preset_changed'""",
                               account=account))
        assert len(audit) == 2 and audit[0]["actor"] is None
        assert audit[0]["data"]["management_key_id"] == writer["id"] and audit[0]["data"]["revision"] == 1
        assert INSTRUCTIONS not in json.dumps(audit) and writer["token"] not in json.dumps(audit)

        with ThreadPoolExecutor(max_workers=1) as pool:
            with hold_database_locks((*psql, "-v", f"project={project}"), directory, pg_env,
                                     "SELECT id FROM gateway_projects WHERE id = :'project' FOR NO KEY UPDATE \\gset"):
                waiting = pool.submit(send, write_auth, 401, path=f"{PRESETS}/{SLUG}", method="PUT",
                                      body={"expected_revision": 2, "config": config}, server=peer)
                eventually(lambda: sql("""SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                    WHERE wait_event_type = 'Lock' AND query LIKE 'SELECT attached_principal_id%')""") == "t",
                           "preset writer waits on project scope")
                sql("UPDATE gateway_management_keys SET revoked_at = clock_timestamp() WHERE id = :'id'", id=writer["id"])
            waiting.result(timeout=5)
        assert send(read_auth, 200, path=f"{PRESETS}/{SLUG}")["revision"] == 2
        send(write_auth, 401)
        sql("""UPDATE gateway_management_keys SET created_at = clock_timestamp() - interval '2 days',
               expires_at = clock_timestamp() - interval '1 day' WHERE id = :'id'""", id=reader["id"])
        send(read_auth, 401)
    print("PASS independent preset key purpose, exact project scope, immutable revisions, audit, and revocation fence")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-management-presets-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify, with_owner=True)
