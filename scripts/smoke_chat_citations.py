"""Exercise provider citations through buffered chat, native reads, and archived output."""

import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import eventually, serve
from smoke_multimodal_chat import Fixture, USAGE
from smoke_provider_throttle import database_fixture
from smoke_stream_failover import CHAT, MODEL, RESPONSES, configure_chat
from smoke_workflow_contract import HOST, call, ready, rehearse, service


TEXT = "🔭 From the orbital archive."
SOURCE = "https://sources.example.test/archive?source=synthetic"
START = TEXT.index("orbital")
CITATION = {"url": SOURCE, "title": "Orbital archive", "start_index": START, "end_index": len(TEXT) - 1}
FENCED = '```json\n{"result":1,}\n```'
IGNORED_EXCERPT = "Private provider evidence omitted from output."


def annotation(**changes):
    return {"type": "url_citation", "url_citation": {**CITATION, **changes}}


class CitationProvider(Fixture):
    def do_POST(self):
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        assert self.path == CHAT and request["model"] == MODEL
        self.server.calls += 1
        mode = request["messages"][-1]["content"]
        if request["stream"]:
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.frame({"content": TEXT, "annotations": [annotation()]})
            self.frame({}, "stop")
            self.frame(None, usage=USAGE)
            self.wfile.write(b"data: [DONE]\n\n")
            return

        text = FENCED if mode == "repair" else TEXT
        meta = [
            annotation(content=IGNORED_EXCERPT), annotation(), annotation(url="javascript:alert(1)"),
            annotation(url="https://user:password@sources.example.test/private"),
            annotation(url="https:///sources.example.test/path"), annotation(title="spoof\u202e"),
            annotation(start_index=-1), annotation(end_index=len(TEXT.encode())), annotation(end_index=START),
            "unrecognized entry", {"type": "file_citation", "file_id": "provider-only-file"},
        ]
        if mode == "shape":
            meta = {"unexpected": "field"}
        elif mode == "repair":
            meta = [annotation(start_index=0, end_index=len(text))]
        elif mode == "many":
            meta = [annotation(url=f"{SOURCE}&rank={i}") for i in range(48)]
        body = json.dumps({
            "id": "fixture-cited-reply", "model": "unconfirmed-fixture-model" if mode == "mismatch" else MODEL,
            "choices": [{"finish_reason": "length" if mode == "length" else "stop", "message": {
                "content": text, "role": "user" if mode == "wrong-role" else "assistant", "annotations": meta,
            }}], "usage": USAGE,
        })
        if mode == "duplicate":
            body = body.replace('"annotations": [', '"annotations": [], "annotations": [', 1)
        encoded = body.encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)


def verify(gateway, directory, settings, session, account, project):
    port = int(settings["API_GATEWAY_PORT"])
    _, _, query = database_fixture(directory, settings)
    archive = directory / "citation-archive"
    archive.mkdir(mode=0o700)
    with serve(ThreadingHTTPServer((HOST, 0), CitationProvider)) as provider:
        provider.calls = 0
        config = configure_chat(directory, provider.server_port)
        catalog_path = Path(config["TOKENCRAFT_CORE_CATALOG"])
        catalog = json.loads(catalog_path.read_text())
        catalog["offers"][0]["capabilities"] = [{
            "kind": "chat", "features": ["text_output", "structured_output"], "output": {"formats": ["json"]},
        }]
        catalog_path.write_text(json.dumps(catalog))
        env = dict(settings, **config, TOKENCRAFT_PROCESS_ROLE="combined", TOKENCRAFT_CHAT_ARCHIVE_DIR=str(archive))
        with service("provider-citations", [gateway], directory, env, lambda: ready(port)):
            def credential(client):
                result, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}", 201,
                                 method="POST", headers=session, body={
                                     "name": client, "client_ref": client, "scopes": ["requests:submit", "requests:read"],
                                 })
                return {"Authorization": "Bearer " + result["token"]}

            auth = credential("citation-authorized")
            sibling = credential("citation-sibling")

            def send(mode, *, path=CHAT, stream=False, idem=None, **controls):
                body = {"model": MODEL, "stream": stream, **controls}
                if path == CHAT:
                    body.update(messages=[{"role": "user", "content": mode}], max_completion_tokens=64)
                else:
                    body.update(input=mode, max_output_tokens=64)
                return call(port, path, 200, method="POST", body=body, timeout=12,
                            headers={**auth, "Idempotency-Key": idem or f"citation-{mode}"})

            first, headers = send("cited")
            answer = first["choices"][0]["message"]
            assert answer["content"] == TEXT and first["usage"]["total_tokens"] == sum(USAGE.values())
            assert answer["annotations"] == [annotation()], answer
            assert TEXT[CITATION["start_index"]:CITATION["end_index"]] == "orbital archive"
            receipt = headers["Location"]
            assert receipt == f"/v1/requests/{first['id']}"
            native, _ = call(port, receipt + "/result", 200, headers=auth)
            assert native["result"]["citations"] == [CITATION]
            assert native["result"]["text"] == TEXT
            call(port, receipt + "/result", 404, headers=sibling)
            for trace_path in (receipt, receipt + "/trace", receipt + "/trace/otlp", f"/v1/generations/{first['id']}"):
                trace, _ = call(port, trace_path, 200, headers=auth)
                trace = json.dumps(trace)
                assert SOURCE not in trace and CITATION["title"] not in trace

            replay, replay_headers = send("cited")
            assert replay == first and replay_headers["Location"] == receipt and provider.calls == 1
            response, _ = send("responses", path=RESPONSES)
            part, = response["output"][0]["content"]
            assert part["text"] == TEXT and part["annotations"] == [{"type": "url_citation", **CITATION}]
            assert IGNORED_EXCERPT not in json.dumps(response)

            for mode in ("shape", "mismatch", "wrong-role", "duplicate", "length"):
                output, _ = send(mode)
                message = output["choices"][0]["message"]
                assert message["content"] == TEXT and "annotations" not in message, output
            many, _ = send("many")
            assert len(many["choices"][0]["message"]["annotations"]) == 16
            healed, healed_headers = send("repair", response_format={"type": "json_object"}, response_healing=True)
            assert healed_headers["TokenCraft-Response-Healing"] == "repaired"
            healed_message = healed["choices"][0]["message"]
            assert healed_message["content"] == '{"result":1}' and "annotations" not in healed_message
            streamed, stream_headers = send("sse", stream=True)
            assert b"data: [DONE]" in streamed and b"annotations" not in streamed and SOURCE.encode() not in streamed
            stream_native, _ = call(port, stream_headers["Location"] + "/result", 200, headers=auth)
            assert stream_native["result"]["text"] == TEXT and "citations" not in stream_native["result"]

            view, _ = call(port, receipt + "/content", 200, headers=auth)
            assert view["phase"] == "available" and view["result"]["citations"] == [CITATION]
            query("UPDATE gateway_content_history SET archive_at = clock_timestamp() - interval '1 second' "
                  "WHERE request_id = :'id'", id=first["id"])
            eventually(lambda: call(port, receipt + "/content", 200, headers=auth)[0]["phase"] == "archived",
                       "archived cited answer", timeout=15)
            archived, _ = call(port, receipt + "/content/retrieve", 200, method="POST", headers=auth)
            assert archived["result"] == native["result"]
            call(port, receipt + "/content/retrieve", 404, method="POST", headers=sibling)
    print("PASS buffered citations, payload bounds, provenance, private retention and exact replay")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-chat-citations-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
