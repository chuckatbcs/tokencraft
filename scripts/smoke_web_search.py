"""Exercise exactly pinned web search with PostgreSQL, a real connector, and loopback Exa."""

import argparse
from contextlib import closing
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
from secrets import token_hex
from tempfile import TemporaryDirectory

from inference_fixture import inference_offer
from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_workflow_contract import HOST, ROOT, assert_private_response, call, loopback_port, ready, rehearse, service


PLUGIN = ROOT / "plugins/providers/inference/exa-search"
KEY = "synthetic-exa-search-key"
MODEL = "reviewed-web-search"
OFFER = "fixture-search"
ALIAS = "synthetic-search"
UNCERTAIN = "Synthetic query with interrupted acknowledgement."
QUERY = "What is useful evidence for this synthetic search?"
RATE = 17_000


def search_fixture():
    return inference_offer(OFFER, "exa", "exa-search", ALIAS, "web_search", "search_requests", RATE, model=MODEL)


class Exa(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def do_POST(self):
        assert self.path == "/search" and self.headers["x-api-key"] == KEY
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert body["type"] == "lite" and body["contents"] == {"highlights": True} and body["moderation"] is True
        assert "Authorization" not in self.headers and "Idempotency-Key" not in self.headers
        self.server.requests.append(body)
        if body["query"] == UNCERTAIN:
            with closing(self.connection):
                self.close_connection = True
            return
        assert body["query"] == QUERY and body["numResults"] == 5 and body["includeDomains"] == ["www.example.org"]
        reply = json.dumps({
            "requestId": "masked-supplier-id", "costDollars": {"total": 0.005},
            "results": [
                {"url": "https://www.example.org/evidence", "title": "Synthetic citation",
                 "highlights": ["private synthetic highlight", "é" * 600], "id": "masked-supplier-result"},
                {"url": "https://unreviewed.example.com/disallowed", "highlights": ["Outside the review"]},
                {"url": "http://www.example.org/wrong-scheme"},
                {"url": "https://www.example.org/with-secret?credential=synthetic"},
                {"url": "https://www.example.org/evidence", "highlights": ["Duplicate"]},
            ],
        }).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(reply)))
        self.end_headers()
        self.wfile.write(reply)


def verify(gateway, directory, settings, session, account, project):
    plugin_port = loopback_port()
    port = int(settings["API_GATEWAY_PORT"])
    token = token_hex(32)
    state = directory / "exa-search-state"
    query = f"?account_id={account}"
    catalog = json.loads(Path(settings["TOKENCRAFT_CORE_CATALOG"]).read_bytes())
    offer = search_fixture()
    today = datetime.now(timezone.utc).date()
    offer["data_handling"] = {"processing_regions": ["us-east"], "assurance": {
        "reviewed_on": (today - timedelta(days=1)).isoformat(), "expires_on": (today + timedelta(days=30)).isoformat(),
        "reviewed_fields": ["processing_regions"], "evidence_url": "https://www.example.org/assurance",
    }}
    catalog["offers"].extend([offer, {**offer, "id": "search-without-assurance", "data_handling": {"processing_regions": ["us-east"]}}])
    catalog_path = directory / "search-catalog.json"
    catalog_path.write_text(json.dumps(catalog))
    bindings = json.loads((PLUGIN / "bindings.example.json").read_text())
    bindings["bindings"][0]["origin"] = f"http://{HOST}:{plugin_port}/"
    binding_path = directory / "search-bindings.json"
    binding_path.write_text(json.dumps(bindings))
    env = dict(settings, TOKENCRAFT_PROCESS_ROLE="combined", TOKENCRAFT_CORE_CATALOG=str(catalog_path),
               TOKENCRAFT_CONNECTORS=str(binding_path), TOKENCRAFT_CONNECTOR_TOKEN_EXA_SEARCH=token)

    with serve(ThreadingHTTPServer((HOST, 0), Exa)) as vendor:
        vendor.requests = []
        plugin_env = {
            "PATH": settings["PATH"], "PORT": str(plugin_port), "TOKENCRAFT_CONNECTOR_TOKEN_EXA_SEARCH": token,
            "TOKENCRAFT_EXA_SEARCH_STATE": str(state), "TOKENCRAFT_EXA_SEARCH_STATE_KEY": token_hex(32),
            "TOKENCRAFT_EXA_SEARCH_ALIAS": ALIAS,
            "TOKENCRAFT_EXA_SEARCH_DOMAINS": "www.example.org,example.com", "EXA_API_KEY": KEY,
            "TOKENCRAFT_EXA_SEARCH_API_ORIGIN": f"http://{HOST}:{vendor.server_port}",
        }
        connector_auth = {"Authorization": "Bearer " + token}
        lookup = "/v1/jobs/by-request/req_" + "1" * 26

        def launch(name):
            return service(name, ["node", PLUGIN / "index.mjs"], directory, plugin_env,
                           lambda: call(plugin_port, lookup, 404, headers=connector_auth))

        with service("search-api", [gateway], directory, env, lambda: ready(port)):
            def issue(client, scopes):
                key, _ = call(port, f"/v1/projects/{project}/service-principals{query}", 201,
                              method="POST", headers=session, body={"name": client, "client_ref": client, "scopes": scopes})
                return {"Authorization": "Bearer " + key["token"]}

            auth = issue("search:fixture", ["requests:submit", "requests:read"])
            sibling = issue("search:sibling", ["requests:read"])
            read_only = issue("search:fixture", ["requests:read"])
            body = {
                "model": MODEL, "offer_id": OFFER, "query": QUERY, "max_results": 5,
                "include_domains": ["www.example.org"], "exclude_domains": ["example.com"],
                "max_total_usd_nanos": RATE,
                "data_requirements": {"allowed_regions": ["us-east"], "require_current_assurance": True},
            }

            def submit(payload, key, expected=202, *, caller=auth):
                receipt, headers = call(port, "/v1/search", expected, method="POST", body=payload,
                                        headers={**caller, "Idempotency-Key": key})
                assert_private_response(headers)
                if expected in (200, 202):
                    assert headers["Location"] == receipt["status_url"]
                return receipt

            with launch("exa-search"):
                schema, _ = call(port, "/openapi.json", 200)
                assert schema["paths"]["/v1/search"]["post"]["operationId"] == "submitWebSearch"
                submit(body, "search-read-only", 403, caller=read_only)
                submit(body, "search-no-session", 401, caller={})
                submit({**body, "offer_id": "search-without-assurance"}, "search-assurance-required", 400)
                submit({**body, "max_total_usd_nanos": RATE - 1}, "search-budget", 400)
                submit({**body, "max_results": 11}, "search-result-limit", 400)
                submit({**body, "query": "https://www.example.org/evidence"}, "search-arbitrary-url", 400)
                submit({**body, "include_domains": ["https://www.example.org/evidence"]}, "search-domain-url", 400)
                submit({**body, "include_domains": ["127.0.0.1"]}, "search-private-domain", 400)
                native_body = {"model": MODEL, "input": {"type": "web_search", "query": QUERY}}
                call(port, "/v1/inference", 400, method="POST", body=native_body,
                     headers={**auth, "Idempotency-Key": "search-native-unpinned"})

                scoped = f"?account_id={account}&project_id={project}"
                console_headers = {**session, "X-TokenCraft-Client-Ref": "search:fixture"}
                models, _ = call(port, "/v1/catalog/models/scoped" + scoped + "&operation=web_search", 200, headers=console_headers)
                assert [row["id"] for row in models["models"]] == [MODEL]
                offers, _ = call(port, f"/v1/catalog/models/{MODEL}/offers" + scoped, 200, headers=console_headers)
                available = next(row for row in offers["offers"] if row["id"] == OFFER)
                assert available["capabilities"][0]["kind"] == "web_search"
                assert "local_binding" not in available and "upstream_model" not in available
                quote_body = {"model": MODEL, "max_total_usd_nanos": RATE, "data_requirements": body["data_requirements"],
                              "operation": {"kind": "web_search", "output": {"format": "json"}},
                              "workload": {"kind": "inference", "operation": "web_search", "units": 1, "results": 5}}
                quote, _ = call(port, f"/v1/quotes/scoped{scoped}&client_ref=search:fixture&pinned_offer_id={OFFER}", 200,
                                headers=console_headers, method="POST", body=quote_body)
                assert quote["selected_offer_id"] == quote["pinned_offer_id"] == OFFER
                assert quote["candidates"][0]["estimated_usd_nanos"] == RATE
                native_body = {**native_body, "quote_id": quote["id"], "pinned_offer_id": OFFER,
                               "max_total_usd_nanos": RATE, "data_requirements": body["data_requirements"]}
                native_body["input"].update({"max_results": 5, "include_domains": body["include_domains"],
                                             "exclude_domains": body["exclude_domains"]})
                native_headers = {**console_headers, "Idempotency-Key": "quoted-native-web-search"}

                denied = submit({**body, "include_domains": ["not-reviewed.org"]}, "search-unreviewed-domain")
                wait_for_status(port, denied, auth, "failed", 8)
                assert vendor.requests == []

                accepted = submit(body, "search-primary-receipt")
                assert accepted["id"] == submit(body, "search-primary-receipt", 200)["id"]
                submit({**body, "query": "Different search text"}, "search-primary-receipt", 409)
                succeeded = wait_for_status(port, accepted, auth, "succeeded", 10)
                assert succeeded["quote"]["input"]["workload"] == {"kind": "inference", "operation": "web_search", "units": 1, "results": 5}
                assert succeeded["quote"]["selected_offer_id"] == OFFER
                selected, = succeeded["quote"]["candidates"]
                assert selected["estimated_usd_nanos"] == RATE
                result_path = accepted["status_url"] + "/result"
                result, response_headers = call(port, result_path, 200, headers=auth)
                assert_private_response(response_headers)
                assert result["result"]["inference"] == {"type": "web_search", "results": [{
                    "url": "https://www.example.org/evidence", "title": "Synthetic citation",
                    "highlights": ["private synthetic highlight", "é" * 256],
                }]}
                assert "masked-supplier" not in json.dumps(result)
                call(port, result_path, 404, headers=sibling)
                saved = (state / f"{accepted['id']}.json").read_text()
                assert QUERY not in saved and "private synthetic highlight" not in saved and "masked-supplier" not in saved

                native, _ = call(port, "/v1/inference" + scoped, 202, headers=native_headers, method="POST", body=native_body)
                recovered, _ = call(port, "/v1/inference" + scoped, 200, headers=native_headers, method="POST", body=native_body)
                assert native["id"] == recovered["id"]
                native_status = {**native, "status_url": native["status_url"] + scoped}
                wait_for_status(port, native_status, console_headers, "succeeded", 10)
                native_result, _ = call(port, native["status_url"] + "/result" + scoped, 200, headers=console_headers)
                assert native_result["result"]["inference"] == result["result"]["inference"]

                uncertain = submit({**body, "query": UNCERTAIN}, "search-interrupted-send")
                wait_for_status(port, uncertain, auth, "awaiting_reconciliation", 10)
                assert len(vendor.requests) == 3

            with launch("exa-search-restarted"):
                assert submit(body, "search-primary-receipt", 200)["id"] == accepted["id"]
                assert submit({**body, "query": UNCERTAIN}, "search-interrupted-send", 200)["id"] == uncertain["id"]
                call(plugin_port, "/v1/jobs/by-request/" + accepted["id"], 200, headers=connector_auth)
                call(plugin_port, "/v1/jobs/by-request/" + uncertain["id"], 404, headers=connector_auth)
                assert len(vendor.requests) == 3

    print("PASS scoped discovery and signed quote replay, exact offer/cap/assurance, reviewed DNS, safe citations, encrypted journal and restart reconciliation")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-web-search-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify)
