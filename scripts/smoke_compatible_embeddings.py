"""Exercise compatible embeddings through a disposable gateway and connector."""

import argparse
import base64
import json
from http.server import ThreadingHTTPServer
from pathlib import Path
import struct
from tempfile import TemporaryDirectory

from smoke_cell_faults import serve
from smoke_plugin_inference import Fixture, config
from smoke_workflow_contract import HOST, call, command, loopback_port, ready, rehearse, service


class EmbeddingFixture(Fixture):
    def do_GET(self):
        if not self.authorize():
            return
        parts = self.path.split("/")
        request_id = parts[3] if len(parts) > 3 else ""
        operation = self.server.jobs.get(request_id)
        if not operation:
            return self.respond(404, {"error": "unknown job"})
        texts = operation["input"]
        if len(parts) == 4:
            status = "running" if texts == ["pending"] and self.server.blocked else "succeeded"
            return self.respond(200, {"version": 1, "handle": request_id, "status": status})
        assert parts[4:] == ["artifacts", "0"] and operation["type"] == "embeddings"
        dimensions = operation.get("dimensions") or 3
        vectors = [[(index + 1) * (dimension + 1) / 8 for dimension in range(dimensions)]
                   for index in range(len(texts))]
        data = {"type": "embeddings", "embeddings": vectors}
        if texts == ["wrong width"]:
            data["embeddings"] = [[1.0]]
        elif texts == ["float overflow"]:
            data["embeddings"] = [[1e40, 0.0]]
        elif texts == ["bad usage"]:
            data["usage"] = {"prompt_tokens": 5, "total_tokens": 4}
        elif texts != ["pending"]:
            tokens = 0 if texts == ["zero"] else 7
            data["usage"] = {"prompt_tokens": tokens, "total_tokens": tokens}
        return self.respond(200, data)


def verify(gateway, directory, settings, session, account, project):
    with serve(ThreadingHTTPServer((HOST, 0), EmbeddingFixture)) as supplier:
        supplier.jobs, supplier.blocked = {}, True
        port = loopback_port()
        env = dict(config(directory, supplier.server_port, settings), API_GATEWAY_PORT=str(port))
        preflight = command(gateway, "catalog", "check-bindings", "--catalog", env["TOKENCRAFT_CORE_CATALOG"],
                            cwd=directory, env=env)
        assert "embeddings" in {offer["offer_id"] for offer in json.loads(preflight)["offers"]}
        with service("compatible-embeddings", [gateway], directory, env, lambda: ready(port)):
            def credential(client, scopes):
                key, _ = call(port, f"/v1/projects/{project}/service-principals?account_id={account}",
                              201, headers=session, method="POST", body={
                                  "name": client, "client_ref": client, "scopes": scopes,
                              })
                return {"Authorization": f"Bearer {key['token']}"}

            auth = credential("embeddings-client", ["requests:submit", "requests:read", "usage:read"])
            submit_only = credential("embeddings-submit-only", ["requests:submit"])
            sibling = credential("embeddings-sibling", ["requests:submit", "requests:read"])

            def embed(key, data, expected=200, *, headers=None):
                return call(port, "/v1/embeddings", expected, method="POST", timeout=13,
                            headers={**auth, "Idempotency-Key": key, **(headers or {})},
                            body={"model": "embeddings", **data})

            models, _ = call(port, "/v1/embeddings/models", 200, headers=auth)
            assert models["object"] == "list" and [model["id"] for model in models["data"]] == ["embeddings"]
            request = {"input": ["alpha", "beta"], "dimensions": 2, "provider": {"only": ["self_hosted"]}}
            result, headers = embed("compatible-embeddings-float", request)
            first_id, location = headers["TokenCraft-Request-Id"], headers["Location"]
            assert location == f"/v1/requests/{first_id}" and headers["x-request-id"] == first_id
            assert "no-store" in headers["Cache-Control"]
            assert result == {"object": "list", "model": "embeddings", "data": [
                {"object": "embedding", "index": 0, "embedding": [0.125, 0.25]},
                {"object": "embedding", "index": 1, "embedding": [0.25, 0.5]},
            ], "usage": {"prompt_tokens": 7, "total_tokens": 7}}
            assert supplier.jobs[first_id]["input"] == request["input"]
            assert supplier.jobs[first_id]["dimensions"] == 2
            b64, headers = embed("compatible-embeddings-float", {**request, "encoding_format": "base64"})
            assert headers["TokenCraft-Request-Id"] == first_id and len(supplier.jobs) == 1
            assert len(b64["data"]) == len(result["data"])
            for original, encoded in zip(result["data"], b64["data"]):
                assert encoded["index"] == original["index"]
                assert base64.b64decode(encoded["embedding"], validate=True) == struct.pack("<ff", *original["embedding"])
            stored, _ = call(port, location, 200, headers=auth)
            assert stored["quote"]["input"]["provider"] == "self_hosted"
            assert stored["quote"]["input"]["workload"]["units"] == len("alphabeta")
            assert stored["upstream"]["input_tokens"] == 7
            assert stored["upstream"]["output_tokens"] is None
            native, _ = call(port, location + "/result", 200, headers=auth)
            assert native["result"]["inference"]["usage"] == result["usage"]
            generation, _ = call(port, f"/v1/generations/{first_id}", 200, headers=auth)
            assert generation["tokens"] == {"input": 7}
            call(port, location + "/result", (403, 404), headers=sibling)

            embed("compatible-embeddings-float", {**request, "dimensions": 3}, 409)
            embed("compatible-embeddings-scope", request, 403, headers=submit_only)
            embed("compatible-embeddings-cap", request, 400, headers={"X-TokenCraft-Max-Cost-Nanos": "0"})
            embed("compatible-embeddings-pin", {**request, "provider": {"only": ["openrouter"]}}, (400, 403))
            embed("compatible-embeddings-long", {"input": ["x"] * 65}, 400)
            embed("compatible-embeddings-tokens", {"input": [1, 2]}, 400)
            embed("compatible-embeddings-dimensions", {"input": "test", "dimensions": 4097}, 400)
            assert len(supplier.jobs) == 1

            zero, headers = embed("compatible-embeddings-zero", {"input": "zero"})
            assert zero["usage"] == {"prompt_tokens": 0, "total_tokens": 0}
            assert zero["data"][0]["embedding"] == [0.125, 0.25, 0.375]
            replay, repeated = embed("compatible-embeddings-zero", {"input": ["zero"]})
            assert repeated["TokenCraft-Request-Id"] == headers["TokenCraft-Request-Id"] and replay == zero
            invalid_usage, _ = embed("compatible-embeddings-unknown", {"input": "bad usage"})
            assert "usage" not in invalid_usage
            failed, headers = embed("compatible-embeddings-failure", {"input": "wrong width", "dimensions": 2}, 502)
            assert failed["error"]["code"] == "provider_failed" and headers["Location"]
            failed, _ = embed("compatible-embeddings-overflow", {"input": "float overflow", "dimensions": 2}, 502)
            assert failed["error"]["code"] == "provider_failed"

            pending, headers = embed("compatible-embeddings-pending", {"input": "pending"}, 504)
            pending_id = headers["TokenCraft-Request-Id"]
            assert pending["error"]["code"] == "inference_pending" and headers["Location"] == f"/v1/requests/{pending_id}"
            supplier.blocked = False
            done, headers = embed("compatible-embeddings-pending", {"input": "pending"})
            assert "usage" not in done and headers["TokenCraft-Request-Id"] == pending_id
            usage, _ = call(port, "/v1/usage", 200, headers=auth)
            assert usage["totals"]["provider_input_tokens"] == 7
            assert usage["totals"]["provider_output_tokens"] is None
            assert len(supplier.jobs) == usage["totals"]["requests"] == 6
    print("PASS scoped compatible embeddings, ordered float/base64, provider usage, and durable timeout replay")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("admin", type=Path)
    args = parser.parse_args()
    with TemporaryDirectory(prefix="tokencraft-compatible-embeddings-") as directory:
        rehearse(args.gateway.resolve(strict=True), args.admin.resolve(strict=True), Path(directory), verification=verify)
