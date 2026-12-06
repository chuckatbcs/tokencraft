"""Check private Chat and Responses labels against a disposable gateway and supplier."""

import argparse
from http.server import ThreadingHTTPServer
import json
from pathlib import Path
from tempfile import TemporaryDirectory

from smoke_cell_faults import eventually, serve
from smoke_multimodal_chat import post_stream
from smoke_stream_failover import CHAT, MODEL, RESPONSES, InferenceRequest, configure_chat
from smoke_workflow_contract import HOST, assert_private_response, call, command, postgres_bin, ready, rehearse, service


LABELS = {"episode": "fixture-observability-label", "test": "literal <text> 🧪"}


class MetadataProvider(InferenceRequest):
    def do_POST(self):
        raw = self.rfile.read(int(self.headers["Content-Length"]))
        content = json.loads(raw)
        self.server.requests.append(content)
        if b"fixture-observability-label" in raw or "metadata" in content:
            self.send_error(400, "Unexpected field")
            return
        if not content["stream"]:
            self.buffered()
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.frame("first")
        self.frame("second", "stop", {"prompt_tokens": 2, "completion_tokens": 2})
        self.wfile.write(b"data: [DONE]\n\n")


def verify(gateway, directory, settings, session, account, project, *, owner):
    provider = ThreadingHTTPServer((HOST, 0), MetadataProvider)
    provider.requests = []
    with serve(provider):
        env = dict(settings, **configure_chat(directory, provider.server_port), TOKENCRAFT_PROCESS_ROLE="combined")
        port = int(settings["API_GATEWAY_PORT"])
        with service("request-metadata", [gateway], directory, env, lambda: ready(port)):
            def issue(name, client, scopes=("requests:submit", "requests:read")):
                created, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}",
                                  201, method="POST", headers=session, body={
                                      "name": name, "client_ref": client, "scopes": list(scopes),
                                  })
                return {"Authorization": "Bearer " + created["token"]}

            auth = issue("Metadata fixture", "metadata:scope")
            other = issue("Metadata sibling", "metadata:other")
            submit_only = issue("Metadata submit only", "metadata:scope", ("requests:submit",))
            response = {"model": MODEL, "input": "Synthetic scope", "max_output_tokens": 32}
            chat = {"model": MODEL, "messages": [{"role": "user", "content": "Synthetic scope"}], "max_tokens": 32}

            def send(path, payload, key=None, expected=200, headers=None):
                headers = {**auth, **(headers or {}), **({"Idempotency-Key": key} if key else {})}
                return call(port, path, expected, method="POST", body=payload, headers=headers, timeout=12)

            initial, accepted = send(RESPONSES, dict(response, metadata=LABELS), "metadata-buffered")
            identifier = accepted["TokenCraft-Request-Id"]
            path = f"/v1/requests/{identifier}/metadata"
            assert initial["metadata"] == LABELS and initial["status"] == "completed"
            saved, headers = call(port, path, 200, headers=auth)
            assert saved["metadata"] == LABELS and saved["expires_at"]
            assert_private_response(headers)
            call(port, path, 404, headers=other)
            call(port, path, 403, headers=submit_only)
            call(port, path, 404, headers={**auth, "X-TokenCraft-Client-Ref": "metadata:other"})
            own_browser, _ = call(port, path + f"?account_id={account}&project_id={project}", 200, headers=session)
            assert own_browser == saved
            reversed_labels = dict(reversed(list(LABELS.items())))
            repeated, repeated_headers = send(RESPONSES, dict(response, metadata=reversed_labels), "metadata-buffered")
            assert repeated == initial and repeated_headers["TokenCraft-Request-Id"] == identifier
            send(RESPONSES, dict(response, metadata={"episode": "different"}), "metadata-buffered", 409)
            send(RESPONSES, response, "metadata-buffered", 409)

            for suffix in ("", "/trace", "/trace/otlp"):
                redacted, _ = call(port, f"/v1/requests/{identifier}{suffix}", 200, headers=auth)
                assert LABELS["episode"] not in json.dumps(redacted)
            for resource in ("/v1/requests", f"/v1/generations/{identifier}"):
                redacted, _ = call(port, resource, 200, headers=auth)
                assert LABELS["episode"] not in json.dumps(redacted)

            stream_id, events = post_stream(port, auth, "metadata-stream", dict(response, stream=True, metadata=LABELS), RESPONSES)
            visible = [event["response"]["metadata"] for event in events if "response" in event]
            assert events[0]["type"] == "response.created" and events[-1]["type"] == "response.completed"
            assert len(visible) >= 3 and all(labels == LABELS for labels in visible)
            assert post_stream(port, auth, "metadata-stream", dict(response, stream=True, metadata=reversed_labels), RESPONSES) == (stream_id, events)

            bg, response_headers = send(RESPONSES, dict(response, background=True, metadata=LABELS), "metadata-bg", 202)
            assert bg["metadata"] == LABELS and bg["response_url"] == response_headers["Location"]
            call(port, bg["response_url"], 404, headers=other)

            def background_finished():
                view, _ = call(port, bg["response_url"], 200, headers=auth)
                assert view["metadata"] == LABELS
                return view["status"] == "completed"

            eventually(background_finished, "metadata-bearing background Responses")
            replayed, _ = send(RESPONSES, dict(response, background=True, metadata=reversed_labels), "metadata-bg")
            assert replayed == bg

            cache = {"X-TokenCraft-Cache-TTL": "60"}
            _, left = send(CHAT, dict(chat, metadata=LABELS), headers=cache)
            _, right = send(CHAT, dict(chat, metadata={"episode": "second-label"}), headers=cache)
            assert left["TokenCraft-Cache-Status"] == right["TokenCraft-Cache-Status"] == "BYPASS"
            assert left["TokenCraft-Request-Id"] != right["TokenCraft-Request-Id"]
            _, admission = send(CHAT, dict(chat, metadata=LABELS), "metadata-chat-intent")
            _, replay = send(CHAT, dict(chat, metadata=reversed_labels), "metadata-chat-intent")
            assert admission["TokenCraft-Request-Id"] == replay["TokenCraft-Request-Id"]
            send(CHAT, dict(chat, metadata={"episode": "changed-label"}), "metadata-chat-intent", 409)

            sent = len(provider.requests)
            invalid_cases = [
                {"internal[identifier]": LABELS["episode"]},
                {"invalid\nkey": LABELS["episode"]},
                {"x" * 65: LABELS["episode"]},
                {"test": "é" * 513},
                {"test": 42},
                {f"label-{index}": "synthetic" for index in range(17)},
                {f"label-{index}": "\x01" * 512 for index in range(16)},
            ]
            for endpoint, source in [(CHAT, chat), (RESPONSES, response)]:
                for invalid in invalid_cases:
                    bad, _ = send(endpoint, dict(source, metadata=invalid), expected=400)
                    assert LABELS["episode"] not in json.dumps(bad)
                malformed = json.dumps(source)[:-1] + ',"metadata":{"dupe":"one","dupe":"two"}}'
                call(port, endpoint, 400, method="POST", body=malformed.encode(),
                     headers={**auth, "Content-Type": "application/json"})
            assert len(provider.requests) == sent

            def sql(statement, request):
                path = directory / "inspect-metadata.sql"
                path.write_text(statement)
                return command(postgres_bin() / "psql", "-XAtw", owner["DATABASE_URL"], "-v", "ON_ERROR_STOP=1",
                               "-v", f"id={request}", "-f", path, cwd=directory, env=owner)

            assert sql("""SELECT position(convert_to('fixture-observability-label', 'UTF8') in payload) = 0
                          FROM gateway_request_metadata WHERE request_id = :'id'""", bg["request_id"]) == "t"
            sql("""UPDATE gateway_request_metadata SET expires_at = clock_timestamp() - interval '1 second'
                   WHERE request_id = :'id'""", bg["request_id"])
            expired, _ = call(port, bg["response_url"], 200, headers=auth)
            assert expired["status"] == "completed" and "metadata" not in expired
            eventually(lambda: sql("SELECT count(*) FROM gateway_request_metadata WHERE request_id = :'id'",
                                   bg["request_id"]) == "0", "physical metadata expiry")
            call(port, f"/v1/projects/{project}/requests/{identifier}/content?account_id={account}",
                 200, method="DELETE", headers=session)
            assert sql("SELECT count(*) FROM gateway_request_metadata WHERE request_id = :'id'", identifier) == "0"
            assert call(port, path, 200, headers=auth)[0] == {"metadata": {}}
            assert all("metadata" not in request for request in provider.requests)
            print("PASS bounded metadata, canonical replay, scoped reads, Responses streaming/background, and private dispatch")
            print("PASS metadata-free traces, cache bypass, encrypted storage, physical expiry, and transactional redaction")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-request-metadata-") as volume:
        rehearse(args.gateway.resolve(), args.admin.resolve(), Path(volume), verification=verify, with_owner=True)
