"""Exercise a local OIDC assertion exchange against disposable API replicas."""

import argparse
import base64
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from datetime import datetime, timezone
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory
import time

from smoke_workflow_contract import ROOT, assert_private_response, call, rehearse, setup_api


ISSUER = "https://synthetic-ci.example.test"
AUDIENCE = "urn:tokencraft:fixture-ci"
SUBJECT = "repo:fixture/workload:environment:production"
BINDING = "fixture-build"
EXCHANGE = "/v1/auth/workload-exchange"
FIXTURES = ROOT / "crates/bin/api-gateway/tests/fixtures"


def encode(value):
    return base64.urlsafe_b64encode(value).rstrip(b"=")


def ec_fixture(directory):
    key = directory / "workload-fixture-ec.pem"
    subprocess.run(["openssl", "ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", str(key)],
                   capture_output=True, check=True)
    point = subprocess.run(["openssl", "ec", "-in", str(key), "-pubout", "-conv_form", "uncompressed", "-outform", "DER"],
                           capture_output=True, check=True).stdout[-65:]
    assert point[0] == 4
    return key, {"kty": "EC", "crv": "P-256", "kid": "fixture-ec-key", "use": "sig", "alg": "ES256",
                 "x": encode(point[1:33]).decode(), "y": encode(point[33:]).decode()}


def jose_ec_signature(der):
    assert der[0] == 0x30 and der[1] == len(der) - 2
    offset = 2
    coordinates = []
    for _ in range(2):
        assert der[offset] == 0x02
        length = der[offset + 1]
        offset += 2
        coordinates.append(int.from_bytes(der[offset:offset + length], "big").to_bytes(32, "big"))
        offset += length
    assert offset == len(der)
    return b"".join(coordinates)


def assertion(*, signing_key=FIXTURES / "google_test_key.pem", alg="RS256", kid="foundation-test-key", **changes):
    now = int(time.time())
    claims = {"iss": ISSUER, "aud": AUDIENCE, "sub": SUBJECT, "iat": now,
              "exp": now + 120, "repository_id": "1234", **changes}
    header = {"alg": alg, "typ": "JWT", "kid": kid}
    signed = b".".join(encode(json.dumps(value, separators=(",", ":")).encode()) for value in (header, claims))
    signature = subprocess.run(["openssl", "dgst", "-sha256", "-sign", str(signing_key)],
                               input=signed, capture_output=True, check=True).stdout
    if alg == "ES256":
        signature = jose_ec_signature(signature)
    return (signed + b"." + encode(signature)).decode()


def verify(gateway, directory, settings, session, account, project):
    scope = f"?account_id={account}"
    project_path = f"/v1/projects/{project}"
    credentials = f"{project_path}/credentials{scope}"
    with setup_api(gateway, directory, settings) as (port, _):
        call(port, EXCHANGE, 404, method="POST", body={"binding": BINDING, "subject_token": "missing"})
        registered, _ = call(port, f"{project_path}/service-principals{scope}", 201, method="POST", headers=session,
                             body={"name": "CI fixture", "scopes": ["requests:read", "usage:read"],
                                   "client_ref": "ci-workload", "attach": False})

    principal = registered["principal_id"]
    trust = directory / "workload-trust.json"
    ec_key, ec_jwk = ec_fixture(directory)
    jwks = json.loads((FIXTURES / "google_test_jwks.json").read_text())
    jwks["keys"].append(ec_jwk)
    trust.write_text(json.dumps({
        "version": 1,
        "issuers": [{"id": "fixture-ci", "issuer": ISSUER, "jwks": jwks}],
        "bindings": [{"id": BINDING, "issuer": "fixture-ci", "audience": AUDIENCE, "subject": SUBJECT,
                      "account_id": account, "project_id": project, "principal_id": principal,
                      "required_claims": {"repository_id": "1234"}, "max_token_age_seconds": 30}],
    }))
    config = dict(settings, TOKENCRAFT_WORKLOAD_TRUST=str(trust))

    def exchange(port, token, expected=200, binding=BINDING):
        result, headers = call(port, EXCHANGE, expected, method="POST", body={"binding": binding, "subject_token": token})
        assert_private_response(headers)
        return result

    def bearer(token):
        return {"Authorization": "Bearer " + token["access_token"]}

    with ExitStack() as replicas:
        first, _ = replicas.enter_context(setup_api(gateway, directory, config))
        second, _ = replicas.enter_context(setup_api(gateway, directory, config))
        now = int(time.time())
        original = assertion(iat=now, exp=now + 120)
        exchange(first, original, 401, binding="unknown-binding")
        for replacement in (
            {"iss": "https://unauthorized.fixture.test"}, {"sub": "repo:another/workload"},
            {"aud": "urn:wrong-audience"}, {"aud": [AUDIENCE, "urn:other-app"]},
            {"repository_id": "5678"}, {"repository_id": 1234}, {"iat": now - 60},
            {"iat": now + 60}, {"exp": now - 1}, {"nbf": now + 60},
        ):
            exchange(first, assertion(**replacement), 401)

        with ThreadPoolExecutor(max_workers=2) as threads:
            results = list(threads.map(lambda port: exchange(port, original), (first, second)))
        accepted, replay = results
        assert accepted["access_token"] == replay["access_token"]
        assert accepted["credential_id"] == replay["credential_id"]
        resigned = assertion(signing_key=ec_key, alg="ES256", kid=ec_jwk["kid"], iat=now, exp=now + 120)
        assert exchange(second, resigned)["credential_id"] == accepted["credential_id"]
        assert accepted["principal_id"] == principal and accepted["account_id"] == account and accepted["project_id"] == project
        assert accepted["token_type"] == "Bearer" and 0 < accepted["expires_in"] <= 30
        timestamp = datetime.fromisoformat(accepted["expires_at"].replace("Z", "+00:00"))
        assert timestamp == datetime.fromtimestamp(now + 30, tz=timezone.utc)

        current, _ = call(second, "/v1/key", 200, headers=bearer(accepted))
        assert current["data"]["credential_id"] == accepted["credential_id"]
        assert current["data"]["api_key_ref"] == principal and current["data"]["client_ref"] == "ci-workload"
        assert set(current["data"]["scopes"]) == {"requests:read", "usage:read"}
        call(second, "/v1/requests?client_ref=other-client", 404, headers=bearer(accepted))
        call(second, "/v1/quotes/scoped", 403, method="POST", headers=bearer(accepted),
             body={"model": "runtime_image", "workload": {"kind": "image", "count": 1, "aspect_ratio": "4:3"}})
        listed, _ = call(first, credentials, 200, headers=session)
        federated, = [key for key in listed["keys"] if key.get("workload_binding") == BINDING]
        assert federated["id"] == accepted["credential_id"] and "token" not in federated

        call(first, f"{project_path}/keys/{accepted['credential_id']}{scope}", 204, method="DELETE", headers=session)
        exchange(second, original, 401)
        call(second, "/v1/key", 401, headers=bearer(accepted))

        short = exchange(first, assertion(exp=int(time.time()) + 5, jti="fixture-short"))
        call(second, "/v1/key", 200, headers=bearer(short))
        time.sleep(short["expires_in"] + 1.1)
        call(second, "/v1/key", 401, headers=bearer(short))
        fresh = exchange(second, assertion(jti="fixture-fresh"))
        listed, _ = call(first, credentials, 200, headers=session)
        assert short["credential_id"] not in {key["id"] for key in listed["keys"]}
        call(first, f"{project_path}/service-principals/{principal}{scope}", 204, method="DELETE", headers=session)
        call(second, "/v1/key", 401, headers=bearer(fresh))
        exchange(second, assertion(jti="fixture-revoked"), 401)

    print("PASS workload identity exchange, exact trust claims, replica replay, scoped credentials, expiration and revocation")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-workload-identity-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
