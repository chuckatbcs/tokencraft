"""Exercise private evaluation suite revisions with artificial cases and a disposable project."""

import argparse
from concurrent.futures import ThreadPoolExecutor
import json
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory

from smoke_account_usage import project_fixture_database
from smoke_workflow_contract import call, loopback_port, ready, rehearse, service


SLUG = "synthetic-regression"
PROMPT = "SYNTHETIC-SUITE-INPUT: What is the result of 6 x 7?"
EXPECTED = "SYNTHETIC-SUITE-EXPECTED-42"
CASES = [
    {"name": " Arithmetic ", "prompt": PROMPT, "check": {"contains": EXPECTED}},
    {"name": "JSON null", "prompt": "Return a null object property.", "check": {"pointer": "/a~1b", "equals": None}},
]


def verify(gateway, directory, settings, session, account, project, *, owner):
    sql, _, _ = project_fixture_database(directory, settings)
    owner_sql, _, _ = project_fixture_database(directory, owner)
    port = loopback_port()
    env = dict(settings, API_GATEWAY_PORT=str(port))
    with service("evaluation-suites-api", [gateway], directory, env, lambda: ready(port)):
        base = f"/v1/projects/{project}"
        path = f"{base}/evaluation-suites"
        named = f"{path}/{SLUG}"
        query = f"?account_id={account}"
        keys = f"{base}/service-principals{query}"
        client = {"X-TokenCraft-Client-Ref": "only-client"}

        def key(name, scopes=None, **extra):
            token, _ = call(port, keys, 201, method="POST", headers=session,
                            body={"name": name, "scopes": scopes or ["requests:read"], **extra})
            return {"Authorization": "Bearer " + token["token"]}

        unbound = key("Synthetic read")
        bound = key("Synthetic client read", client_ref="only-client")
        writer_only = key("Synthetic submit only", scopes=["requests:submit"])
        request = {"slug": SLUG, "cases": CASES}
        call(port, path, 403, headers=writer_only)
        call(port, path + query, (401, 403), method="POST", headers=unbound, body=request)
        call(port, path + query, 400, method="POST", headers=session, body={"slug": SLUG, "cases": []})
        malformed = [dict(CASES[0], check={"pointer": "/broken~2", "equals": 0})]
        call(port, path + query, 400, method="POST", headers=session, body={"slug": SLUG, "cases": malformed})
        created, response = call(port, path + query, 201, method="POST", headers=session, body=request)
        assert response["Cache-Control"] == "private, no-store"
        assert created["cases"] == [dict(CASES[0], name="Arithmetic"), CASES[1]]
        assert created["revision"] == 1 and created["case_count"] == 2 and "client_ref" not in created
        call(port, path + query, 409, method="POST", headers=session, body=request)
        body = lambda text: {"expected_revision": 1, "cases": [dict(CASES[0], prompt=text)]}

        def append(text):
            return call(port, named + query, (200, 409), method="PUT", headers=session, body=body(text))[0]

        with ThreadPoolExecutor(2) as pool:
            results = list(pool.map(append, ["Synthetic concurrent candidate A", "Synthetic concurrent candidate B"]))
        wins = [result for result in results if result.get("revision") == 2]
        assert len(wins) == 1 and len([result for result in results if "error" in result]) == 1
        winner = wins[0]
        assert call(port, named + query, 200, headers=session)[0] == winner
        assert call(port, named + "/versions/1", 200, headers=unbound)[0] == created
        assert call(port, named + "/versions/2", 200, headers=unbound)[0] == winner
        versions, _ = call(port, named + "/versions", 200, headers=unbound)
        assert [item["revision"] for item in versions["versions"]] == [2, 1]
        older, _ = call(port, named + "/versions?before=2", 200, headers=unbound)
        assert [item["revision"] for item in older["versions"]] == [1]
        listed, _ = call(port, path, 200, headers=unbound)
        assert listed["suites"] == [{key: winner[key] for key in ("slug", "revision", "case_count", "created_at")}]
        assert not any("cases" in row for row in versions["versions"] + listed["suites"])
        assert call(port, path, 200, headers=bound)[0]["suites"] == []
        call(port, named, 404, headers=bound)

        client_cases = [dict(CASES[0], prompt="Synthetic client case")]
        client_suite, _ = call(port, path + query, 201, method="POST", headers=session | client,
                               body={"slug": SLUG, "cases": client_cases})
        assert client_suite["client_ref"] == "only-client" and client_suite["revision"] == 1
        assert call(port, named, 200, headers=bound)[0] == client_suite
        assert call(port, named, 200, headers=unbound | client)[0] == client_suite
        assert call(port, named, 200, headers=unbound)[0] == winner
        call(port, named, 404, headers=bound | {"X-TokenCraft-Client-Ref": "another-client"})

        other, _ = call(port, "/v1/projects" + query, 201, method="POST", headers=session,
                        body={"name": "Other evaluation project"})
        other_path = f"/v1/projects/{other['id']}/evaluation-suites/{SLUG}"
        call(port, other_path + query, 404, headers=session)
        call(port, other_path, (403, 404), headers=unbound)

        assert sql("""
            SELECT bool_and(position(convert_to(:'prompt', 'UTF8') in sealed_cases) = 0
                        AND position(convert_to(:'expected', 'UTF8') in sealed_cases) = 0)
            FROM gateway_evaluation_suite_versions
            WHERE project_id = :'project'
        """, project=project, prompt=PROMPT, expected=EXPECTED) == "t"
        assert sql("""
            SELECT COUNT(*) FROM account_audit_logs
            WHERE account_id = :'account' AND event = 'gateway_evaluation_suite_saved'
              AND data::text NOT LIKE '%' || :'expected' || '%'
        """, account=account, expected=EXPECTED) == "3"
        assert sql("""
            SELECT NOT has_table_privilege(current_user, 'gateway_evaluation_suite_versions', 'UPDATE, DELETE')
        """) == "t"
        assert sql("SELECT COUNT(*) FROM gateway_requests WHERE project_id = :'project'", project=project) == "0"

        # Simulate copied ciphertext using the disposable migration owner. The
        # actual API/runtime role above has no permission to make this change.
        owner_sql("""
            UPDATE gateway_evaluation_suite_versions target
            SET sealed_cases = source.sealed_cases
            FROM gateway_evaluation_suite_versions source
            WHERE target.project_id = :'project' AND target.client_key = 'only-client' AND target.revision = 1
              AND source.account_id = target.account_id AND source.project_id = target.project_id
              AND source.slug = target.slug AND source.revision = 1 AND source.client_key = ''
        """, project=project)
        denied, _ = call(port, named, 503, headers=bound)
        assert PROMPT not in json.dumps(denied) and EXPECTED not in json.dumps(denied)
        assert call(port, named + "/versions/1", 200, headers=unbound)[0] == created
    rotated_port = loopback_port()
    rotated = dict(settings, API_GATEWAY_PORT=str(rotated_port),
                   TOKENCRAFT_CONTENT_ENCRYPTION_KEY=token_hex(32),
                   TOKENCRAFT_CONTENT_ENCRYPTION_READ_KEYS=settings["TOKENCRAFT_DEMO_PAYLOAD_KEY"])
    with service("evaluation-suites-rotated-api", [gateway], directory, rotated, lambda: ready(rotated_port)):
        assert call(rotated_port, named + "/versions/1", 200, headers=unbound)[0] == created
        latest, _ = call(rotated_port, named + query, 200, method="PUT", headers=session,
                         body={"expected_revision": 2, "cases": CASES})
        assert latest["revision"] == 3
        assert call(rotated_port, named + "/versions/3", 200, headers=unbound)[0] == latest

    print("PASS evaluation suites isolate project/client reads, fence concurrent revisions, encrypt cases, and preserve scoped reads through content-key rotation")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-evaluation-suites-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify, with_owner=True)


if __name__ == "__main__":
    main()
