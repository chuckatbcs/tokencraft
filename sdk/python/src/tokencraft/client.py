"""Synchronous TokenCraft gateway client."""

from collections.abc import Iterator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import replace
from datetime import date, datetime
from hashlib import sha256
import http.client
import re
import time
from typing import Literal, cast
from urllib.parse import quote as url_quote

from . import _background
from ._events import chat_chunks, responses_events
from ._router_activity import activity_query, activity_report
from ._transport import (
    IDEMPOTENCY_KEY,
    IDENTIFIER,
    SHA256_HEADER,
    Transport,
    media_type,
    read_bytes,
    read_json,
    response_receipt,
    responses_id,
    retry_after,
    seconds,
    valid_id,
    wire_error,
)
from .errors import TokenCraftError
from .types import (
    ArtifactRef,
    BackgroundResponse,
    BackgroundResponseInput,
    BackgroundResponseReceipt,
    CatalogSort,
    ChatChunk,
    ChatCompletion,
    ChatInput,
    ChatRouter,
    ChatSynthesisInput,
    ChatSynthesisQuote,
    Completion,
    JsonObject,
    ModelOffers,
    ModelRetirementImpact,
    ModelRetirementImpactRange,
    ModelRetirementSchedule,
    ProviderChatBatchRow,
    ProviderResult,
    Quote,
    QuoteInput,
    Receipt,
    RequestView,
    ResponsesEvent,
    ResponsesInput,
    RetentionTier,
    RouterActivity,
    ScopedCatalog,
    Stream,
    TextResponse,
    UploadedAsset,
    VerifiedArtifact,
    WebFetchProviderResult,
    WebFetchRequest,
    WebSearchProviderResult,
    WebSearchRequest,
)

SIGNED_QUOTE = re.compile(r"quo_s1_[A-Za-z0-9_-]{96}")
MEDIA_TYPE = re.compile(r"[a-z][a-z0-9.+-]*/[a-z][a-z0-9.+-]*")
SHA256 = re.compile(r"[0-9a-f]{64}")
MAX_UPLOAD_BYTES = 16 * 1024 * 1024
MAX_ARTIFACT_BYTES = 8 * 1024 * 1024
ARTIFACT_MEDIA = {"image/png", "video/mp4", "audio/wav", "model/gltf-binary"}
REGION = re.compile(r"[a-z][a-z0-9]*(?:-[a-z0-9]+)*")
MODEL_METADATA_ID = re.compile(r"[a-z0-9]+(?:-[a-z0-9]+)*")
PENDING = {"queued", "running"}
TERMINAL = {"succeeded", "failed", "canceled", "awaiting_reconciliation"}


def _key_headers(key: str) -> dict[str, str]:
    if not isinstance(key, str) or not IDEMPOTENCY_KEY.fullmatch(key):
        raise ValueError("Idempotency key must contain 8–128 ASCII letters, numbers, or . _ : -.")
    return {"Idempotency-Key": key}


def _chat_headers(
    key: str | None, cap: int | None, stream: bool = False, *, routing_metadata: bool = False,
) -> dict[str, str]:
    headers = _key_headers(key) if key is not None else {}
    if cap is not None:
        if type(cap) is not int or not 0 <= cap <= 1_000_000_000_000:
            raise ValueError("max_cost_nanos must be an integer from 0 to 1,000,000,000,000.")
        headers["X-TokenCraft-Max-Cost-Nanos"] = str(cap)
    if stream:
        headers["Accept"] = "text/event-stream"
    if routing_metadata:
        headers["X-TokenCraft-Routing-Metadata"] = "enabled"
    return headers


def _private_read_headers(client_ref: str | None) -> dict[str, str]:
    if client_ref is not None and (not isinstance(client_ref, str) or not IDENTIFIER.fullmatch(client_ref)):
        raise ValueError("Supply a valid client reference.")
    return {"Cache-Control": "no-store", **({"X-TokenCraft-Client-Ref": client_ref} if client_ref else {})}


def _require_receipt(response: http.client.HTTPResponse) -> Receipt:
    receipt = response_receipt(response)
    if receipt is None:
        raw = response.headers.get("TokenCraft-Request-Id")
        raise TokenCraftError(
            "invalid_response", "The gateway did not supply a canonical request receipt.",
            status=response.status, request_id=raw if valid_id(raw, "req") else None,
        )
    return receipt


def _native_receipt(response: http.client.HTTPResponse) -> Receipt:
    receipt = _require_receipt(response)
    value = read_json(response, receipt)
    project = value.get("project_id")
    if (
        value.get("id") != receipt.request_id or value.get("status_url") != receipt.location
        or not valid_id(project, "proj")
    ):
        raise wire_error("The native receipt did not match the response headers.", receipt)
    return replace(receipt, project_id=project, replayed=response.status == 200)


def _request_path(request_id: str) -> str:
    if not valid_id(request_id, "req"):
        raise ValueError("Supply a canonical TokenCraft request ID.")
    return f"/v1/requests/{request_id}"


def _request_view(value: JsonObject, request_id: str) -> RequestView:
    if (
        value.get("id") != request_id or not valid_id(value.get("project_id"), "proj")
        or not isinstance(value.get("status"), str) or value["status"] not in PENDING | TERMINAL
        or not isinstance(value.get("quote"), dict)
    ):
        raise wire_error("The gateway returned invalid status for the requested receipt.")
    return cast(RequestView, value)


def _artifact_path(request_id: str, slot: int, *, archived: bool = False) -> str:
    if type(slot) is not int or not 0 <= slot <= 7:
        raise ValueError("Artifact slot must be an integer from 0 to 7.")
    link = "/content/artifacts/" if archived else "/artifacts/"
    return _request_path(request_id) + link + str(slot)


def _valid_upload(value: JsonObject) -> bool:
    byte_length, checksum, content_type, expires_at = (
        value.get("byte_length"), value.get("sha256"), value.get("content_type"), value.get("expires_at")
    )
    if (
        not valid_id(value.get("id"), "asset") or type(byte_length) is not int
        or not 1 <= byte_length <= MAX_UPLOAD_BYTES or not isinstance(checksum, str)
        or not SHA256.fullmatch(checksum) or not isinstance(content_type, str)
        or len(content_type) > 127 or not MEDIA_TYPE.fullmatch(content_type)
        or not isinstance(expires_at, str)
    ):
        return False
    try:
        expiry = datetime.fromisoformat(expires_at)
        if expiry.tzinfo is None:
            return False
        if "retained_at" in value:
            if not isinstance(value["retained_at"], str):
                return False
            retained = datetime.fromisoformat(value["retained_at"])
            return retained.tzinfo is not None and retained < expiry
        return True
    except ValueError:
        return False


class TokenCraftClient:
    """Use a project bearer key, optionally bound to a client, for every call."""

    def __init__(self, base_url: str, api_key: str, *, timeout: float = 30.0) -> None:
        self._transport = Transport(base_url, api_key, timeout)

    def chat_completion(
        self, body: ChatInput | Mapping[str, object], *,
        idempotency_key: str | None = None, max_cost_nanos: int | None = None, routing_metadata: bool = False,
    ) -> Completion[ChatCompletion]:
        value, receipt = self._compatible("/v1/chat/completions", body, idempotency_key, max_cost_nanos, routing_metadata)
        if (
            value.get("id") != receipt.request_id or value.get("object") != "chat.completion"
            or not isinstance(value.get("choices"), list)
        ):
            raise wire_error("Expected a Chat Completions result.", receipt)
        return Completion(cast(ChatCompletion, value), receipt)

    def create_response(
        self, body: ResponsesInput | Mapping[str, object], *,
        idempotency_key: str | None = None, max_cost_nanos: int | None = None, routing_metadata: bool = False,
    ) -> Completion[TextResponse]:
        if body.get("background", False) is not False:
            raise ValueError("Use submit_background_response for durable background execution.")
        value, receipt = self._compatible("/v1/responses", body, idempotency_key, max_cost_nanos, routing_metadata)
        if (
            value.get("id") != responses_id(receipt) or value.get("object") != "response"
            or value.get("status") not in ("completed", "incomplete")
            or not isinstance(value.get("output"), list)
        ):
            raise wire_error("Expected a completed or incomplete Responses result.", receipt)
        return Completion(cast(TextResponse, value), receipt)

    def submit_background_response(
        self, body: BackgroundResponseInput | Mapping[str, object], *,
        idempotency_key: str, max_cost_nanos: int | None = None, routing_metadata: bool = False,
    ) -> Completion[BackgroundResponseReceipt]:
        if body.get("background", True) is not True:
            raise ValueError("Use create_response for buffered execution.")
        if body.get("stream", False) is not False:
            raise ValueError("Background responses require buffered output.")
        if idempotency_key is None:
            raise ValueError("Background responses require an idempotency key.")
        headers = _chat_headers(idempotency_key, max_cost_nanos, routing_metadata=routing_metadata)
        headers["Cache-Control"] = "no-store"
        with self._transport.request(
            "POST", "/v1/responses", body={**body, "background": True}, headers=headers, expected=(200, 202)
        ) as response:
            return _background.read_admission(response)

    def background_response(
        self, response_id: str, *, client_ref: str | None = None, routing_metadata: bool = False,
    ) -> BackgroundResponse:
        return self._background_view(response_id, client_ref, cancel=False, routing_metadata=routing_metadata)

    def cancel_background_response(
        self, response_id: str, *, client_ref: str | None = None,
    ) -> BackgroundResponse:
        return self._background_view(response_id, client_ref, cancel=True)

    def _background_view(
        self, response_id: str, client_ref: str | None, *, cancel: bool, routing_metadata: bool = False,
    ) -> BackgroundResponse:
        if not valid_id(response_id, "resp"):
            raise ValueError("Supply a valid background response ID.")
        query = None
        if client_ref is not None:
            if not IDENTIFIER.fullmatch(client_ref):
                raise ValueError("Supply a valid client reference.")
            query = {"client_ref": client_ref}
        path = f"/v1/responses/{response_id}" + ("/cancel" if cancel else "")
        request_id = "req_" + response_id.removeprefix("resp_")
        headers = _chat_headers(None, None, routing_metadata=routing_metadata)
        headers["Cache-Control"] = "no-store"
        with self._transport.request(
            "POST" if cancel else "GET", path, query=query, headers=headers,
        ) as response:
            return _background.read_view(response, request_id, client_ref, cancel=cancel)

    def _compatible(
        self, path: str, body: Mapping[str, object], key: str | None, cap: int | None, routing_metadata: bool,
    ) -> tuple[JsonObject, Receipt]:
        if body.get("stream", False) is not False:
            raise ValueError("Use a streaming method to request a stream.")
        with self._transport.request(
            "POST", path, body=body, headers=_chat_headers(key, cap, routing_metadata=routing_metadata)
        ) as response:
            receipt = _require_receipt(response)
            value = read_json(response, receipt)
            if not isinstance(value.get("model"), str):
                raise wire_error("The compatible result did not match its receipt.", receipt)
            return value, receipt

    @contextmanager
    def stream_chat_completion(
        self, body: ChatInput | Mapping[str, object], *,
        idempotency_key: str | None = None, max_cost_nanos: int | None = None, routing_metadata: bool = False,
    ) -> Iterator[Stream[ChatChunk]]:
        with self._stream("/v1/chat/completions", body, idempotency_key, max_cost_nanos, routing_metadata) as (response, receipt):
            events = chat_chunks(response, receipt)
            try:
                yield Stream(receipt, events)
            finally:
                events.close()

    @contextmanager
    def stream_response(
        self, body: ResponsesInput | Mapping[str, object], *,
        idempotency_key: str | None = None, max_cost_nanos: int | None = None, routing_metadata: bool = False,
    ) -> Iterator[Stream[ResponsesEvent]]:
        if body.get("background", False) is not False:
            raise ValueError("Use submit_background_response for durable background execution.")
        with self._stream("/v1/responses", body, idempotency_key, max_cost_nanos, routing_metadata) as (response, receipt):
            events = responses_events(response, receipt)
            try:
                yield Stream(receipt, events)
            finally:
                events.close()

    @contextmanager
    def _stream(
        self, path: str, body: Mapping[str, object], key: str | None, cap: int | None, routing_metadata: bool,
    ) -> Iterator[tuple[http.client.HTTPResponse, Receipt]]:
        if body.get("stream", True) is not True:
            raise ValueError("Use a buffered method to disable streaming.")
        with self._transport.request(
            "POST", path, body={**body, "stream": True}, headers=_chat_headers(key, cap, stream=True, routing_metadata=routing_metadata),
        ) as response:
            receipt = _require_receipt(response)
            if media_type(response) != "text/event-stream":
                raise wire_error("The gateway did not open an event stream.", receipt)
            yield response, receipt

    def quote(self, body: QuoteInput | Mapping[str, object], *, pinned_offer_id: str | None = None) -> Quote:
        query = None
        if pinned_offer_id is not None:
            if not IDENTIFIER.fullmatch(pinned_offer_id):
                raise ValueError("Supply a valid pinned offer ID.")
            query = {"pinned_offer_id": pinned_offer_id}
        with self._transport.request("POST", "/v1/quotes/scoped", body=body, query=query) as response:
            value = read_json(response)
        quote_id = value.get("id")
        if (
            not isinstance(quote_id, str) or not SIGNED_QUOTE.fullmatch(quote_id)
            or not isinstance(value.get("expires_at"), str) or value.get("currency") != "USD"
            or not isinstance(value.get("input"), dict) or not isinstance(value.get("candidates"), list)
            or value.get("pinned_offer_id") != pinned_offer_id
        ):
            raise wire_error("The gateway did not return a signed quote for the requested workload and offer pin.")
        return cast(Quote, value)

    def quote_chat_synthesis(
        self, batch_id: str, body: ChatSynthesisInput, *, client_ref: str | None = None,
    ) -> ChatSynthesisQuote:
        """Quote synthesis over complete retained replies from one chat batch."""
        if not valid_id(batch_id, "batch"):
            raise ValueError("Supply a valid TokenCraft batch ID.")
        with self._transport.request(
            "POST", f"/v1/chat/batches/{batch_id}/synthesis/quote", body=body, headers=_private_read_headers(client_ref),
        ) as response:
            value = read_json(response)
        provenance = value.get("synthesis")
        quote_id = value.get("id")
        quoted_input = value.get("input")
        sources = provenance.get("sources") if isinstance(provenance, dict) else None
        if (
            not isinstance(quote_id, str) or not SIGNED_QUOTE.fullmatch(quote_id)
            or not isinstance(value.get("expires_at"), str) or not isinstance(provenance, dict)
            or not isinstance(quoted_input, dict) or quoted_input.get("max_total_usd_nanos") != body["max_total_usd_nanos"]
            or provenance.get("batch_id") != batch_id or not isinstance(sources, list)
            or any(not isinstance(source, dict) or not valid_id(source.get("request_id"), "req") for source in sources)
            or [source.get("ordinal") for source in sources] != sorted(body["ordinals"])
        ):
            raise wire_error("The gateway returned an inconsistent chat synthesis quote.")
        return cast(ChatSynthesisQuote, value)

    def submit_chat_synthesis(
        self, batch_id: str, body: ChatSynthesisInput, quote: ChatSynthesisQuote, *,
        idempotency_key: str, client_ref: str | None = None,
    ) -> Receipt:
        """Admit a synthesis or replay the same intent with the original submission key."""
        if not valid_id(batch_id, "batch") or not SIGNED_QUOTE.fullmatch(quote["id"]):
            raise ValueError("Supply a valid batch ID and signed synthesis quote.")
        with self._transport.request(
            "POST", f"/v1/chat/batches/{batch_id}/synthesis", body={"input": body, "quote_id": quote["id"]},
            headers={**_private_read_headers(client_ref), **_key_headers(idempotency_key)}, expected=(200, 202),
        ) as response:
            return _native_receipt(response)

    def submit(
        self, quote: Quote, payload: Mapping[str, object], *, idempotency_key: str
    ) -> Receipt:
        quote_id = quote["id"]
        if not SIGNED_QUOTE.fullmatch(quote_id):
            raise ValueError("Supply a signed scoped quote from TokenCraftClient.quote.")
        if payload.keys() & {"quote_id", "input", "pinned_offer_id", "account_id", "project_id", "client_ref"}:
            raise ValueError("The quote and credential determine submission routing and scope.")
        body = {**payload, "quote_id": quote_id, "input": quote["input"]}
        if "pinned_offer_id" in quote:
            body["pinned_offer_id"] = quote["pinned_offer_id"]
        with self._transport.request(
            "POST", "/v1/requests", body=body, headers=_key_headers(idempotency_key), expected=(200, 202)
        ) as response:
            return _native_receipt(response)

    def submit_provider_chat_batch(
        self, model: str, rows: Sequence[ProviderChatBatchRow], *, idempotency_key: str,
        max_cost_nanos: int, quote_id: str | None = None,
    ) -> Receipt:
        """Submit one provider-native chat batch and return its durable receipt."""
        if type(max_cost_nanos) is not int or not 0 <= max_cost_nanos <= 1_000_000_000_000:
            raise ValueError("max_cost_nanos must be an integer from 0 to 1,000,000,000,000.")
        body: dict[str, object] = {
            "model": model, "max_total_usd_nanos": max_cost_nanos,
            "input": {"type": "chat_batch", "rows": list(rows)},
        }
        if quote_id is not None:
            if not SIGNED_QUOTE.fullmatch(quote_id):
                raise ValueError("Supply a signed scoped quote from TokenCraftClient.quote.")
            body["quote_id"] = quote_id
        with self._transport.request(
            "POST", "/v1/inference", body=body, headers=_key_headers(idempotency_key), expected=(200, 202)
        ) as response:
            return _native_receipt(response)

    def submit_web_search(
        self, body: WebSearchRequest | Mapping[str, object], *, idempotency_key: str,
    ) -> Receipt:
        """Admit one public-source search on the exact reviewed offer."""
        with self._transport.request(
            "POST", "/v1/search", body=body, headers=_key_headers(idempotency_key), expected=(200, 202),
        ) as response:
            return _native_receipt(response)

    def submit_web_fetch(
        self, body: WebFetchRequest | Mapping[str, object], *, idempotency_key: str,
    ) -> Receipt:
        """Admit one cached public-page lookup on an exact reviewed offer."""
        with self._transport.request(
            "POST", "/v1/web/fetch", body=body, headers=_key_headers(idempotency_key), expected=(200, 202),
        ) as response:
            return _native_receipt(response)

    def recover_receipt(self, *, idempotency_key: str) -> Receipt:
        with self._transport.request(
            "GET", "/v1/requests/receipt", headers=_key_headers(idempotency_key)
        ) as response:
            return _native_receipt(response)

    def current_key(self) -> JsonObject:
        """Read the presented project key's permission and scope metadata."""
        with self._transport.request("GET", "/v1/key", headers=_private_read_headers(None)) as response:
            data = read_json(response).get("data")
        if not isinstance(data, dict) or data.get("kind") != "project":
            raise wire_error("The gateway did not return project credential metadata.")
        return data

    def create_chat_batch(
        self, rows: Sequence[Mapping[str, object]], *, idempotency_key: str, max_cost_nanos: int,
        client_ref: str | None = None, app_ref: str | None = None,
    ) -> JsonObject:
        """Admit compatible buffered Chat rows under a per-row estimate cap."""
        if not 1 <= len(rows) <= 32:
            raise ValueError("A compatible Chat batch takes 1 to 32 rows.")
        headers = {**_private_read_headers(client_ref), **_key_headers(idempotency_key), **_chat_headers(None, max_cost_nanos)}
        if app_ref is not None:
            if not IDENTIFIER.fullmatch(app_ref):
                raise ValueError("Supply a valid application reference.")
            headers["X-TokenCraft-App-Ref"] = app_ref
        with self._transport.request("POST", "/v1/chat/batches", body={"requests": list(rows)},
                                     headers=headers, expected=(200, 202)) as response:
            value = read_json(response)
            if (not valid_id(value.get("id"), "batch") or not isinstance(value.get("status_url"), str)
                    or response.headers.get("Location") != value["status_url"]):
                raise wire_error("The gateway returned an inconsistent Chat batch receipt.")
            return value

    def chat_batch(self, batch_id: str, *, client_ref: str | None = None, timeout: float | None = None) -> tuple[JsonObject, int | None]:
        """Read a compatible Chat batch and the gateway's suggested polling delay."""
        if not valid_id(batch_id, "batch"):
            raise ValueError("Supply a canonical TokenCraft batch ID.")
        if timeout is not None:
            timeout = seconds(timeout, "timeout")
        with self._transport.request("GET", f"/v1/chat/batches/{batch_id}",
                                     headers=_private_read_headers(client_ref), timeout=timeout) as response:
            value = read_json(response)
            if value.get("id") != batch_id:
                raise wire_error("The gateway returned a different Chat batch receipt.")
            return value, retry_after(response)

    def generation_metadata(self, request_id: str, *, client_ref: str | None = None) -> JsonObject:
        """Read scope, routing, timing, and cost evidence for a gateway receipt."""
        _request_path(request_id)
        with self._transport.request("GET", f"/v1/generations/{request_id}",
                                     headers=_private_read_headers(client_ref)) as response:
            value = read_json(response)
        if value.get("id") != request_id:
            raise wire_error("The gateway returned a different generation receipt.")
        return value

    def status(self, request_id: str) -> RequestView:
        with self._transport.request("GET", _request_path(request_id)) as response:
            return _request_view(read_json(response), request_id)

    def wait(
        self, request_id: str, *, timeout: float = 120.0, poll_interval: float = 1.0
    ) -> RequestView:
        """Poll the same receipt. Return any terminal state or raise on timeout."""
        path = _request_path(request_id)
        deadline = time.monotonic() + seconds(timeout, "timeout")
        interval = seconds(poll_interval, "poll_interval")
        etag: str | None = None
        while (remaining := deadline - time.monotonic()) > 0:
            headers = {"If-None-Match": etag} if etag is not None else {}
            try:
                with self._transport.request(
                    "GET", path, headers=headers, expected=(200, 304),
                    timeout=min(self._transport.timeout, remaining),
                ) as response:
                    delay = retry_after(response)
                    if response.status == 200:
                        view = _request_view(read_json(response), request_id)
                        if view["status"] in TERMINAL and time.monotonic() <= deadline:
                            return view
                        etag = response.headers.get("ETag")
                    elif etag is None:
                        raise wire_error("The gateway returned 304 without a prior status validator.")
            except TokenCraftError as error:
                if error.status not in (429, 503) or error.retry_after is None:
                    raise
                delay = error.retry_after
            remaining = deadline - time.monotonic()
            if remaining > 0:
                time.sleep(min(max(interval, delay or 0), remaining))
        raise TokenCraftError("wait_timeout", "The request wait deadline elapsed.", request_id=request_id)

    def cancel(self, request_id: str) -> RequestView:
        with self._transport.request("POST", _request_path(request_id) + "/cancel", body={}) as response:
            return _request_view(read_json(response), request_id)

    def result(self, request_id: str, *, client_ref: str | None = None) -> ProviderResult:
        with self._transport.request("GET", _request_path(request_id) + "/result",
                                     headers=_private_read_headers(client_ref)) as response:
            value = read_json(response)
        if not isinstance(value.get("result"), dict) or not isinstance(value.get("expires_at"), str):
            raise wire_error("The gateway returned an invalid stored provider result.")
        return cast(ProviderResult, value)

    def web_search_result(self, request_id: str, *, client_ref: str | None = None) -> WebSearchProviderResult:
        with self._transport.request(
            "GET", _request_path(request_id) + "/result", headers=_private_read_headers(client_ref),
        ) as response:
            value = read_json(response)
        result = value.get("result")
        inference = result.get("inference") if isinstance(result, dict) else None
        if (
            not isinstance(inference, dict) or inference.get("type") != "web_search"
            or not isinstance(inference.get("results"), list) or len(inference["results"]) > 10
            or not isinstance(value.get("expires_at"), str)
        ):
            raise wire_error("The gateway did not return a retained public-source search result.")
        return cast(WebSearchProviderResult, value)

    def web_fetch_result(self, request_id: str, *, client_ref: str | None = None) -> WebFetchProviderResult:
        value = self.result(request_id, client_ref=client_ref)
        inference = value["result"].get("inference")
        if not isinstance(inference, dict) or inference.get("type") != "web_fetch" or "page" not in inference:
            raise wire_error("The gateway did not return a retained web fetch result.")
        page = inference["page"]
        if page is not None and (not isinstance(page, dict) or page.get("source") != "cached"
            or not isinstance(page.get("url"), str) or not isinstance(page.get("text"), str)
            or not isinstance(page.get("truncated"), bool)):
            raise wire_error("The gateway did not return a valid cached page.")
        return cast(WebFetchProviderResult, value)

    def models(
        self, *, query: str | None = None, operation: str | None = None,
        limit: int | None = None, offset: int | None = None,
        region: str | None = None, zdr: bool | None = None, sort: CatalogSort | None = None,
        retention_tier: RetentionTier | None = None,
        model_authors: Sequence[str] = (), arch: str | None = None,
    ) -> ScopedCatalog:
        if region is not None and (not 2 <= len(region) <= 32 or not REGION.fullmatch(region)):
            raise ValueError("Supply a valid TokenCraft processing region ID.")
        if zdr is not None and type(zdr) is not bool:
            raise ValueError("zdr must be a boolean.")
        if retention_tier is not None and retention_tier not in ("zero", "abuse_prevention_only", "general_purpose", "unknown"):
            raise ValueError("Supply a valid upstream retention tier.")
        if (not isinstance(model_authors, Sequence) or isinstance(model_authors, (str, bytes))
                or len(model_authors) > 16
                or any(not isinstance(author, str) or len(author) > 64 or not MODEL_METADATA_ID.fullmatch(author)
                       for author in model_authors)
                or len(set(model_authors)) != len(model_authors)):
            raise ValueError("Supply up to sixteen distinct lowercase model author IDs.")
        if arch is not None and (not isinstance(arch, str) or len(arch) > 64 or not MODEL_METADATA_ID.fullmatch(arch)):
            raise ValueError("Supply an exact lowercase model family ID.")
        filters = {key: value for key, value in {
            "q": query, "operation": operation, "limit": limit, "offset": offset, "region": region,
            "zdr": str(zdr).lower() if zdr is not None else None, "sort": sort,
            "retention_tier": retention_tier,
            "model_authors": ",".join(model_authors) if model_authors else None, "arch": arch,
        }.items() if value is not None}
        with self._transport.request("GET", "/v1/catalog/models/scoped", query=filters) as response:
            value = read_json(response)
        if not isinstance(value.get("models"), list) or not isinstance(value.get("revision"), str):
            raise wire_error("The gateway returned an invalid scoped model list.")
        return cast(ScopedCatalog, value)

    def model_retirements(self) -> ModelRetirementSchedule:
        """Read scheduled or elapsed retirements in the key's project."""
        with self._transport.request("GET", "/v1/catalog/retirements/scoped") as response:
            value = read_json(response)
        if (not isinstance(value.get("retirements"), list) or not isinstance(value.get("checked_at"), str)
                or not isinstance(value.get("catalog_revision"), str)):
            raise wire_error("The gateway returned an invalid model retirement schedule.")
        return cast(ModelRetirementSchedule, value)

    def model_retirement_impact(
        self, model: str, *, period: ModelRetirementImpactRange = "30d", client_ref: str | None = None,
    ) -> ModelRetirementImpact:
        """Read recent request activity for a concrete retiring model in the key's scope."""
        if not IDENTIFIER.fullmatch(model) or period not in ("7d", "30d"):
            raise ValueError("Supply a valid concrete catalog model and a 7d or 30d period.")
        with self._transport.request(
            "GET", f"/v1/catalog/retirements/scoped/{url_quote(model, safe='')}/impact",
            query={"range": period}, headers=_private_read_headers(client_ref),
        ) as response:
            value = read_json(response)
        retirement = value.get("retirement")
        if (not isinstance(retirement, dict) or retirement.get("model") != model or value.get("range") != period
                or (client_ref is not None and value.get("client_ref") != client_ref)):
            raise wire_error("The gateway returned impact evidence for a different model, period, or client.")
        return cast(ModelRetirementImpact, value)

    def model_offers(self, model: str, *, client_ref: str | None = None) -> ModelOffers:
        if not IDENTIFIER.fullmatch(model):
            raise ValueError("Supply a valid catalog model ID.")
        with self._transport.request(
            "GET", f"/v1/catalog/models/{url_quote(model, safe='')}/offers", headers=_private_read_headers(client_ref),
        ) as response:
            value = read_json(response)
        if not isinstance(value.get("model"), str) or not isinstance(value.get("offers"), list):
            raise wire_error("The gateway returned an invalid scoped offer list.")
        return cast(ModelOffers, value)

    def router_activity(
        self, router: ChatRouter, *, from_date: date | None = None, to_date: date | None = None,
        client_ref: str | None = None,
    ) -> RouterActivity:
        query = activity_query(router, from_date, to_date, client_ref)
        with self._transport.request(
            "GET", "/v1/requests/router-activity", query=query, headers={"Cache-Control": "no-store"}
        ) as response:
            return activity_report(read_json(response), query)

    def upload_asset(self, data: bytes, *, content_type: str) -> UploadedAsset:
        if not isinstance(data, bytes) or not 1 <= len(data) <= MAX_UPLOAD_BYTES:
            raise ValueError("An upload must contain between 1 byte and 16 MiB.")
        if len(content_type) > 127 or not MEDIA_TYPE.fullmatch(content_type):
            raise ValueError("Supply a lowercase media type without parameters.")
        checksum = sha256(data).hexdigest()
        with self._transport.request(
            "POST", "/v1/assets", body=data, expected=(201,),
            headers={"Content-Type": content_type, "Content-Length": str(len(data)), SHA256_HEADER: checksum},
        ) as response:
            value = read_json(response)
        if (
            not _valid_upload(value) or value["content_type"] != content_type
            or value["byte_length"] != len(data) or value["sha256"] != checksum
        ):
            raise wire_error("The private asset receipt did not match the supplied bytes.")
        return cast(UploadedAsset, value)

    def asset_metadata(self, asset_id: str) -> UploadedAsset:
        if not valid_id(asset_id, "asset"):
            raise ValueError("Supply a canonical TokenCraft asset ID.")
        with self._transport.request("GET", f"/v1/assets/{asset_id}") as response:
            value = read_json(response)
        if not _valid_upload(value) or value.get("id") != asset_id:
            raise wire_error("The private asset metadata did not match the requested ID.")
        return cast(UploadedAsset, value)

    def retain_asset(self, asset_id: str, *, client_ref: str | None = None) -> UploadedAsset:
        """Keep an active upload for 30 days from first retention."""
        if not valid_id(asset_id, "asset"):
            raise ValueError("Supply a canonical TokenCraft asset ID.")
        with self._transport.request("POST", f"/v1/assets/{asset_id}/retain",
                                     headers=_private_read_headers(client_ref)) as response:
            value = read_json(response)
        if not _valid_upload(value) or value["id"] != asset_id or "retained_at" not in value:
            raise wire_error("The gateway did not acknowledge asset retention.")
        return cast(UploadedAsset, value)

    def download_artifact(
        self, request_id: str, artifact: ArtifactRef, *, location: Literal["warm", "archived"] = "warm"
    ) -> VerifiedArtifact:
        if location not in ("warm", "archived"):
            raise ValueError("Artifact location must be warm or archived.")
        path = _artifact_path(request_id, artifact["slot"], archived=location == "archived")
        length, checksum = artifact["byte_length"], artifact["sha256"]
        if (
            type(length) is not int or not 1 <= length <= MAX_ARTIFACT_BYTES
            or not isinstance(checksum, str) or not SHA256.fullmatch(checksum)
        ):
            raise ValueError("Supply a valid saved artifact reference of at most 8 MiB.")
        invalid = TokenCraftError(
            "invalid_artifact", "The gateway artifact did not match its verified reference.",
            request_id=request_id,
        )
        with self._transport.request("GET", path, headers={"Accept": "*/*"}) as response:
            content_type = response.headers.get("Content-Type", "")
            declared = response.headers.get("Content-Length")
            if (
                content_type not in ARTIFACT_MEDIA or response.headers.get("Content-Encoding") is not None
                or response.headers.get(SHA256_HEADER) != checksum
                or (declared is not None and declared != str(length))
            ):
                raise invalid
            try:
                data = read_bytes(response, length)
            except TokenCraftError as error:
                if error.code == "invalid_response":
                    raise invalid from None
                raise TokenCraftError(error.code, str(error), request_id=request_id) from None
        if len(data) != length or sha256(data).hexdigest() != checksum:
            raise invalid
        return VerifiedArtifact(content_type, data)
