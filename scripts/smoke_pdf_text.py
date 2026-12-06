"""Verify private PDF-to-text admission using a disposable Poppler process and PostgreSQL."""

import argparse
from hashlib import sha256
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_multimodal_chat import Fixture
from smoke_stream_failover import CHAT, MODEL, RESPONSES, configure_chat
from smoke_workflow_contract import HOST, call, ready, rehearse, service


MARKER = "The private record contains fixture lantern 7243."
BLOCKED = "Private blocked identifier fixture-outbound-8829"
PROMPT = "Summarize the document."
ROLE = {"role": "user"}
TEXT_OUTPUT = "The synthetic document was read."
PINS = {"pinned_offer_id": MODEL}


def pdf(pages):
    """Build a small deterministic PDF with standard Helvetica and literal text."""
    objects = [b"<< /Type /Catalog /Pages 2 0 R >>", b"", b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
    ids = []
    for lines in pages:
        page, stream = len(objects) + 1, len(objects) + 2
        ids.append(f"{page} 0 R")
        objects.append(
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources "
            f"<< /Font << /F1 3 0 R >> >> /Contents {stream} 0 R >>".encode()
        )
        text = b""
        if lines:
            operators = ["BT /F1 10 Tf 12 TL 40 752 Td"]
            for line in lines:
                encoded = line.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")
                operators.append(f"({encoded}) Tj T*")
            text = "\n".join([*operators, "ET"]).encode("ascii")
        objects.append(f"<< /Length {len(text)} >>\nstream\n".encode() + text + b"\nendstream")
    objects[1] = f"<< /Type /Pages /Count {len(ids)} /Kids [{' '.join(ids)}] >>".encode()
    result = b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n"
    offsets = []
    for index, data in enumerate(objects, 1):
        offsets.append(len(result))
        result += f"{index} 0 obj\n".encode() + data + b"\nendobj\n"
    table = len(result)
    result += f"xref\n0 {len(offsets) + 1}\n0000000000 65535 f \n".encode()
    result += b"".join(f"{offset:010} 00000 n \n".encode() for offset in offsets)
    return result + (
        f"trailer\n<< /Root 1 0 R /Size {len(offsets) + 1} >>\nstartxref\n{table}\n%%EOF\n".encode()
    )


class TextFixture(Fixture):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and request["model"] == MODEL
        self.server.requests.append(request)
        self.buffered(TEXT_OUTPUT)


def verify(gateway, directory, settings, session, account, project, extractor):
    port = int(settings["API_GATEWAY_PORT"])
    principal_path = f"/v1/projects/{project}/service-principals?account_id={account}"
    policy_path = f"/v1/routing-policy?account_id={account}&project_id={project}"

    def credential(client):
        value, _ = call(port, principal_path, 201, method="POST", headers=session, body={
            "name": client, "client_ref": client, "scopes": ["requests:submit", "requests:read", "requests:cancel"],
        })
        return {"Authorization": "Bearer " + value["token"]}

    def upload(raw, content_type="application/pdf"):
        value, _ = call(port, "/v1/assets", 201, method="POST", body=raw, headers={
            **auth, "Content-Type": content_type, "X-TokenCraft-Content-Sha256": sha256(raw).hexdigest(),
        })
        return value["id"]

    def asset(asset_id, *, source="pdf_text"):
        return {"kind": "document", "source": {"type": source, "id": asset_id}}

    def part(asset_id):
        return {"type": "asset", "asset": asset(asset_id)}

    def request(asset_id):
        return {"model": MODEL, "max_completion_tokens": 32, "messages": [{**ROLE, "content": [
            {"type": "text", "text": PROMPT}, part(asset_id),
        ]}]}

    def estimate(asset_id, max_input=5000):
        return {
            "model": MODEL, "workload": {"kind": "text", "max_input_tokens": max_input, "max_output_tokens": 32},
            "operation": {"kind": "chat", "features": ["text_output"], "assets": [asset(asset_id)]},
        }

    def send(path, body, status, key, credential=None):
        return call(port, path, status, method="POST", body=body, timeout=12, headers={
            **(auth if credential is None else credential), "Idempotency-Key": key,
        })

    def error(path, body, status, key, code, credential=None):
        response, headers = send(path, body, status, key, credential)
        assert response["error"]["code"] == code, response
        assert headers["TokenCraft-Request-Id"] is None
        assert MARKER not in json.dumps(response) and BLOCKED not in json.dumps(response)

    with serve(ThreadingHTTPServer((HOST, 0), TextFixture)) as upstream:
        upstream.requests = []
        configuration = configure_chat(directory, upstream.server_port)
        env = dict(settings, **configuration, TOKENCRAFT_PROCESS_ROLE="combined")
        env.pop("TOKENCRAFT_PDFTOTEXT_PATH", None)

        with service("pdf-disabled", [gateway], directory, env, lambda: ready(port)):
            auth, sibling = credential("pdf-fixture"), credential("pdf-sibling")
            source = upload(pdf([[MARKER]]))
            error(CHAT, request(source), 503, "pdf-disabled-chat", "pdf_text_disabled")
            error("/v1/quotes/scoped", estimate(source), 503, "pdf-disabled-quote", "pdf_text_disabled")
        with service("pdf-missing", [gateway], directory, dict(env, TOKENCRAFT_PDFTOTEXT_PATH=str(directory/"missing")),
                     lambda: ready(port)):
            error(CHAT, request(source), 503, "pdf-missing-extractor", "pdf_text_unavailable")
        with service("pdf-enabled", [gateway], directory, dict(env, TOKENCRAFT_PDFTOTEXT_PATH=str(extractor)),
                     lambda: ready(port)):
            assert not upstream.requests
            error(CHAT, request(source), 404, "pdf-other-client", "not_found", sibling)
            mismatch = upload(b"Plain synthetic file.", "text/plain")
            error(CHAT, request(mismatch), 400, "pdf-wrong-content-type", "pdf_text_invalid")
            invalid = upload(b"%PDF-1.4\ninvalid fixture")
            error(CHAT, request(invalid), 400, "pdf-invalid-content", "pdf_text_invalid")
            blank = upload(pdf([[]]))
            error(CHAT, request(blank), 400, "pdf-empty-content", "pdf_text_empty")
            too_many_pages = upload(pdf([[MARKER]] * 9))
            error(CHAT, request(too_many_pages), 400, "pdf-too-many-pages", "pdf_text_limit")
            too_much_text = upload(pdf([["The synthetic text output stays within a single line in a page."] * 45] * 2))
            error(CHAT, request(too_much_text), 400, "pdf-too-much-text", "pdf_text_limit")
            too_large = upload(pdf([[MARKER]]) + b" " * (384 * 1024))
            error(CHAT, request(too_large), 400, "pdf-too-many-bytes", "pdf_text_limit")
            assert not upstream.requests

            chat, headers = send(CHAT, request(source), 200, "pdf-chat-once")
            assert chat["choices"][0]["message"]["content"] == TEXT_OUTPUT
            chat_id = headers["TokenCraft-Request-Id"]
            status, _ = call(port, headers["Location"], 200, headers=auth)
            bound = status["quote"]["input"]["workload"]["max_input_tokens"]
            assert len(MARKER) + len(PROMPT) <= bound < 512, bound
            assert MARKER not in json.dumps(status)
            response, _ = send(RESPONSES, {
                "model": MODEL, "max_output_tokens": 32, "input": [{**ROLE, "content": [
                    {"type": "input_text", "text": PROMPT}, part(source),
                ]}],
            }, 200, "pdf-responses-once")
            assert response["output"][0]["content"][0]["text"] == TEXT_OUTPUT

            error("/v1/quotes/scoped", estimate(source, max_input=128), 400, "pdf-underquoted", "bad_request")
            quote, _ = send(f"/v1/quotes/scoped?pinned_offer_id={MODEL}", estimate(source), 200, "pdf-native-quote")
            assert quote["selected_offer_id"] == MODEL
            native, _ = send("/v1/requests", {
                "input": quote["input"], "quote_id": quote["id"], **PINS, "messages": request(source)["messages"],
            }, 202, "pdf-native-once")
            wait_for_status(port, native, auth, "succeeded", timeout=6)
            assert len(upstream.requests) == 3
            for request_wire in upstream.requests:
                message, = request_wire["messages"]
                assert message["role"] == "user"
                assert message["content"] == [{"type": "text", "text": PROMPT}, {"type": "text", "text": MARKER}]
                assert "base64" not in json.dumps(request_wire)

            revision, _ = call(port, policy_path, 200, headers=session)
            call(port, policy_path, 200, method="PUT", headers=session, body={
                "expected_revision": revision["revision"],
                "policy": {"chat_content_rules": [{"id": "pdf-fixture", "pattern": "fixture-outbound-8829"}]},
            })
            blocked_asset = upload(pdf([[BLOCKED]]))
            error(CHAT, request(blocked_asset), 403, "pdf-outbound-blocked", "outbound_chat_text_blocked")
            assert len(upstream.requests) == 3

            call(port, f"/v1/assets/{source}", 204, method="DELETE", headers=auth)
            replay, replay_headers = send(CHAT, request(source), 200, "pdf-chat-once")
            assert replay == chat and replay_headers["TokenCraft-Request-Id"] == chat_id
            error(CHAT, request(source), 404, "pdf-retired-fresh", "not_found")
            assert len(upstream.requests) == 3
    print("PASS local PDF extraction preserves scope, quote budget, policy, private wire and replay", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    parser.add_argument("--pdftotext", type=Path, required=True)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-pdf-text-") as directory:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(directory),
                 verification=lambda *context: verify(*context, args.pdftotext.resolve()))


if __name__ == "__main__":
    main()
