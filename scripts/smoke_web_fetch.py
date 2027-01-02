"""Exercise a governed cache-only page fetch and signed receipt replay over PostgreSQL and loopback Exa."""

import argparse
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory

from inference_fixture import inference_offer
from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_web_search import PLUGIN
from smoke_workflow_contract import HOST, assert_private_response, call, command, loopback_port, ready, rehearse, service


KEY = "synthetic-exa-fetch-key"
MODEL = "reviewed-web-fetch"
OFFER = "fixture-fetch"
ALIAS = "synthetic-fetch"
PAGE = "https://www.example.org/synthetic-evidence"
MISSING = "https://www.example.org/cache-miss"
CHANGED = "https://www.example.org/canonical-redirect"
REDIRECT = "https://www.example.org/supplier-redirect"
RATE = 23_000
EXCERPT = "Synthetic title and body preserved.\nA second paragraph.\n"


def fetch_fixture():
    return inference_offer(OFFER, "exa", "exa-fetch", ALIAS, "web_fetch", "fetch_requests", RATE, model=MODEL)


class ExaContents(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        assert self.path == "/contents" and self.headers["x-api-key"] == KEY
        assert "Authorization" not in self.headers and "Idempotency-Key" not in self.headers
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        url, = body["urls"]
        assert body == {"urls": [url], "maxAgeHours": -1, "text": {"maxCharacters": 12289}}
        self.server.requests.append(url)
        if url == REDIRECT:
            self.send_response(307)
            self.send_header("Location", f"http://{HOST}:{self.server.server_port}/unexpected")
            self.end_headers()
            return
        assert url in {PAGE, MISSING, CHANGED}
        result = [] if url == MISSING else [{"id": "supplier-id", "url": PAGE, "title": "A reviewed page",
            "text": EXCERPT + "é" * 8000, "favicon": "https://ignored.org/favicon.ico"}]
        status = {"id": url, "status": "error", "error": {"tag": "SOURCE_NOT_AVAILABLE"}} if url == MISSING else {
            "id": url, "status": "success", "source": "cached",
        }
        reply = json.dumps({"requestId": "hidden-supplier-id", "costDollars": {"total": 0.005},
                            "results": result, "statuses": [status]}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(reply)))
        self.end_headers()
        self.wfile.write(reply)


def verify(gateway, directory, settings, session, account, project):
    connector_port = loopback_port()
    port = int(settings["API_GATEWAY_PORT"])
    token = token_hex(32)
    state = directory / "exa-fetch-state"
    offer = fetch_fixture()
    today = datetime.now(timezone.utc).date()
    offer["data_handling"] = {"processing_regions": ["us-east"], "assurance": {
        "reviewed_on": today.isoformat(), "expires_on": (today + timedelta(days=10)).isoformat(),
        "reviewed_fields": ["processing_regions"], "evidence_url": "https://www.example.org/review",
    }}
    catalog = directory / "web-fetch-catalog.json"
    catalog.write_text(json.dumps({"version": 1, "offers": [offer]}))
    bindings = json.loads((PLUGIN / "fetch.bindings.example.json").read_text())
    bindings["bindings"][0]["origin"] = f"http://{HOST}:{connector_port}/"
    binding = directory / "web-fetch-bindings.json"
    binding.write_text(json.dumps(bindings))
    env = dict(settings, TOKENCRAFT_PROCESS_ROLE="combined", TOKENCRAFT_CORE_CATALOG=str(catalog),
               TOKENCRAFT_CONNECTORS=str(binding), TOKENCRAFT_CONNECTOR_TOKEN_EXA_FETCH=token)
    env.pop("TOKENCRAFT_LOCAL_CHAT_BINDINGS", None)
    check = json.loads(command(gateway, "catalog", "check-bindings", "--catalog", catalog, cwd=directory, env=env))
    assert check["offers"][0]["offer_id"] == OFFER and not check["offers"][0]["tenant_keys"]

    with serve(ThreadingHTTPServer((HOST, 0), ExaContents)) as vendor:
        vendor.requests = []
        plugin_env = {"PATH": settings["PATH"], "PORT": str(connector_port), "TOKENCRAFT_EXA_OPERATION": "web_fetch",
                      "TOKENCRAFT_CONNECTOR_TOKEN_EXA_FETCH": token, "TOKENCRAFT_EXA_FETCH_STATE": str(state),
                      "TOKENCRAFT_EXA_FETCH_STATE_KEY": token_hex(32), "TOKENCRAFT_EXA_FETCH_ALIAS": ALIAS,
                      "TOKENCRAFT_EXA_FETCH_DOMAINS": "www.example.org",
                      "EXA_API_KEY": KEY, "TOKENCRAFT_EXA_FETCH_API_ORIGIN": f"http://{HOST}:{vendor.server_port}"}
        connector_auth = {"Authorization": "Bearer " + token}

        def connector(name):
            return service(name, ["node", PLUGIN / "index.mjs"], directory, plugin_env,
                           lambda: call(connector_port, "/v1/jobs/by-request/req_" + "1" * 26, 404, headers=connector_auth))

        with service("web-fetch-api", [gateway], directory, env, lambda: ready(port)):
            def credential(client, scopes):
                value, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                    method="POST", headers=session, body={"name": client, "client_ref": client, "scopes": scopes})
                return {"Authorization": "Bearer " + value["token"]}

            auth = credential("fetch:fixture", ["requests:submit", "requests:read"])
            foreign = credential("fetch:foreign", ["requests:read"])
            model, _ = call(port, "/v1/catalog/models/scoped?operation=web_fetch", 200, headers=auth)
            assert [row["id"] for row in model["models"]] == [MODEL]
            exposed, _ = call(port, f"/v1/catalog/models/{MODEL}/offers", 200, headers=auth)
            assert exposed["offers"][0]["capabilities"][0]["kind"] == "web_fetch" and "local_binding" not in exposed["offers"][0]
            schema, _ = call(port, "/openapi.json", 200)
            assert schema["paths"]["/v1/web/fetch"]["post"]["operationId"] == "submitWebFetch"
            rules = {"allowed_regions": ["us-east"], "require_current_assurance": True}
            body = {"model": MODEL, "offer_id": OFFER, "url": PAGE, "max_total_usd_nanos": RATE, "data_requirements": rules}
            quote_body = {"model": MODEL, "workload": {"kind": "inference", "operation": "web_fetch", "units": 1, "results": 1},
                          "operation": {"kind": "web_fetch", "output": {"format": "json"}},
                          "max_total_usd_nanos": RATE, "data_requirements": rules}
            call(port, "/v1/quotes/scoped", 400, method="POST", body=quote_body, headers=auth)
            quote, _ = call(port, f"/v1/quotes/scoped?pinned_offer_id={OFFER}", 200, method="POST", body=quote_body, headers=auth)
            assert quote["selected_offer_id"] == OFFER and quote["candidates"][0]["estimated_usd_nanos"] == RATE

            def submit(payload, key=None, expected=202, caller=auth):
                value, headers = call(port, "/v1/web/fetch", expected, method="POST", body=payload,
                                      headers={**caller, "Idempotency-Key": key or token_hex(12)})
                assert_private_response(headers)
                if expected in {200, 202}:
                    assert headers["Location"] == value["status_url"]
                return value

            def completed(receipt):
                wait_for_status(port, receipt, auth, "succeeded", 10)
                value, headers = call(port, receipt["status_url"] + "/result", 200, headers=auth)
                assert_private_response(headers)
                assert "supplier-id" not in json.dumps(value) and "favicon.ico" not in json.dumps(value)
                return value["result"]["inference"]

            with connector("exa-fetch"):
                submit(body, expected=403, caller=foreign)
                submit({**body, "max_total_usd_nanos": RATE - 1}, expected=400)
                submit({**body, "data_requirements": {"allowed_regions": ["eu-west"]}}, expected=400)
                for invalid in ["http://www.example.org/plain", "https://127.0.0.1/private", "https://www.example.org:443/extra",
                                "https://www.example.org/private?q=token", "https://user@www.example.org/credential", PAGE + "#fragment"]:
                    submit({**body, "url": invalid}, expected=400)
                rejected = submit({**body, "url": "https://not-reviewed.org/egress"})
                wait_for_status(port, rejected, auth, "failed", 10)
                assert not vendor.requests
                signed = {**body, "quote_id": quote["id"]}
                receipt = submit(signed, "fetch-signed-fixture")
                same = submit({**signed, "url": PAGE.replace("www.example.org", "WWW.EXAMPLE.ORG")}, "fetch-signed-fixture", 200)
                assert same["id"] == receipt["id"]
                submit({**signed, "url": MISSING}, "fetch-signed-fixture", 409)
                result = completed(receipt)
                assert result["type"] == "web_fetch" and result["page"]["url"] == PAGE and result["page"]["source"] == "cached"
                assert result["page"]["text"].startswith(EXCERPT) and result["page"]["truncated"] is True
                assert 12286 <= len(result["page"]["text"].encode()) <= 12288
                call(port, receipt["status_url"] + "/result", 404, headers=foreign)
                persisted = (state / f"{receipt['id']}.json").read_text()
                assert PAGE not in persisted and "second paragraph" not in persisted
                native = {"model": MODEL, "input": {"type": "web_fetch", "url": MISSING}, "pinned_offer_id": OFFER}
                call(port, "/v1/inference", 400, method="POST", body={**native, "pinned_offer_id": None},
                     headers={**auth, "Idempotency-Key": "unreviewed-fetch"})
                miss, _ = call(port, "/v1/inference", 202, method="POST", body=native,
                               headers={**auth, "Idempotency-Key": "fixture-cache-miss"})
                assert completed(miss) == completed(submit({**body, "url": CHANGED})) == {"type": "web_fetch", "page": None}
                uncertain = submit({**body, "url": REDIRECT}, "supplier-redirect")
                wait_for_status(port, uncertain, auth, "awaiting_reconciliation", 10)
                assert vendor.requests == [PAGE, MISSING, CHANGED, REDIRECT]

            with connector("exa-fetch-restarted"):
                assert submit(signed, "fetch-signed-fixture", 200)["id"] == receipt["id"]
                assert submit({**body, "url": REDIRECT}, "supplier-redirect", 200)["id"] == uncertain["id"]
                call(connector_port, "/v1/jobs/by-request/" + receipt["id"], 200, headers=connector_auth)
                assert vendor.requests == [PAGE, MISSING, CHANGED, REDIRECT]
    print("PASS exact indexed page, reviewed domain, scoped quote and replay, retained text bounds, cache miss and mismatch, redirect and restart fences")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-web-fetch-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
