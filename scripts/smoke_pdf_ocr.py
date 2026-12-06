"""Verify local Poppler and Tesseract OCR on a synthetic image-only PDF through the gateway."""

import argparse
from hashlib import sha256
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_connector_recovery import wait_for_status
from smoke_pdf_text import TextFixture, pdf
from smoke_stream_failover import CHAT, MODEL, RESPONSES, configure_chat
from smoke_workflow_contract import HOST, call, ready, rehearse, service


MARKER = "PRIVATE LANTERN 7243."
PROMPT = "Read the scanned document."


def rasterize_fixture(pdftocairo):
    raster = subprocess.run([pdftocairo, "-q", "-jpeg", "-gray", "-singlefile", "-f", "1", "-l", "1",
                             "-scale-to-x", "612", "-scale-to-y", "792", "-", "-"],
                            input=pdf([[MARKER]]), capture_output=True, check=True, timeout=15).stdout
    assert raster.startswith(b"\xff\xd8")
    return raster


def scanned_pdf(raster, pages=1):
    """Assemble a PDF with only a grayscale image XObject and no text layer."""
    def stream(body, fields=""):
        return f"<< {fields} /Length {len(body)} >>\nstream\n".encode() + body + b"\nendstream"

    objects = [b"<< /Type /Catalog /Pages 2 0 R >>",
               f"<< /Type /Pages /Count {pages} /Kids [{' '.join(f'{id_} 0 R' for id_ in range(5, pages+5))}] >>".encode(),
               stream(raster, "/Type /XObject /Subtype /Image /Width 612 /Height 792 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /DCTDecode"),
               stream(b"q 612 0 0 792 0 0 cm /Scan Do Q"),
               *[b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /XObject << /Scan 3 0 R >> >> /Contents 4 0 R >>"] * pages]
    result = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = []
    for index, obj in enumerate(objects, 1):
        offsets.append(len(result))
        result.extend(f"{index} 0 obj\n".encode() + obj + b"\nendobj\n")
    table = len(result)
    result.extend(f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode())
    result.extend(b"".join(f"{offset:010} 00000 n \n".encode() for offset in offsets))
    result.extend(f"trailer\n<< /Root 1 0 R /Size {len(objects) + 1} >>\nstartxref\n{table}\n%%EOF\n".encode())
    return bytes(result)


def verify(gateway, directory, settings, session, account, project, tools):
    raster = rasterize_fixture(tools.pdftocairo)
    scanned = scanned_pdf(raster)
    extracted = subprocess.run([tools.pdftotext, "-", "-"], input=scanned, capture_output=True, check=True, timeout=15)
    assert not extracted.stdout.strip(), "fixture must have no text layer"
    port = int(settings["API_GATEWAY_PORT"])
    principal_path = f"/v1/projects/{project}/service-principals?account_id={account}"
    policy_path = f"/v1/routing-policy?account_id={account}&project_id={project}"

    def credential(client):
        value, _ = call(port, principal_path, 201, method="POST", headers=session, body={
            "name": client, "client_ref": client, "scopes": ["requests:submit", "requests:read", "requests:cancel"],
        })
        return {"Authorization": "Bearer " + value["token"]}

    def upload(raw, media_type="application/pdf"):
        value, _ = call(port, "/v1/assets", 201, method="POST", body=raw, headers={
            **auth, "Content-Type": media_type, "X-TokenCraft-Content-Sha256": sha256(raw).hexdigest(),
        })
        return value["id"]

    def reference(id_, mode="pdf_ocr"):
        return {"kind": "document", "source": {"type": mode, "id": id_}}

    def request(id_, mode="pdf_ocr"):
        return {"model": MODEL, "max_completion_tokens": 32, "messages": [{"role": "user", "content": [
            {"type": "text", "text": PROMPT}, {"type": "asset", "asset": reference(id_, mode)},
        ]}]}

    def estimate(id_, bound=5000):
        return {"model": MODEL, "workload": {"kind": "text", "max_input_tokens": bound, "max_output_tokens": 32},
                "operation": {"kind": "chat", "features": ["text_output"], "assets": [reference(id_)]}}

    def send(path, body, status, key, headers=None):
        return call(port, path, status, method="POST", body=body, timeout=15,
                    headers={**(headers or auth), "Idempotency-Key": key})

    def error(path, body, status, key, code, auth=None):
        value, headers = send(path, body, status, key, auth)
        assert value["error"]["code"] == code, value
        assert not headers.get("TokenCraft-Request-Id") and MARKER not in json.dumps(value)

    with serve(ThreadingHTTPServer((HOST, 0), TextFixture)) as upstream:
        upstream.requests = []
        settings = {key: value for key, value in settings.items() if not key.startswith("TOKENCRAFT_PDF_OCR_")}
        env = dict(settings, **configure_chat(directory, upstream.server_port), TOKENCRAFT_PROCESS_ROLE="combined",
                   TOKENCRAFT_PDFTOTEXT_PATH=str(tools.pdftotext))
        with service("pdf-ocr-disabled", [gateway], directory, env, lambda: ready(port)):
            auth, sibling = credential("pdf-ocr"), credential("pdf-ocr-sibling")
            original = upload(scanned)
            error(CHAT, request(original), 503, "ocr-disabled-request", "pdf_text_disabled")
            error("/v1/quotes/scoped", estimate(original), 503, "ocr-disabled-quote", "pdf_text_disabled")
            error(CHAT, request(original, "pdf_text"), 400, "ocr-not-digital-text", "pdf_text_empty")

        env.update(TOKENCRAFT_PDF_OCR_PDFINFO_PATH=str(tools.pdfinfo),
                   TOKENCRAFT_PDF_OCR_PDFTOCAIRO_PATH=str(tools.pdftocairo),
                   TOKENCRAFT_PDF_OCR_TESSERACT_PATH=str(tools.tesseract))
        if tools.tessdata:
            env["TOKENCRAFT_PDF_OCR_TESSDATA_DIR"] = str(tools.tessdata)
        with service("pdf-ocr-unavailable", [gateway], directory,
                     dict(env, TOKENCRAFT_PDF_OCR_TESSERACT_PATH=str(directory / "missing")), lambda: ready(port)):
            error(CHAT, request(original), 503, "ocr-executable-unavailable", "pdf_text_unavailable")

        with service("pdf-ocr-enabled", [gateway], directory, env, lambda: ready(port)):
            error(CHAT, request(original), 404, "ocr-wrong-client", "not_found", sibling)
            error(CHAT, request(upload(b"Wrong media type.", "text/plain")), 400, "ocr-incorrect-mime", "pdf_text_invalid")
            error(CHAT, request(upload(b"%PDF-1.4\ninvalid content")), 400, "ocr-invalid-pdf", "pdf_text_invalid")
            error(CHAT, request(upload(scanned_pdf(raster, pages=5))), 400, "ocr-too-many-pages", "pdf_text_limit")
            error(CHAT, request(upload(pdf([[]]))), 400, "ocr-blank-page", "pdf_text_empty")
            error("/v1/quotes/scoped", estimate(original, 128), 400, "ocr-budget-too-small", "bad_request")
            assert not upstream.requests

            body = request(original)
            result, headers = send(CHAT, body, 200, "ocr-completion-once")
            request_id = headers["TokenCraft-Request-Id"]
            status, _ = call(port, headers["Location"], 200, headers=auth)
            assert status["quote"]["input"]["workload"]["max_input_tokens"] < 512
            assert MARKER not in json.dumps(status)
            response = {"model": MODEL, "max_output_tokens": 32, "input": [{"role": "user", "content": [
                {"type": "input_text", "text": PROMPT}, {"type": "asset", "asset": reference(original)},
            ]}]}
            send(RESPONSES, response, 200, "ocr-responses-once")
            quote, _ = send(f"/v1/quotes/scoped?pinned_offer_id={MODEL}", estimate(original), 200, "ocr-scoped-quote")
            native, _ = send("/v1/requests", {"input": quote["input"], "quote_id": quote["id"], "pinned_offer_id": MODEL,
                                             "messages": body["messages"]}, 202, "ocr-native-once")
            wait_for_status(port, native, auth, "succeeded", 12)
            assert len(upstream.requests) == 3
            for wire in upstream.requests:
                message, = wire["messages"]
                assert message["role"] == "user"
                assert message["content"] == [{"type": "text", "text": PROMPT}, {"type": "text", "text": MARKER}], message
                assert "base64" not in json.dumps(wire)

            revision, _ = call(port, policy_path, 200, headers=session)
            call(port, policy_path, 200, method="PUT", headers=session, body={"expected_revision": revision["revision"],
                 "policy": {"chat_content_rules": [{"id": "ocr-policy-fixture", "pattern": "LANTERN 7243"}]}})
            error(CHAT, request(original), 403, "ocr-outbound-block", "outbound_chat_text_blocked")
            call(port, f"/v1/assets/{original}", 204, method="DELETE", headers=auth)
            replay, headers = send(CHAT, body, 200, "ocr-completion-once")
            assert replay == result and headers["TokenCraft-Request-Id"] == request_id
            send(CHAT, request(original, "pdf_text"), 409, "ocr-completion-once")
            error(CHAT, body, 404, "ocr-retired-asset", "not_found")
            assert len(upstream.requests) == 3
    print("PASS real scanned PDF OCR through Chat, Responses and native quotes, with scoped text-only dispatch and replay")
    print("PASS OCR disabled/unavailable, invalid/empty/oversize input, outbound policy, and retired asset behavior")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    for name in ("pdfinfo", "pdftocairo", "pdftotext", "tesseract"):
        parser.add_argument(f"--{name}", type=lambda path: Path(path).resolve(), required=True)
    parser.add_argument("--tessdata", type=lambda path: Path(path).resolve())
    options = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-pdf-ocr-") as folder:
        rehearse(options.gateway.resolve(), options.admin.resolve(), Path(folder),
                 verification=lambda *context: verify(*context, options))
