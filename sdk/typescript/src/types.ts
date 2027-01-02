import type { ComputeTargetAttempt } from "./trace.js";
import type { ChatLogprobs, ChatProviderRouting } from "./compatible-chat.js";
import type { RerankImageDocument } from "./rerank.js";
import type { Transcript, TranscriptionTimestampGranularity } from "./audio.js";
import type { CodingBenchmarkEvidence, CodingBenchmarkRequirement } from "./benchmarks.js";

/** Provider ID declared in the gateway catalog. */
export type Provider = string;

export interface PromptCacheRates {
  usd_nanos_per_1000_input_tokens: number;
  usd_nanos_per_1000_cached_input_tokens?: number;
  usd_nanos_per_1000_cache_write_tokens?: number;
}

export interface PromptCacheCost {
  rates: PromptCacheRates;
  read_savings_usd_nanos?: string;
  write_premium_usd_nanos?: string;
  net_savings_usd_nanos?: string;
}

/** Private application labels retained by TokenCraft with the request. */
export type RequestMetadata = Record<string, string>;

export interface RequestMetadataView {
  metadata: RequestMetadata;
  expires_at?: string;
}

export type OperationKind = "text_to_image" | "image_edit" | "text_to_video" | "image_to_video"
  | "text_to_audio" | "text_to_mesh" | "chat" | "speech_synthesis" | "transcription" | "embeddings" | "rerank" | "web_search" | "web_fetch" | "chat_batch";
export type AssetRole = "text" | "source_image" | "mask" | "first_frame" | "last_frame"
  | "reference_image" | "reference_audio" | "reference_video" | "document";
export type OperationFeature = "tool_calls" | "structured_output" | "text_output" | "image_output" | "audio_output" | "prompt_cache_key"
  | "frequency_penalty" | "presence_penalty" | "seed" | "logprobs" | "top_logprobs"
  | "transcription_segment_timestamps" | "transcription_word_timestamps" | "image_previews" | "rerank_images";
export type OutputFormat = "json" | "png" | "svg" | "jpeg" | "webp" | "gif" | "mp4" | "webm" | "wav" | "mp3" | "glb";
export type OutputQuality = "low" | "standard" | "high";
export type ImageBackground = "transparent" | "opaque";
export type Dimensions = { width: number; height: number };
export type Animation = { frame_count: number; frame_duration_ms: number };
export type AnimationLimits = { max_frame_count: number; max_frame_duration_ms: number };

export interface OutputOptions {
  format?: OutputFormat;
  quality?: OutputQuality;
  dimensions?: Dimensions;
  style?: string;
  background?: ImageBackground;
  output_compression?: number;
  animation?: Animation;
  seed?: number;
}

export interface AssetReference {
  kind: AssetRole;
  source:
    | { type: "upload"; id: string }
    | { type: "artifact"; request_id: string; slot: number }
    /** Extract text locally from a private PDF upload in the chat document role. */
    | { type: "pdf_text"; id: string }
    /** Recognize text in a scanned private PDF upload using local OCR. */
    | { type: "pdf_ocr"; id: string };
}

export interface GenerationAsset {
  id: string;
  content_type: string;
  byte_length: number;
  sha256: string;
  expires_at: string;
  retained_at?: string;
  image_width?: number;
  image_height?: number;
}

export interface AssetInventoryOptions extends CallOptions {
  clientRef?: string;
  before?: string;
  limit?: number;
  includeRetired?: boolean;
  retainedOnly?: boolean;
}

export interface AssetInventoryEntry extends Omit<GenerationAsset, "sha256"> {
  retired_at: string | null;
}

export interface AssetInventoryPage {
  client_ref: string | null;
  items: AssetInventoryEntry[];
  next_before: string | null;
}

export interface OperationInput {
  kind: OperationKind;
  assets?: AssetReference[];
  output?: OutputOptions;
  features?: OperationFeature[];
  /** Exact voice for a speech synthesis quote. */
  speech_voice?: string;
}

export interface OperationCapability {
  kind: OperationKind;
  inputs?: Partial<Record<AssetRole, { media_types: string[]; min_count: number; max_count: number; max_bytes: number; dimensions?: Dimensions[] }>>;
  output: { formats?: OutputFormat[]; qualities?: OutputQuality[]; dimensions?: Dimensions[]; styles?: string[]; backgrounds?: ImageBackground[]; compression_formats?: OutputFormat[]; animation?: AnimationLimits; seed?: boolean };
  /** Maximum image output count for one request, if declared by the offer. */
  max_output_count?: number;
  features?: OperationFeature[];
  speech_voices?: string[];
  transcription_language_hints?: string[];
}

export type Pricing =
  | { kind: "image"; usd_nanos_per_image: number; aspect_ratios: string[] }
  | { kind: "video"; usd_nanos_per_second: number; durations_seconds: number[]; aspect_ratios: string[]; resolution: string }
  | { kind: "audio"; usd_nanos_per_second: number; durations_seconds: number[]; format: string }
  | { kind: "mesh"; usd_nanos_per_mesh: number; format: string }
  | { kind: "text"; usd_nanos_per_1000_input_tokens: number; usd_nanos_per_1000_output_tokens: number }
  | { kind: "inference"; operation: InferenceOperation; unit: InferenceUnit; usd_nanos_per_unit: number; max_units: number };

export type InferenceOperation = "speech_synthesis" | "transcription" | "embeddings" | "rerank" | "web_search" | "web_fetch" | "chat_batch";
export type InferenceUnit = "characters" | "audio_bytes" | "text_bytes" | "documents" | "search_requests" | "fetch_requests" | "token_budget";

export interface DataHandling {
  processing_regions?: string[];
  retention_seconds?: number;
  retention_purpose?: RetentionPurpose;
  training_use?: TrainingUse;
  assurance?: ProviderAssurance;
}

export type ReviewedDataField = "processing_regions" | "retention" | "training";
export type AssuranceStatus = "missing" | "current" | "expired" | "withdrawn";
export interface ProviderAssurance {
  reviewed_on: string;
  expires_on: string;
  reviewed_fields: ReviewedDataField[];
  evidence_url: string;
  withdrawn?: boolean;
}

export type TrainingUse = "allowed" | "not_allowed";
export type RetentionPurpose = "abuse_prevention_only" | "general_purpose";
export type RetentionTier = "zero" | RetentionPurpose | "unknown";

export interface DataRequirements {
  allowed_regions?: string[];
  max_retention_seconds?: number;
  require_no_training?: boolean;
  require_abuse_prevention_only?: boolean;
  require_current_assurance?: boolean;
}

export type ServiceTier = "default" | "flex" | "priority" | "ultrafast";
export type ServiceTierRequest = ServiceTier | "fast";

export interface ProjectProviderDirectory {
  account_id: string;
  project_id: string;
  client_ref: string | null;
  catalog_revision: string;
  cell_processing_regions?: string[];
  data_requirements: DataRequirements;
  offers: ProjectProviderOffer[];
}

export interface ProjectProviderOffer {
  offer_id: string;
  model: string;
  provider: Provider;
  adapter: "mock" | "openrouter_chat" | "fal_queue" | "kinovi_queue" | "openai_compatible_chat" | "connector_queue";
  service_tier: ServiceTier;
  consumer_funding_required: boolean;
  data_handling?: DataHandling;
  retention_tier?: RetentionTier;
  assurance_status?: AssuranceStatus;
  data_policy: "no_requirements" | "meets_requirements" | "region_unmet" | "retention_unmet" | "retention_purpose_unmet" | "training_unmet" | "assurance_unmet";
}

export type ReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type ChatQuantization = "int4" | "int8" | "fp4" | "mxfp4" | "nvfp4" | "fp6" | "fp8" | "mxfp8" | "fp16" | "bf16" | "fp32";

export interface OfferReasoning {
  supported_efforts: ReasoningEffort[];
  budget?: { dialect: "gemini_openai"; min_tokens: number; max_tokens: number };
}

export interface ChatLimits {
  context_length?: number;
  max_completion_tokens?: number;
}

export interface Offer {
  id: string;
  model: string;
  provider: Provider;
  service_tier?: ServiceTier;
  reasoning?: OfferReasoning;
  chat_limits?: ChatLimits;
  quantization?: ChatQuantization;
  /** Older gateways may omit this flag. */
  fixture?: boolean;
  pricing: Pricing;
  prompt_cache_rates?: PromptCacheRates;
  data_handling?: DataHandling;
  capabilities?: OperationCapability[];
  image_edit?: boolean;
}

/** The public preset used to create a local offer. */
export interface ArtCraftReference {
  offer_id: string;
  revision: string;
  sha256: string;
  public_key_sha256?: string;
}

/** Source and validity window of the reviewed rate applied to a quote. */
export interface RateEvidence {
  source_url: string;
  observed_at: string;
  valid_until: string;
}

export interface Catalog {
  revision: string;
  base_revision?: string;
  rate_valid_until?: Record<string, string>;
  offers: Offer[];
  cell_processing_regions?: string[];
}

export interface ModelCatalog {
  revision: string;
  models: CatalogModel[];
  /** Provider IDs available to the project. Public catalogs and older gateways omit this list. */
  providers?: Provider[];
  total_count?: number;
  price_sort_at?: string;
}

export interface ModelMetadata {
  author?: string;
  family?: string;
}

export interface CatalogModel {
  id: string;
  model_metadata?: ModelMetadata;
  resolved_model?: string;
  retire_at?: string;
  chat_price?: ChatCatalogPrice;
  image: boolean;
  text: boolean;
  aspect_ratios: string[];
  image_edit_aspect_ratios?: string[];
  video?: VideoCapability[];
  audio?: { durations_seconds: number[]; format: string }[];
  mesh_formats?: string[];
  capabilities?: OperationCapability[];
  /** Workload presets from offers that support the named operation. */
  operation_workloads?: Partial<Record<OperationKind, OperationWorkload[]>>;
  /** Input constraints, outputs, and workload presets supported together by an offer. */
  operation_profiles?: Partial<Record<OperationKind, OperationProfile[]>>;
}

export interface OperationProfile {
  capability: OperationCapability;
  workload: OperationWorkload;
}

export interface VideoCapability {
  durations_seconds: number[];
  aspect_ratios: string[];
  resolution: string;
}

/** The video variant keeps one offer's ratios, durations, and resolution together. */
export type OperationWorkload =
  | { kind: "image"; aspect_ratios: string[] }
  | ({ kind: "video" } & VideoCapability);

export type ModelInputModality = "text" | "image" | "audio" | "video" | "file";
export type ModelOutputModality = "text" | "image" | "audio" | "video" | "mesh" | "embeddings" | "rerank";
export type ModelDiscoverySort = "id" | "context-high-to-low" | "pricing-low-to-high" | "pricing-high-to-low";
export type ModelSupportedParameter = "tools" | "tool_choice" | "parallel_tool_calls" | "response_format"
  | "reasoning" | "reasoning_effort" | "reasoning_max_tokens" | "modalities" | "audio" | "max_tokens" | "max_completion_tokens" | "prompt_cache_key"
  | "frequency_penalty" | "presence_penalty" | "seed" | "logprobs" | "top_logprobs";

export interface ModelListOptions extends CallOptions {
  scope?: "public" | "project";
  /** Case-insensitive substring of the catalog model alias. */
  q?: string;
  /** Require every selected input on the same offer capability. */
  inputModalities?: readonly ModelInputModality[];
  /** Match any selected output, or omit for every modality. */
  outputModalities?: readonly ModelOutputModality[];
  operation?: OperationKind;
  /** Require every selected feature on the same offer capability. */
  features?: readonly OperationFeature[];
  provider?: Provider;
  /** Match any of these exact reviewed author IDs. */
  modelAuthors?: readonly string[];
  /** Match one exact reviewed model family ID. */
  arch?: string;
  /** Exact native region ID. All declared processing locations must be in that region. */
  region?: string;
  /** True requires declared zero retention; false requires a declared positive bound. */
  zdr?: boolean;
  retentionTier?: RetentionTier;
  /** Require this declared total context and the other filters on the same offer. */
  context?: number;
  minCompletionTokens?: number;
  supportedParameters?: readonly ModelSupportedParameter[];
  quantizations?: readonly ChatQuantization[];
  sort?: ModelDiscoverySort;
  limit?: number;
  offset?: number;
}

export interface CompatibleModelArchitecture {
  input_modalities: ModelInputModality[];
  output_modalities: ModelOutputModality[];
}

export interface CompatibleChatOffer {
  offer_id: string;
  provider: Provider;
  service_tier: ServiceTier;
  architecture: CompatibleModelArchitecture;
  chat_limits?: ChatLimits;
  quantization?: ChatQuantization;
  data_handling?: DataHandling;
  supported_parameters?: ModelSupportedParameter[];
}

export interface CompatibleModel {
  id: string;
  model_metadata?: ModelMetadata;
  object: "model";
  created: number;
  owned_by: string;
  resolved_model?: string;
  expiration_date?: string;
  architecture?: CompatibleModelArchitecture;
  operations?: OperationKind[];
  context_length?: number;
  max_completion_tokens?: number;
  supported_parameters?: ModelSupportedParameter[];
  chat_offers?: CompatibleChatOffer[];
  chat_price?: ChatCatalogPrice;
  links?: { offers: string };
}

/** The single offer used to rank the model by the average of its two exact rates. */
export interface ChatCatalogPrice {
  offer_id: string;
  provider: Provider;
  service_tier: ServiceTier;
  usd_nanos_per_1000_input_tokens: number;
  usd_nanos_per_1000_output_tokens: number;
  rate_evidence?: RateEvidence;
  data_handling?: DataHandling;
}

export interface CompatibleModels {
  object: "list";
  data: CompatibleModel[];
  total_count?: number;
  price_sort_at?: string;
}

export interface ModelOffers {
  model: string;
  model_metadata?: ModelMetadata;
  catalog_revision: string;
  offers: ModelOffer[];
}

export interface ModelOffer {
  id: string;
  model_metadata?: ModelMetadata;
  provider: Provider;
  model?: string;
  service_tier?: ServiceTier;
  reasoning?: OfferReasoning;
  chat_limits?: ChatLimits;
  quantization?: ChatQuantization;
  zero_rated?: boolean;
  coding_priority?: number;
  fixture: boolean;
  consumer_funding_required: boolean;
  pricing: Pricing;
  capabilities: OperationCapability[];
  data_handling?: DataHandling;
  rate_observed_at?: string;
  rate_valid_until?: string;
}

export type EndpointPerformanceRange = "24h" | "7d" | "30d";
export type EndpointLatencyBasis = "provider_send_to_completion" | "provider_acceptance_to_completion";

export interface PerformanceEndpoint {
  model: string;
  offer_id: string;
  provider: Provider;
  service_tier: ServiceTier;
  latency_basis: EndpointLatencyBasis;
}

export interface PerformanceEndpointInventory {
  endpoints: PerformanceEndpoint[];
}

export interface EndpointLatency {
  samples: number;
  p50_ms: number | null;
  p90_ms: number | null;
}

export interface EndpointThroughput {
  samples: number;
  p10_tokens_per_second: number | null;
  p50_tokens_per_second: number | null;
}

export interface ToolQualityEvidence {
  samples: number;
  valid: number;
  malformed_arguments: number;
  unknown_tool: number;
  contract_violation: number;
  valid_bps?: number;
}

export interface EndpointPerformanceBucket {
  start: string;
  end: string;
  samples: number;
  succeeded: number;
  failed: number;
  unconfirmed: number;
  truncated: boolean;
  completion: EndpointLatency;
  first_output: EndpointLatency;
  throughput: EndpointThroughput;
  tool_quality?: ToolQualityEvidence & { truncated: boolean };
}

export interface EndpointPerformance extends PerformanceEndpoint {
  resolved_model?: string;
  range: EndpointPerformanceRange;
  interval: "hour" | "day";
  from: string;
  to: string;
  observed_at: string;
  sample_limit_per_bucket: number;
  minimum_tail_samples: number;
  buckets: EndpointPerformanceBucket[];
}

export interface PerformanceScopeOptions extends CallOptions {
  clientRef?: string;
}

export interface EndpointPerformanceOptions extends PerformanceScopeOptions {
  range?: EndpointPerformanceRange;
}

export type Workload =
  | { kind: "image"; count: number; aspect_ratio: string; max_relative_error_bps?: number | null }
  | { kind: "video"; duration_seconds: number; aspect_ratio: string; resolution: string; max_relative_error_bps?: number | null }
  | { kind: "audio"; duration_seconds: number; format: string }
  | { kind: "mesh"; format: string }
  | { kind: "text"; max_input_tokens: number; max_output_tokens: number }
  | { kind: "inference"; operation: InferenceOperation; units: number; results?: number; dimensions?: number;
    timestamp_granularities?: readonly TranscriptionTimestampGranularity[]; batch_order_sha256?: string };

export interface OfferThresholds {
  min_success_rate_bps?: number;
  max_median_latency_ms?: number;
}

export interface QuoteInput {
  service_tier?: ServiceTierRequest;
  reasoning_effort?: ReasoningEffort;
  reasoning_max_tokens?: number;
  coding_benchmark?: CodingBenchmarkRequirement;
  model: string;
  min_quality?: number;
  min_usage_accounts?: number;
  workload: Workload;
  provider?: Provider | null;
  preferred_providers?: Provider[] | null;
  /** Ordered same-model alternatives approved for a scoped native quote. */
  fallback_offer_ids?: string[];
  offer_thresholds?: OfferThresholds;
  max_total_usd_nanos?: number | null;
  data_requirements?: DataRequirements;
  operation?: OperationInput;
}

export type PolicySetting<T = number> = {
  value: T;
  source: "request" | "model_default" | "organization_default" | "project_default"
    | "organization_limit" | "project_limit" | "organization_offer" | "project_offer";
};

export type RouteRanking = "price" | "recent_reliability" | "cost_per_completion";
export type ProjectChatSortSource = "project_default" | "project_requirement" | "request_preference";
export interface ProjectChatSortDecision {
  sort: NonNullable<ChatProviderRouting["sort"]>;
  source: ProjectChatSortSource;
}

export interface CostEvidence {
  settled: number;
  settled_usd_nanos: string | null;
}

export interface ChatPerformanceEvidence {
  completion: { samples: number; p90_ms: number | null };
  first_output: { samples: number; p90_ms: number | null };
  throughput: { samples: number; p10_tokens_per_second: number | null; p50_tokens_per_second: number | null };
}

export interface ChatBalancedRouteScore {
  score_bps: number;
  price_penalty_bps: number;
  latency_metric?: "first_output_p90" | "completion_p90";
  latency_penalty_bps?: number;
  throughput_penalty_bps?: number;
  reliability_penalty_bps?: number;
}

export interface OfferPerformance {
  samples: number;
  succeeded: number;
  unconfirmed: number;
  median_ms: number | null;
  latency_basis?: "provider_send_to_completion";
  cost?: CostEvidence;
  chat?: ChatPerformanceEvidence;
  balanced?: ChatBalancedRouteScore;
}

export interface PerformanceWindow {
  window_days: number;
  minimum_samples: number;
  maximum_samples: number;
  effective_cost_fallback?: EffectiveCostFallback;
  applied: boolean;
  targets_outcome?: ChatPerformanceTargetsOutcome;
}

export type EffectiveCostFallback = "incomparable_workload" | "too_few_comparable_offers" | "too_many_comparable_offers"
  | "unverified_binding" | "missing_reviewed_cache_rates" | "insufficient_usage_evidence";

export interface EffectiveCostEvidence {
  list_estimate_usd_nanos: number;
  samples?: number;
  p90_estimated_usd_nanos?: number;
}

export interface ChatPerformanceTargets {
  max_first_output_p90_ms?: number;
  min_throughput_p10_tokens_per_second?: number;
}

export type ChatPerformanceTargetsOutcome = "met" | "no_match" | "insufficient_evidence";

export interface Candidate {
  offer_id: string;
  model?: string;
  provider: Provider;
  service_tier?: ServiceTier;
  self_hosted?: boolean;
  output_size?: { width: number; height: number };
  data_handling?: DataHandling;
  chat_limits?: ChatLimits;
  quantization?: ChatQuantization;
  artcraft_reference?: ArtCraftReference;
  reason: "eligible" | "provider_excluded" | "provider_policy_excluded" | "model_retired" | "service_tier_excluded" | "reasoning_effort_unsupported" | "reasoning_budget_unsupported"
    | "quantization_unsupported" | "provider_unit_price_exceeded" | "context_length_exceeded" | "max_completion_tokens_exceeded"
    | "provider_region_unmet" | "provider_retention_unmet" | "provider_retention_purpose_unmet" | "provider_training_unmet" | "provider_assurance_unmet" | "workload_unsupported" | "operation_unsupported"
    | "aspect_ratio_unsupported" | "above_cost_cap" | "price_stale" | "queue_cooling_down" | "offer_dispatch_held" | "provider_credential_unavailable"
    | "provider_credential_model_excluded"
    | "insufficient_model_ratings" | "below_model_quality" | "below_model_usage"
    | "coding_benchmark_unavailable" | "below_coding_score"
    | "insufficient_offer_evidence" | "below_offer_success_rate" | "above_offer_median_latency";
  estimated_usd_nanos: number | null;
  catalog_rate_status?: "unverified" | "verified";
  applied_aspect_ratio: string | null;
  offer_tolerance?: PolicySetting;
  rate_evidence?: RateEvidence;
  /** Deadline returned by public quotes without the operator's source. */
  rate_valid_until?: string;
  preference_rank?: number;
  coding_priority?: number;
  coding_benchmark?: CodingBenchmarkEvidence;
  prompt_cache_rates?: PromptCacheRates;
  effective_cost?: EffectiveCostEvidence;
  available_after?: string;
  model_retire_at?: string;
  performance?: OfferPerformance;
  tool_quality?: ToolQualityEvidence;
  capability?: OperationCapability;
  applied_output?: OutputOptions;
}

export interface ChatOptions {
  temperature?: number;
  top_p?: number;
  frequency_penalty?: number;
  presence_penalty?: number;
  seed?: number;
}

export interface ModelCommunityRating {
  model: string;
  average_rating: number;
  rating_count: number;
}

export interface AppliedChatContextCompression {
  messages_dropped: number;
  original_input_token_bound: number;
  sent_input_token_bound: number;
}

export type ChatRoutingShortcut = "floor" | "nitro";

export interface Quote {
  id: string;
  expires_at?: string;
  catalog_revision: string;
  input: QuoteInput;
  currency: "USD";
  selected_offer_id: string | null;
  pinned_offer_id?: string;
  profile?: "native" | "queue_media" | "chat";
  image_edit?: boolean;
  candidates: Candidate[];
  /** Public community reviews summarized for the quoted model. */
  model_rating?: ModelCommunityRating;
  other_supported_offers?: Candidate[];
  fallback_max_estimated_usd_nanos?: number;
  chat_options?: ChatOptions;
  /** Exact saved configuration used by a compatible request. */
  chat_preset?: { slug: string; revision: number };
  chat_routing_shortcut?: ChatRoutingShortcut;
  context_compression?: AppliedChatContextCompression;
  tool_result_clipping?: import("./compatible-chat.js").ChatToolResultClipping;
  /** Model aliases the compatible request supplied in priority order. */
  model_order?: string[];
  performance_window?: PerformanceWindow;
  routing?: {
    organization_revision: number;
    data_requirements?: DataRequirements;
    cell_processing_regions?: string[];
    project_revision: number;
    principal_guardrail?: boolean;
    credential_guardrail?: boolean;
    cost_cap: PolicySetting | null;
    aspect_ratio_tolerance: PolicySetting | null;
    provider_limits?: { organization: boolean; project: boolean };
    provider_preference?: PolicySetting<Provider[]>;
    route_ranking?: PolicySetting<RouteRanking>;
    /** Configured project chat sort and its precedence for this request. */
    chat_provider_sort?: ProjectChatSortDecision | null;
    min_quality?: PolicySetting;
    min_usage_accounts?: PolicySetting;
  };
}

export interface CallOptions {
  signal?: AbortSignal;
}

export interface ClientOptions {
  baseUrl: string | URL;
  apiKey?: string;
  timeoutMs?: number;
  /** Total attempts for native submissions and workflow invocations, including the first. Defaults to 1. */
  submitMaxAttempts?: number;
  /**
   * Total attempts for artifact and workflow output downloads, including the first. Defaults to 1.
   * Retries cover interrupted transfers and HTTP 429 or 503 with a valid Retry-After.
   */
  downloadMaxAttempts?: number;
  /** Total attempts for a Usage page, including the first. Defaults to 1.
   * Retries require HTTP 429 or 503 with a valid Retry-After.
   */
  usageMaxAttempts?: number;
  fetch?: typeof fetch;
}

export interface QuoteOptions extends CallOptions {
  scope?: "public" | "project";
  clientRef?: string;
  offerId?: string;
}

export type ProviderAttemptState =
  | "rate_limited" | "queued" | "dispatching" | "acknowledged"
  | "succeeded" | "failed" | "canceled" | "outcome_unconfirmed";

export type ProviderAttempt = {
  offer_id: string;
  provider: Provider | null;
  adapter?: string;
  state: ProviderAttemptState;
  step_id: string;
  catalog_model?: string;
  requested_model?: string;
  reported_model?: string;
  correlation_id?: string;
  acknowledged_at?: string;
  compute_attempts?: ComputeTargetAttempt[];
};

export type ProviderPath = {
  admitted_offer_id: string | null;
  attempts: ProviderAttempt[];
  downstream?: { status: "reported"; provider: string } | { status: "pending" | "not_disclosed" };
};

export interface RoutePreviewOptions extends CallOptions {
  maxTotalUsdNanos?: number;
  preferredProviders?: Provider[];
}

export interface RoutePreview {
  observed_at: string;
  recorded: Quote;
  current: Quote | null;
  unavailable_reason?: "pinned_offer_unavailable" | "workload_unavailable";
}

export type ChatContentPart =
  | { type: "text"; text: string }
  | { type: "asset"; asset: AssetReference };

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string | ChatContentPart[];
}

export interface SubmitOptions extends CallOptions {
  idempotencyKey: string;
  /** W3C traceparent from the caller's active span. */
  traceparent?: string;
  clientRef?: string;
  appRef?: string;
  webhookSubscriptionId?: string;
  /** Quote the same ordered scoped asset references and use them in user messages. */
  messages?: ChatMessage[];
  imagePrompt?: string;
  videoPrompt?: string;
  audioPrompt?: string;
  meshPrompt?: string;
  chatOptions?: ChatOptions;
}

export type InferenceInput =
  | { type: "speech_synthesis"; text: string; voice: string }
  | { type: "transcription"; audio: AssetReference["source"]; byte_length: number; language?: string;
    timestamp_granularities?: readonly TranscriptionTimestampGranularity[] }
  | { type: "embeddings"; input: string[]; dimensions?: number }
  | { type: "rerank"; query: string; documents: (string | RerankImageDocument)[]; top_n?: number }
  | ({ type: "web_search" } & WebSearchQuery)
  | { type: "web_fetch"; url: string }
  | { type: "chat_batch"; rows: readonly ProviderChatBatchRow[] };

export interface WebSearchQuery {
  query: string;
  max_results?: number;
  include_domains?: string[];
  exclude_domains?: string[];
}

export interface WebSearchRequest extends WebSearchQuery {
  model: string;
  offer_id: string;
  max_total_usd_nanos?: number;
  data_requirements?: DataRequirements;
}

export interface WebSearchHit {
  url: string;
  title?: string;
  highlights: string[];
}

export interface WebSearchInferenceResult {
  type: "web_search";
  results: WebSearchHit[];
}

export interface WebSearchProviderResult {
  result: { inference: WebSearchInferenceResult };
  expires_at: string;
}

export interface WebFetchRequest {
  model: string;
  offer_id: string;
  url: string;
  quote_id?: string;
  max_total_usd_nanos?: number;
  data_requirements?: DataRequirements;
}

export interface WebFetchPage {
  url: string;
  title?: string;
  text: string;
  truncated: boolean;
  source: "cached";
}

export interface WebFetchInferenceResult { type: "web_fetch"; page: WebFetchPage | null }
export interface WebFetchProviderResult { result: { inference: WebFetchInferenceResult }; expires_at: string }

export interface ProviderChatBatchRow {
  custom_id: string;
  prompt: string;
  max_output_tokens: number;
}

export interface InferenceRequest {
  model: string;
  input: InferenceInput;
  quote_id?: string;
  pinned_offer_id?: string;
  max_total_usd_nanos?: number;
  preferred_providers?: Provider[];
  /** Ordered alternatives already approved by the signed native quote. */
  fallback_offer_ids?: string[];
  data_requirements?: DataRequirements;
}

export type InferenceOptions = Pick<SubmitOptions,
  "idempotencyKey" | "traceparent" | "clientRef" | "appRef" | "webhookSubscriptionId" | "signal">;

export interface InferenceBatch {
  id: string;
  created_at: string;
  item_count: number;
  status: "submitting" | "in_progress" | "completed";
  status_url: string;
  items: Array<{ ordinal: number; request_id: string | null; status: RequestStatus | null; error_code: string | null }>;
}

export interface Receipt {
  id: string;
  project_id: string;
  status_url: string;
  context_compression?: AppliedChatContextCompression;
  tool_result_clipping?: import("./compatible-chat.js").ChatToolResultClipping;
}

export type RequestStatus = "queued" | "running" | "succeeded" | "canceled" | "failed" | "awaiting_reconciliation";
export type RequestEventKind = "accepted" | "mock_provider_submitted" | "mock_provider_completed" | "canceled"
  | "provider_submit_started" | "provider_completed" | "provider_failed" | "provider_outcome_unconfirmed"
  | "provider_reconciled";

export interface RequestEvent {
  sequence: number;
  kind: RequestEventKind;
  at: string;
}

export interface RequestEvents {
  id: string;
  events: RequestEvent[];
}

export interface TraceCorrelation {
  trace_id: string;
  admission_span_id: string;
  caller_trace_id?: string;
  caller_span_id?: string;
}

export interface RequestTrace extends RequestEvents {
  correlation?: TraceCorrelation;
  project_id: string;
  client_ref: string | null;
  api_key_ref?: string;
  credential_id?: string;
  app_ref?: string;
  provider?: Provider;
  /** Active catalog alias for a compatible chat model chain. */
  active_model?: string;
  cost_state?: CostState;
  webhook_subscription_id?: string;
  provider_handle: string | null;
  status: RequestStatus;
  quote: Quote;
  mock_reported_usd_nanos: number | null;
  mock_result:
    | { kind: "image"; count: number; aspect_ratio: string }
    | { kind: "video"; duration_seconds: number; aspect_ratio: string; resolution: string }
    | { kind: "audio"; duration_seconds: number; format: string }
    | { kind: "mesh"; format: string }
    | { kind: "text"; text: string }
    | null;
  upstream?: {
    response_healing?: import("./compatible-chat.js").ChatResponseHealingOutcome;
    adapter: string;
    requested_model: string | null;
    reported_model: string | null;
    reported_provider: string | null;
    finish_reason: string | null;
    error_code: string | null;
    result_expires_at: string | null;
    input_tokens: number | null;
    output_tokens: number | null;
    image_usage?: import("./images.js").ImageTokenUsage;
    reasoning_tokens?: number;
    cached_input_tokens?: number;
    cache_write_input_tokens?: number;
    prompt_cache_cost?: PromptCacheCost;
    reported_usd_nanos: string | null;
    provider_charge?: { unit: string; quantity: string; observed_at: string };
    accepted_at?: string;
    queue_state?: "in_queue" | "in_progress" | "completed";
    callback_received_at?: string;
    callback_recovered_from?: string;
    callback_reconciled_at?: string;
    credential_version?: number;
    credential_scope?: "organization" | "project";
    stream_started_at?: string;
    stream_detached_at?: string;
  };
  supplier_settlement?: { revision: number; amount_usd_nanos: string; recorded_at: string };
}

export interface ChatSourceCitation {
  url: string;
  title: string;
  /** Zero-based Unicode scalar offset into the assistant text. */
  start_index: number;
  /** Exclusive Unicode scalar offset into the assistant text. */
  end_index: number;
}

export interface ChatResult {
  text: string;
  finish_reason: string | null;
  logprobs?: ChatLogprobs;
  citations?: ChatSourceCitation[];
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  images?: Array<{
    type: "image_url";
    image_url: { url: string };
    index?: number;
  }>;
  audio?: { id?: string; data?: string; transcript?: string; expires_at?: number };
}

export interface ProviderResult {
  result: ChatResult;
  expires_at: string;
}

export type InferenceResult =
  | ({ type: "transcription" } & Transcript)
  | { type: "embeddings"; embeddings: number[][]; usage?: import("./embeddings.js").EmbeddingUsage }
  | { type: "rerank"; ranking: Array<{ index: number; score: number }> }
  | WebSearchInferenceResult
  | WebFetchInferenceResult
  | { type: "chat_batch"; rows: ProviderChatBatchRowResult[] };

export type ProviderChatBatchRowResult = { custom_id: string } & (
  | { status: "succeeded"; text: string; finish_reason: "stop" | "length" | "content_filter" }
  | { status: "failed"; code: "provider_rejected" | "provider_failed" | "result_unavailable" }
  | { status: "canceled" | "expired" }
);

export type InferenceProviderResult = AudioProviderResult | {
  result: { inference: InferenceResult };
  expires_at: string;
};

export interface ImageProviderResult {
  result: { images: ImageOutput[] };
  expires_at: string;
}

export interface VideoProviderResult {
  result: { video: VideoOutput };
  expires_at: string;
}

export interface VideoOutput extends ImageOutput {
  duration_ms: number;
  provider_reported_seed?: number;
  artifact: NonNullable<ImageOutput["artifact"]>;
}

export interface AudioProviderResult {
  result: { audio: AudioOutput };
  expires_at: string;
}

export interface AudioOutput {
  url: string;
  content_type: string;
  duration_ms: number;
  sample_rate_hz: number;
  channels: number;
  artifact: NonNullable<ImageOutput["artifact"]>;
}

export interface MeshProviderResult {
  result: { mesh: MeshOutput };
  expires_at: string;
}

export interface MeshOutput {
  url: string;
  content_type: string;
  mesh_count: number;
  primitive_count: number;
  artifact: NonNullable<ImageOutput["artifact"]>;
}

export interface ArtifactRef {
  slot: number;
  byte_length: number;
  sha256: string;
}

export interface ImageOutput {
  url: string;
  width: number;
  height: number;
  content_type: string;
  artifact?: ArtifactRef;
  /** Verified against the delivered animation bytes. */
  animation?: Animation;
}

export interface WaitOptions extends CallOptions {
  timeoutMs?: number;
  pollIntervalMs?: number;
}

interface ScopedListOptions extends CallOptions {
  clientRef?: string;
  after?: string;
}

export type CostState = "estimated" | "mock_reported" | "provider_reported" | "supplier_settled";

export type RequestDiagnostic = "warnings" | "failed_or_warning";

export interface ListOptions extends ScopedListOptions {
  /** Stable service principal or account API key. */
  apiKeyRef?: string;
  /** Exact credential that originally admitted the request. */
  credentialId?: string;
  /** Only requests without API key attribution. */
  apiKeyUnattributed?: boolean;
  /** Exact gateway or caller trace ID. */
  traceId?: string;
  appRef?: string;
  /** Only requests without an application reference. */
  appUnattributed?: boolean;
  /** Only requests without a client reference. */
  clientUnattributed?: boolean;
  model?: string;
  /** Match the stored model ID exactly, including when it has a catalog alias. */
  exactModel?: boolean;
  provider?: Provider;
  status?: RequestStatus;
  costState?: CostState;
  diagnostic?: RequestDiagnostic;
  /** Inclusive UTC date in YYYY-MM-DD format. */
  from?: string;
  /** Exclusive UTC date in YYYY-MM-DD format. */
  to?: string;
}

export interface RequestPage {
  requests: RequestTrace[];
  next_after: string | null;
  diagnostic?: RequestDiagnostic;
}

export type RequestHistogramOptions = Omit<ListOptions, "after">;

export type RequestHistogramDay = Record<RequestStatus, number> & { day: string; total: number };

export interface RequestHistogram {
  project_id: string;
  client_ref: string | null;
  from: string;
  to: string;
  total: number;
  buckets: RequestHistogramDay[];
}

export interface CatalogReleaseOptions extends CallOptions {
  before?: number;
  limit?: number;
}

export interface ModelRetirementSchedule {
  catalog_revision: string;
  checked_at: string;
  retirements: ModelRetirement[];
}

export interface ModelRetirement {
  model: string;
  retire_at: string;
  retired: boolean;
  replacement_model?: string;
  aliases: string[];
}

export type ModelRetirementImpactRange = "7d" | "30d";
export interface ModelRetirementImpactOptions extends CallOptions {
  range?: ModelRetirementImpactRange;
  clientRef?: string;
}
export interface ModelRetirementImpact {
  account_id: string;
  project_id: string;
  client_ref: string | null;
  catalog_revision: string;
  retirement: ModelRetirement;
  range: ModelRetirementImpactRange;
  from: string;
  to: string;
  as_of: string;
  requests: number;
  last_admitted_at: string | null;
  send_authorized_requests: number | null;
  last_send_authorized_at: string | null;
  truncated: boolean;
}

export interface ObservedCatalogRelease {
  sequence: number;
  observed_at: string;
}

export interface CatalogRelease extends ObservedCatalogRelease {
  previous_sequence: number;
  added_models: string[];
  retired_models: string[];
  alias_promotions: { alias: string; previous_model: string; model: string }[];
}

export interface CatalogReleaseFeed {
  enabled: boolean;
  latest: ObservedCatalogRelease | null;
  releases: CatalogRelease[];
  next_before: number | null;
  /** Public RSS path on the configured gateway, when available. */
  rss_path?: string;
}

export type UsageGroup = "provider" | "model" | "client" | "app" | "api_key" | "day";

export interface UsageOptions extends ScopedListOptions {
  appRef?: string;
  /** Stable service principal or legacy account API key. */
  apiKeyRef?: string;
  /** Exact credential that originally admitted a request. */
  credentialId?: string;
  /** Maximum groups in a page. The gateway defaults to 50 and accepts 1 to 92. */
  limit?: number;
  from?: string;
  to?: string;
  groupBy?: UsageGroup;
  /** Optional distinct grouping dimension within each primary group. */
  secondaryGroupBy?: UsageGroup;
  model?: string;
  provider?: Provider;
}

/** Options for a complete CSV report in the calling key's authorized scope. */
export type UsageCsvOptions = Omit<UsageOptions, "after" | "limit">;

export type ResponseCacheActivityOptions = Omit<UsageCsvOptions, "groupBy" | "secondaryGroupBy">;

export interface ResponseCacheActivity {
  project_id: string;
  window: { from: string; to: string };
  as_of: string;
  /** Covered timestamps within the requested UTC date window, or null before instrumentation. */
  coverage: { from: string; to: string } | null;
  /** Recorded successful gateway replies. These counts can omit some observed traffic. */
  totals: { hits: number; coalesced: number } | null;
}

export interface UsageMetrics {
  requests: number;
  succeeded: number;
  canceled: number;
  failed: number;
  awaiting_reconciliation: number;
  in_progress: number;
  provider_requests: number;
  completed_outputs: number;
  estimated_usd_nanos: string;
  in_progress_estimated_usd_nanos: string;
  mock_reported_usd_nanos: string;
  provider_reported_usd_nanos: string | null;
  provider_reports_missing_cost: number;
  provider_charges?: ProviderChargeTotal[];
  supplier_settled_usd_nanos?: string | null;
  supplier_settled_requests?: number;
  provider_input_tokens: number | null;
  provider_output_tokens: number | null;
  provider_reasoning_tokens?: number;
  prompt_cache?: {
    requests: number;
    cached_input_tokens: number | null;
    cache_write_input_tokens: number | null;
  };
  avg_success_latency_ms: number | null;
}

export interface ProviderChargeTotal {
  provider: Provider;
  unit: string;
  quantity: string;
  observations: number;
}

export interface UsageReport {
  project_id: string;
  window: { from: string; to: string };
  as_of: string;
  source: "mock_provider" | "provider" | "mixed";
  currency: "USD";
  group_by: UsageGroup;
  secondary_group_by?: UsageGroup;
  client_ref: string | null;
  app_ref?: string;
  api_key_ref?: string;
  credential_id?: string;
  provider: Provider | null;
  model: string | null;
  totals: UsageMetrics;
  groups: (UsageMetrics & {
    key: string | null;
    key_label?: string;
    secondary_key?: string | null;
    secondary_key_label?: string;
  })[];
  next_after: string | null;
}

export type CurrentKey = {
  credential_id: string;
  api_key_ref: string;
  account_id: string;
  label: string;
  client_ref: string | null;
  scopes: string[];
  created_at: string;
  monthly_usage?: { window: { from: string; to: string }; as_of: string; currency: "USD"; totals: UsageMetrics };
  usage_windows?: CurrentKeyUsageWindows;
  budget?: CurrentKeyBudget;
} & (
  { kind: "project"; project_id: string; principal_id: string; expires_at: string }
  | { kind: "account"; project_id: string | null; principal_id: null; expires_at: string | null }
);

export interface CurrentKeyUsageWindows {
  as_of: string;
  currency: "USD";
  daily: CurrentKeyPeriodUsage & { window: { from: string; to: string } };
  weekly: CurrentKeyPeriodUsage & { window: { from: string; to: string } };
  monthly: CurrentKeyPeriodUsage & { window: { from: string; to: string } };
  lifetime: CurrentKeyPeriodUsage & { window: null };
}

export interface CurrentKeyPeriodUsage {
  window: { from: string; to: string } | null;
  totals: UsageMetrics;
  /** Only explicitly recorded funding modes, with an unclassified cohort when present. */
  funding?: Partial<Record<"managed_credits" | "provider_account" | "unclassified", CurrentKeyFundingUsage>>;
}

export interface CurrentKeyFundingUsage {
  requests: number;
  /** Sum of recorded estimates in exact USD nanodollars. */
  estimated_usd_nanos: string;
}

export type CredentialBudgetPeriod = "daily" | "weekly" | "monthly" | "lifetime";

export interface CurrentKeyBudget {
  limit_usd_nanos: number | null;
  period: CredentialBudgetPeriod;
  resets_at: string | null;
  reserved_usd_nanos?: string;
  remaining_usd_nanos?: string;
}

export interface WebhookEvent {
  id: string;
  schema_version: 1;
  type: "request.succeeded" | "request.canceled" | "request.failed";
  occurred_at: string;
  sequence: number;
  data: Record<string, unknown> & {
    request_id: string;
    project_id: string;
    status: "succeeded" | "canceled" | "failed";
    fetch_url: string;
    client_ref?: string | null;
  };
}

export type WorkflowWebhookStatus = "succeeded" | "failed" | "canceled" | "expired";

export interface BudgetWebhookEvent {
  id: string;
  type: "budget.threshold_reached";
  schema_version: 1;
  occurred_at: string;
  sequence: 1;
  data: {
    budget_alert_id: string;
    project_id: string;
    scope: "project" | "client" | "principal";
    subject_ref: string | null;
    period: "daily" | "weekly" | "monthly" | "lifetime";
    resets_at: string | null;
    threshold_percent: 80 | 100;
    limit_usd_nanos: string;
    reserved_usd_nanos: string;
  };
}

export interface WorkflowWebhookEvent {
  id: string;
  schema_version: 1;
  type: `workflow.run.${WorkflowWebhookStatus}`;
  occurred_at: string;
  sequence: number;
  data: {
    run_id: string;
    workflow_id: string;
    project_id: string;
    workflow_version: number;
    status: WorkflowWebhookStatus;
    fetch_url: string;
    /** The customer reference supplied when the published run was invoked. */
    client_ref?: string | null;
  };
}

export interface VerifyWebhookOptions {
  now?: number;
  toleranceSeconds?: number;
}
