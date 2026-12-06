from collections import deque
from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import date
from hashlib import sha256
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Thread
from time import sleep
import json
import unittest

from tokencraft import (
    ArtifactRef, ChatInput, ChatSynthesisInput, PdfOcrPart, PdfTextPart, ProviderChatBatchRow, QuoteInput, ResponsesInput, TokenCraftClient,
    TokenCraftError, WebSearchRequest,
)


KEY = "tc_project_" + "a" * 64
IDEMPOTENCY_KEY = "sdk-fixture-1"
SUFFIX = "01j00000000000000000000000"
REQUEST = "req_" + SUFFIX
RESPONSE = "resp_" + SUFFIX
PROJECT = "proj_" + SUFFIX
ASSET = "asset_" + SUFFIX
RECEIPT = {"TokenCraft-Request-Id": REQUEST, "Location": f"/v1/requests/{REQUEST}"}
ACCEPTED = {"id": REQUEST, "project_id": PROJECT, "status_url": RECEIPT["Location"]}
CHAT: ChatInput = {"model": "fixture-chat", "messages": [{"role": "user", "content": "Hello"}]}
RESPONSES: ResponsesInput = {"model": "fixture-chat", "input": "Hello"}
QUOTE_INPUT: QuoteInput = {
    "model": "fixture-image", "workload": {"kind": "image", "count": 1, "aspect_ratio": "1:1"},
}
NOW = "2026-12-06T12:00:00Z"
SIGNED = {
    "id": "quo_s1_" + "a" * 96, "expires_at": NOW, "currency": "USD",
    "selected_offer_id": "fixture:png", "catalog_revision": "demo-v1",
    "input": {**QUOTE_INPUT, "provider": None}, "pinned_offer_id": "fixture:png",
    "candidates": [
        {"offer_id": "fixture:png", "provider": "self_hosted", "reason": "eligible", "estimated_usd_nanos": 1000},
    ],
}
PNG = b"\x89PNG\r\n\x1a\nfixture"
CHECKSUM = sha256(PNG).hexdigest()
ARTIFACT: ArtifactRef = {"slot": 0, "byte_length": len(PNG), "sha256": CHECKSUM}
UPLOADED = {
    "id": ASSET, "byte_length": len(PNG), "sha256": CHECKSUM, "content_type": "image/png", "expires_at": NOW,
}
BACKGROUND = {
    "id": RESPONSE, "object": "response", "background": True, "request_id": REQUEST,
    "project_id": PROJECT, "response_url": f"/v1/responses/{RESPONSE}?client_ref=sdk:writer",
    "status_url": RECEIPT["Location"], "status": "queued",
}
BACKGROUND_HEADERS = {
    "TokenCraft-Request-Id": REQUEST, "Location": BACKGROUND["response_url"],
}
ROUTER_BUCKET = {
    "day": "2026-12-06", "model": "fixture-chat", "provider": "self_hosted", "requests": 2,
    "succeeded": 1, "failed": 0, "pending": 1, "unconfirmed": 0, "canceled": 0, "fell_back": 1,
    "provider_cost_requests": 1, "estimated_usd_nanos": "9846692030000102690",
    "provider_reported_usd_nanos": "0", "latest_request_id": REQUEST, "latest_request_at": NOW,
}
ROUTER_REPORT = {
    "project_id": PROJECT, "client_ref": "sdk:writer", "router": "auto-code",
    "from": "2026-12-01", "to": "2026-12-07", "buckets": [ROUTER_BUCKET],
}


@dataclass
class Reply:
    status: int = 200
    body: bytes = b""
    headers: dict[str, str] = field(default_factory=dict)
    close_observed: Event | None = None
    delay: float = 0


def reply(value, status=200, *, headers=None):
    return Reply(status, json.dumps(value).encode(), {"Content-Type": "application/json", **(headers or {})})


def failed(code, status, *, headers=None, param=None):
    return reply({"error": {"code": code, "message": f"Fixture {code}.", "param": param}}, status, headers=headers)


def sse(body, *, close_observed=None):
    return Reply(body=body, headers={"Content-Type": "text/event-stream", **RECEIPT}, close_observed=close_observed)


def chat_value(*, chunk=False):
    choice = {
        "index": 0, "finish_reason": None if chunk else "stop",
        "delta" if chunk else "message": {"content": "Hello", "role": "assistant"},
    }
    return {
        "id": REQUEST, "object": "chat.completion.chunk" if chunk else "chat.completion",
        "model": "fixture-chat", "choices": [choice],
    }


def native_view(status):
    return {
        "id": REQUEST, "project_id": PROJECT, "status": status, "quote": SIGNED,
        "provider": "self_hosted", "cost_state": "estimated", "can_cancel": status == "queued",
    }


def background_view(status, request_status, **values):
    return {
        **BACKGROUND, "status": status, "request_status": request_status,
        "created_at": 1796558400, "completed_at": None, "model": "fixture-chat",
        "service_tier": "default", "can_cancel": status == "queued", "output": [],
        "usage": None, "error": None, "incomplete_details": None, **values,
    }


class Loopback:
    @contextmanager
    def serve(self, *replies, timeout=1):
        pending = deque(replies)
        received = []

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, *_args):
                pass

            def perform(self):
                request_body = self.rfile.read(int(self.headers.get("Content-Length", "0")))
                received.append((self.command, self.path, self.headers, request_body))
                response = pending.popleft() if pending else failed("unexpected", 500)
                if response.delay:
                    sleep(response.delay)
                try:
                    self.send_response(response.status)
                    for key, value in response.headers.items():
                        self.send_header(key, value)
                    if response.close_observed is None:
                        if "Content-Length" not in response.headers:
                            self.send_header("Content-Length", str(len(response.body)))
                        self.send_header("Connection", "close")
                        self.close_connection = True
                    self.end_headers()
                    self.wfile.write(response.body)
                    self.wfile.flush()
                    if response.close_observed is not None:
                        self.connection.settimeout(1)
                        if self.rfile.read(1) == b"":
                            response.close_observed.set()
                        self.close_connection = True
                except OSError:
                    self.close_connection = True

            do_GET = do_POST = perform

        with ThreadingHTTPServer(("127.0.0.1", 0), Handler) as server:
            worker = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
            worker.start()
            base_url = f"http://localhost:{server.server_port}/gateway"
            try:
                yield TokenCraftClient(base_url, KEY, timeout=timeout), received
            finally:
                server.shutdown()
                worker.join()
            assert not pending, "fixture did not receive all expected requests"
            for _, path, headers, _ in received:
                assert path.startswith("/gateway/v1/"), path
                assert headers["Authorization"] == f"Bearer {KEY}"


class TokenCraftTests(unittest.TestCase):
    def setUp(self):
        self.loopback = Loopback()

    def test_buffered_chat_and_responses_preserve_receipt_and_usage(self):
        routing = {"stage": "terminal", "model_selection": "explicit", "service_tier": "default", "offer_switches": 0}
        responses = {
            "id": RESPONSE, "object": "response", "model": "fixture-chat", "status": "incomplete",
            "output": [], "incomplete_details": {"reason": "max_output_tokens"}, "tokencraft_metadata": routing,
        }
        chat = {**chat_value(), "usage": {"completion_tokens": 1, "prompt_tokens_details": {"cached_tokens": 0}}}
        response_input: ResponsesInput = {**RESPONSES, "tool_result_max_bytes": 64, "provider": {
            "only_offers": ["fixture-east", "fixture-west"],
            "ignore_offers": ["fixture-private"],
            "order_offers": ["fixture-west", "fixture-east"],
        }}
        with self.loopback.serve(
            reply(chat, headers={**RECEIPT, "TokenCraft-Trace-Id": "a" * 32}),
            reply(responses, headers={**RECEIPT, "TokenCraft-Tool-Results-Truncated": "0"}),
        ) as (client, calls):
            result = client.chat_completion(CHAT, idempotency_key=IDEMPOTENCY_KEY, max_cost_nanos=1000)
            self.assertEqual(result.value, chat)
            self.assertEqual(result.receipt.trace_id, "a" * 32)
            result = client.create_response(response_input, routing_metadata=True)
            self.assertEqual(result.value, responses)
            self.assertEqual(result.receipt.request_id, REQUEST)
            self.assertEqual(result.receipt.tool_results_truncated, 0)
        self.assertEqual(calls[0][:2], ("POST", "/gateway/v1/chat/completions"))
        self.assertEqual(calls[0][2]["Idempotency-Key"], IDEMPOTENCY_KEY)
        self.assertEqual(calls[0][2]["X-TokenCraft-Max-Cost-Nanos"], "1000")
        self.assertIsNone(calls[0][2].get("X-TokenCraft-Routing-Metadata"))
        self.assertEqual(json.loads(calls[0][3]), CHAT)
        self.assertEqual(calls[1][:2], ("POST", "/gateway/v1/responses"))
        self.assertIsNone(calls[1][2].get("Idempotency-Key"))
        self.assertEqual(calls[1][2]["X-TokenCraft-Routing-Metadata"], "enabled")
        self.assertEqual(json.loads(calls[1][3]), response_input)

    def test_chat_stream_parses_multiline_crlf_and_usage(self):
        chunk = chat_value(chunk=True)
        usage = {**chunk, "choices": [], "usage": {"total_tokens": 3}}
        frames = b": keepalive\r\n\r\ndata: {\r\ndata: " + json.dumps(chunk).encode()[1:]
        frames += b"\r\n\r\ndata:" + json.dumps(usage).encode() + b"\n\ndata: [DONE]\n\n"
        with self.loopback.serve(sse(frames)) as (client, calls):
            with client.stream_chat_completion(CHAT, idempotency_key=IDEMPOTENCY_KEY) as stream:
                self.assertEqual(stream.receipt.request_id, REQUEST)
                self.assertEqual(list(stream), [chunk, usage])
        self.assertTrue(json.loads(calls[0][3])["stream"])
        self.assertEqual(calls[0][2]["Accept"], "text/event-stream")
        self.assertNotIn("stream", CHAT)

    def test_responses_stream_events_and_incomplete_terminal(self):
        envelope = {"id": RESPONSE, "status": "in_progress"}
        events = [
            {"type": "response.created", "response": envelope, "sequence_number": 0},
            {"type": "response.output_text.delta", "delta": "Hello", "sequence_number": 1},
            {"type": "response.incomplete", "response": {**envelope, "status": "incomplete"}, "sequence_number": 2},
        ]
        frames = "".join(f"event: {value['type']}\ndata: {json.dumps(value)}\n\n" for value in events).encode()
        with self.loopback.serve(sse(frames)) as (client, _):
            with client.stream_response(RESPONSES) as stream:
                self.assertEqual(stream.receipt.request_id, REQUEST)
                self.assertEqual(list(stream), events)

    def test_stream_errors_and_missing_terminal_keep_receipt(self):
        chunk = b"data: " + json.dumps(chat_value(chunk=True)).encode() + b"\n\n"
        chat_error = b'data: {"error":{"message":"Unknown provider outcome.","code":"provider_outcome_unconfirmed"}}\n\n'
        responses_error = (
            b'event: error\ndata: {"type":"error","code":"provider_failed","message":"Provider failed.",'
            b'"param":"input","sequence_number":0}\n\n'
        )
        with self.loopback.serve(sse(chunk + chat_error), sse(responses_error), sse(chunk)) as (client, calls):
            with self.assertRaises(TokenCraftError) as raised:
                with client.stream_chat_completion(CHAT) as stream:
                    self.assertEqual(next(iter(stream))["choices"][0]["delta"]["content"], "Hello")
                    list(stream)
            self.assertEqual(raised.exception.code, "provider_outcome_unconfirmed")
            self.assertEqual(raised.exception.request_id, REQUEST)
            with self.assertRaises(TokenCraftError) as raised:
                with client.stream_response(RESPONSES) as stream:
                    list(stream)
            self.assertEqual(raised.exception.parameter, "input")
            self.assertEqual(raised.exception.code, "provider_failed")
            self.assertEqual(raised.exception.receipt.location, RECEIPT["Location"])
            with self.assertRaises(TokenCraftError) as raised:
                with client.stream_chat_completion(CHAT) as stream:
                    list(stream)
            self.assertEqual(raised.exception.code, "stream_interrupted")
        self.assertEqual(len(calls), 3)

    def test_invalid_sequence_and_receipt_mismatch(self):
        wrong = {**chat_value(), "id": "req_" + "9" * 26}
        skipped_sequence = b'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","sequence_number":1}\n\n'
        with self.loopback.serve(reply(wrong, headers=RECEIPT), sse(skipped_sequence)) as (client, _):
            with self.assertRaises(TokenCraftError) as raised:
                client.chat_completion(CHAT)
            self.assertEqual(raised.exception.code, "invalid_response")
            self.assertEqual(raised.exception.request_id, REQUEST)
            with self.assertRaises(TokenCraftError) as raised:
                with client.stream_response(RESPONSES) as stream:
                    list(stream)
            self.assertEqual(raised.exception.code, "invalid_response")

    def test_stream_closes_when_caller_stops_early(self):
        observed = Event()
        chunk = b"data: " + json.dumps(chat_value(chunk=True)).encode() + b"\n\n"
        with self.loopback.serve(sse(chunk, close_observed=observed)) as (client, _):
            with client.stream_chat_completion(CHAT) as stream:
                self.assertEqual(next(iter(stream))["id"], REQUEST)
            self.assertEqual(list(stream), [])
            self.assertTrue(observed.wait(0.5), "server did not see the closed connection")

    def test_native_signed_quote_submit_recover_wait_and_result(self):
        result = {"result": {"images": [{"artifact": ARTIFACT}]}, "expires_at": NOW}
        with self.loopback.serve(
            reply(SIGNED),
            reply(ACCEPTED, 202, headers=RECEIPT),
            reply(ACCEPTED, headers=RECEIPT),
            reply(ACCEPTED, headers=RECEIPT),
            reply(native_view("queued"), headers={"ETag": '"queued"', "Retry-After": "0"}),
            Reply(304, headers={"ETag": '"queued"', "Retry-After": "0"}),
            failed("busy", 503, headers={"Retry-After": "0"}),
            reply(native_view("succeeded"), headers={"ETag": '"done"'}),
            reply(result),
        ) as (client, calls):
            estimate = client.quote(QUOTE_INPUT, pinned_offer_id="fixture:png")
            self.assertEqual(estimate["candidates"][0]["estimated_usd_nanos"], 1000)
            intent = {"image_prompt": "A paper lantern."}
            receipt = client.submit(estimate, intent, idempotency_key=IDEMPOTENCY_KEY)
            replay = client.submit(estimate, intent, idempotency_key=IDEMPOTENCY_KEY)
            recovered = client.recover_receipt(idempotency_key=IDEMPOTENCY_KEY)
            self.assertFalse(receipt.replayed)
            self.assertTrue(replay.replayed)
            self.assertEqual(replay, recovered)
            self.assertEqual(receipt.project_id, PROJECT)
            self.assertEqual(client.wait(receipt.request_id, timeout=1, poll_interval=0.001)["status"], "succeeded")
            self.assertEqual(client.result(receipt.request_id), result)
        self.assertEqual(calls[0][1], "/gateway/v1/quotes/scoped?pinned_offer_id=fixture%3Apng")
        self.assertEqual(json.loads(calls[1][3]), {
            **intent, "input": SIGNED["input"], "quote_id": SIGNED["id"], "pinned_offer_id": SIGNED["pinned_offer_id"],
        })
        self.assertEqual(calls[1][3], calls[2][3])
        self.assertEqual(calls[3][:2], ("GET", "/gateway/v1/requests/receipt"))
        self.assertTrue(all(call[2]["Idempotency-Key"] == IDEMPOTENCY_KEY for call in calls[1:4]))
        self.assertEqual([call[2].get("If-None-Match") for call in calls[4:8]], [None, '"queued"', '"queued"', '"queued"'])

    def test_chat_synthesis_quotes_and_replays_exact_scoped_intent(self):
        batch = "batch_" + SUFFIX
        path = f"/gateway/v1/chat/batches/{batch}/synthesis"
        intent: ChatSynthesisInput = {
            "model": "third-fixture", "question": "What do they agree on?", "ordinals": [1, 0], "max_total_usd_nanos": 1000,
        }
        quote = {**SIGNED, "input": {**SIGNED["input"], "max_total_usd_nanos": 1000}, "synthesis": {
            "batch_id": batch, "sources": [
                {"ordinal": 0, "model": "first-fixture", "request_id": REQUEST},
                {"ordinal": 1, "model": "second-fixture", "request_id": REQUEST[:-1] + "1"},
            ],
        }}
        with self.loopback.serve(reply(quote), reply(ACCEPTED, 202, headers=RECEIPT),
                                 reply(ACCEPTED, headers=RECEIPT)) as (client, calls):
            estimate = client.quote_chat_synthesis(batch, intent, client_ref="fixture")
            for replayed in (False, True):
                receipt = client.submit_chat_synthesis(batch, intent, estimate, client_ref="fixture", idempotency_key=IDEMPOTENCY_KEY)
                self.assertEqual(receipt.request_id, REQUEST)
                self.assertEqual(receipt.replayed, replayed)
        self.assertEqual([call[1] for call in calls], [path + "/quote", path, path])
        self.assertEqual(json.loads(calls[0][3]), intent)
        self.assertEqual(json.loads(calls[1][3]), {"input": intent, "quote_id": SIGNED["id"]})
        self.assertEqual(calls[1][3], calls[2][3])
        self.assertTrue(all(call[2]["X-TokenCraft-Client-Ref"] == "fixture" for call in calls))

    def test_provider_batch_preserves_order_cap_and_native_receipt_on_replay(self):
        rows: list[ProviderChatBatchRow] = [
            {"custom_id": "second-alphabetically", "prompt": "First fixture prompt", "max_output_tokens": 32},
            {"custom_id": "first-alphabetically", "prompt": "Second fixture prompt", "max_output_tokens": 64},
        ]
        with self.loopback.serve(reply(ACCEPTED, 202, headers=RECEIPT), reply(ACCEPTED, headers=RECEIPT)) as (client, calls):
            with self.assertRaises(ValueError):
                client.submit_provider_chat_batch("batch-model", rows, idempotency_key=IDEMPOTENCY_KEY, max_cost_nanos=-1)
            intent = {"idempotency_key": IDEMPOTENCY_KEY, "max_cost_nanos": 1000, "quote_id": SIGNED["id"]}
            admitted = client.submit_provider_chat_batch("batch-model", rows, **intent)
            replayed = client.submit_provider_chat_batch("batch-model", rows, **intent)
            self.assertFalse(admitted.replayed)
            self.assertTrue(replayed.replayed)
            self.assertEqual(admitted.request_id, replayed.request_id)
        self.assertEqual([call[:2] for call in calls], [("POST", "/gateway/v1/inference")] * 2)
        self.assertEqual(calls[0][3], calls[1][3])
        self.assertEqual(calls[0][2]["Idempotency-Key"], IDEMPOTENCY_KEY)
        self.assertEqual(json.loads(calls[0][3]), {
            "model": "batch-model", "max_total_usd_nanos": 1000, "quote_id": SIGNED["id"],
            "input": {"type": "chat_batch", "rows": rows},
        })

    def test_web_search_preserves_exact_offer_and_requires_retained_search_result(self):
        body: WebSearchRequest = {
            "model": "public-search", "offer_id": "reviewed-site-search", "query": "Find a synthetic citation",
            "include_domains": ["www.example.org"], "max_total_usd_nanos": 1000,
        }
        hits = [{"url": "https://www.example.org/evidence", "highlights": ["example evidence"]}]
        result = {"result": {"inference": {"type": "web_search", "results": hits}}, "expires_at": NOW}
        wrong_result = {"result": {"inference": {"type": "embeddings", "embeddings": [[0.5]]}}, "expires_at": NOW}
        with self.loopback.serve(
            reply(ACCEPTED, 202, headers=RECEIPT), reply(ACCEPTED, headers=RECEIPT), reply(result), reply(wrong_result),
        ) as (client, calls):
            admitted = client.submit_web_search(body, idempotency_key=IDEMPOTENCY_KEY)
            replayed = client.submit_web_search(body, idempotency_key=IDEMPOTENCY_KEY)
            self.assertFalse(admitted.replayed)
            self.assertTrue(replayed.replayed)
            self.assertEqual(admitted.request_id, replayed.request_id)
            self.assertEqual(client.web_search_result(REQUEST, client_ref="sdk:writer"), result)
            with self.assertRaises(TokenCraftError) as raised:
                client.web_search_result(REQUEST)
            self.assertEqual(raised.exception.code, "invalid_response")
        self.assertEqual([call[:2] for call in calls[:2]], [("POST", "/gateway/v1/search")] * 2)
        self.assertEqual(json.loads(calls[0][3]), body)
        self.assertEqual(calls[0][3], calls[1][3])
        self.assertEqual(calls[0][2]["Idempotency-Key"], IDEMPOTENCY_KEY)
        self.assertEqual(calls[2][:2], ("GET", f"/gateway/v1/requests/{REQUEST}/result"))
        self.assertEqual(calls[2][2]["X-TokenCraft-Client-Ref"], "sdk:writer")
        self.assertEqual(calls[2][2]["Cache-Control"], "no-store")

    def test_pending_gateway_error_and_receipt_lookup_timestamp(self):
        with self.loopback.serve(
            failed("request_pending", 504, headers={**RECEIPT, "Retry-After": "2"}),
            failed("not_found", 404, headers={"TokenCraft-Receipt-Checked-At": NOW}),
            reply(native_view("awaiting_reconciliation")),
        ) as (client, calls):
            with self.assertRaises(TokenCraftError) as raised:
                client.chat_completion(CHAT, idempotency_key=IDEMPOTENCY_KEY)
            self.assertEqual(raised.exception.code, "request_pending")
            self.assertEqual(raised.exception.receipt.request_id, REQUEST)
            self.assertEqual(raised.exception.status, 504)
            self.assertEqual(raised.exception.retry_after, 2)
            with self.assertRaises(TokenCraftError) as raised:
                client.recover_receipt(idempotency_key=IDEMPOTENCY_KEY)
            self.assertEqual(raised.exception.receipt_checked_at, NOW)
            self.assertEqual(client.wait(REQUEST)["status"], "awaiting_reconciliation")
        self.assertEqual([call[0] for call in calls], ["POST", "GET", "GET"])

    def test_status_cancel_and_wait_deadline(self):
        with self.loopback.serve(
            reply(native_view("queued")),
            reply(native_view("canceled")),
            reply(native_view("queued"), headers={"Retry-After": "30"}),
        ) as (client, calls):
            self.assertEqual(client.status(REQUEST)["status"], "queued")
            self.assertEqual(client.cancel(REQUEST)["status"], "canceled")
            with self.assertRaises(TokenCraftError) as raised:
                client.wait(REQUEST, timeout=0.05)
            self.assertEqual(raised.exception.code, "wait_timeout")
            self.assertEqual(raised.exception.request_id, REQUEST)
        self.assertEqual(calls[1][:2], ("POST", f"/gateway/v1/requests/{REQUEST}/cancel"))
        self.assertEqual(calls[1][3], b"{}")
        self.assertEqual(len(calls), 3)

    def test_scoped_catalog_and_offer_filters(self):
        models = {"models": [{"id": "fixture:image", "resolved_model": "image-v1"}], "revision": "demo-v1"}
        offers = {
            "model": "fixture:image", "offers": [{"id": "offer-1", "provider": "self_hosted"}],
            "catalog_revision": "demo-v1",
        }
        with self.loopback.serve(reply(models), reply(offers)) as (client, calls):
            self.assertEqual(client.models(query="fixture image", operation="text_to_image", limit=10, offset=0), models)
            self.assertEqual(client.model_offers("fixture:image"), offers)
        self.assertEqual(calls[0][1], "/gateway/v1/catalog/models/scoped?q=fixture+image&operation=text_to_image&limit=10&offset=0")
        self.assertEqual(calls[1][1], "/gateway/v1/catalog/models/fixture%3Aimage/offers")

    def test_model_retirement_impact_pins_concrete_model_and_client(self):
        model = "old:fixture"
        report = {"retirement": {"model": model, "aliases": ["stable"]},
                  "client_ref": "client.fixture", "range": "7d", "requests": 0}
        with self.loopback.serve(reply(report), reply({**report, "client_ref": "other"})) as (client, calls):
            with self.assertRaises(ValueError):
                client.model_retirement_impact("old/fixture")
            self.assertEqual(client.model_retirement_impact(model, period="7d", client_ref="client.fixture"), report)
            with self.assertRaises(TokenCraftError):
                client.model_retirement_impact(model, period="7d", client_ref="client.fixture")
        self.assertEqual(calls[0][1], "/gateway/v1/catalog/retirements/scoped/old%3Afixture/impact?range=7d")
        self.assertEqual(calls[0][2]["X-TokenCraft-Client-Ref"], "client.fixture")

    def test_model_discovery_keeps_declared_privacy_on_selected_price(self):
        privacy = {"processing_regions": ["us-east"], "retention_seconds": 0, "training_use": "not_allowed"}
        rates = {
            "offer_id": "fixture-price", "provider": "self_hosted", "service_tier": "default",
            "usd_nanos_per_1000_input_tokens": 5, "usd_nanos_per_1000_output_tokens": 10,
            "data_handling": privacy,
        }
        metadata = {"author": "studio-labs", "family": "studio-chat"}
        models = {"models": [{"id": "fixture-chat", "chat_price": rates, "model_metadata": metadata}],
                  "revision": "demo-v1", "price_sort_at": NOW}
        with self.loopback.serve(reply(models), reply({**models, "models": []})) as (client, calls):
            report = client.models(region="us-east", zdr=True, sort="pricing-low-to-high",
                                   model_authors=["studio-labs", "other-lab"], arch="studio-chat")
            self.assertEqual(report["models"][0]["chat_price"]["data_handling"], privacy)
            self.assertEqual(report["models"][0]["model_metadata"], metadata)
            self.assertEqual(client.models(region="us-east", zdr=False, retention_tier="abuse_prevention_only")["models"], [])
        self.assertEqual(calls[0][1], "/gateway/v1/catalog/models/scoped?region=us-east&zdr=true&sort=pricing-low-to-high"
                         "&model_authors=studio-labs%2Cother-lab&arch=studio-chat")
        self.assertEqual(calls[1][1], "/gateway/v1/catalog/models/scoped?region=us-east&zdr=false&retention_tier=abuse_prevention_only")

    def test_private_upload_metadata_and_archived_verified_download(self):
        kept = {**UPLOADED, "retained_at": NOW, "expires_at": "2027-01-05T12:00:00Z"}
        with self.loopback.serve(
            reply(UPLOADED, 201), reply(UPLOADED),
            reply(kept), reply(UPLOADED),
            Reply(body=PNG, headers={"Content-Type": "image/png", "X-TokenCraft-Content-Sha256": CHECKSUM}),
        ) as (client, calls):
            self.assertEqual(client.upload_asset(PNG, content_type="image/png"), UPLOADED)
            self.assertEqual(client.asset_metadata(ASSET), UPLOADED)
            self.assertEqual(client.retain_asset(ASSET, client_ref="fixture-client"), kept)
            with self.assertRaises(TokenCraftError):
                client.retain_asset(ASSET, client_ref="fixture-client")
            artifact = client.download_artifact(REQUEST, ARTIFACT, location="archived")
            self.assertEqual((artifact.content_type, artifact.data), ("image/png", PNG))
        self.assertEqual(calls[0][:2], ("POST", "/gateway/v1/assets"))
        self.assertEqual(calls[0][2]["Content-Length"], str(len(PNG)))
        self.assertEqual(calls[0][2]["X-TokenCraft-Content-Sha256"], CHECKSUM)
        self.assertEqual(calls[0][3], PNG)
        self.assertEqual(calls[1][1], f"/gateway/v1/assets/{ASSET}")
        self.assertEqual(calls[2][:2], ("POST", f"/gateway/v1/assets/{ASSET}/retain"))
        self.assertEqual(calls[2][2]["X-TokenCraft-Client-Ref"], "fixture-client")
        self.assertEqual(calls[4][1], f"/gateway/v1/requests/{REQUEST}/content/artifacts/0")

    def test_private_pdf_reference_sends_only_asset_id_in_chat(self):
        pdf = b"%PDF-1.4\nsynthetic local fixture"
        uploaded = {
            **UPLOADED, "byte_length": len(pdf), "sha256": sha256(pdf).hexdigest(), "content_type": "application/pdf",
        }
        with self.loopback.serve(reply(uploaded, 201), reply(chat_value(), headers=RECEIPT),
                                 reply(chat_value(), headers=RECEIPT)) as (client, calls):
            source = client.upload_asset(pdf, content_type="application/pdf")
            part: PdfTextPart = {"type": "asset", "asset": {
                "kind": "document", "source": {"type": "pdf_text", "id": source["id"]},
            }}
            body = {"model": "fixture-chat", "messages": [{"role": "user", "content": [part]}]}
            completion = client.chat_completion(body)
            self.assertEqual(completion.receipt.request_id, REQUEST)
            ocr: PdfOcrPart = {"type": "asset", "asset": {
                "kind": "document", "source": {"type": "pdf_ocr", "id": source["id"]},
            }}
            scan = {"model": "fixture-chat", "messages": [{"role": "user", "content": [ocr]}]}
            self.assertEqual(client.chat_completion(scan).receipt.request_id, REQUEST)
        self.assertEqual(calls[0][3], pdf)
        self.assertEqual(json.loads(calls[1][3]), body)
        self.assertEqual(json.loads(calls[2][3]), scan)

    def test_background_admission_replays_the_same_native_receipt(self):
        previous = "resp_01m881w0c8np13xfvetqsbk8m1"
        input_body = {**RESPONSES, "store": True, "previous_response_id": previous}
        stored = {**BACKGROUND, "store": True, "previous_response_id": previous}
        with self.loopback.serve(
            reply(stored, 202, headers=BACKGROUND_HEADERS),
            reply(stored, headers=BACKGROUND_HEADERS),
            reply(ACCEPTED, headers=RECEIPT),
        ) as (client, calls):
            first = client.submit_background_response(
                input_body, idempotency_key=IDEMPOTENCY_KEY, max_cost_nanos=1000
            )
            replay = client.submit_background_response(
                input_body, idempotency_key=IDEMPOTENCY_KEY, max_cost_nanos=1000
            )
            self.assertEqual(first.value, stored)
            self.assertEqual(replay.value, first.value)
            self.assertFalse(first.receipt.replayed)
            self.assertEqual(replay.receipt, client.recover_receipt(idempotency_key=IDEMPOTENCY_KEY))
        self.assertEqual(calls[0][:2], ("POST", "/gateway/v1/responses"))
        self.assertEqual(json.loads(calls[0][3]), {**input_body, "background": True})
        self.assertEqual(calls[0][3], calls[1][3])
        self.assertEqual(calls[0][2]["Idempotency-Key"], IDEMPOTENCY_KEY)
        self.assertEqual(calls[0][2]["X-TokenCraft-Max-Cost-Nanos"], "1000")
        self.assertEqual(calls[0][2]["Cache-Control"], "no-store")
        self.assertNotIn("background", RESPONSES)

    def test_background_get_expiry_and_scoped_cancel(self):
        expired = background_view("completed", "succeeded", result_status="expired", result_expires_at=NOW)
        waiting = background_view("in_progress", "awaiting_reconciliation", error={
            "code": "provider_outcome_unconfirmed", "message": "Provider outcome is unconfirmed.",
        })
        canceled = background_view("cancelled", "canceled")
        with self.loopback.serve(
            reply(expired, headers=BACKGROUND_HEADERS),
            reply(waiting, headers={**BACKGROUND_HEADERS, "Retry-After": "5"}),
            reply(canceled, headers=BACKGROUND_HEADERS),
        ) as (client, calls):
            self.assertEqual(client.background_response(RESPONSE), expired)
            self.assertEqual(client.background_response(RESPONSE, client_ref="sdk:writer"), waiting)
            self.assertEqual(client.cancel_background_response(RESPONSE, client_ref="sdk:writer"), canceled)
        self.assertEqual(calls[0][:2], ("GET", f"/gateway/v1/responses/{RESPONSE}"))
        self.assertEqual(calls[1][:2], ("GET", f"/gateway/v1/responses/{RESPONSE}?client_ref=sdk%3Awriter"))
        self.assertEqual(calls[2][:2], ("POST", f"/gateway/v1/responses/{RESPONSE}/cancel?client_ref=sdk%3Awriter"))
        self.assertEqual(calls[2][3], b"")

    def test_background_rejects_inconsistent_and_cross_origin_receipts(self):
        foreign = "https://example.invalid" + BACKGROUND["response_url"]
        foreign_headers = {**BACKGROUND_HEADERS, "Location": foreign}
        with self.loopback.serve(
            reply({**BACKGROUND, "response_url": foreign}, 202, headers=foreign_headers),
            reply(background_view("completed", "running"), headers=BACKGROUND_HEADERS),
            failed("request_already_sent", 409, headers={"TokenCraft-Request-Id": REQUEST}),
        ) as (client, calls):
            with self.assertRaises(TokenCraftError) as raised:
                client.submit_background_response(RESPONSES, idempotency_key=IDEMPOTENCY_KEY)
            self.assertEqual(raised.exception.code, "invalid_response")
            self.assertEqual(raised.exception.request_id, REQUEST)
            with self.assertRaises(TokenCraftError) as raised:
                client.background_response(RESPONSE)
            self.assertEqual(raised.exception.code, "invalid_response")
            with self.assertRaises(TokenCraftError) as raised:
                client.cancel_background_response(RESPONSE)
            self.assertEqual(raised.exception.status, 409)
            self.assertEqual(raised.exception.request_id, REQUEST)
        self.assertEqual(len(calls), 3)

    def test_router_activity_uses_fixed_window_and_keeps_exact_cost_evidence(self):
        zero_rated = {**ROUTER_REPORT, "router": "zero-rated", "buckets": [{
            **ROUTER_BUCKET, "estimated_usd_nanos": "0", "provider_cost_requests": 0,
            "provider_reported_usd_nanos": None,
        }]}
        with self.loopback.serve(reply(ROUTER_REPORT), reply(zero_rated)) as (client, calls):
            report = client.router_activity(
                "auto-code", from_date=date(2026, 12, 1), to_date=date(2026, 12, 7), client_ref="sdk:writer"
            )
            self.assertEqual(report["buckets"][0]["estimated_usd_nanos"], "9846692030000102690")
            self.assertEqual(report["buckets"][0]["provider_reported_usd_nanos"], "0")
            self.assertIsNone(client.router_activity("zero-rated")["buckets"][0]["provider_reported_usd_nanos"])
        self.assertEqual(calls[0][1], "/gateway/v1/requests/router-activity?router=auto-code&from=2026-12-01&to=2026-12-07&client_ref=sdk%3Awriter")
        self.assertEqual(calls[1][1], "/gateway/v1/requests/router-activity?router=zero-rated")

    def test_router_activity_rejects_changed_window_and_numeric_cost(self):
        malformed_cost = {**ROUTER_REPORT, "buckets": [{**ROUTER_BUCKET, "estimated_usd_nanos": 5}]}
        with self.loopback.serve(reply(ROUTER_REPORT), reply(malformed_cost)) as (client, _):
            with self.assertRaises(TokenCraftError) as raised:
                client.router_activity("auto-code", from_date=date(2026, 12, 1), to_date=date(2026, 12, 8))
            self.assertEqual(raised.exception.code, "invalid_response")
            with self.assertRaises(TokenCraftError) as raised:
                client.router_activity("auto-code")
            self.assertEqual(raised.exception.code, "invalid_response")

    def test_private_integrity_and_uncompressed_delivery(self):
        headers = {"Content-Type": "image/png", "X-TokenCraft-Content-Sha256": CHECKSUM}
        with self.loopback.serve(
            reply({**UPLOADED, "sha256": "f" * 64}, 201),
            Reply(body=PNG[:-1] + b"!", headers=headers),
            Reply(body=PNG, headers={**headers, "Content-Encoding": "gzip"}),
            Reply(body=PNG + b"!", headers=headers),
        ) as (client, calls):
            with self.assertRaises(TokenCraftError):
                client.upload_asset(PNG, content_type="image/png")
            for i in range(3):
                with self.subTest(i=i), self.assertRaises(TokenCraftError) as raised:
                    client.download_artifact(REQUEST, ARTIFACT)
                self.assertEqual(raised.exception.code, "invalid_artifact")
                self.assertEqual(raised.exception.request_id, REQUEST)
        self.assertTrue(all(call[1].endswith("/artifacts/0") for call in calls[1:]))

    def test_no_redirect_or_retry_on_submission_error(self):
        with self.loopback.serve(Reply(307, headers={"Location": "/other"})) as (client, calls):
            with self.assertRaises(TokenCraftError) as raised:
                client.chat_completion(CHAT, idempotency_key=IDEMPOTENCY_KEY)
            self.assertEqual(raised.exception.status, 307)
        self.assertEqual(len(calls), 1)
        with self.loopback.serve(Reply(delay=0.2), timeout=0.02) as (client, calls):
            with self.assertRaises(TokenCraftError) as raised:
                client.chat_completion(CHAT, idempotency_key=IDEMPOTENCY_KEY)
            self.assertEqual(raised.exception.code, "timeout")
        self.assertEqual(len(calls), 1)

    def test_reject_invalid_inputs_without_calls(self):
        for url in ("ftp://localhost", "http://name@localhost", "http://localhost/%2e%2e", "http://localhost/a?x"):
            with self.assertRaises(ValueError):
                TokenCraftClient(url, KEY)
        with self.assertRaises(ValueError):
            TokenCraftClient("http://localhost", "account-key")
        with self.loopback.serve() as (client, calls):
            for action in (
                lambda: client.chat_completion(CHAT, idempotency_key="wrong"),
                lambda: client.chat_completion(CHAT, max_cost_nanos=True),
                lambda: client.create_response({"model": "x", "input": "hi", "stream": True}),
                lambda: client.create_response({**RESPONSES, "background": True}),
                lambda: client.submit_background_response({**RESPONSES, "stream": True}, idempotency_key=IDEMPOTENCY_KEY),
                lambda: client.submit_background_response(RESPONSES, idempotency_key=IDEMPOTENCY_KEY, max_cost_nanos=10**12 + 1),
                lambda: client.background_response(REQUEST),
                lambda: client.router_activity("auto-code", from_date=date(2026, 12, 1)),
                lambda: client.status("../requests"),
                lambda: client.model_offers("a/b"),
                lambda: client.models(region="us--east"),
                lambda: client.submit(SIGNED, {"project_id": PROJECT}, idempotency_key=IDEMPOTENCY_KEY),
                lambda: client.download_artifact(REQUEST, {**ARTIFACT, "slot": 9}),
                lambda: client.upload_asset(b"", content_type="image/png"),
            ):
                with self.assertRaises(ValueError):
                    action()
        self.assertEqual(calls, [])


if __name__ == "__main__":
    unittest.main()
