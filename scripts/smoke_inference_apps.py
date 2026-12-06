"""Verify inference app consent and one-use PKCE exchange without an external provider."""

import argparse
from base64 import urlsafe_b64encode
from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from html import unescape
from pathlib import Path
import re
from secrets import token_hex, token_urlsafe
from tempfile import TemporaryDirectory
from urllib.parse import parse_qs, urlencode, urlsplit

from postgres_tools import postgres_bin
from smoke_workflow_contract import assert_private_response, call, command, loopback_port, provision, ready, rehearse, service

AUTHORIZE = "/inference/oauth/authorize"
TOKEN = "/v1/auth/inference/token"


def field(page, name):
    match = re.search(rf'name="?{name}"? value="([^"]+)"', page.decode())
    assert match, f"expected field {name}"
    return unescape(match.group(1))


def digest(raw):
    return sha256(raw.encode()).hexdigest()


def check(port, settings, directory, owner):
    origin = f"http://localhost:{port}"
    callback = f"http://127.0.0.1:{loopback_port()}/callback"
    owner_email, owner_password = f"inference-owner-{token_hex(6)}@example.test", token_hex(24)
    session, account, project = provision(port, email=owner_email, password=owner_password)
    viewer, _, other = provision(port)
    viewer_info, _ = call(port, "/v1/auth/me", 200, headers=viewer)
    path = f"/v1/projects/{project}/inference-apps"
    query = f"?account_id={account}"
    registration = {"name": "<Studio & CLI>", "redirect_uri": callback, "client_ref": "studio:calendar",
                    "scopes": ["requests:submit", "requests:read"], "key_ttl_hours": 48}
    verifier = token_urlsafe(48)
    challenge = urlsafe_b64encode(sha256(verifier.encode()).digest()).rstrip(b"=").decode()
    state = token_urlsafe(24)
    secrets = {verifier}

    def sql(statement, **arguments):
        variables = [arg for key, value in arguments.items() for arg in ("-v", f"{key}={value}")]
        return command(postgres_bin() / "psql", "-XqwAt", "-v", "ON_ERROR_STOP=1", *variables,
                       owner["DATABASE_URL"], cwd=directory, env=owner, stdin=statement)

    sql("INSERT INTO account_members (id, account_id, user_id, role) "
        "VALUES ('mem_00000000000000000000000000', :'account', :'viewer', 'admin');",
        account=account, viewer=viewer_info["user"]["id"])
    for bad in (callback + "?code=forged", callback + "#fragment", "http://app.example/callback",
                "https://user@app.example/callback", "http://localhost:41232/callback", "http://127.1:44592/callback"):
        call(port, path + query, 400, method="POST", headers=session, body={**registration, "redirect_uri": bad})
    call(port, path + query, 400, method="POST", headers=session, body={**registration, "key_ttl_hours": 0})
    call(port, path + query, 400, method="POST", headers=session, body={**registration, "scopes": ["usage:read"]})
    app, headers = call(port, path + query, 201, method="POST", headers=session, body=registration)
    assert_private_response(headers)
    assert app["client_id"].startswith("svc_") and "token" not in app
    assert app["redirect_uri"] == callback and app["scopes"] == ["requests:read", "requests:submit"]
    assert app["revoked_at"] is None
    client_id = app["client_id"]
    assert sql("SELECT attached_principal_id IS DISTINCT FROM :'id' FROM gateway_projects WHERE id = :'project';",
               id=client_id, project=project) == "t"
    malicious = {"redirect_uri": callback + "/extra"}
    params = {"response_type": "code", "redirect_uri": callback, "client_id": client_id, "state": state,
              "code_challenge_method": "S256", "code_challenge": challenge}

    def auth_query(**overrides):
        return AUTHORIZE + "?" + urlencode({**params, **overrides})

    def authorize(headers=session):
        review, response = call(port, auth_query(), 200, headers=headers)
        assert "no-store" in response["Cache-Control"] and response["Referrer-Policy"] == "origin"
        assert "frame-ancestors 'none'" in response["Content-Security-Policy"]
        assert b"&lt;Studio &amp; CLI&gt;" in review and b"<Studio & CLI>" not in review
        assert b"studio:calendar" in review and b"48 hours" in review and b"Submit requests and incur inference charges" in review
        assert b"Read usage" not in review
        return field(review, "ticket")

    def consent(ticket, decision, expected=200, auth=session, **overrides):
        return call(port, AUTHORIZE, expected, method="POST", headers={
            **auth, "Content-Type": "application/x-www-form-urlencoded", "Origin": origin, **overrides,
        }, body=urlencode({"ticket": ticket, "decision": decision}).encode())

    def approved(auth=session):
        ticket = authorize(auth)
        approved_page, response = consent(ticket, "allow", auth=auth)
        assert "Location" not in response
        assert b'method=post action="' + callback.encode() + b'"' in approved_page
        assert "no-store" in response["Cache-Control"] and "nonce-" in response["Content-Security-Policy"]
        assert response["Referrer-Policy"] == "no-referrer"
        assert field(approved_page, "state") == state and field(approved_page, "iss") == origin
        code = field(approved_page, "code")
        assert code.encode() not in response.as_bytes() and b"tc_project_" not in approved_page
        secrets.add(code)
        consent(ticket, "allow", 409, auth)
        return code

    def exchange(code, expected=200, **overrides):
        return call(port, TOKEN, expected, method="POST", body={
            "grant_type": "authorization_code", "client_id": client_id, "code": code, "redirect_uri": callback,
            "code_verifier": verifier, **overrides,
        })

    _, redirect = call(port, auth_query(), 303)
    login = urlsplit(redirect["Location"])
    bridge = urlsplit(parse_qs(login.query)["redirect_to"][0])
    assert login.path == "/login" and bridge.path == "/connect/inference"
    assert parse_qs(bridge.query)["continue"][0] == auth_query()
    call(port, auth_query(**malicious), 404, headers=session)
    call(port, auth_query(redirect_uri=callback + "#extra"), 400, headers=session)
    call(port, auth_query(code_challenge_method="plain"), 400, headers=session)
    call(port, auth_query(code_challenge="e" * 42), 400, headers=session)
    call(port, f"/v1/projects/{other}/inference-apps{query}", 404, headers=session)
    foreign, _, _ = provision(port)
    call(port, auth_query(), 404, headers=foreign)

    ticket = authorize()
    consent(ticket, "allow", 403, Origin="https://different.example")
    consent(ticket + "a", "allow", 400)
    consent(ticket, "allow", 400, viewer)
    denied, _ = consent(ticket, "deny")
    assert field(denied, "error") == "access_denied" and field(denied, "state") == state
    assert b'name="code"' not in denied
    consent(ticket, "allow", 409)
    project_keys = sql("SELECT count(*) FROM gateway_project_keys WHERE principal_id = :'id';", id=client_id)
    assert project_keys == "0"

    code = approved()
    assert sql("SELECT consumed_at IS NULL AND code_hash = :'hash' FROM gateway_inference_authorizations "
               "WHERE code_hash = :'hash';", hash=digest(code)) == "t"
    exchange(code, 401, code_verifier=token_urlsafe(48))
    exchange(code, 401, redirect_uri=callback + "/extra")
    exchange(code, 401, client_id="svc_00000000000000000000000000")
    with ThreadPoolExecutor(max_workers=2) as pool:
        outputs = list(pool.map(lambda _: exchange(code, (200, 401)), range(2)))
    (issued, output_headers), = [(result, headers) for result, headers in outputs if "access_token" in result]
    assert "no-store" in output_headers["Cache-Control"] and output_headers["Pragma"] == "no-cache"
    assert issued["client_id"] == client_id and issued["token_type"] == "Bearer" and issued["expires_in"] == 172800
    assert issued["access_token"].startswith("tc_project_")
    secrets.add(issued["access_token"])
    exchange(code, 401)
    assert sql("SELECT count(*) FROM gateway_project_keys WHERE principal_id = :'id';", id=client_id) == "1"
    assert sql("SELECT key_hash FROM gateway_project_keys WHERE id = :'id';", id=issued["key_id"]) == digest(issued["access_token"])
    auth = {"Authorization": f"Bearer {issued['access_token']}"}
    key, _ = call(port, "/v1/key", 200, headers=auth)
    assert key["data"]["project_id"] == project and key["data"]["client_ref"] == "studio:calendar"
    call(port, path + query, 401, headers=auth)
    call(port, "/v1/quotes/scoped", 200, method="POST", headers=auth, body={
        "model": "runtime_image", "workload": {"kind": "image", "count": 1, "aspect_ratio": "4:3"},
    })
    management, _ = call(port, f"/v1/projects/{project}/management-keys{query}", 201, method="POST",
                         headers={**session, "Idempotency-Key": token_hex(24)}, body={
                             "name": "App credential automation", "access": "read_write", "client_ref": "studio:calendar",
                             "allowed_scopes": ["requests:submit", "requests:read"], "expires_in_days": 2,
                         })
    management_auth = {"Authorization": f"Bearer {management['token']}"}
    rotate = f"/v1/management/inference-keys/{issued['key_id']}/rotate"
    rotation, _ = call(port, rotate, 201, method="POST",
                       headers={**management_auth, "Idempotency-Key": token_hex(24)}, body={"expires_in_days": 1})
    secrets.update([management["token"], rotation["token"]])

    lifetime = f"/v1/organizations/{account}/key-lifetime"
    call(port, lifetime, 200, method="PUT", headers=session, body={"expected_revision": 0, "maximum_days": 1})
    call(port, "/v1/key", 401, headers=auth)
    limited, _ = exchange(approved())
    secrets.add(limited["access_token"])
    assert limited["expires_in"] == 86400
    assert sql("SELECT expires_at - created_at = interval '24 hours' FROM gateway_project_keys WHERE id = :'id';",
               id=limited["key_id"]) == "t"
    limited_auth = {"Authorization": f"Bearer {limited['access_token']}"}
    call(port, "/v1/key", 200, headers=limited_auth)
    call(port, lifetime, 200, method="PUT", headers=session, body={"expected_revision": 1, "maximum_days": None})
    call(port, "/v1/key", 200, headers=auth)

    expired = approved()
    sql("UPDATE gateway_inference_authorizations SET expires_at = clock_timestamp() - interval '1 second' "
        "WHERE code_hash = :'hash';", hash=digest(expired))
    exchange(expired, 401)
    demoted = approved(viewer)
    sql("UPDATE account_members SET role = 'member' WHERE account_id = :'account' AND user_id = :'viewer';",
        account=account, viewer=viewer_info["user"]["id"])
    exchange(demoted, 401)
    logged_out = approved()
    call(port, "/v1/auth/logout", (200, 204), method="POST", headers=session)
    exchange(logged_out, 401)
    _, login_headers = call(port, "/v1/auth/login", 200, method="POST",
                            body={"email": owner_email, "password": owner_password})
    session = {"Cookie": login_headers["Set-Cookie"].split(";", 1)[0]}
    pending = approved(session)
    call(port, path + f"/{client_id}" + query, 204, method="DELETE", headers=session)
    exchange(pending, 401)
    call(port, "/v1/key", 401, headers=auth)
    call(port, "/v1/key", 401, headers=limited_auth)
    call(port, "/v1/key", 401, headers={"Authorization": f"Bearer {rotation['token']}"})
    call(port, rotate, 404, method="POST", headers={**management_auth, "Idempotency-Key": token_hex(24)}, body={})
    call(port, f"/v1/projects/{project}/service-principals/{client_id}/keys{query}", 404, method="POST", headers=session, body={})
    call(port, f"/v1/projects/{project}/credentials/attached{query}", 404, method="PUT", headers=session,
         body={"principal_id": client_id})
    call(port, auth_query(), 404, headers=session)
    listing, _ = call(port, path + query, 200, headers=session)
    assert listing["apps"][0]["revoked_at"]
    for log in directory.glob("*.log"):
        content = log.read_text(errors="replace")
        assert all(secret not in content for secret in secrets), f"secret in {log.name}"


def verify(gateway, directory, settings, _session, _account, _project, *, owner):
    port = loopback_port()
    origin = f"http://localhost:{port}"
    config = dict(settings, APP_BASE_URL=origin, API_GATEWAY_PORT=str(port), TOKENCRAFT_INFERENCE_OAUTH_ORIGIN=origin)
    with service("inference-oauth", [gateway], directory, config, lambda: ready(port)):
        check(port, config, directory, owner)
    print("PASS exact OAuth callbacks, consent, one-use PKCE exchange, lifetime, role loss, session loss and revocation")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-inference-apps-") as temporary:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(temporary), verification=verify, with_owner=True)
