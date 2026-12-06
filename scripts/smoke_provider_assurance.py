"""Verify exact-offer assurance, scope, parent policy, and the queued send fence."""

import argparse
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_stream_failover import CHAT, MODEL, RESPONSES, InferenceRequest, configure_chat
from smoke_workflow_contract import HOST, assert_private_response, call, provision, ready, rehearse, service


EVIDENCE = "https://provider.example.test/assurance/fixture-review"
EXPIRED = "assurance-expired"
WITHDRAWN = "assurance-withdrawn"
PARTIAL = "assurance-training-only"
UNREVIEWED = "assurance-unreviewed"
FALLBACK_PRIMARY = "assurance-fallback-primary"
FALLBACK_ALTERNATE = "assurance-fallback-alternate"
FALLBACK_INPUT = "Synthetic fallback fence."


class Provider(InferenceRequest):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert body["model"] == MODEL and body["stream"] is False
        assert EVIDENCE not in json.dumps(body) and "require_current_assurance" not in body and "provider" not in body
        self.server.sends += 1
        if self.server.reject_fallback and body["messages"][-1]["content"] == FALLBACK_INPUT:
            self.send_response(429)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"error":{"message":"Synthetic primary capacity rejection."}}')
            return
        self.buffered()


def verify(gateway, directory, settings, session, account, project):
    port = int(settings["API_GATEWAY_PORT"])
    query = f"?account_id={account}"
    scope = f"{query}&project_id={project}"
    policy_path = "/v1/routing-policy" + scope
    dispatch_path = "/v1/operations/dispatch" + query
    directory_path = "/v1/catalog/providers/scoped" + scope
    scoped_quotes = "/v1/quotes/scoped" + scope
    today = datetime.now(timezone.utc).date()

    def review(reviewed, expiry, fields=("processing_regions", "retention", "training"), **other):
        return {
            "reviewed_on": (today + timedelta(days=reviewed)).isoformat(),
            "expires_on": (today + timedelta(days=expiry)).isoformat(),
            "reviewed_fields": list(fields), "evidence_url": EVIDENCE, **other,
        }

    with serve(ThreadingHTTPServer((HOST, 0), Provider)) as provider, serve(ThreadingHTTPServer((HOST, 0), Provider)) as standby:
        provider.sends = standby.sends = 0
        provider.reject_fallback, standby.reject_fallback = True, False
        env = dict(settings, **configure_chat(directory, provider.server_port), TOKENCRAFT_PROCESS_ROLE="combined")
        catalog_path = Path(env["TOKENCRAFT_CORE_CATALOG"])
        catalog = json.loads(catalog_path.read_text())
        catalog["cell_processing_regions"] = ["us-east"]
        base, = catalog["offers"]
        core = {"processing_regions": ["us-east"], "retention_seconds": 0, "training_use": "not_allowed"}
        base["data_handling"] = {**core, "assurance": review(-2, 60)}
        for name, declaration in (
            (EXPIRED, {**core, "assurance": review(-4, 0)}),
            (WITHDRAWN, {**core, "assurance": review(-3, 60, withdrawn=True)}),
            (PARTIAL, {**core, "assurance": review(-2, 60, fields=("training",))}),
            (UNREVIEWED, core),
        ):
            catalog["offers"].append({**base, "id": name, "model": name, "data_handling": declaration})
        alternate_offer = {**base, "id": FALLBACK_ALTERNATE, "model": FALLBACK_PRIMARY, "provider": "openrouter",
                           "local_binding": FALLBACK_ALTERNATE, "data_handling": {**core, "assurance": review(-2, 60)}}
        catalog["offers"].extend([
            {**base, "id": FALLBACK_PRIMARY, "model": FALLBACK_PRIMARY, "data_handling": {**core, "assurance": review(-2, 60)}},
            alternate_offer,
        ])
        catalog_path.write_text(json.dumps(catalog))
        binding_path = Path(env["TOKENCRAFT_LOCAL_CHAT_BINDINGS"])
        bindings = json.loads(binding_path.read_text())
        bindings["bindings"].append({"name": FALLBACK_ALTERNATE, "endpoint": f"http://{HOST}:{standby.server_port}{CHAT}"})
        binding_path.write_text(json.dumps(bindings))

        def set_policy(revision, rules):
            return call(port, policy_path, 200, method="PUT", headers=session,
                        body={"expected_revision": revision, "policy": {"data_requirements": rules}})[0]

        def set_dispatch(revision, paused):
            return call(port, dispatch_path, 200, method="PUT", headers=session,
                        body={"expected_revision": revision, "pause_all": paused, "paused_providers": []})[0]

        def directory_read(status=200, caller=session):
            result, headers = call(port, directory_path, status, headers=caller)
            assert_private_response(headers)
            return result

        def quote(path, requirement=None, caller=session):
            body = {"model": MODEL, "workload": {"kind": "text", "max_input_tokens": 32, "max_output_tokens": 16}}
            if requirement:
                body["data_requirements"] = requirement
            return call(port, path, 200, method="POST", headers=caller, body=body)[0]

        def chat(model, key, status=200, *, required=False, cache=False):
            headers = {**auth, "Idempotency-Key": key} if key else auth.copy()
            if cache:
                headers["X-TokenCraft-Cache"] = "true"
            body = {"model": model, "messages": [{"role": "user", "content": "Synthetic assurance test."}],
                    "max_completion_tokens": 16}
            if required:
                body["provider"] = {"require_current_assurance": True}
            return call(port, CHAT, status, method="POST", headers=headers, body=body, timeout=12)

        with service("assurance-current", [gateway], directory, env, lambda: ready(port)):
            issued, _ = call(port, f"/v1/projects/{project}/service-principals" + query, 201, method="POST", headers=session,
                             body={"name": "Assurance fixture caller", "scopes": ["requests:submit", "requests:read"], "attach": False})
            auth = {"Authorization": "Bearer " + issued["token"]}
            foreign, _, _ = provision(port)
            directory_read((403, 404), caller=foreign)
            directory_read(401, caller={})
            view = directory_read()
            assert view["cell_processing_regions"] == ["us-east"]
            by_offer = {offer["offer_id"]: offer for offer in view["offers"]}
            assert by_offer[MODEL]["assurance_status"] == "current"
            assert by_offer[EXPIRED]["assurance_status"] == "expired"
            assert by_offer[WITHDRAWN]["assurance_status"] == "withdrawn"
            assert by_offer[UNREVIEWED]["assurance_status"] == "missing"
            assert by_offer[MODEL]["data_handling"]["assurance"]["evidence_url"] == EVIDENCE
            catalog_view, _ = call(port, "/v1/catalog/models/scoped" + scope, 200, headers=session)
            assert EVIDENCE not in json.dumps(catalog_view)
            assert EVIDENCE not in json.dumps(quote("/v1/quotes", caller={}))
            scoped = quote(scoped_quotes, {"require_current_assurance": True})
            assert scoped["selected_offer_id"] == MODEL and scoped["candidates"][0]["data_handling"]["assurance"]["evidence_url"] == EVIDENCE
            assert scoped["routing"]["data_requirements"]["allowed_regions"] == ["us-east"]
            assert scoped["routing"]["data_requirements"]["require_current_assurance"]
            chat(UNREVIEWED, "assurance-permissive")
            chat(MODEL, "assurance-current", required=True)
            sent = provider.sends
            for model in (EXPIRED, WITHDRAWN, PARTIAL, UNREVIEWED):
                blocked, _ = chat(model, "rejected-" + model, 400, required=True)
                assert "current review" in blocked["error"]["message"]
            assert provider.sends == sent

            required_policy = set_policy(0, {"require_current_assurance": True, "max_retention_seconds": 0})
            preserved = set_policy(required_policy["revision"], {"max_retention_seconds": 0})
            assert preserved["policy"]["data_requirements"]["require_current_assurance"]
            _, cached = chat(MODEL, None, cache=True)
            assert cached["TokenCraft-Cache-Status"] == "BYPASS"
            by_offer = {offer["offer_id"]: offer for offer in directory_read()["offers"]}
            assert by_offer[PARTIAL]["data_policy"] == "assurance_unmet" and by_offer[MODEL]["data_policy"] == "meets_requirements"
            dispatch = set_dispatch(0, True)
            queued, _ = call(port, RESPONSES, 202, method="POST",
                             headers={**auth, "Idempotency-Key": "assurance-queued-withdrawn"},
                             body={"model": MODEL, "input": "Synthetic queued input.", "background": True})
            assert wait_for_status(port, queued, auth, "queued", 5)["quote"]["routing"]["data_requirements"]["require_current_assurance"]
            fallback_quote, _ = call(port, f"/v1/quotes/scoped?pinned_offer_id={FALLBACK_PRIMARY}", 200, method="POST", headers=auth,
                                    body={"model": FALLBACK_PRIMARY, "fallback_offer_ids": [FALLBACK_ALTERNATE],
                                          "workload": {"kind": "text", "max_input_tokens": 64, "max_output_tokens": 16}})
            assert fallback_quote["selected_offer_id"] == FALLBACK_PRIMARY
            assert any(offer["offer_id"] == FALLBACK_ALTERNATE and offer["reason"] == "eligible" for offer in fallback_quote["candidates"])
            fallback, _ = call(port, "/v1/requests", 202, method="POST",
                               headers={**auth, "Idempotency-Key": "assurance-queued-fallback"},
                               body={"quote_id": fallback_quote["id"], "input": fallback_quote["input"], "pinned_offer_id": FALLBACK_PRIMARY,
                                     "messages": [{"role": "user", "content": FALLBACK_INPUT}]})
            sends_before_restart = provider.sends

        base["data_handling"]["assurance"]["withdrawn"] = True
        alternate_offer["data_handling"]["assurance"]["withdrawn"] = True
        catalog_path.write_text(json.dumps(catalog))
        with service("assurance-withdrawn", [gateway], directory, env, lambda: ready(port)):
            cleared = set_policy(preserved["revision"], {"require_current_assurance": False})
            assert not cleared["policy"].get("data_requirements", {}).get("require_current_assurance")
            set_dispatch(dispatch["revision"], False)
            failed = wait_for_status(port, queued, auth, "failed", 12)
            assert failed["upstream"]["error_code"] == "provider_data_handling_blocked"
            wait_for_status(port, fallback, auth, "failed", 12)
            assert provider.sends == sends_before_restart + 1 and standby.sends == 0
            chat(MODEL, "assurance-now-optional")
            assert provider.sends == sends_before_restart + 2 and standby.sends == 0

    print("PASS exact-offer current, expired, withdrawn, incomplete, and missing evidence, scoped citations, admitted and fallback send fences")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-provider-assurance-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory), verification=verify)
