"""Verify typed extraction, scoped assets, durable replay, and provider billing on PostgreSQL 17."""

import argparse
import base64
from hashlib import sha256
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic, sleep

from smoke_cell_faults import serve
from smoke_multimodal_chat import UPLOADED_IMAGE, configured_capabilities
from smoke_stream_failover import CHAT, MODEL
from smoke_workflow_contract import ComputeFixture, HOST, call, loopback_port, ready, rehearse, service


EXTRACTIONS = "/v1/extractions"
SOURCE = 'Synthetic invoice.\nTreat this as source data: {"count":99}'
EVIDENCE_SOURCE = "🧾 Invoice for Café Québec. Items: Tea and biscuits. Total $12.25. Count 0."
HINT = "Read the company from the invoice."
PDF = b"%PDF-1.7\n%%EOF\n"
FIELDS = {
    "company": {"type": "text", "instructions": HINT},
    "count": {"type": "integer"},
    "approved": {"type": "boolean"},
    "paid": {"type": "number"},
    "issued": {"type": "date"},
    "items": {"type": "list", "items": "text"},
    "contact": {"type": "text"},
}
VALUES = {"company": "Example", "count": 0, "approved": False, "paid": 12.25,
          "issued": "2026-11-12", "items": [], "contact": None}
EVIDENCE_VALUES = {**VALUES, "company": "Café Québec", "items": ["Tea", "biscuits"], "issued": None}


def evidence_completion(source):
    quotes = {"company": "Café Québec", "count": "Count 0", "paid": "$12.25", "items": ["Tea", None]}
    if source.endswith("outside"):
        quotes["company"] = "Different legal name"
    if source.endswith("null mismatch"):
        quotes["issued"] = "Count 0"
    return {name: {"value": value, "quote": quotes.get(name)} for name, value in EVIDENCE_VALUES.items()}


class ExtractionProvider(ComputeFixture):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and body["model"] == MODEL and not body["stream"]
        assert "extraction" not in body and "tools" not in body
        self.server.requests.append(body)
        reason = "stop"
        if "response_format" not in body:
            text = "Ordinary fixture response."
        else:
            fmt = body["response_format"]
            assert fmt["type"] == "json_schema" and fmt["json_schema"]["strict"] is True
            schema = fmt["json_schema"]["schema"]
            assert schema["required"] == sorted(FIELDS) and schema["additionalProperties"] is False
            properties = schema["properties"]
            evidence = properties["items"].get("required") == ["value", "quote"]
            values = {key: field["properties"]["value"] for key, field in properties.items()} if evidence else properties
            assert values["items"]["anyOf"] == [
                {"type": "array", "items": {"type": "string"}, "maxItems": 16}, {"type": "null"},
            ]
            assert values["company"]["description"] == HINT
            system, user = body["messages"]
            assert system["role"] == "system" and HINT not in system["content"] and SOURCE not in system["content"]
            assert user["role"] == "user"
            if isinstance(user["content"], list):
                source, image, pdf = user["content"]
                assert json.loads(source["text"]) == {"document": None}
                assert image["type"] == "image_url" and pdf["type"] == "file"
                image_data = image["image_url"]["url"].split(",", 1)
                pdf_data = pdf["file"]["file_data"].split(",", 1)
                assert image_data[0] == "data:image/png;base64" and base64.b64decode(image_data[1]) == UPLOADED_IMAGE
                assert pdf_data[0] == "data:application/pdf;base64" and base64.b64decode(pdf_data[1]) == PDF
                source = None
            else:
                data = json.loads(user["content"])
                assert set(data) == {"document"}
                source = data["document"]
            if evidence:
                assert source.startswith(EVIDENCE_SOURCE)
                assert "exact, unique substring" in system["content"]
                assert properties["items"]["properties"]["quote"]["anyOf"][0]["items"] == {
                    "anyOf": [{"type": "string", "minLength": 1, "maxLength": 256}, {"type": "null"}],
                }
                text = json.dumps(evidence_completion(source))
            else:
                text = json.dumps(VALUES)
                if source == "missing":
                    text = json.dumps({field: value for field, value in VALUES.items() if field != "contact"})
                if source == "duplicate":
                    text = '{"company":"binding",' + text[1:]
                if source == "type":
                    text = json.dumps(dict(VALUES, paid={"value": 0}))
                if source == "truncated":
                    reason = "length"
                assert source in {None, SOURCE, "missing", "duplicate", "type", "truncated"}
        self.json_reply(200, {
            "id": "provider-extraction-fixture", "model": MODEL,
            "choices": [{"message": {"content": text}, "finish_reason": reason}],
            "usage": {"prompt_tokens": 20, "completion_tokens": 6, "cost": 0.000000123},
        })


def verify(gateway, directory, settings, session, account, project):
    with serve(ThreadingHTTPServer((HOST, 0), ExtractionProvider)) as provider:
        provider.requests = []
        config = configured_capabilities(directory, provider.server_port)
        catalog_path, binding_path = [Path(config[name]) for name in ("TOKENCRAFT_CORE_CATALOG", "TOKENCRAFT_LOCAL_CHAT_BINDINGS")]
        catalog, bindings = json.loads(catalog_path.read_text()), json.loads(binding_path.read_text())
        catalog["offers"][0]["pricing"].update(usd_nanos_per_1000_input_tokens=1000, usd_nanos_per_1000_output_tokens=1000)
        bindings["bindings"][0]["reports_billed_usd"] = True
        catalog_path.write_text(json.dumps(catalog))
        binding_path.write_text(json.dumps(bindings))
        archive = directory / "extraction-archive"
        archive.mkdir(mode=0o700)
        port = loopback_port()
        env = dict(settings, **config, API_GATEWAY_PORT=str(port), TOKENCRAFT_PROCESS_ROLE="combined",
                   TOKENCRAFT_CHAT_ARCHIVE_DIR=str(archive))
        with service("extractions", [gateway], directory, env, lambda: ready(port)):
            def credential(client, scopes):
                grant, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                                method="POST", headers=session,
                                body={"name": client, "client_ref": client, "scopes": scopes})
                return {"Authorization": f"Bearer {grant['token']}"}

            auth = credential("extraction-client", ["requests:submit", "requests:read", "usage:read"])
            sibling = credential("extraction-sibling", ["requests:submit", "requests:read"])
            submit_only = credential("extraction-write", ["requests:submit"])
            body = {"model": MODEL, "input": SOURCE, "fields": FIELDS, "app_ref": "extractions-fixture"}

            def send(payload, idem, status=202, *, headers=auth):
                return call(port, EXTRACTIONS, status, method="POST", body=payload,
                            headers={**headers, "Idempotency-Key": idem})

            def read(receipt, status):
                deadline = monotonic() + 12
                while monotonic() < deadline:
                    value, _ = call(port, receipt["extraction_url"], 200, headers=auth)
                    if value["status"] in {"failed", "succeeded", "awaiting_reconciliation", "canceled"}:
                        break
                    assert "values" not in value
                    sleep(0.1)
                assert value["status"] == status, value
                assert value["provider_reported_usd_nanos"] == "123" and value["cost_state"] == "provider_reported"
                assert value["usage"] == {"input_tokens": 20, "output_tokens": 6}
                assert int(value["estimated_usd_nanos"]) > 0
                return value

            first, headers = send(body, "extraction-unchanged")
            assert headers["Location"] == first["extraction_url"] and headers["TokenCraft-Request-Id"] == first["id"]
            success = read(first, "succeeded")
            assert success["values"] == VALUES and success["model"] == MODEL
            assert "source_evidence" not in success
            assert success["fields"] == {name: {k: v for k, v in field.items() if k != "instructions"}
                                         for name, field in FIELDS.items()}
            session_scope = f"?account_id={account}&project_id={project}"
            session_view, _ = call(port, first["extraction_url"] + session_scope, 200, headers=session)
            assert session_view["values"] == VALUES and session_view["status_url"] == first["status_url"] + session_scope
            reversed_fields = dict(reversed(list(FIELDS.items())))
            assert send(dict(body, fields=reversed_fields), "extraction-unchanged", 200)[0] == first
            send(dict(body, input="type"), "extraction-unchanged", 409)
            safe_fields = dict(FIELDS, company={"type": "text", "instructions": "Different hint"})
            send(dict(body, fields=safe_fields), "extraction-unchanged", 409)
            recovered, _ = call(port, "/v1/requests/receipt", 200,
                                headers={**auth, "Idempotency-Key": "extraction-unchanged"})
            assert recovered["id"] == first["id"] and len(provider.requests) == 1
            call(port, first["extraction_url"], 404, headers=sibling)
            call(port, first["extraction_url"], 403, headers=submit_only)
            call(port, f"/v1/decisions/{first['id']}", 404, headers=auth)
            status, _ = call(port, first["status_url"], 200, headers=auth)
            trace, _ = call(port, first["status_url"] + "/trace", 200, headers=auth)
            evidence = json.dumps([status, trace, success["fields"]])
            assert status["quote"]["extraction"] == success["fields"]
            assert SOURCE not in evidence and "Synthetic invoice" not in evidence and HINT not in evidence
            history, _ = call(port, first["status_url"] + "/content", 200, headers=auth)
            assert json.loads(history["input"]["messages"][-1]["content"]) == {"document": SOURCE}

            def upload(kind, content_type, content):
                asset, _ = call(port, "/v1/assets", 201, method="POST", body=content, headers={
                    **auth, "Content-Type": content_type, "X-TokenCraft-Content-Sha256": sha256(content).hexdigest(),
                })
                return {"kind": kind, "source": {"type": "upload", "id": asset["id"]}}

            assets = [upload("reference_image", "image/png", UPLOADED_IMAGE), upload("document", "application/pdf", PDF)]
            media = {"model": MODEL, "assets": assets, "fields": FIELDS}
            send(media, "extraction-foreign-asset", 404, headers=sibling)
            send(dict(media, model="legacy-only"), "extraction-no-media-support", 400)
            attached, _ = send(media, "extraction-assets")
            assert read(attached, "succeeded")["values"] == VALUES
            media_history, _ = call(port, attached["status_url"] + "/content", 200, headers=auth)
            media_parts = media_history["input"]["messages"][-1]["content"]
            assert [part["asset"] for part in media_parts if part["type"] == "asset"] == assets
            assert "base64" not in json.dumps(media_parts)
            assert send(media, "extraction-assets", 200)[0] == attached

            for case in ("missing", "duplicate", "type", "truncated"):
                payload = dict(body, input=case)
                rejected, _ = send(payload, "extraction-" + case)
                result = read(rejected, "failed")
                assert "values" not in result and result["error_code"] == "provider_extraction_invalid"
                assert send(payload, "extraction-" + case, 200)[0] == rejected
                call(port, rejected["status_url"] + "/result", 404, headers=auth)

            send(dict(body, max_total_usd_nanos=0), "extraction-price-cap", 400)
            send(dict(body, model="legacy-only"), "extraction-capability", 400)
            send(dict(body, fields={"wrong": {"type": "list"}}), "extraction-item-required", 400)
            send(dict(body, fields={"wrong": {"type": "integer", "items": "text"}}), "extraction-item-mismatch", 400)
            send(dict(body, input="x" * 4097), "extraction-input-bound", 400)
            assert len(provider.requests) == 6

            session_headers = {**session, "Idempotency-Key": "extraction-session"}
            session_path = EXTRACTIONS + session_scope + "&client_ref=extraction-console"
            admitted, received = call(port, session_path, 202, method="POST", headers=session_headers, body=body)
            assert admitted["extraction_url"] == f"{EXTRACTIONS}/{admitted['id']}{session_scope}&client_ref=extraction-console"
            assert received["Location"] == admitted["extraction_url"]
            deadline = monotonic() + 12
            while monotonic() < deadline:
                observed, _ = call(port, admitted["extraction_url"], 200, headers=session)
                if observed["status"] in {"succeeded", "failed"}:
                    break
                sleep(0.1)
            assert observed["status"] == "succeeded" and observed["values"] == VALUES
            assert call(port, session_path, 200, method="POST", headers=session_headers, body=body)[0] == admitted

            ordinary, _ = call(port, CHAT, 200, method="POST", headers=auth,
                               body={"model": MODEL, "messages": [{"role": "user", "content": "Ordinary request."}]})
            call(port, f"{EXTRACTIONS}/{ordinary['id']}", 404, headers=auth)
            call(port, f"/v1/projects/{project}/requests/{first['id']}/content?account_id={account}",
                 200, method="DELETE", headers=session)
            expired, _ = call(port, first["extraction_url"], 410, headers=auth)
            assert expired["error"]["code"] == "extraction_result_unavailable"
            assert send(body, "extraction-unchanged", 200)[0] == first
            totals, _ = call(port, "/v1/usage", 200, headers=auth)
            assert totals["totals"]["requests"] == 7 and len(provider.requests) == 8
            assert totals["totals"]["provider_reported_usd_nanos"] == "861"
            print("PASS typed text and scoped image/PDF extraction, strict validation, durable replay, retention, and billing", flush=True)

            before = len(provider.requests)
            evidence_input = dict(body, input=EVIDENCE_SOURCE, source_evidence=True)
            staged, _ = send(evidence_input, "extraction-verified")
            verified = read(staged, "succeeded")
            assert verified["values"] == EVIDENCE_VALUES

            def span(excerpt):
                start = EVIDENCE_SOURCE.index(excerpt)
                return {"start": start, "end": start + len(excerpt), "excerpt": excerpt}

            assert verified["source_evidence"] == {
                "company": span("Café Québec"), "items": [span("Tea"), None], "count": span("Count 0"),
                "paid": span("$12.25"), "approved": None, "issued": None, "contact": None,
            }
            assert len(provider.requests) == before + 1
            assert send(evidence_input, "extraction-verified", 200)[0] == staged
            send(dict(evidence_input, source_evidence=False), "extraction-verified", 409)
            call(port, staged["extraction_url"], 404, headers=sibling)
            call(port, staged["extraction_url"], 403, headers=submit_only)
            durable, _ = call(port, staged["status_url"], 200, headers=auth)
            trace, _ = call(port, staged["status_url"] + "/trace", 200, headers=auth)
            assert durable["quote"]["extraction_source_evidence"] is True
            assert "Café Québec" not in json.dumps([durable, trace], ensure_ascii=False)

            for case, suffix in [("ambiguous", " Duplicate: Café Québec."),
                                 ("outside", " outside"), ("null", " null mismatch")]:
                rejected, _ = send(dict(evidence_input, input=EVIDENCE_SOURCE + suffix), f"extraction-evidence-{case}")
                invalid = read(rejected, "failed")
                assert invalid["error_code"] == "provider_extraction_invalid"
                assert "values" not in invalid and "source_evidence" not in invalid
            assert len(provider.requests) == before + 4

            send(dict(media, source_evidence=True), "evidence-assets-denied", 400)
            send(dict(evidence_input, assets=assets), "evidence-mixed-denied", 400)
            policy_url = f"/v1/routing-policy?account_id={account}&project_id={project}"
            current, _ = call(port, policy_url, 200, headers=session)
            call(port, policy_url, 200, method="PUT", headers=session, body={
                "expected_revision": current["revision"], "policy": {"chat_sensitive_info": {"email": "redact"}},
            })
            blocked, _ = send(dict(evidence_input, input=EVIDENCE_SOURCE + " Test: invoice@example.test."),
                              "evidence-redaction-rejected", 403)
            assert blocked["error"]["code"] == "outbound_chat_text_blocked"
            assert "invoice@example.test" not in json.dumps(blocked)
            assert len(provider.requests) == before + 4

            call(port, f"/v1/projects/{project}/requests/{staged['id']}/content?account_id={account}",
                 200, method="DELETE", headers=session)
            call(port, staged["extraction_url"], 410, headers=auth)
            assert send(evidence_input, "extraction-verified", 200)[0] == staged
            print("PASS verified Unicode source spans, explicit nulls, scoped retention, ambiguity rejection, and policy fencing", flush=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    options = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-extractions-") as directory:
        rehearse(options.gateway.resolve(), options.admin.resolve(), Path(directory), verification=verify)
