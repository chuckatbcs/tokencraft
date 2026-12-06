"""Typed subsets of the wire contract. Additional gateway fields pass through."""

from collections.abc import Iterator
from dataclasses import dataclass
from typing import Generic, Literal, NotRequired, TypeAlias, TypedDict, TypeVar

JsonValue: TypeAlias = "None | bool | int | float | str | list[JsonValue] | dict[str, JsonValue]"
JsonObject = dict[str, JsonValue]

RequestState = Literal[
    "queued", "running", "succeeded", "failed", "canceled", "awaiting_reconciliation"
]


class TextMessage(TypedDict):
    role: Literal["system", "developer", "user", "assistant"]
    content: str


class ToolFunctionCall(TypedDict):
    name: str
    arguments: str


class ToolCall(TypedDict):
    id: str
    type: Literal["function"]
    function: ToolFunctionCall


class AssistantToolMessage(TypedDict):
    role: Literal["assistant"]
    content: NotRequired[str | None]
    tool_calls: list[ToolCall]


class ToolResultMessage(TypedDict):
    role: Literal["tool"]
    tool_call_id: str
    content: str


class ResponseFunctionCall(ToolFunctionCall):
    type: Literal["function_call"]
    call_id: str


class ResponseFunctionOutput(TypedDict):
    type: Literal["function_call_output"]
    call_id: str
    output: str


class PdfTextSource(TypedDict):
    type: Literal["pdf_text"]
    id: str


class PdfTextReference(TypedDict):
    kind: Literal["document"]
    source: PdfTextSource


class PdfTextPart(TypedDict):
    type: Literal["asset"]
    asset: PdfTextReference


class PdfOcrSource(TypedDict):
    type: Literal["pdf_ocr"]
    id: str


class PdfOcrReference(TypedDict):
    kind: Literal["document"]
    source: PdfOcrSource


class PdfOcrPart(TypedDict):
    type: Literal["asset"]
    asset: PdfOcrReference


class ReasoningTokenBudget(TypedDict):
    max_tokens: int


class ReasoningEffortSetting(TypedDict):
    effort: Literal["none", "minimal", "low", "medium", "high", "xhigh"]


class CodingBenchmarkRequirement(TypedDict):
    series_id: str
    min_score_bps: int


class CodingBenchmarkEvidence(TypedDict):
    series_id: str
    score_bps: int
    as_of: str


class CompatibleDataPolicy(TypedDict, total=False):
    zdr: bool
    require_abuse_prevention_only: bool
    require_current_assurance: bool
    sort: Literal["price", "latency", "throughput", "balanced", "tool_quality", "effective_cost"]
    only_offers: list[str]
    ignore_offers: list[str]
    order_offers: list[str]
    allow_fallbacks: bool


class ChatInput(TypedDict):
    model: str
    messages: list[TextMessage] | list[TextMessage | AssistantToolMessage | ToolResultMessage]
    provider: NotRequired[CompatibleDataPolicy]
    max_completion_tokens: NotRequired[int]
    coding_benchmark: NotRequired[CodingBenchmarkRequirement]
    temperature: NotRequired[float]
    session_id: NotRequired[str]
    tool_result_max_bytes: NotRequired[int]
    reasoning: NotRequired[ReasoningTokenBudget | ReasoningEffortSetting]


class ResponsesInput(TypedDict):
    model: str
    input: str | list[TextMessage] | list[TextMessage | ResponseFunctionCall | ResponseFunctionOutput]
    provider: NotRequired[CompatibleDataPolicy]
    instructions: NotRequired[str]
    max_output_tokens: NotRequired[int]
    coding_benchmark: NotRequired[CodingBenchmarkRequirement]
    session_id: NotRequired[str]
    tool_result_max_bytes: NotRequired[int]
    reasoning: NotRequired[ReasoningTokenBudget | ReasoningEffortSetting]
    store: NotRequired[bool]
    previous_response_id: NotRequired[str]


class ProviderChatBatchRow(TypedDict):
    custom_id: str
    prompt: str
    max_output_tokens: int


class CompletionMessage(TypedDict):
    role: Literal["assistant"]
    content: str | None
    tool_calls: NotRequired[list[JsonObject]]


class ChatChoice(TypedDict):
    index: int
    message: CompletionMessage
    finish_reason: str | None


class InlineGuardrailEvidence(TypedDict):
    principal_guardrail: bool
    credential_guardrail: bool
    data_requirements: bool
    estimate_cap: bool


class InlineRoutingMetadata(TypedDict):
    stage: Literal["admission", "current", "terminal"]
    model_selection: Literal["explicit", "automatic", "model_chain"]
    service_tier: Literal["default", "flex", "priority", "ultrafast"]
    guardrails: NotRequired[InlineGuardrailEvidence]
    requested_provider_sort: NotRequired[Literal["price", "latency", "throughput", "balanced", "tool_quality", "effective_cost"]]
    performance_sort_applied: NotRequired[bool]
    context_messages_dropped: NotRequired[int]
    offer_switches: NotRequired[int]
    same_offer_retries: NotRequired[int]
    response_healing: NotRequired[Literal["unchanged", "repaired", "skipped", "unrepairable"]]


class ChatCompletion(TypedDict):
    id: str
    object: Literal["chat.completion"]
    model: str
    choices: list[ChatChoice]
    usage: NotRequired[JsonObject | None]
    tokencraft_metadata: NotRequired[InlineRoutingMetadata]


class ChatDelta(TypedDict, total=False):
    role: Literal["assistant"]
    content: str
    tool_calls: list[JsonObject]


class ChatChunkChoice(TypedDict):
    index: int
    delta: ChatDelta
    finish_reason: str | None


class ChatChunk(TypedDict):
    id: str
    object: Literal["chat.completion.chunk"]
    model: str
    choices: list[ChatChunkChoice]
    usage: NotRequired[JsonObject | None]
    tokencraft_metadata: NotRequired[InlineRoutingMetadata]


class TextResponse(TypedDict):
    id: str
    object: Literal["response"]
    model: str
    status: Literal["completed", "incomplete"]
    output: list[JsonObject]
    usage: NotRequired[JsonObject | None]
    store: NotRequired[bool]
    previous_response_id: NotRequired[str | None]
    tokencraft_metadata: NotRequired[InlineRoutingMetadata]


class BackgroundResponseInput(TypedDict):
    model: NotRequired[str]
    models: NotRequired[list[str]]
    input: str | list[TextMessage]
    provider: NotRequired[CompatibleDataPolicy]
    instructions: NotRequired[str]
    max_output_tokens: NotRequired[int]
    coding_benchmark: NotRequired[CodingBenchmarkRequirement]
    session_id: NotRequired[str]
    reasoning: NotRequired[ReasoningTokenBudget | ReasoningEffortSetting]
    store: NotRequired[bool]
    previous_response_id: NotRequired[str]


class ResponseIdentity(TypedDict):
    id: str
    object: Literal["response"]
    background: Literal[True]
    request_id: str
    project_id: str
    response_url: str
    status_url: str
    tokencraft_metadata: NotRequired[InlineRoutingMetadata]


class BackgroundResponseReceipt(ResponseIdentity):
    status: Literal["queued"]
    store: NotRequired[bool]
    previous_response_id: NotRequired[str]


class BackgroundResponse(ResponseIdentity):
    status: Literal["queued", "in_progress", "completed", "incomplete", "failed", "cancelled"]
    request_status: RequestState
    created_at: int
    completed_at: int | None
    model: str
    service_tier: str
    can_cancel: bool
    result_status: NotRequired[Literal["available", "removed", "expired"]]
    result_expires_at: NotRequired[str]
    output: list[JsonObject]
    usage: JsonObject | None
    error: JsonObject | None
    incomplete_details: JsonObject | None


class ResponsesEvent(TypedDict):
    type: str
    sequence_number: int
    delta: NotRequired[str]
    response: NotRequired[JsonObject]


class TextWorkload(TypedDict):
    kind: Literal["text"]
    max_input_tokens: int
    max_output_tokens: int


class ImageWorkload(TypedDict):
    kind: Literal["image"]
    count: int
    aspect_ratio: str
    max_relative_error_bps: NotRequired[int | None]


class AudioWorkload(TypedDict):
    kind: Literal["audio"]
    duration_seconds: int
    format: str


class VideoWorkload(TypedDict):
    kind: Literal["video"]
    duration_seconds: int
    aspect_ratio: str
    resolution: str
    max_relative_error_bps: NotRequired[int | None]


class MeshWorkload(TypedDict):
    kind: Literal["mesh"]
    format: str


class QuoteInput(TypedDict):
    model: str
    workload: TextWorkload | ImageWorkload | AudioWorkload | VideoWorkload | MeshWorkload
    max_total_usd_nanos: NotRequired[int | None]
    coding_benchmark: NotRequired[CodingBenchmarkRequirement]
    provider: NotRequired[str | None]
    fallback_offer_ids: NotRequired[list[str]]
    data_requirements: NotRequired["DataRequirements"]
    operation: NotRequired[JsonObject]


class PromptCacheRates(TypedDict):
    usd_nanos_per_1000_input_tokens: int
    usd_nanos_per_1000_cached_input_tokens: NotRequired[int]
    usd_nanos_per_1000_cache_write_tokens: NotRequired[int]


class PromptCacheCost(TypedDict):
    rates: PromptCacheRates
    read_savings_usd_nanos: NotRequired[str]
    write_premium_usd_nanos: NotRequired[str]
    net_savings_usd_nanos: NotRequired[str]


class EffectiveCostEvidence(TypedDict):
    list_estimate_usd_nanos: int
    samples: NotRequired[int]
    p90_estimated_usd_nanos: NotRequired[int]


class QuoteCandidate(TypedDict):
    offer_id: str
    provider: str
    estimated_usd_nanos: int | None
    reason: str
    data_handling: NotRequired["DataHandling"]
    coding_benchmark: NotRequired[CodingBenchmarkEvidence]
    prompt_cache_rates: NotRequired[PromptCacheRates]
    effective_cost: NotRequired[EffectiveCostEvidence]
    model_retire_at: NotRequired[str]


class ChatToolResultClipping(TypedDict):
    max_bytes_per_result: int
    truncated_results: int
    original_bytes: int
    sent_bytes: int


class Quote(TypedDict):
    id: str
    expires_at: NotRequired[str]
    catalog_revision: str
    input: QuoteInput
    currency: Literal["USD"]
    selected_offer_id: str | None
    pinned_offer_id: NotRequired[str]
    candidates: list[QuoteCandidate]
    tool_result_clipping: NotRequired[ChatToolResultClipping]


class ChatSynthesisInput(TypedDict):
    model: str
    question: str
    ordinals: list[int]
    max_total_usd_nanos: int


class ChatSynthesisSource(TypedDict):
    ordinal: int
    request_id: str
    model: str


class ChatSynthesisProvenance(TypedDict):
    batch_id: str
    sources: list[ChatSynthesisSource]


class ChatSynthesisQuote(Quote):
    synthesis: ChatSynthesisProvenance


class RequestUpstream(TypedDict, total=False):
    input_tokens: int | None
    output_tokens: int | None
    cached_input_tokens: int
    cache_write_input_tokens: int
    prompt_cache_cost: PromptCacheCost


class RequestView(TypedDict):
    id: str
    project_id: str
    client_ref: str | None
    provider: str
    status: RequestState
    can_cancel: bool
    cost_state: str
    quote: Quote
    upstream: NotRequired[RequestUpstream]


class ProviderResult(TypedDict):
    result: JsonObject
    expires_at: str


class DataRequirements(TypedDict, total=False):
    allowed_regions: list[str]
    max_retention_seconds: int
    require_no_training: bool
    require_abuse_prevention_only: bool
    require_current_assurance: bool


class ProviderAssurance(TypedDict):
    reviewed_on: str
    expires_on: str
    reviewed_fields: list[Literal["processing_regions", "retention", "training"]]
    evidence_url: str
    withdrawn: NotRequired[bool]


class WebSearchRequest(TypedDict):
    model: str
    offer_id: str
    query: str
    max_results: NotRequired[int]
    include_domains: NotRequired[list[str]]
    exclude_domains: NotRequired[list[str]]
    max_total_usd_nanos: NotRequired[int]
    data_requirements: NotRequired[DataRequirements]


class WebSearchHit(TypedDict):
    url: str
    title: NotRequired[str]
    highlights: list[str]


class WebSearchInference(TypedDict):
    type: Literal["web_search"]
    results: list[WebSearchHit]


class WebSearchOutput(TypedDict):
    inference: WebSearchInference


class WebSearchProviderResult(TypedDict):
    result: WebSearchOutput
    expires_at: str


class WebFetchRequest(TypedDict):
    model: str
    offer_id: str
    url: str
    quote_id: NotRequired[str]
    max_total_usd_nanos: NotRequired[int]
    data_requirements: NotRequired[DataRequirements]


class WebFetchPage(TypedDict):
    url: str
    title: NotRequired[str]
    text: str
    truncated: bool
    source: Literal["cached"]


class WebFetchInference(TypedDict):
    type: Literal["web_fetch"]
    page: WebFetchPage | None


class WebFetchOutput(TypedDict):
    inference: WebFetchInference


class WebFetchProviderResult(TypedDict):
    result: WebFetchOutput
    expires_at: str


class DataHandling(TypedDict, total=False):
    processing_regions: list[str]
    retention_seconds: int
    training_use: Literal["allowed", "not_allowed"]
    retention_purpose: Literal["abuse_prevention_only", "general_purpose"]
    assurance: ProviderAssurance


RetentionTier = Literal["zero", "abuse_prevention_only", "general_purpose", "unknown"]
CatalogSort = Literal["id", "context-high-to-low", "pricing-low-to-high", "pricing-high-to-low"]


class ChatCatalogPrice(TypedDict):
    offer_id: str
    provider: str
    service_tier: str
    usd_nanos_per_1000_input_tokens: int
    usd_nanos_per_1000_output_tokens: int
    data_handling: NotRequired[DataHandling]


class ModelMetadata(TypedDict, total=False):
    author: str
    family: str


class CatalogModel(TypedDict):
    id: str
    resolved_model: NotRequired[str]
    model_metadata: NotRequired[ModelMetadata]
    retire_at: NotRequired[str]
    chat_price: NotRequired[ChatCatalogPrice]


class ModelRetirement(TypedDict):
    model: str
    retire_at: str
    retired: bool
    replacement_model: NotRequired[str]
    aliases: list[str]


class ModelRetirementSchedule(TypedDict):
    catalog_revision: str
    checked_at: str
    retirements: list[ModelRetirement]


ModelRetirementImpactRange = Literal["7d", "30d"]
ModelRetirementImpact = TypedDict("ModelRetirementImpact", {
    "account_id": str,
    "project_id": str,
    "client_ref": str | None,
    "catalog_revision": str,
    "retirement": ModelRetirement,
    "range": ModelRetirementImpactRange,
    "from": str,
    "to": str,
    "as_of": str,
    "requests": int,
    "last_admitted_at": str | None,
    "send_authorized_requests": int | None,
    "last_send_authorized_at": str | None,
    "truncated": bool,
})


class ScopedCatalog(TypedDict):
    revision: str
    models: list[CatalogModel]
    total_count: NotRequired[int]
    price_sort_at: NotRequired[str]


class CatalogOffer(TypedDict):
    id: str
    provider: str
    pricing: JsonObject
    capabilities: list[JsonObject]
    fixture: bool
    data_handling: NotRequired[DataHandling]
    model_metadata: NotRequired[ModelMetadata]


class ModelOffers(TypedDict):
    model: str
    resolved_model: NotRequired[str]
    model_metadata: NotRequired[ModelMetadata]
    catalog_revision: str
    offers: list[CatalogOffer]


ChatRouter = Literal["auto-code", "zero-rated"]


class RouterActivityBucket(TypedDict):
    day: str
    model: str
    provider: str
    requests: int
    succeeded: int
    failed: int
    pending: int
    unconfirmed: int
    canceled: int
    fell_back: int
    provider_cost_requests: int
    estimated_usd_nanos: str
    provider_reported_usd_nanos: str | None
    latest_request_id: str
    latest_request_at: str


RouterActivity = TypedDict(
    "RouterActivity",
    {
        "project_id": str,
        "client_ref": str | None,
        "router": ChatRouter,
        "from": str,
        "to": str,
        "buckets": list[RouterActivityBucket],
    },
)


class UploadedAsset(TypedDict):
    id: str
    content_type: str
    byte_length: int
    sha256: str
    expires_at: str
    retained_at: NotRequired[str]


class ArtifactRef(TypedDict):
    slot: int
    byte_length: int
    sha256: str


@dataclass(frozen=True, slots=True)
class VerifiedArtifact:
    content_type: str
    data: bytes


@dataclass(frozen=True, slots=True)
class Receipt:
    request_id: str
    location: str
    project_id: str | None = None
    replayed: bool | None = None
    trace_id: str | None = None
    tool_results_truncated: int | None = None


ResultType = TypeVar("ResultType")


@dataclass(frozen=True, slots=True)
class Completion(Generic[ResultType]):
    value: ResultType
    receipt: Receipt


@dataclass(frozen=True, slots=True)
class Stream(Generic[ResultType]):
    receipt: Receipt
    _events: Iterator[ResultType]

    def __iter__(self) -> Iterator[ResultType]:
        return self._events
