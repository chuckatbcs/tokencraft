pub(crate) mod anthropic;
pub(super) mod auto_code;
pub(super) mod batch_input;
pub(super) mod citations;
pub(super) mod compression;
pub(super) mod error;
pub(super) mod model_routing;
pub(super) mod presets;
pub(super) mod prompt_cache_key;
pub(super) mod provider_routing;
pub(super) mod quantization;
pub(super) mod max_price;
pub(super) mod sampling;
pub(super) mod shortcuts;
pub(super) mod logprobs;
pub(crate) mod responses;
mod response_cache;
pub(super) mod response_healing;
mod routing_metadata;
pub(super) mod session_affinity;
pub(super) mod tool_quality;
pub(super) mod tool_result_limit;
pub(crate) mod tool_checks;
pub(super) mod zero_rated;
mod stream;

use std::{collections::BTreeMap, future::Future, pin::Pin, sync::Arc, time::Duration};

use axum::extract::{rejection::JsonRejection, FromRequestParts, State};
use axum::http::{header::AUTHORIZATION, request::Parts, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use db_queries::gateway_requests::{
    chat_streams::{self, CompletedChat, ContentAvailability},
    RequestLocation, RequestScope,
};
use ids::GatewayRequestId;
use serde::{de::IgnoredAny, Deserialize, Serialize};
use tokio::sync::Semaphore;
use utoipa::ToSchema;

use crate::{
    error::{ApiError, ApiResult},
    middleware::api_caller::ensure_single_key_header,
    state::AppState,
};

use super::{
    access::{self, GatewayCaller, Permission, ScopeQuery},
    catalog::valid_identifier,
    catalog_refresh::CatalogStore,
    chat_input::{
        message_input_bound_with_tool_limit, AudioOptions, AudioOutput, ChatOptions, ChatParameters, ChatResult, ImageOutput,
        Message, OutputModality, ResponseFormat, Tool, ToolCall, ToolChoice, ToolMode,
    },
    providers::ProviderRuntime,
    quote::{QuoteInput, Workload},
    read_capacity,
    routing_policy::{parse_provider_order, PROVIDER_PREFERENCE_HEADER},
    requests::{self, AcceptedRequest, AdmissionInput, QuoteSelection, RequestStatus},
    webhooks::WebhookConfig,
};
use error::{request_headers, ChatError, ChatErrorResponse};
use provider_routing::ProviderRouting;

pub(crate) use error::{X_REQUEST_ID, X_SHOULD_RETRY};
pub(crate) use compression::HEADER as CONTEXT_MESSAGES_DROPPED_HEADER;
pub(crate) use tool_result_limit::HEADER as TOOL_RESULTS_TRUNCATED_HEADER;
pub(crate) use presets::RESOLVED_PRESET;
pub(crate) use response_cache::{OPT_IN as CACHE_OPT_IN, STATUS as CACHE_STATUS, TTL_OPT_IN as CACHE_TTL_OPT_IN};
pub(crate) use response_healing::HEADER as RESPONSE_HEALING_HEADER;
pub(crate) use routing_metadata::HEADER as ROUTING_METADATA_HEADER;
pub(crate) use routing_metadata::RoutingMetadataOptIn;
pub(crate) const SERVICE_TIER_HEADER: &str = "tokencraft-service-tier";
pub(crate) const CLIENT_REF: &str = "x-tokencraft-client-ref";
pub(crate) const MAX_COST_NANOS: &str = "x-tokencraft-max-cost-nanos";
pub(crate) const PROVIDER_HEADER: &str = "x-tokencraft-provider";
pub(crate) const WEBHOOK_SUBSCRIPTION_ID: &str = "x-tokencraft-webhook-subscription-id";

const WAIT: Duration = Duration::from_secs(8);
const DEFAULT_OUTPUT_TOKENS: u32 = 512;
pub(super) const MAX_CHAT_BODY: usize = 1024 * 1024;

pub(super) fn is_chat_router(model: &str) -> bool {
    matches!(model, auto_code::MODEL | zero_rated::MODEL)
}

pub(super) struct ChatAccess(access::Access);

impl ChatAccess {
    async fn authenticate(headers: &HeaderMap, state: &AppState) -> Result<Self, ChatError> {
        let caller = bearer(headers, state).await?;
        if let GatewayCaller::Project(key) = &caller {
            if !key.scopes.iter().any(|scope| scope == Permission::ReadRequests.as_str()) {
                return Err(ApiError::Forbidden("chat completions require requests:read".into()).into());
            }
        }
        Ok(Self(access::resolve(state, caller, ScopeQuery::default(), Permission::SubmitRequests).await?))
    }
}

#[axum::async_trait]
impl FromRequestParts<AppState> for ChatAccess {
    type Rejection = ChatError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ChatError> {
        Self::authenticate(&parts.headers, state).await
    }
}

enum Wire {
    Chat { include_usage: bool },
    Responses(responses::Settings),
    Anthropic,
}

enum WireRequest {
    Chat(Result<Json<ChatRequest>, JsonRejection>),
    Responses(Result<Json<responses::CreateResponse>, JsonRejection>),
    Anthropic(Result<Json<anthropic::CreateMessage>, JsonRejection>),
}

impl WireRequest {
    fn normalize(self) -> Result<(ChatRequest, Wire), ChatError> {
        let (mut body, wire) = match self {
            Self::Chat(body) => {
                let Json(body) = body.map_err(json_error)?;
                let include_usage = body
                    .stream_options
                    .as_ref()
                    .is_some_and(|options| options.include_usage);
                Ok((body, Wire::Chat { include_usage }))
            }
            Self::Responses(body) => body.map_err(responses::json_error)?.0.normalize(),
            Self::Anthropic(body) => body.map_err(json_error)?.0.normalize(),
        }?;
        body.models = Some(model_routing::normalize(&mut body.model, body.models.take())?);
        Ok((body, wire))
    }
}

fn stream_example() -> &'static str {
    r#"data: {"id":"req_01j00000000000000000000000","object":"chat.completion.chunk","created":1730000000,"model":"studio_chat_wire_demo","choices":[{"index":0,"delta":{"role":"assistant"},"finish_reason":null}]}

data: {"id":"req_01j00000000000000000000000","object":"chat.completion.chunk","created":1730000000,"model":"studio_chat_wire_demo","choices":[{"index":0,"delta":{"content":"Hello"},"finish_reason":null}]}

data: {"id":"req_01j00000000000000000000000","object":"chat.completion.chunk","created":1730000000,"model":"studio_chat_wire_demo","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}

data: [DONE]

"#
}

#[derive(Deserialize, ToSchema)]
pub(super) struct ChatRequest {
    /// TokenCraft model alias, optional :floor or :nitro routing suffix, or exact project preset. Supply model or models.
    #[serde(default)]
    #[schema(required = false)]
    model: String,
    /// Ordered TokenCraft model aliases. Use one to four aliases.
    #[schema(min_items = 1, max_items = 4)]
    models: Option<Vec<String>>,
    /// Select TokenCraft providers for this request. Use the body or the provider selection headers.
    provider: Option<ProviderRouting>,
    /// Choose the operator-declared tier. Omission uses default. `fast` is an alias for priority.
    service_tier: Option<super::service_tier::RequestedServiceTier>,
    /// Native reasoning effort for an offer that explicitly supports it.
    reasoning: Option<super::reasoning::ReasoningRequest>,
    /// Shorthand for reasoning.effort. Supply one form.
    reasoning_effort: Option<super::reasoning::ReasoningEffort>,
    /// Optional minimum reviewed coding score for an explicit auto-code request.
    coding_benchmark: Option<super::catalog_benchmarks::CodingBenchmarkRequirement>,
    /// Opaque conversation identifier for best-effort reuse on one concrete model or virtual router.
    #[schema(min_length = 1, max_length = 128, pattern = "^[A-Za-z0-9._-]+$")]
    session_id: Option<String>,
    /// Private application labels retained by TokenCraft for this receipt.
    metadata: Option<super::request_metadata::RequestMetadata>,
    /// Messages with typed content and tools, including at least one user message.
    #[schema(min_items = 1, max_items = 16)]
    messages: Vec<Message>,
    /// Select server-sent events instead of a buffered JSON response.
    stream: Option<bool>,
    stream_options: Option<StreamOptions>,
    /// This endpoint accepts one completion per request.
    #[schema(minimum = 1, maximum = 1)]
    n: Option<u32>,
    /// Alias for max_completion_tokens. Supply only one limit.
    #[schema(minimum = 1, maximum = 64000)]
    max_tokens: Option<u32>,
    /// Defaults to 512 when no token limit is supplied.
    #[schema(minimum = 1, maximum = 64000)]
    max_completion_tokens: Option<u32>,
    #[schema(minimum = 0, maximum = 2)]
    temperature: Option<f64>,
    #[schema(minimum = 0, maximum = 1)]
    top_p: Option<f64>,
    /// Penalize repetition by occurrence count on an offer that declares support.
    #[serde(default, deserialize_with = "sampling::present")]
    #[schema(value_type = sampling::SamplingPenalty, required = false)]
    frequency_penalty: Option<sampling::SamplingPenalty>,
    /// Penalize tokens that have already appeared on an offer that declares support.
    #[serde(default, deserialize_with = "sampling::present")]
    #[schema(value_type = sampling::SamplingPenalty, required = false)]
    presence_penalty: Option<sampling::SamplingPenalty>,
    /// Signed 32-bit provider seed. Identical outputs depend on the provider.
    #[serde(default, deserialize_with = "sampling::present")]
    #[schema(value_type = i32, required = false)]
    seed: Option<i32>,
    /// Return provider-reported token probabilities on an offer that declares support.
    #[serde(default)]
    logprobs: bool,
    /// Return up to this many alternatives per token. Requires logprobs to be true.
    #[serde(default, deserialize_with = "sampling::present")]
    #[schema(value_type = u8, required = false, minimum = 0, maximum = 20)]
    top_logprobs: Option<u8>,
    #[serde(default)]
    tools: Vec<Tool>,
    tool_choice: Option<ToolChoice>,
    parallel_tool_calls: Option<bool>,
    response_format: Option<ResponseFormat>,
    /// Repair unambiguous JSON syntax defects in a buffered structured-text completion.
    response_healing: Option<bool>,
    /// Drop complete older text turns only if needed to fit a declared context limit.
    context_compression: Option<bool>,
    /// Cap each oversized plain-text tool result in UTF-8 bytes, including a truncation notice.
    #[schema(minimum = 64, maximum = 4096)]
    tool_result_max_bytes: Option<u16>,
    /// Optional group for provider prefix-cache partitioning on compatible offers.
    #[schema(min_length = 1, max_length = 128, pattern = "^[A-Za-z0-9._-]+$")]
    prompt_cache_key: Option<String>,
    #[serde(default)]
    modalities: Vec<OutputModality>,
    audio: Option<AudioOptions>,
    #[serde(flatten)]
    #[schema(ignore)]
    unsupported: BTreeMap<String, IgnoredAny>,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ChatStreamOptions)]
struct StreamOptions {
    /// Include a final usage event when both upstream token counts are available.
    #[serde(default)]
    include_usage: bool,
}

impl ChatRequest {
    fn into_admission(
        self,
        headers: &HeaderMap,
        client_ref: Option<String>,
    ) -> Result<AdmissionInput, ChatError> {
        if let Some(field) = self.unsupported.keys().next() {
            return Err(unsupported(field));
        }
        if self.reasoning.is_some() && self.reasoning_effort.is_some() {
            return Err(ChatError::parameter(
                "conflicting_parameters",
                "Supply one of reasoning.effort, reasoning.max_tokens, or reasoning_effort.",
                "reasoning",
            ));
        }
        if self.stream_options.is_some() && self.stream != Some(true) {
            return Err(ChatError::parameter(
                "unsupported_value",
                "Set stream to true when supplying stream_options.",
                "stream_options",
            ));
        }
        if self.n.is_some_and(|n| n != 1) {
            return Err(ChatError::parameter(
                "unsupported_value",
                "Use one completion per request.",
                "n",
            ));
        }
        if !shortcuts::valid_model_ref(&self.model) {
            return Err(ChatError::parameter(
                "invalid_value",
                "Use a TokenCraft model alias.",
                "model",
            ));
        }
        if self.tool_result_max_bytes.is_some_and(|limit| !(tool_result_limit::MIN_BYTES..=tool_result_limit::MAX_BYTES).contains(&limit)) {
            return Err(ChatError::parameter("invalid_value", "Use an integer from 64 to 4096 bytes.", "tool_result_max_bytes"));
        }
        let message_tokens = message_input_bound_with_tool_limit(&self.messages, self.tool_result_max_bytes).ok_or_else(|| {
            ChatError::parameter("invalid_value", "Supply up to 16 valid messages including a user role. Use embedded images or a scoped asset reference.", "messages")
        })?;
        let response_healing = self.response_healing.unwrap_or(false);
        if response_healing && (self.stream == Some(true) || self.logprobs
            || !matches!(self.response_format, Some(ResponseFormat::JsonObject | ResponseFormat::JsonSchema { .. }))
            || self.modalities.iter().any(|modality| *modality != OutputModality::Text))
        {
            return Err(ChatError::parameter(
                "conflicting_parameters", "Response healing requires buffered JSON text output without logprobs.", "response_healing",
            ));
        }
        let chat_parameters = ChatParameters {
            tools: self.tools,
            tool_choice: self.tool_choice,
            parallel_tool_calls: self.parallel_tool_calls,
            response_format: self.response_format,
            modalities: self.modalities,
            audio: self.audio,
            logprobs: self.logprobs,
            top_logprobs: self.top_logprobs,
        };
        if let Some(field) = chat_parameters.invalid_parameter() {
            let message = if field == "top_logprobs" { "Use an integer from 0 to 20 with logprobs enabled." }
                else if field == "logprobs" { "Logprobs require text-only output without tools." }
                else { "Invalid tool or output configuration." };
            return Err(ChatError::parameter("invalid_value", message, field));
        }
        let input_tokens = message_tokens
            + chat_parameters.input_bound().expect("validated chat parameters");
        let (max_output_tokens, token_parameter) =
            match (self.max_tokens, self.max_completion_tokens) {
                (Some(_), Some(_)) => {
                    return Err(ChatError::parameter(
                        "conflicting_parameters",
                        "Supply one output token limit.",
                        "max_completion_tokens",
                    ))
                }
                (Some(value), None) => (value, "max_tokens"),
                (None, value) => (
                    value.unwrap_or(DEFAULT_OUTPUT_TOKENS),
                    "max_completion_tokens",
                ),
            };
        if !(1..=64_000).contains(&max_output_tokens) {
            return Err(ChatError::parameter(
                "invalid_value",
                "Use a token limit between 1 and 64000.",
                token_parameter,
            ));
        }
        let chat_options = ChatOptions {
            temperature: self.temperature,
            top_p: self.top_p,
            frequency_penalty: self.frequency_penalty,
            presence_penalty: self.presence_penalty,
            seed: self.seed,
        };
        if let Some(field) = chat_options.invalid_parameter() {
            return Err(ChatError::parameter(
                "invalid_value",
                "Sampling value is out of range.",
                field,
            ));
        }
        let max_total_usd_nanos = header(headers, MAX_COST_NANOS)?
            .map(|value| {
                value
                    .parse::<i64>()
                    .ok()
                    .filter(|cost| (0..=1_000_000_000_000).contains(cost))
                    .ok_or_else(|| {
                        ChatError::parameter(
                            "invalid_value",
                            "Use a nonnegative estimated cost cap in nano-USD.",
                            MAX_COST_NANOS,
                        )
                    })
            })
            .transpose()?;
        if self.model == auto_code::MODEL && max_total_usd_nanos.is_none() {
            return Err(ChatError::parameter(
                "missing_parameter",
                "Supply an explicit estimated cost cap for auto-code.",
                MAX_COST_NANOS,
            ));
        }
        if self.coding_benchmark.as_ref().is_some_and(|floor| self.model != auto_code::MODEL || !floor.valid()) {
            return Err(ChatError::parameter(
                "invalid_value",
                "Use auto-code, a valid series_id, and min_score_bps from 0 to 10000.",
                "coding_benchmark",
            ));
        }
        let provider = header(headers, PROVIDER_HEADER)?
            .map(|value| {
                value.parse().map_err(|message| {
                    ChatError::parameter("invalid_value", message, PROVIDER_HEADER)
                })
            })
            .transpose()?;
        let header_preference = header(headers, PROVIDER_PREFERENCE_HEADER)?
            .map(|value| parse_provider_order(value).map_err(|_| {
                ChatError::parameter("invalid_value", "Supply a unique comma-separated provider order or cheapest.", PROVIDER_PREFERENCE_HEADER)
            }))
            .transpose()?;
        let routing = self.provider.map(ProviderRouting::normalize).transpose()?.flatten();
        if routing.as_ref().and_then(ProviderRouting::performance_sort) == Some(provider_routing::Sort::ToolQuality)
            && (chat_parameters.tools.is_empty() || matches!(chat_parameters.tool_choice, Some(ToolChoice::Mode(ToolMode::None))))
        {
            return Err(ChatError::parameter("invalid_value", "Tool quality sorting requires enabled tools.", "provider.sort"));
        }
        let model_fallbacks = self.models.unwrap_or_default();
        let virtual_router = self.model == "auto" || is_chat_router(&self.model);
        let context_compression = self.context_compression.unwrap_or(false);
        if self.prompt_cache_key.as_deref().is_some_and(|key| !session_affinity::valid_id(key)) {
            return Err(ChatError::parameter("invalid_value",
                "Use 1–128 ASCII letters, digits, periods, underscores or hyphens.", "prompt_cache_key"));
        }
        if context_compression && !model_fallbacks.is_empty() {
            return Err(ChatError::parameter("conflicting_parameters", "Context compression requires one model.", "context_compression"));
        }
        if let Some(session) = &self.session_id {
            if !session_affinity::valid_id(session) {
                return Err(ChatError::parameter("invalid_value", "Use 1–128 ASCII letters, digits, periods, underscores or hyphens.", "session_id"));
            }
            if !model_fallbacks.is_empty() {
                return Err(ChatError::parameter("conflicting_parameters", "Session affinity requires one model or virtual router.", "session_id"));
            }
        }
        if !model_fallbacks.is_empty() && routing.as_ref().is_some_and(|routing| !routing.fallbacks_allowed()) {
            return Err(ChatError::parameter(
                "conflicting_parameters", "A models fallback list requires provider.allow_fallbacks to permit fallback.", "provider.allow_fallbacks",
            ));
        }
        if routing.is_some() && (provider.is_some() || header_preference.is_some()) {
            return Err(ChatError::parameter(
                "conflicting_parameters", "Use the provider object or the TokenCraft provider selection headers.", "provider",
            ));
        }
        let preferred_providers = routing.as_ref().and_then(ProviderRouting::preferred_providers).or(header_preference);
        let data_requirements = routing.as_ref().and_then(ProviderRouting::data_requirements);
        let (reasoning_effort, reasoning_max_tokens) = match self.reasoning {
            Some(super::reasoning::ReasoningRequest::Effort { effort }) => (Some(effort), None),
            Some(super::reasoning::ReasoningRequest::Budget { max_tokens }) => {
                if !(1..=super::reasoning::MAX_BUDGET).contains(&max_tokens) || max_tokens >= max_output_tokens {
                    return Err(ChatError::parameter("invalid_value",
                        "Use a positive reasoning budget below the total completion limit.", "reasoning.max_tokens"));
                }
                (None, Some(max_tokens))
            }
            None => (self.reasoning_effort, None),
        };
        Ok(AdmissionInput {
            pinned_offer_id: None,
            selection: if routing.is_some() || !model_fallbacks.is_empty() || self.session_id.is_some()
                || response_healing || context_compression || self.tool_result_max_bytes.is_some()
                || self.prompt_cache_key.is_some() || virtual_router
            {
                QuoteSelection::ConfiguredChat {
                    provider: routing, preset: None, model_fallbacks, session_id: self.session_id, response_healing, context_compression,
                    prompt_cache_key: self.prompt_cache_key, tool_result_max_bytes: self.tool_result_max_bytes,
                }
            } else { QuoteSelection::Chat },
            input: QuoteInput {
                service_tier: self.service_tier.map(Into::into).unwrap_or_default(),
                reasoning_effort,
                reasoning_max_tokens,
                coding_benchmark: self.coding_benchmark,
                data_requirements,
                operation: None,
                min_quality: None,
                min_usage_accounts: None,
                model: self.model,
                provider,
                preferred_providers,
                fallback_offer_ids: Vec::new(),
                offer_thresholds: None,
                max_total_usd_nanos,
                workload: Workload::Text {
                    max_input_tokens: input_tokens,
                    max_output_tokens,
                },
            },
            client_ref,
            app_ref: header(headers, requests::APP_REF)?.map(str::to_owned),
            webhook_subscription_id: header(headers, WEBHOOK_SUBSCRIPTION_ID)?.map(str::to_owned),
            messages: Some(self.messages),
            image_prompt: None,
            video_prompt: None,
            audio_prompt: None,
            mesh_prompt: None,
            chat_options,
            chat_parameters,
            inference: None,
            stream: self.stream == Some(true),
        })
    }
}

fn unsupported(field: &str) -> ChatError {
    if valid_identifier(field) {
        ChatError::parameter(
            "unsupported_parameter",
            "This parameter is unavailable on this text endpoint.",
            field,
        )
    } else {
        ChatError::new(
            StatusCode::BAD_REQUEST,
            "unsupported_parameter",
            "Unsupported text request parameter.",
        )
    }
}

fn header<'a>(headers: &'a HeaderMap, name: &'static str) -> Result<Option<&'a str>, ChatError> {
    let values = headers.get_all(name);
    let mut values = values.iter();
    let Some(value) = values.next() else {
        return Ok(None);
    };
    value
        .to_str()
        .ok()
        .filter(|_| values.next().is_none())
        .map(Some)
        .ok_or_else(|| {
            ChatError::parameter(
                "invalid_header",
                "Supply one valid value for this header.",
                name,
            )
        })
}

fn bearer_header(headers: &HeaderMap) -> Result<HeaderValue, ChatError> {
    let secret = header(headers, "authorization")?
        .and_then(|value| value.split_once(' '))
        .filter(|(scheme, secret)| {
            scheme.eq_ignore_ascii_case("Bearer")
                && !secret.is_empty()
                && secret.bytes().all(|byte| byte.is_ascii_graphic())
        })
        .map(|(_, secret)| secret)
        .ok_or_else(|| {
            ChatError::new(
                StatusCode::UNAUTHORIZED,
                "invalid_api_key",
                "Supply a TokenCraft bearer key.",
            )
        })?;
    let mut value = HeaderValue::from_str(&format!("Bearer {secret}"))
        .expect("the bearer syntax was validated");
    value.set_sensitive(true);
    Ok(value)
}

pub(super) async fn bearer(headers: &HeaderMap, state: &AppState) -> Result<GatewayCaller, ChatError> {
    ensure_single_key_header(headers)?;
    let mut authorization = HeaderMap::new();
    authorization.insert(AUTHORIZATION, bearer_header(headers)?);
    Ok(GatewayCaller::authenticate(&authorization, state).await?)
}

struct ReadAccess {
    location: RequestLocation,
    headers: HeaderMap,
}

impl ReadAccess {
    fn new(scope: RequestScope<'_>, headers: &HeaderMap) -> Result<Self, ChatError> {
        let mut authorization = HeaderMap::new();
        authorization.insert(AUTHORIZATION, bearer_header(headers)?);
        Ok(Self {
            location: RequestLocation {
                account_id: scope.account.clone(),
                project_id: scope.project.clone(),
                client_ref: scope.client_ref.map(str::to_owned),
            },
            headers: authorization,
        })
    }

    fn scope(&self) -> RequestScope<'_> {
        RequestScope {
            account: &self.location.account_id,
            project: &self.location.project_id,
            client_ref: self.location.client_ref.as_deref(),
        }
    }

    async fn confirm(&self, state: &AppState) -> Result<(), ChatError> {
        let scope = self.scope();
        let current = access::ReadRecheck { state, headers: self.headers.clone() }
            .authorize(scope, Permission::ReadRequests)
            .await?;
        if current.for_client(scope.client_ref)?.client_ref != scope.client_ref {
            return Err(ApiError::NotFound("request scope is unavailable".into()).into());
        }
        Ok(())
    }

    async fn confirm_content(&self, state: &AppState, id: &GatewayRequestId) -> Result<(), ChatError> {
        match chat_streams::content_availability(&state.pool, self.scope(), id)
            .await
            .map_err(ApiError::from)?
        {
            Some(ContentAvailability::Available) => Ok(()),
            Some(ContentAvailability::Removed) => Err(result_removed()),
            Some(ContentAvailability::Expired) => Err(result_expired()),
            None => Err(ApiError::NotFound("request not found".into()).into()),
        }
    }

    async fn metadata(
        &self, state: &AppState, runtime: &ProviderRuntime, id: &GatewayRequestId, include: bool,
    ) -> Result<super::request_metadata::RequestMetadata, ChatError> {
        if !include { return Ok(Default::default()); }
        Ok(super::request_metadata::retained(&state.pool, Some(runtime), self.scope(), id).await?.metadata)
    }
}

fn result_removed() -> ChatError {
    ChatError::new(StatusCode::GONE, "result_removed", "Stored completion content was removed.")
}

fn result_expired() -> ChatError {
    ChatError::new(
        StatusCode::GONE,
        "result_expired",
        "The completion text has expired. The request trace is still available.",
    )
}

/// Create a buffered or streamed text chat completion.
///
/// Available when the gateway runs the local chat provider profile. Supply a TokenCraft bearer
/// key. A project key needs `requests:submit` and `requests:read`. With `stream: true`, replay the
/// same request body and idempotency key to recover the encrypted stream from the beginning.
/// A completed stream ends with `data: [DONE]`. Errors after the headers arrive are sent as a
/// JSON error frame followed by EOF. Follow `Location` to inspect the original request.
#[utoipa::path(
    post,
    path = "/v1/chat/completions",
    operation_id = "createChatCompletion",
    tag = "chat",
    security(("project_api_key" = []), ("api_key" = [])),
    request_body = ChatRequest,
    params(
        ("Idempotency-Key" = Option<String>, Header, description = "Stable key for this request intent."),
        ("X-TokenCraft-Cache" = Option<bool>, Header, description = "Opt in to five minutes of exact response reuse for eligible buffered text chat."),
        ("X-TokenCraft-Cache-TTL" = Option<u16>, Header, minimum = 1, maximum = 300,
            description = "Opt in to exact buffered text response reuse for this many seconds after reservation. Supply this header by itself, without X-TokenCraft-Cache."),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Authorized client reference."),
        ("X-TokenCraft-App-Ref" = Option<String>, Header, description = "Opaque application reference for usage and history."),
        ("X-TokenCraft-Max-Cost-Nanos" = Option<i64>, Header, description = "Estimated price cap in nano-USD."),
        ("X-TokenCraft-Provider" = Option<String>, Header, description = "Require a specific TokenCraft provider that the routing policy allows."),
        ("X-TokenCraft-Preferred-Providers" = Option<String>, Header, description = "Comma-separated provider priority or cheapest."),
        ("X-TokenCraft-Routing-Metadata" = Option<routing_metadata::RoutingMetadataOptIn>, Header, description = "Opt in to bounded routing evidence."),
        ("X-TokenCraft-Webhook-Subscription-Id" = Option<String>, Header, description = "Authorized terminal webhook subscription."),
    ),
    responses(
        (status = 200, description = "Buffered completion or stream of completion chunks.",
            content((Completion = "application/json"), (String = "text/event-stream", example = stream_example)),
            headers(
                ("Location" = String, description = "Native status URL for the accepted request."),
                ("TokenCraft-Request-Id" = String, description = "Canonical ID of the accepted request."),
                ("TokenCraft-Service-Tier" = String, description = "Canonical service tier of the admitted request."),
                ("x-request-id" = String, description = "Canonical ID of the accepted request."),
                ("TokenCraft-Chat-Preset" = String, description = "Exact preset revision applied to this completion, when selected by model alias."),
                ("TokenCraft-Cache-Status" = String, description = "Opt-in cache outcome: HIT, MISS, COALESCED, or BYPASS. Reuse returns the original receipt without a new provider call."),
                ("TokenCraft-Response-Healing" = String, description = "Structured output disposition for opt-in buffered completions: unchanged, repaired, or skipped."),
                ("TokenCraft-Context-Messages-Dropped" = u8, description = "Number of messages omitted for opt-in context compression. Zero means all messages were sent."),
                ("TokenCraft-Tool-Results-Truncated" = u8, description = "Number of tool results shortened by the requested text byte limit. Zero means no result was shortened."),
            )
        ),
        (status = 403, description = "The request lacks permission or a project policy blocks the route or outbound user text.", body = ChatErrorResponse),
        (status = 410, description = "The buffered completion expired.", body = ChatErrorResponse),
        (status = 429, description = "The active-request, organization submission, or concurrent stream limit was reached.", body = ChatErrorResponse,
            headers(("Retry-After" = u32, description = "Suggested retry delay in seconds for admission throttles."))),
        (status = 502, description = "The buffered provider request failed or its outcome is unconfirmed.", body = ChatErrorResponse),
        (status = 503, description = "Input asset storage is busy or the gateway is temporarily unavailable.", body = ChatErrorResponse,
            headers(("Retry-After" = u32, description = "Wait before retrying the same intent and idempotency key, in seconds."))),
        (status = 504, description = "The buffered request is still pending. Poll Location.", body = ChatErrorResponse),
        (status = "default", description = "Chat request error.", body = ChatErrorResponse),
    )
)]
pub(super) async fn complete(
    State(state): State<AppState>,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    Extension(webhooks): Extension<Option<Arc<WebhookConfig>>>,
    Extension(providers): Extension<Option<Arc<ProviderRuntime>>>,
    access: ChatAccess,
    headers: HeaderMap,
    body: Result<Json<ChatRequest>, JsonRejection>,
) -> Result<Response, ChatError> {
    // Keep the shared admission future out of the handler's stack frame.
    Box::pin(execute(
        state,
        catalog,
        webhooks,
        providers,
        access,
        headers,
        WireRequest::Chat(body),
    ))
    .await
}

fn execute(
    state: AppState,
    catalog: Arc<CatalogStore>,
    webhooks: Option<Arc<WebhookConfig>>,
    providers: Option<Arc<ProviderRuntime>>,
    access: ChatAccess,
    headers: HeaderMap,
    request: WireRequest,
) -> Pin<Box<impl Future<Output = Result<Response, ChatError>> + Send>> {
    // Keep the shared chat future out of each HTTP handler's stack frame.
    Box::pin(execute_inner(state, catalog, webhooks, providers, access, headers, request))
}

async fn execute_inner(
    state: AppState,
    catalog: Arc<CatalogStore>,
    webhooks: Option<Arc<WebhookConfig>>,
    providers: Option<Arc<ProviderRuntime>>,
    ChatAccess(access): ChatAccess,
    headers: HeaderMap,
    request: WireRequest,
) -> Result<Response, ChatError> {
    let (mut body, mut wire) = request.normalize()?;
    let runtime = providers.as_deref().ok_or_else(|| {
        ChatError::new(
            StatusCode::NOT_FOUND,
            "chat_unavailable",
            "Enable a compatible chat offer in the local catalog.",
        )
    })?;
    let client = header(&headers, CLIENT_REF)?;
    let scope = access.for_client(client)?;
    let include_routing = !matches!(wire, Wire::Anthropic) && routing_metadata::enabled(&headers)?;
    let preset = presets::resolve(&state.pool, scope, &headers, &mut body).await?;
    let preset_header = preset.as_ref().map(presets::PresetReference::header).transpose()?;
    if preset.is_some() {
        if let Wire::Responses(settings) = &mut wire {
            settings.set_sampling(body.temperature, body.top_p);
        }
    }
    let model = body.model.clone();
    let metadata = body.metadata.take().unwrap_or_default();
    let has_metadata = !metadata.is_empty();
    let response_context = match &wire {
        Wire::Responses(settings) => settings.context.clone(),
        _ => Default::default(),
    };
    let uses_routed_model = body.model == "auto" || is_chat_router(&body.model) || shortcuts::Shortcut::parse(&body.model).is_some()
        || body.models.as_ref().is_some_and(|fallbacks| !fallbacks.is_empty());
    let mut admission = body
        .into_admission(&headers, client.map(str::to_owned))
        .map_err(|error| match wire {
            Wire::Chat { .. } | Wire::Anthropic => error,
            Wire::Responses(_) => error.responses_parameter(),
        })?;
    if let Some(preset) = preset {
        match &mut admission.selection {
            QuoteSelection::Chat => {
                admission.selection = QuoteSelection::ConfiguredChat {
                    provider: None, preset: Some(preset), model_fallbacks: Vec::new(), session_id: None,
                    response_healing: false, context_compression: false,
                    prompt_cache_key: None, tool_result_max_bytes: None,
                };
            }
            QuoteSelection::ConfiguredChat { preset: applied, .. } => *applied = Some(preset),
            _ => return Err(ApiError::Internal("invalid chat preset admission".into()).into()),
        }
    }
    if matches!(&wire, Wire::Responses(settings) if settings.background) {
        let key = header(&headers, "idempotency-key")?.ok_or_else(|| ChatError::parameter(
            "idempotency_key_required",
            "Supply Idempotency-Key for a background response.",
            "Idempotency-Key",
        ))?;
        let cache_option = [response_cache::OPT_IN, response_cache::TTL_OPT_IN].into_iter()
            .find(|name| headers.contains_key(*name));
        if let Some(name) = cache_option {
            return Err(ChatError::parameter("unsupported_parameter", "Cached replay uses the background receipt.", name));
        }
        let tier = admission.input.service_tier;
        let admitted = requests::submit_compatible_chat(
            &state.pool, &catalog, webhooks.as_deref(), runtime, &access, key, admission,
            requests::CompatibleAdmission { responses_background: true, metadata, response_context: response_context.clone() },
        ).await;
        let (accepted, replayed) = routing_metadata::admission(admitted, include_routing, &state, &headers, scope).await?;
        let routing = routing_metadata::load(include_routing, &state, scope, &accepted.id, routing_metadata::Stage::Admission).await;
        if has_metadata || routing.is_some() {
            access::ReadRecheck { state: &state, headers: headers.clone() }.confirm(scope, Permission::SubmitRequests).await
                .map_err(|error| ChatError::from(error).traced(&accepted))?;
        }
        let labels = if has_metadata {
            super::request_metadata::retained(&state.pool, Some(runtime), scope, &accepted.id)
                .await.map_err(|error| ChatError::from(error).traced(&accepted))?.metadata
        } else { Default::default() };
        return Ok(responses::background::admitted(accepted, replayed, scope, access.is_session(), tier, preset_header, labels, &response_context, routing));
    }
    let stream_slot = if admission.stream {
        Some(runtime.streams.clone().try_acquire_owned().map_err(|_| {
            ChatError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "stream_capacity",
                "The gateway has reached its concurrent stream limit.",
            )
        })?)
    } else {
        None
    };
    let explicit_key = header(&headers, "idempotency-key")?;
    let cache = response_cache::prepare(response_cache::CacheRequest {
        pool: &state.pool, catalog: &catalog, runtime, access: &access, scope, wire: &wire,
        headers: &headers, request: &admission, explicit_key: explicit_key.is_some(),
        has_metadata: has_metadata || response_context.active(),
    }).await?;
    let generated;
    let key = match explicit_key.or_else(|| cache.admission_key()) {
        Some(key) => key,
        None => {
            generated = GatewayRequestId::generate();
            generated.as_str()
        }
    };
    let read = ReadAccess::new(scope, &headers)?;
    let tier_header = (!matches!(wire, Wire::Anthropic))
        .then(|| HeaderValue::from_static(admission.input.service_tier.as_str()));
    let admitted = requests::submit_compatible_chat(
        &state.pool,
        &catalog,
        webhooks.as_deref(),
        runtime,
        &access,
        key,
        admission,
        requests::CompatibleAdmission { responses_background: false, metadata, response_context },
    )
    .await;
    let (accepted, replayed) = routing_metadata::admission(admitted, include_routing, &state, &headers, scope).await?;
    let model = accepted.resolved_model.clone().unwrap_or(model);
    if let Some(slot) = stream_slot {
        let mut response = stream::response(
            state,
            providers.expect("admission required a configured provider"),
            accepted,
            (!uses_routed_model).then_some(model),
            read,
            wire,
            slot,
            has_metadata,
            include_routing,
        );
        if let Some(preset) = preset_header { response.headers_mut().insert(RESOLVED_PRESET, preset); }
        if let Some(status) = cache.status(replayed) { response.headers_mut().insert(CACHE_STATUS, status); }
        if let Some(tier) = tier_header { response.headers_mut().insert(SERVICE_TIER_HEADER, tier); }
        return Ok(response);
    }
    let response = async {
        let (progress, completion) = wait_for_buffered_completion(
            &state.pool, &runtime.buffered_chat_reads, read.scope(), &accepted.id,
        ).await?;
        if progress.content_removed_at.is_some() {
            return Err(result_removed());
        }
        match progress.status {
            RequestStatus::Succeeded => {
                let completion = completion.ok_or_else(result_expired)?;
                let service_tier = super::service_tier::ServiceTier::recorded(completion.service_tier.as_deref())
                    .ok_or_else(|| ApiError::Internal("invalid recorded chat service tier".into()))?;
                let served_model = if uses_routed_model { &completion.model } else { &model };
                let result: ChatResult = requests::decode_provider_result(runtime, &accepted.id, &completion.payload)?;
                cache.validate_output(&state.pool, &result, replayed).await?;
                let finish_reason = supported_finish_reason(result.finish_reason.as_deref())?;
                let created = completion.created_at.timestamp();
                let mut usage = Usage::from_completion(&completion);
                if let Some(usage) = usage.as_mut().filter(|_| cache.reuses_response(replayed)) {
                    usage.prompt_tokens_details = None;
                    usage.completion_tokens_details = None;
                }
                let routing = routing_metadata::load(include_routing && !cache.reuses_response(replayed),
                    &state, read.scope(), &accepted.id, routing_metadata::Stage::Terminal).await;
                let mut response = match &wire {
                    Wire::Responses(settings) => {
                        let lifecycle = responses::TextLifecycle {
                            request: accepted.id.as_str(),
                            model: served_model,
                            created,
                            service_tier: Some(service_tier),
                            settings,
                        };
                        let complete_at = completion.succeeded_at.timestamp();
                        let metadata = read.metadata(&state, runtime, &accepted.id, has_metadata).await?;
                        Json(lifecycle.terminal(result, finish_reason, complete_at, usage, metadata).with_routing(routing))
                            .into_response()
                    }
                    Wire::Chat { .. } => Json(Completion {
                        id: accepted.id.clone(),
                        object: "chat.completion",
                        created,
                        model: served_model.to_owned(),
                        service_tier,
                        choices: [Choice {
                            index: 0,
                            message: AssistantMessage {
                                role: "assistant",
                                content: (!result.text.is_empty()
                                    || (result.tool_calls.is_empty() && result.images.is_empty() && result.audio.is_none()))
                                    .then_some(result.text),
                                annotations: result.citations.into_iter().map(Into::into).collect(),
                                tool_calls: result.tool_calls,
                                images: result.images,
                                audio: result.audio,
                            },
                            finish_reason,
                            logprobs: result.logprobs,
                        }],
                        usage,
                        tokencraft_metadata: routing,
                    })
                    .into_response(),
                    Wire::Anthropic => Json(anthropic::Envelope::terminal(
                        accepted.id.as_str(), served_model, result, finish_reason, usage.map(Usage::token_pair),
                    )?).into_response(),
                };
                if let Some(outcome) = completion.response_healing.as_deref().and_then(response_healing::Outcome::parse) {
                    response.headers_mut().insert(RESPONSE_HEALING_HEADER, outcome.header());
                }
                Ok(response)
            }
            RequestStatus::AwaitingReconciliation => Err(ChatError::new(
                StatusCode::BAD_GATEWAY,
                "provider_outcome_unconfirmed",
                "The provider outcome is unconfirmed. Follow Location to inspect this request.",
            )),
            RequestStatus::Failed => Err(ChatError::new(
                StatusCode::BAD_GATEWAY,
                "provider_failed",
                "The provider request failed. Follow Location to inspect this request.",
            )),
            RequestStatus::Canceled => Err(ChatError::new(
                StatusCode::CONFLICT,
                "request_canceled",
                "The request was canceled.",
            )),
            RequestStatus::Queued | RequestStatus::Running => {
                unreachable!("wait returns only settled states")
            }
        }
    };
    let completion = tokio::time::timeout(WAIT, async {
        let response = response.await;
        read.confirm(&state).await?;
        if response.is_ok() {
            read.confirm_content(&state, &accepted.id).await?;
            cache.confirm(&state.pool, &catalog, replayed).await?;
        }
        response
    })
    .await
    .map_err(|_| {
        ChatError::new(
            StatusCode::GATEWAY_TIMEOUT,
            "request_pending",
            "The request is still being processed. Follow Location to poll its status.",
        )
        .traced(&accepted)
    })?
    .map_err(|error| error.traced(&accepted))?;
    if completion.status().is_success() {
        cache.observe_reuse(&state.pool, &accepted.id, &access.actor_id, replayed).await;
    }
    let mut headers = request_headers(&accepted);
    if let Some(preset) = preset_header { headers.insert(RESOLVED_PRESET, preset); }
    if let Some(status) = cache.status(replayed) { headers.insert(CACHE_STATUS, status); }
    if let Some(tier) = tier_header { headers.insert(SERVICE_TIER_HEADER, tier); }
    Ok((headers, completion).into_response())
}

fn supported_finish_reason(value: Option<&str>) -> Result<&'static str, ChatError> {
    Ok(match value {
        Some("stop") => "stop",
        Some("length") => "length",
        Some("content_filter") => "content_filter",
        Some("tool_calls") => "tool_calls",
        _ => {
            return Err(ChatError::new(
                StatusCode::BAD_GATEWAY,
                "unsupported_finish_reason",
                "The trace and result are available through the native request API.",
            ))
        }
    })
}

fn json_error(error: JsonRejection) -> ChatError {
    let status = error.status();
    let (code, message) = match status {
        StatusCode::PAYLOAD_TOO_LARGE => (
            "request_too_large",
            "The chat request exceeds the local size limit.",
        ),
        StatusCode::UNSUPPORTED_MEDIA_TYPE => ("unsupported_media_type", "Send a JSON request."),
        _ => (
            "invalid_request",
            "Use a model alias and valid chat messages.",
        ),
    };
    let status = if status == StatusCode::UNPROCESSABLE_ENTITY {
        StatusCode::BAD_REQUEST
    } else {
        status
    };
    ChatError::new(status, code, message)
}

async fn wait_for_buffered_completion(
    pool: &db::PgPool,
    slots: &Arc<Semaphore>,
    scope: RequestScope<'_>,
    id: &GatewayRequestId,
) -> ApiResult<(chat_streams::ChatProgress, Option<chat_streams::CompletedChat>)> {
    let mut delay = Duration::from_millis(100);
    loop {
        let state = read_capacity::chat_read(pool, slots, async |connection| {
            let Some(progress) = chat_streams::progress(&mut *connection, scope, id).await? else {
                return Ok(None);
            };
            let completion = if progress.status == RequestStatus::Succeeded && progress.content_removed_at.is_none() {
                chat_streams::completed(connection, scope, id, true).await?
            } else {
                None
            };
            Ok(Some((progress, completion)))
        }).await?;
        if let Some(state) = state {
            let (progress, completion) = state.ok_or_else(|| ApiError::NotFound("request not found".into()))?;
            if !matches!(progress.status, RequestStatus::Queued | RequestStatus::Running) {
                return Ok((progress, completion));
            }
        }
        wait_for_change(&mut delay, Duration::from_millis(600)).await;
    }
}

async fn read_completion(
    pool: &db::PgPool,
    slots: &Arc<Semaphore>,
    scope: RequestScope<'_>,
    id: &GatewayRequestId,
    include_usage: bool,
) -> Result<chat_streams::CompletedChat, ChatError> {
    let mut delay = Duration::from_millis(100);
    loop {
        let completion = read_capacity::chat_read(pool, slots, async |connection| {
            chat_streams::completed(connection, scope, id, include_usage).await
        }).await.map_err(ApiError::from)?;
        if let Some(completion) = completion {
            return completion.ok_or_else(result_expired);
        }
        wait_for_change(&mut delay, Duration::from_millis(400)).await;
    }
}

async fn wait_for_change(delay: &mut Duration, maximum: Duration) {
    tokio::time::sleep(*delay).await;
    *delay = (*delay * 2).min(maximum);
}

#[derive(Serialize, ToSchema)]
#[schema(as = ChatCompletion)]
pub(super) struct Completion {
    #[schema(value_type = String)]
    id: GatewayRequestId,
    object: &'static str,
    created: i64,
    model: String,
    service_tier: super::service_tier::ServiceTier,
    choices: [Choice; 1],
    #[serde(skip_serializing_if = "Option::is_none")]
    usage: Option<Usage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tokencraft_metadata: Option<routing_metadata::InlineRoutingMetadata>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = ChatCompletionChoice)]
struct Choice {
    index: u8,
    message: AssistantMessage,
    finish_reason: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    logprobs: Option<logprobs::Logprobs>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = ChatAssistantMessage)]
struct AssistantMessage {
    role: &'static str,
    content: Option<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    annotations: Vec<citations::Annotation>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    tool_calls: Vec<ToolCall>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    images: Vec<ImageOutput>,
    #[serde(skip_serializing_if = "Option::is_none")]
    audio: Option<AudioOutput>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = ChatTokenUsage)]
struct Usage {
    prompt_tokens: i32,
    completion_tokens: i32,
    total_tokens: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    prompt_tokens_details: Option<PromptTokenDetails>,
    #[serde(skip_serializing_if = "Option::is_none")]
    completion_tokens_details: Option<CompletionTokenDetails>,
}

impl Usage {
    fn from_completion(completion: &CompletedChat) -> Option<Self> {
        let (prompt_tokens, completion_tokens) = completion.input_tokens.zip(completion.output_tokens)?;
        let cached_tokens = completion.cached_input_tokens;
        let cache_write_tokens = completion.cache_write_input_tokens;
        Some(Self {
            prompt_tokens,
            completion_tokens,
            total_tokens: i64::from(prompt_tokens) + i64::from(completion_tokens),
            prompt_tokens_details: (cached_tokens.is_some() || cache_write_tokens.is_some())
                .then_some(PromptTokenDetails { cached_tokens, cache_write_tokens }),
            completion_tokens_details: completion.reasoning_tokens.map(|reasoning_tokens| {
                CompletionTokenDetails { reasoning_tokens }
            }),
        })
    }

    fn token_pair(self) -> (i32, i32) {
        (self.prompt_tokens, self.completion_tokens)
    }
}

#[derive(Serialize, ToSchema)]
#[schema(as = ChatCompletionTokenDetails)]
struct CompletionTokenDetails {
    /// Provider-reported reasoning tokens included in completion_tokens.
    reasoning_tokens: i32,
}

#[derive(Default, Serialize, ToSchema)]
#[schema(as = ChatPromptTokenDetails)]
struct PromptTokenDetails {
    /// Provider-reported input tokens read from its prompt cache.
    #[serde(skip_serializing_if = "Option::is_none")]
    cached_tokens: Option<i32>,
    /// Provider-reported input tokens written to its prompt cache.
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_write_tokens: Option<i32>,
}
