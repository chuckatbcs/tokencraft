"""Rehearse project management keys and exact-scope inference credential automation on PostgreSQL 17."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_provider_throttle import database_fixture
from smoke_workflow_contract import assert_private_response, call, provision, rehearse, setup_api


AUTOMATION = "/v1/management/inference-keys"
INFERENCE_SCOPES = ["requests:submit", "requests:read"]
CLIENT = "automation-fixture"


def bearer(receipt):
    return {"Authorization": f"Bearer {receipt['token']}"}


def verify(gateway, directory, settings, session, account, project, *, owner):
    _, _, sql = database_fixture(directory, owner)
    _, _, runtime_sql = database_fixture(directory, settings)
    privileges = runtime_sql("""SELECT has_column_privilege(current_user, 'gateway_management_keys', 'revoked_at', 'UPDATE'),
        has_column_privilege(current_user, 'gateway_management_keys', 'access', 'UPDATE'),
        has_table_privilege(current_user, 'gateway_management_key_receipts', 'UPDATE,DELETE')""")
    assert privileges == "t|f|f"
    scope = f"?account_id={account}"
    base = f"/v1/projects/{project}"
    browser = base + "/management-keys"
    config = {"name": "Pipeline fixture", "access": "read_write", "client_ref": CLIENT,
              "allowed_scopes": INFERENCE_SCOPES, "expires_in_days": 2}

    with setup_api(gateway, directory, settings) as (port, _), setup_api(gateway, directory, settings) as (peer, _):
        def management(payload, key, status=201, *, target=port, path=browser + scope, auth=session):
            value, headers = call(target, path, status, method="POST", headers={**auth, "Idempotency-Key": key}, body=payload)
            assert_private_response(headers)
            return value

        def ordinary(name, *, client=CLIENT, scopes=INFERENCE_SCOPES, attach=False, path=base, auth=session, query=scope):
            return call(port, path + "/service-principals" + query, 201, method="POST", headers=auth,
                        body={"name": name, "client_ref": client, "scopes": scopes, "attach": attach})[0]

        def inventory(auth, query="", status=200):
            value, headers = call(port, AUTOMATION + query, status, headers=auth)
            assert_private_response(headers)
            return value

        def automate(auth, name, key, status=201, *, path=AUTOMATION, payload=None, target=port):
            if payload is None:
                payload = {"name": name, "scopes": INFERENCE_SCOPES, "expires_in_days": 365}
            value, headers = call(target, path, status, method="POST", headers={**auth, "Idempotency-Key": key}, body=payload)
            assert_private_response(headers)
            return value

        def rotate(auth, id, key, status=201):
            return automate(auth, None, key, status, path=f"{AUTOMATION}/{id}/rotate", payload={})

        def revoke(auth, id, status=204):
            return call(port, f"{AUTOMATION}/{id}", status, method="DELETE", headers=auth)

        with ThreadPoolExecutor(max_workers=2) as pool:
            receipts = list(pool.map(lambda server: management(config, "management-issue-1", (200, 201), target=server), (port, peer)))
        issued, = [row for row in receipts if "token" in row]
        replayed, = [row for row in receipts if "token" not in row]
        assert issued["id"].startswith("mkey_") and issued["token"].startswith("tc_mgmt_")
        assert issued["key_prefix"] == issued["token"][:16]
        assert replayed == {key: value for key, value in issued.items() if key != "token"}
        assert management(dict(config, allowed_scopes=list(reversed(INFERENCE_SCOPES))), "management-issue-1", 200) == replayed
        management(dict(config, name="Changed intent"), "management-issue-1", 409)
        management(dict(config, allowed_scopes=[]), "management-invalid-scope", 400)
        management(dict(config, access="read_only"), "management-invalid-readonly", 400)
        write = bearer(issued)
        reader_config = {"name": "Inventory fixture", "access": "read_only", "client_ref": CLIENT}
        read_only = management(reader_config, "management-readonly")
        reader = bearer(read_only)
        unbound = management(dict(reader_config, name="Unattributed fixture", client_ref=None), "management-unattributed")

        attached = ordinary("Attached client", attach=True)
        exposed = ordinary("Same client")
        stronger = ordinary("Higher scopes", scopes=[*INFERENCE_SCOPES, "usage:read"])
        sibling = ordinary("Different client", client="sibling")
        unattributed = ordinary("Unattributed", client=None)
        federated = ordinary("Federated client")
        sql("UPDATE gateway_project_keys SET workload_binding = 'fixture-binding' WHERE id = :'id'", id=federated["id"])
        second, _ = call(port, f"/v1/projects{scope}", 201, method="POST", headers=session, body={"name": "Other project"})
        other = ordinary("Same client other project", path=f"/v1/projects/{second['id']}")
        foreign_session, foreign_account, foreign_project = provision(port)
        foreign = ordinary("Same client other account", path=f"/v1/projects/{foreign_project}",
                           auth=foreign_session, query=f"?account_id={foreign_account}")

        listed, headers = call(port, browser + scope + "&limit=2", 200, headers=session)
        assert_private_response(headers)
        assert len(listed["keys"]) == 2 and listed["next_before"]
        next_page, _ = call(port, browser + scope + f"&before={listed['next_before']}", 200, headers=session)
        assert {key["id"] for key in listed["keys"] + next_page["keys"]} == {issued["id"], read_only["id"], unbound["id"]}
        assert "token" not in json.dumps([listed, next_page])
        scoped = inventory(reader)["keys"]
        assert {row["id"] for row in scoped} == {attached["id"], exposed["id"], stronger["id"]}
        assert "token" not in json.dumps(scoped)
        assert [row["id"] for row in inventory(bearer(unbound))["keys"]] == [unattributed["id"]]
        inventory(reader, f"?project_id={second['id']}", 400)
        inventory({**reader, "X-TokenCraft-Client-Ref": "sibling"}, status=400)
        automate(reader, "Read-only cannot issue", "management-reader-write", 403)
        rotate(reader, exposed["id"], "management-reader-rotate", 403)
        revoke(reader, exposed["id"], 403)
        inventory(bearer(exposed), status=401)
        inventory(session, status=401)
        for path in ("/v1/key", "/v1/requests", "/v1/usage", browser + scope):
            call(port, path, 401, headers=write)
        call(port, browser + "/" + read_only["id"] + scope, 401, method="DELETE", headers=write)
        for key in (attached, stronger, sibling, unattributed, federated, other, foreign):
            rotate(write, key["id"], "blocked-" + key["id"], 404)
            revoke(write, key["id"], 404)
        automate(write, None, "management-scope-denial", 403,
                 payload={"name": "Beyond scope", "scopes": ["usage:read"]})
        automate(write, None, "management-client-denial", 422,
                 payload={"name": "Beyond client", "client_ref": "sibling", "scopes": INFERENCE_SCOPES})
        automate(write, "Beyond project", "management-project-denial", 400, path=AUTOMATION + f"?project_id={second['id']}")

        with ThreadPoolExecutor(max_workers=2) as pool:
            created = list(pool.map(lambda server: automate(write, "Automated", "managed-inference-key", (200, 201), target=server), (port, peer)))
        inference, = [row for row in created if "token" in row]
        metadata, = [row for row in created if "token" not in row]
        assert inference["token"].startswith("tc_project_") and inference["principal_id"].startswith("svc_")
        assert inference["client_ref"] == CLIENT and set(inference["scopes"]) == set(INFERENCE_SCOPES)
        assert inference["expires_at"] == issued["expires_at"]
        assert metadata == {key: value for key, value in inference.items() if key != "token"}
        automate(write, "Changed intent", "managed-inference-key", 409)
        credentials, _ = call(port, base + "/credentials" + scope, 200, headers=session)
        assert credentials["attached_principal_id"] == attached["principal_id"]
        current, _ = call(port, "/v1/key", 200, headers=bearer(inference))
        assert current["data"]["principal_id"] == inference["principal_id"] and current["data"]["client_ref"] == CLIENT

        replacement = rotate(write, inference["id"], "management-rotation")
        assert replacement["principal_id"] == inference["principal_id"] and replacement["id"] != inference["id"]
        assert "token" not in rotate(write, inference["id"], "management-rotation", 200)
        assert replacement["expires_at"] == issued["expires_at"]
        call(port, "/v1/key", 200, headers=bearer(inference))
        revoke(write, inference["id"])
        revoke(write, inference["id"])
        call(port, "/v1/key", 401, headers=bearer(inference))
        call(port, "/v1/key", 200, headers=bearer(replacement))
        assert "token" not in rotate(write, inference["id"], "management-rotation", 200)

        call(port, base + "/service-principals/" + exposed["principal_id"] + scope, 204,
             method="DELETE", headers=session)
        revoked_principal, = [row for row in inventory(reader)["keys"] if row["id"] == exposed["id"]]
        assert revoked_principal["revoked_at"] is not None

        events = json.loads(sql("""SELECT jsonb_agg(data->>'action' ORDER BY sid) FROM account_audit_logs
            WHERE account_id = :'account' AND actor_user_id IS NULL AND data->>'management_key_id' = :'id'""",
                                account=account, id=issued["id"]))
        assert events == ["issue", "rotate", "revoke"]
        sql("""UPDATE gateway_management_keys SET created_at = clock_timestamp() - interval '2 days',
               expires_at = clock_timestamp() - interval '1 day' WHERE id = :'id'""", id=unbound["id"])
        inventory(bearer(unbound), status=401)
        call(port, browser + "/" + issued["id"] + scope, 204, method="DELETE", headers=session)
        call(port, browser + "/" + issued["id"] + scope, 204, method="DELETE", headers=session)
        inventory(write, status=401)
        automate(write, "Revoked", "management-revoked", 401, target=peer)
        call(port, "/v1/key", 200, headers=bearer(replacement))
        inventory(reader)
        assert management(config, "management-issue-1", 200)["revoked_at"] is not None
        print("PASS one-time management secrets, scoped delegation, read/write isolation, replay, audit and revocation", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-management-keys-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify, with_owner=True)
