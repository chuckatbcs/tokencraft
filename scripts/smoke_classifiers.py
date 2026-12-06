"""Exercise classifier consent, scoped labels, retention and metered child receipts on PostgreSQL 17."""

import argparse
from concurrent.futures import ThreadPoolExecutor
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic, sleep

from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_stream_failover import CHAT, MODEL, configure_chat
from smoke_workflow_contract import ComputeFixture, HOST, call, loopback_port, ready, rehearse, service


CLASSIFIER_MODEL = "fixture-classifier"
MY_SOURCE = "Synthetic bill says the total changed."
INVALID_SOURCE = "Fixture exercise unknown provider label."
SYSTEM_TEXT = "Internal synthetic system instruction."
OLD_TEXT = "An older sensitive synthetic message."
TAXONOMY = {
    "subject": {"labels": ["billing", "support"], "description": "Find the primary subject."},
    "audience": {"labels": ["internal", "customer"]},
}
LABELS = {"subject": "billing", "audience": "internal"}


class ClassifierProvider(ComputeFixture):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and not body["stream"]
        model = body["model"]
        if model == MODEL:
            assert "response_format" not in body
            text = "Ordinary source completion."
        else:
            assert model == CLASSIFIER_MODEL
            system, user = body["messages"]
            assert system["role"] == "system" and user["role"] == "user"
            assert SYSTEM_TEXT not in json.dumps(body) and OLD_TEXT not in json.dumps(body)
            assert "Ordinary source completion." not in json.dumps(body)
            document = json.loads(user["content"])
            assert set(document) == {"source"} and document["source"] in {MY_SOURCE, INVALID_SOURCE}
            schema = body["response_format"]["json_schema"]
            assert schema["strict"] and schema["schema"]["required"] == ["audience", "subject"]
            assert schema["schema"]["additionalProperties"] is False
            assert schema["schema"]["properties"]["subject"]["enum"] == ["billing", "support"]
            self.server.classified.append(document["source"])
            labels = LABELS if document["source"] == MY_SOURCE else dict(LABELS, subject="invented")
            text = json.dumps(labels)
        self.json_reply(200, {
            "id": "synthetic-classifier-fixture", "model": model,
            "choices": [{"message": {"content": text}, "finish_reason": "stop"}],
            "usage": {"prompt_tokens": 20, "completion_tokens": 6, "cost": 0.000000123},
        })


def verify(gateway, directory, settings, session, account, project):
    with serve(ThreadingHTTPServer((HOST, 0), ClassifierProvider)) as supplier:
        supplier.classified = []
        env = configure_chat(directory, supplier.server_port)
        catalog = Path(env["TOKENCRAFT_CORE_CATALOG"])
        bindings = Path(env["TOKENCRAFT_LOCAL_CHAT_BINDINGS"])
        offers, configured = json.loads(catalog.read_text()), json.loads(bindings.read_text())
        source, = offers["offers"]
        source["pricing"].update(usd_nanos_per_1000_input_tokens=1000, usd_nanos_per_1000_output_tokens=1000)
        source["data_handling"] = {"retention_seconds": 60, "processing_regions": ["source-only"]}
        classifier = dict(source, id=CLASSIFIER_MODEL, model=CLASSIFIER_MODEL, upstream_model=CLASSIFIER_MODEL,
                          data_handling={"retention_seconds": 0, "processing_regions": ["test-local"]},
                          capabilities=[{"kind": "chat", "features": ["text_output", "structured_output"],
                                         "output": {"formats": ["json"]}}])
        offers["offers"].extend([classifier, dict(classifier, id="missing-declaration", model="missing-declaration", data_handling={"retention_seconds": 60}),
                                 dict(classifier, id="same-upstream", model="same-upstream", upstream_model=MODEL)])
        configured["bindings"][0]["reports_billed_usd"] = True
        catalog.write_text(json.dumps(offers))
        bindings.write_text(json.dumps(configured))
        archive = directory / "classification-content"
        archive.mkdir(mode=0o700)
        env = dict(settings, **env, TOKENCRAFT_CHAT_ARCHIVE_DIR=str(archive))
        port = loopback_port()
        base = f"/v1/projects/{project}"
        scope = f"?account_id={account}"

        def start(role):
            return service(f"classification-{role}", [gateway], directory,
                           dict(env, API_GATEWAY_PORT=str(port), TOKENCRAFT_PROCESS_ROLE=role), lambda: ready(port))

        def update(slug, revision=0, enabled=True, status=200, **changes):
            spec = dict({"expected_revision": revision, "enabled": enabled, "model": CLASSIFIER_MODEL,
                         "taxonomy": TAXONOMY, "max_cost_usd_nanos": 100000}, **changes)
            return call(port, f"{base}/classifiers/{slug}{scope}", status, method="PUT", headers=session, body=spec)[0]

        def classify(parent, slug="topics", revision=1, *, headers=session, statuses=202):
            return call(port, f"{base}/requests/{parent}/classifications{scope}", statuses, method="POST",
                        headers=headers, body={"classifier": slug, "revision": revision})

        def annotation(parent, headers, *, slug="topics", revision=1):
            path = f"{base}/classifications?classifier={slug}&revision={revision}&parent_request_id={parent}"
            return call(port, path, 200, headers=headers)[0]["data"]

        def analytics(headers, *, slug="topics", revision=1, label="billing", status=200, classified=True):
            body = {"spec": {"window": {"type": "rolling", "days": 1}, "group_by": "model"}}
            if classified:
                body["classification"] = {"classifier": slug, "revision": revision, "dimension": "subject", "label": label}
            return call(port, "/v1/analytics/query", status, method="POST", headers=headers, body=body)[0]

        def wait(parent, headers, expected, *, slug="topics", revision=1):
            end = monotonic() + 12
            while monotonic() < end:
                row, = annotation(parent, headers, slug=slug, revision=revision)
                if row["status"] not in {"queued", "running"}:
                    break
                sleep(0.1)
            assert row["status"] == expected, row
            return row

        with start("combined"):
            def key(name, permissions=("requests:submit", "requests:read", "usage:read"), client=None):
                grant, _ = call(port, f"{base}/service-principals{scope}", 201, method="POST", headers=session,
                                body={"name": name, "client_ref": client or name, "scopes": permissions})
                return {"Authorization": f"Bearer {grant['token']}"}

            auth, sibling = key("classify-client"), key("classify-sibling")
            usage_only = key("analytics-billing-only", ("usage:read",), client="classify-client")
            requests_only = key("analytics-metadata-only", ("requests:read",), client="classify-client")

            def parent(source):
                messages = [{"role": "system", "content": SYSTEM_TEXT}, {"role": "user", "content": OLD_TEXT},
                            {"role": "assistant", "content": "Older turn."}, {"role": "user", "content": source}]
                body, _ = call(port, CHAT, 200, method="POST", headers=auth, body={"model": MODEL, "messages": messages})
                return body["id"]

            first, invalid, pending, erase, revoke = [parent(text) for text in (MY_SOURCE, INVALID_SOURCE, MY_SOURCE, MY_SOURCE, MY_SOURCE)]
            assert update("topics")["revision"] == 1
            update("topics", status=409)
            update("wrong-model", status=400, model="missing-declaration")
            update("same-upstream", model="same-upstream")
            classify(first, "same-upstream", statuses=409)
            update("price", max_cost_usd_nanos=0)
            classify(first, "price", statuses=400)
            classify(first, headers=auth, statuses=401)

            region_quote, _ = call(port, "/v1/quotes/scoped", 200, method="POST", headers=auth, body={
                "model": MODEL, "workload": {"kind": "text", "max_input_tokens": 200, "max_output_tokens": 32},
                "data_requirements": {"allowed_regions": ["source-only"]},
            })
            restricted, _ = call(port, "/v1/requests", 202, method="POST", headers={**auth, "Idempotency-Key": "region-source"},
                                 body={"input": region_quote["input"], "quote_id": region_quote["id"],
                                       "messages": [{"role": "user", "content": MY_SOURCE}]})
            wait_for_status(port, restricted, auth, "succeeded", timeout=8)
            classify(restricted["id"], statuses=400)

            with ThreadPoolExecutor(max_workers=2) as callers:
                responses = list(callers.map(lambda _: classify(first, statuses=(200, 202)), range(2)))
            accepted, headers = responses[0]
            assert responses[1][0] == accepted and headers["Location"] == accepted["status_url"]
            assert accepted["parent_request_id"] == first and accepted["revision"] == 1
            row = wait(first, auth, "succeeded")
            assert row["labels"] == LABELS and row["request_id"] == accepted["id"]
            assert row["client_ref"] == "classify-client" and annotation(first, sibling) == []
            filtered, _ = call(port, f"{base}/classifications?classifier=topics&dimension=subject&label=billing", 200, headers=auth)
            assert filtered["data"] == [row]
            report = analytics(auth)
            assert report["totals"]["requests"] == report["totals"]["succeeded"] == 1
            assert report["totals"]["provider_reported_usd_nanos"] == "123"
            assert [group["key"] for group in report["groups"]] == [MODEL]
            assert analytics(sibling)["totals"]["requests"] == 0
            assert analytics(auth, revision=2)["totals"]["requests"] == 0
            assert analytics(auth, label="support")["totals"]["requests"] == 0
            assert analytics(auth, revision=0, status=400)["error"]["code"] == "bad_request"
            analytics(usage_only, status=403)
            analytics(requests_only, status=403)
            assert analytics(usage_only, classified=False)["totals"]["requests"] > 1
            status, _ = call(port, accepted["status_url"], 200, headers=session)
            assert status["quote"]["classification"] == {"classifier": "topics", "revision": 1, "parent_request_id": first}
            assert MY_SOURCE not in json.dumps(status)
            call(port, f"/v1/requests/{accepted['id']}/result", 404, headers=auth)
            call(port, f"/v1/requests/{accepted['id']}/content", 404, headers=auth)
            classify(invalid)
            rejected = wait(invalid, auth, "failed")
            assert "labels" not in rejected and rejected["error_code"] == "provider_classification_invalid"
            usage, _ = call(port, "/v1/usage?app_ref=classifier", 200, headers=auth)
            assert usage["totals"]["requests"] == 2 and usage["totals"]["provider_reported_usd_nanos"] == "246"

            call(port, f"{base}/requests/{first}/content{scope}", 200, method="DELETE", headers=session)
            assert "labels" not in annotation(first, auth)[0]
            assert analytics(auth)["totals"]["requests"] == 0
            assert classify(first, statuses=200)[0] == accepted
            assert update("topics", 1)["revision"] == 2
            classify(first, revision=2, statuses=404)
            revisions, _ = call(port, f"{base}/classifiers/topics/versions{scope}", 200, headers=session)
            assert [version["revision"] for version in revisions] == [2, 1]
            older, _ = call(port, f"{base}/classifiers/topics/versions{scope}&before_revision=2", 200, headers=session)
            assert [version["revision"] for version in older] == [1]
            update("erasure")
            update("revoked")

        with start("api"):
            classify(pending, revision=2)
            classify(erase, "erasure")
            update("topics", 2, enabled=False)
            call(port, f"{base}/requests/{erase}/content{scope}", 200, method="DELETE", headers=session)
        with start("combined"):
            assert wait(pending, auth, "failed", revision=2)["error_code"] == "classifier_consent_unavailable"
            assert wait(erase, auth, "failed", slug="erasure")["error_code"] == "provider_input_unavailable"
        with start("api"):
            classify(revoke, "revoked")
            call(port, "/v1/auth/logout", 200, method="POST", headers=session)
        with start("combined"):
            assert wait(revoke, auth, "failed", slug="revoked")["error_code"] == "classifier_consent_unavailable"
            assert analytics(auth, slug="revoked")["totals"]["requests"] == 0
            assert supplier.classified == [MY_SOURCE, INVALID_SOURCE]
        print("PASS scoped versioned classifiers, live-label analytics, metering and pre-send revoke/erasure checks", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-classifiers-") as target:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(target), verification=verify)
