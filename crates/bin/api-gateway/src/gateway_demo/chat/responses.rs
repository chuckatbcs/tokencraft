use std::collections::BTreeMap;

use axum::extract::{rejection::{JsonRejection, QueryRejection}, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{sse::Event, Response};
use axum::{Extension, Json};
use serde::{de::IgnoredAny, Deserialize, Serialize};
use serde_json::{json, Value};
use utoipa::ToSchema;

use super::super::capabilities::{AssetReference, AssetSource, InputKind};
use super::super::request_metadata::RequestMetadata;
use super::super::chat_input::{
    ChatDelta, ChatResult, ContentPart, FileInput, FunctionCall, FunctionDefinition, FunctionName,
    ImageDetail, ImageUrl, Message, OutputSchema, ResponseFormat, Role, Tool, ToolCall, ToolChoice,
    ToolMode, ToolType,
};
use super::{provider_routing::ProviderRouting, ChatError, ChatErrorResponse, ChatRequest, Usage, Wire, WireRequest, DEFAULT_OUTPUT_TOKENS};

pub(crate) mod background;
pub(in crate::gateway_demo) mod context;

#[derive(Deserialize, ToSchema)]
pub(in crate::gateway_demo) struct CreateResponse {
    /// TokenCraft chat model alias or project preset. Supply model or models.
    #[serde(default)]
    #[schema(required = false)]
    model: String,
    /// Ordered TokenCraft chat model aliases. Use one to four aliases.
    #[schema(min_items = 1, max_items = 4)]
    models: Option<Vec<String>>,
    /// Select TokenCraft providers for this request. Use the body or the provider selection headers.
    provider: Option<ProviderRouting>,
    /// Choose the operator-declared tier. Omission uses default. `fast` is an alias for priority.
    service_tier: Option<super::super::service_tier::RequestedServiceTier>,
    /// Native reasoning effort for an offer that explicitly supports it.
    reasoning: Option<super::super::reasoning::ReasoningRequest>,
    /// Shorthand for reasoning.effort. Supply one form.
    reasoning_effort: Option<super::super::reasoning::ReasoningEffort>,
    /// Optional minimum reviewed coding score for an explicit auto-code request.
    coding_benchmark: Option<super::super::catalog_benchmarks::CodingBenchmarkRequirement>,
    /// Opaque conversation identifier for best-effort reuse on one concrete model or virtual router.
    #[schema(min_length = 1, max_length = 128, pattern = "^[A-Za-z0-9._-]+$")]
    session_id: Option<String>,
    /// Private application labels retained by TokenCraft for this receipt.
    metadata: Option<RequestMetadata>,
    input: Input,
    instructions: Option<String>,
    stream: Option<bool>,
    /// Admit immediately and return a durable response receipt. Requires a stable Idempotency-Key.
    background: Option<bool>,
    /// Retain this plain-text turn for up to one hour. Omission defaults to false.
    store: Option<bool>,
    /// Continue a retained TokenCraft response owned by this exact caller and client.
    previous_response_id: Option<String>,
    max_output_tokens: Option<u32>,
    temperature: Option<f64>,
    top_p: Option<f64>,
    #[serde(default)]
    tools: Vec<ResponseTool>,
    tool_choice: Option<ResponseToolChoice>,
    parallel_tool_calls: Option<bool>,
    text: Option<ResponseTextOptions>,
    /// Repair unambiguous JSON syntax defects in a buffered structured-text response.
    response_healing: Option<bool>,
    /// Cap each oversized plain-text function output in UTF-8 bytes, including a truncation notice.
    #[schema(minimum = 64, maximum = 4096)]
    tool_result_max_bytes: Option<u16>,
    /// Optional group for provider prefix-cache partitioning on compatible offers.
    #[schema(min_length = 1, max_length = 128, pattern = "^[A-Za-z0-9._-]+$")]
    prompt_cache_key: Option<String>,
    #[serde(flatten)]
    #[schema(ignore)]
    unsupported: BTreeMap<String, IgnoredAny>,
}

#[derive(Deserialize, ToSchema)]
#[serde(untagged)]
#[schema(as = ResponsesInput)]
enum Input {
    Text(String),
    Items(Vec<InputItem>),
}

#[derive(Deserialize, ToSchema)]
#[serde(untagged)]
#[schema(as = ResponsesInputItem)]
enum InputItem {
    Message(InputMessage),
    Function(FunctionItem),
}

#[derive(Deserialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
#[schema(as = ResponsesFunctionItem)]
enum FunctionItem {
    FunctionCall {
        #[serde(rename = "id")]
        _id: Option<String>,
        call_id: String,
        name: String,
        arguments: String,
        #[serde(rename = "status")]
        _status: Option<String>,
    },
    FunctionCallOutput {
        #[serde(rename = "id")]
        _id: Option<String>,
        call_id: String,
        output: FunctionOutput,
        #[serde(rename = "status")]
        _status: Option<String>,
    },
}

#[derive(Deserialize, ToSchema)]
#[serde(untagged)]
#[schema(as = ResponsesFunctionOutput)]
enum FunctionOutput {
    Text(String),
    Parts(Vec<FunctionOutputText>),
}

#[derive(Deserialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
#[schema(as = ResponsesFunctionOutputText)]
enum FunctionOutputText {
    InputText { text: String },
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ResponsesInputMessage)]
struct InputMessage {
    #[serde(rename = "type")]
    _kind: Option<MessageType>,
    #[serde(rename = "id")]
    _id: Option<String>,
    #[serde(rename = "status")]
    _status: Option<String>,
    role: InputRole,
    content: Content,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ResponsesMessageType)]
enum MessageType {
    Message,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ResponsesInputRole)]
enum InputRole {
    Developer,
    System,
    User,
    Assistant,
}

#[derive(Deserialize, ToSchema)]
#[serde(untagged)]
#[schema(as = ResponsesMessageContent)]
enum Content {
    Text(String),
    Parts(Vec<TextPart>),
}

#[derive(Deserialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
#[schema(as = ResponsesInputContentPart)]
enum TextPart {
    InputText { text: String },
    OutputText {
        text: String,
        #[serde(rename = "annotations")]
        _annotations: Option<Vec<Value>>,
        #[serde(rename = "logprobs")]
        _logprobs: Option<Vec<Value>>,
    },
    InputImage { image_url: Option<String>, file_id: Option<String>, detail: Option<ImageDetail> },
    InputFile { filename: Option<String>, file_data: Option<String>, file_id: Option<String> },
    Asset { asset: AssetReference },
}

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
#[schema(as = ResponsesTool)]
enum ResponseTool {
    Function {
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schema(value_type = Option<Object>)]
        parameters: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        strict: Option<bool>,
    },
}

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(untagged)]
#[schema(as = ResponsesToolChoice)]
enum ResponseToolChoice {
    Mode(ToolMode),
    Function {
        #[serde(rename = "type")]
        kind: ToolType,
        name: String,
    },
}

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ResponsesTextOptions)]
struct ResponseTextOptions {
    format: Option<ResponseTextFormat>,
}

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
#[schema(as = ResponsesTextFormat)]
enum ResponseTextFormat {
    Text,
    JsonObject,
    JsonSchema {
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        description: Option<String>,
        #[schema(value_type = Object)]
        schema: Value,
        #[serde(skip_serializing_if = "Option::is_none")]
        strict: Option<bool>,
    },
}

pub(super) struct Settings {
    pub(super) background: bool,
    pub(super) context: context::Context,
    max_output_tokens: u32,
    temperature: Option<f64>,
    top_p: Option<f64>,
    text: ResponseTextOptions,
    tools: Vec<ResponseTool>,
    tool_choice: ResponseToolChoice,
    parallel_tool_calls: bool,
}

impl Settings {
    pub(super) fn set_sampling(&mut self, temperature: Option<f64>, top_p: Option<f64>) {
        self.temperature = temperature;
        self.top_p = top_p;
    }
}

impl CreateResponse {
    pub(super) fn normalize(self) -> Result<(ChatRequest, Wire), ChatError> {
        if let Some(field) = self.unsupported.keys().next() {
            return Err(super::unsupported(field));
        }
        let context = context::Context::normalize(self.store.unwrap_or(false), self.previous_response_id)?;
        if context.active() && (!matches!(self.input, Input::Text(_)) || !self.tools.is_empty()
            || self.tool_choice.is_some() || self.parallel_tool_calls.is_some()) {
            return Err(ChatError::parameter(
                "unsupported_value",
                "Use a single plain-text input without tools for a stored or continued response.",
                "input",
            ));
        }
        if self.background == Some(true) && self.stream == Some(true) {
            return Err(ChatError::parameter("unsupported_value", "Use buffered output for a background response.", "stream"));
        }
        let mut messages = Vec::new();
        if let Some(instructions) = self.instructions {
            messages.push(Message::plain(Role::System, instructions));
        }
        match self.input {
            Input::Text(text) => messages.push(Message::plain(Role::User, text)),
            Input::Items(items) => {
                for item in items { messages.push(item.message()?); }
            }
        };
        let has_tools = !self.tools.is_empty();
        let format = self.text.and_then(|text| text.format);
        let wire = Wire::Responses(Settings {
            background: self.background.unwrap_or(false),
            context,
            max_output_tokens: self.max_output_tokens.unwrap_or(DEFAULT_OUTPUT_TOKENS),
            temperature: self.temperature,
            top_p: self.top_p,
            text: ResponseTextOptions {
                format: Some(format.clone().unwrap_or(ResponseTextFormat::Text)),
            },
            tools: self.tools.clone(),
            tool_choice: self.tool_choice.clone().unwrap_or(ResponseToolChoice::Mode(
                if has_tools { ToolMode::Auto } else { ToolMode::None },
            )),
            parallel_tool_calls: self.parallel_tool_calls.unwrap_or(has_tools),
        });
        Ok((
            ChatRequest {
                model: self.model,
                models: self.models,
                provider: self.provider,
                service_tier: self.service_tier,
                reasoning: self.reasoning,
                reasoning_effort: self.reasoning_effort,
                coding_benchmark: self.coding_benchmark,
                session_id: self.session_id,
                metadata: self.metadata,
                response_healing: self.response_healing,
                context_compression: None,
                tool_result_max_bytes: self.tool_result_max_bytes,
                prompt_cache_key: self.prompt_cache_key,
                messages,
                stream: self.stream,
                stream_options: None,
                n: None,
                max_tokens: None,
                max_completion_tokens: self.max_output_tokens,
                temperature: self.temperature,
                top_p: self.top_p,
                frequency_penalty: None,
                presence_penalty: None,
                seed: None,
                logprobs: false,
                top_logprobs: None,
                tools: self.tools.into_iter().map(|tool| match tool {
                    ResponseTool::Function { name, description, parameters, strict } => Tool {
                        kind: ToolType::Function,
                        function: FunctionDefinition { name, description, parameters, strict },
                    },
                }).collect(),
                tool_choice: self.tool_choice.map(|choice| match choice {
                    ResponseToolChoice::Mode(mode) => ToolChoice::Mode(mode),
                    ResponseToolChoice::Function { kind, name } => ToolChoice::Function {
                        kind, function: FunctionName { name },
                    },
                }),
                parallel_tool_calls: self.parallel_tool_calls,
                response_format: format.map(|format| match format {
                    ResponseTextFormat::Text => ResponseFormat::Text,
                    ResponseTextFormat::JsonObject => ResponseFormat::JsonObject,
                    ResponseTextFormat::JsonSchema { name, description, schema, strict } =>
                        ResponseFormat::JsonSchema { json_schema: OutputSchema { name, description, schema, strict } },
                }),
                modalities: Vec::new(),
                audio: None,
                unsupported: BTreeMap::new(),
            },
            wire,
        ))
    }
}

impl InputItem {
    fn message(self) -> Result<Message, ChatError> {
        Ok(match self {
            Self::Message(message) => message.message()?,
            Self::Function(FunctionItem::FunctionCall { call_id, name, arguments, .. }) =>
                Message::called(ToolCall { id: call_id, kind: ToolType::Function, function: FunctionCall { name, arguments } }),
            Self::Function(FunctionItem::FunctionCallOutput { call_id, output, .. }) => match output {
                FunctionOutput::Text(text) => Message::tool_result(call_id, text),
                FunctionOutput::Parts(parts) => Message::tool_result_parts(
                    call_id,
                    parts.into_iter().map(|FunctionOutputText::InputText { text }| ContentPart::Text { text }).collect(),
                ),
            },
        })
    }
}

impl InputMessage {
    fn message(self) -> Result<Message, ChatError> {
        let role = match self.role {
            InputRole::Developer | InputRole::System => Role::System,
            InputRole::User => Role::User,
            InputRole::Assistant => Role::Assistant,
        };
        Ok(match self.content {
            Content::Text(text) => Message::plain(role, text),
            Content::Parts(parts) if parts.iter().all(|part| matches!(part, TextPart::InputText { .. })) => {
                // Retain the previous plain-text representation for existing idempotent callers.
                let text = parts.into_iter().filter_map(|part| match part {
                    TextPart::InputText { text } => Some(text),
                    _ => None,
                }).collect();
                Message::plain(role, text)
            }
            Content::Parts(parts) => Message::parts(
                role, parts.into_iter().map(TextPart::normalize).collect::<Result<Vec<_>, _>>()?,
            ),
        })
    }
}

impl TextPart {
    fn normalize(self) -> Result<ContentPart, ChatError> {
        let invalid = || ChatError::parameter(
            "invalid_value", "Supply exactly one embedded media payload or scoped file ID.", "input",
        );
        Ok(match self {
            Self::InputText { text } | Self::OutputText { text, .. } => ContentPart::Text { text },
            Self::Asset { asset } => ContentPart::Asset { asset },
            Self::InputImage { image_url: Some(url), file_id: None, detail } =>
                ContentPart::ImageUrl { image_url: ImageUrl { url, detail } },
            Self::InputImage { image_url: None, file_id: Some(id), detail: None | Some(ImageDetail::Auto) } =>
                ContentPart::Asset { asset: AssetReference { kind: InputKind::ReferenceImage, source: AssetSource::Upload { id } } },
            Self::InputFile { filename, file_data: Some(file_data), file_id: None } =>
                ContentPart::File { file: FileInput { filename, file_data } },
            Self::InputFile { filename: None, file_data: None, file_id: Some(id) } =>
                ContentPart::Asset { asset: AssetReference { kind: InputKind::Document, source: AssetSource::Upload { id } } },
            _ => return Err(invalid()),
        })
    }
}

/// Create a buffered, streamed, or background text response through the scoped gateway.
#[utoipa::path(
    post, path = "/v1/responses", operation_id = "createResponse", tag = "chat",
    description = "Bearer keys support buffered or streamed responses. Set background=true for durable text execution with a stable Idempotency-Key. Background requests also support scoped browser sessions. Set store=true to keep one plain-text turn, or previous_response_id to continue a retained same-owner response.",
    security(("api_key" = []), ("project_api_key" = []), ("session_cookie" = [])),
    request_body = CreateResponse,
    params(
        background::ResponseScope,
        ("Idempotency-Key" = Option<String>, Header, description = "Stable key for the request intent. Required for background submissions."),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Authorized client reference."),
        ("X-TokenCraft-App-Ref" = Option<String>, Header, description = "Opaque application reference for usage and history."),
        ("X-TokenCraft-Max-Cost-Nanos" = Option<i64>, Header, description = "Estimated cost cap in nano-USD."),
        ("X-TokenCraft-Provider" = Option<String>, Header, description = "Authorized provider pin."),
        ("X-TokenCraft-Preferred-Providers" = Option<String>, Header, description = "Comma-separated provider priority or cheapest."),
        ("X-TokenCraft-Routing-Metadata" = Option<super::routing_metadata::RoutingMetadataOptIn>, Header, description = "Opt in to bounded routing evidence."),
        ("X-TokenCraft-Webhook-Subscription-Id" = Option<String>, Header, description = "Authorized completion webhook."),
    ),
    responses(
        (status = 200, description = "Synchronous response, named server-sent events, or matching background receipt.",
            content((background::ResponsesReply = "application/json"), (String = "text/event-stream")),
            headers(
                ("Location" = String, description = "Native status URL for a synchronous response or the original scoped background response URL."),
                ("TokenCraft-Request-Id" = String, description = "Canonical native request identifier."),
                ("TokenCraft-Service-Tier" = String, description = "Canonical service tier of the admitted request."),
                ("TokenCraft-Chat-Preset" = String, description = "Exact preset revision applied to this response, when selected by model alias."),
                ("TokenCraft-Response-Healing" = String, description = "Structured output disposition for opt-in buffered responses: unchanged, repaired, or skipped."),
                ("TokenCraft-Tool-Results-Truncated" = u8, description = "Number of function outputs shortened by the requested text byte limit."),
            )
        ),
        (status = 202, description = "Durable background admission.", body = background::BackgroundReceipt,
            headers(("Location" = String, description = "Scoped background response URL."),
                    ("TokenCraft-Request-Id" = String, description = "Canonical native request ID."),
                    ("TokenCraft-Tool-Results-Truncated" = u8, description = "Number of function outputs shortened by the requested text byte limit."))),
        (status = 403, description = "The request lacks permission or a project policy blocks the route or outbound user text.", body = ChatErrorResponse),
        (status = 429, description = "The active-request, organization submission, or concurrent stream limit was reached.", body = ChatErrorResponse,
            headers(("Retry-After" = u32, description = "Suggested retry delay in seconds for admission throttles."))),
        (status = 503, description = "Input asset storage is busy or the gateway is temporarily unavailable.", body = ChatErrorResponse,
            headers(("Retry-After" = u32, description = "Wait before retrying the same intent and idempotency key, in seconds."))),
        (status = 504, description = "The buffered request is still pending. Poll Location.", body = ChatErrorResponse),
        (status = "default", description = "Request error.", body = ChatErrorResponse),
    )
)]
pub(in crate::gateway_demo) async fn create(
    State(state): State<super::AppState>,
    Extension(catalog): Extension<std::sync::Arc<super::CatalogStore>>,
    Extension(webhooks): Extension<Option<std::sync::Arc<super::WebhookConfig>>>,
    Extension(providers): Extension<Option<std::sync::Arc<super::ProviderRuntime>>>,
    query: Result<Query<background::ResponseScope>, QueryRejection>,
    mut headers: HeaderMap,
    body: Result<Json<CreateResponse>, JsonRejection>,
) -> Result<Response, ChatError> {
    let access = if body.as_ref().is_ok_and(|body| body.background == Some(true)) {
        let Query(query) = query.map_err(background::scope_error)?;
        super::ChatAccess(background::BackgroundAccess::submit(&state, query, &mut headers).await?)
    } else {
        super::ChatAccess::authenticate(&headers, &state).await?
    };
    // Keep the shared admission future out of the Responses handler's stack frame.
    Box::pin(super::execute(
        state,
        catalog,
        webhooks,
        providers,
        access,
        headers,
        WireRequest::Responses(body),
    ))
    .await
}

#[derive(Serialize, ToSchema)]
#[schema(as = TextResponse)]
pub(super) struct Envelope {
    id: String,
    object: &'static str,
    created_at: i64,
    completed_at: Option<i64>,
    model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    service_tier: Option<super::super::service_tier::ServiceTier>,
    status: &'static str,
    error: Option<Value>,
    incomplete_details: Option<IncompleteDetails>,
    output: Vec<OutputItem>,
    usage: Option<TokenUsage>,
    instructions: Option<String>,
    max_output_tokens: u32,
    temperature: Option<f64>,
    top_p: Option<f64>,
    background: bool,
    store: bool,
    metadata: RequestMetadata,
    parallel_tool_calls: bool,
    previous_response_id: Option<String>,
    text: ResponseTextOptions,
    tool_choice: ResponseToolChoice,
    tools: Vec<ResponseTool>,
    truncation: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    tokencraft_metadata: Option<super::routing_metadata::InlineRoutingMetadata>,
}

impl Envelope {
    pub(super) fn with_routing(mut self, routing: Option<super::routing_metadata::InlineRoutingMetadata>) -> Self {
        self.tokencraft_metadata = routing;
        self
    }
}

#[derive(Serialize, ToSchema)]
#[schema(as = ResponsesIncompleteDetails)]
struct IncompleteDetails {
    reason: &'static str,
}

#[derive(Serialize, ToSchema)]
#[schema(as = ResponsesOutputMessage)]
struct OutputMessage {
    id: String,
    #[serde(rename = "type")]
    kind: &'static str,
    role: &'static str,
    status: &'static str,
    content: Vec<OutputText>,
}

#[derive(Serialize, ToSchema)]
#[serde(untagged)]
#[schema(as = ResponsesOutputItem)]
enum OutputItem {
    Message(OutputMessage),
    FunctionCall(OutputFunctionCall),
}

impl OutputItem {
    fn id(&self) -> &str {
        match self {
            Self::Message(item) => &item.id,
            Self::FunctionCall(item) => &item.id,
        }
    }
}

#[derive(Serialize, ToSchema)]
#[schema(as = ResponsesOutputFunctionCall)]
struct OutputFunctionCall {
    id: String,
    #[serde(rename = "type")]
    kind: &'static str,
    status: &'static str,
    call_id: String,
    name: String,
    arguments: String,
}

#[derive(Serialize, ToSchema)]
#[schema(as = ResponsesOutputText)]
struct OutputText {
    #[serde(rename = "type")]
    kind: &'static str,
    text: String,
    annotations: Vec<super::citations::ResponsesAnnotation>,
    logprobs: [Value; 0],
}

#[derive(Serialize, ToSchema)]
#[schema(as = ResponsesUsage)]
struct TokenUsage {
    input_tokens: i32,
    output_tokens: i32,
    total_tokens: i64,
    input_tokens_details: InputDetails,
    output_tokens_details: OutputDetails,
}

#[derive(Serialize, ToSchema)]
#[schema(as = ResponsesInputTokenDetails)]
struct InputDetails {
    /// Provider-reported input tokens read from its prompt cache.
    #[serde(skip_serializing_if = "Option::is_none")]
    cached_tokens: Option<i32>,
    /// Provider-reported input tokens written to its prompt cache.
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_write_tokens: Option<i32>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = ResponsesOutputTokenDetails)]
struct OutputDetails {
    /// Provider-reported reasoning tokens included in output_tokens.
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_tokens: Option<i32>,
}

pub(super) struct TextLifecycle<'a> {
    pub request: &'a str,
    pub model: &'a str,
    pub created: i64,
    pub service_tier: Option<super::super::service_tier::ServiceTier>,
    pub settings: &'a Settings,
}

impl TextLifecycle<'_> {
    fn response(&self, metadata: RequestMetadata) -> Envelope {
        Envelope {
            id: self.id("resp"),
            object: "response",
            created_at: self.created,
            completed_at: None,
            model: self.model.to_owned(),
            service_tier: self.service_tier,
            status: "in_progress",
            error: None,
            incomplete_details: None,
            output: Vec::new(),
            usage: None,
            instructions: None,
            max_output_tokens: self.settings.max_output_tokens,
            temperature: self.settings.temperature,
            top_p: self.settings.top_p,
            background: false,
            store: self.settings.context.store,
            metadata,
            parallel_tool_calls: self.settings.parallel_tool_calls,
            previous_response_id: self.settings.context.previous_id(),
            text: self.settings.text.clone(),
            tool_choice: self.settings.tool_choice.clone(),
            tools: self.settings.tools.clone(),
            truncation: "disabled",
            tokencraft_metadata: None,
        }
    }

    pub(super) fn terminal(
        &self,
        result: ChatResult,
        finish_reason: &str,
        completed: i64,
        usage: Option<Usage>,
        metadata: RequestMetadata,
    ) -> Envelope {
        let mut response = self.response(metadata);
        response.completed_at = Some(completed);
        let projected = CompletionOutput::new(self.request, result, finish_reason, usage);
        response.status = projected.status;
        response.incomplete_details = projected.incomplete_details;
        response.output = projected.output;
        response.usage = projected.usage;
        response
    }

    fn item(&self, status: &'static str, content: Vec<OutputText>) -> OutputMessage {
        output_message(self.request, status, content)
    }

    fn id(&self, prefix: &str) -> String {
        response_id(self.request, prefix)
    }

    fn function_id(&self, index: usize) -> String {
        function_id(self.request, index)
    }
}

struct CompletionOutput {
    status: &'static str,
    incomplete_details: Option<IncompleteDetails>,
    output: Vec<OutputItem>,
    usage: Option<TokenUsage>,
}

fn incomplete_details(finish_reason: &str) -> Option<IncompleteDetails> {
    match finish_reason {
        "length" => Some(IncompleteDetails { reason: "max_output_tokens" }),
        "content_filter" => Some(IncompleteDetails { reason: "content_filter" }),
        _ => None,
    }
}

impl CompletionOutput {
    fn new(request: &str, result: ChatResult, finish_reason: &str, usage: Option<Usage>) -> Self {
        let incomplete_details = incomplete_details(finish_reason);
        let status = if incomplete_details.is_some() { "incomplete" } else { "completed" };
        let mut output = Vec::new();
        if !result.text.is_empty() || result.tool_calls.is_empty() {
            output.push(OutputItem::Message(
                output_message(request, status, vec![output_text(
                    result.text, result.citations.into_iter().map(Into::into).collect(),
                )]),
            ));
        }
        output.extend(result.tool_calls.into_iter().enumerate().map(|(index, call)| {
            OutputItem::FunctionCall(OutputFunctionCall {
                id: function_id(request, index),
                kind: "function_call",
                status,
                call_id: call.id,
                name: call.function.name,
                arguments: call.function.arguments,
            })
        }));
        let usage = usage.map(|usage| {
            let details = usage.prompt_tokens_details.unwrap_or_default();
            TokenUsage {
                input_tokens: usage.prompt_tokens,
                output_tokens: usage.completion_tokens,
                total_tokens: usage.total_tokens,
                input_tokens_details: InputDetails {
                    cached_tokens: details.cached_tokens,
                    cache_write_tokens: details.cache_write_tokens,
                },
                output_tokens_details: OutputDetails {
                    reasoning_tokens: usage.completion_tokens_details.map(|details| details.reasoning_tokens),
                },
            }
        });
        Self { status, incomplete_details, output, usage }
    }
}

fn output_message(request: &str, status: &'static str, content: Vec<OutputText>) -> OutputMessage {
    OutputMessage {
        id: response_id(request, "msg"),
        kind: "message",
        role: "assistant",
        status,
        content,
    }
}

fn response_id(request: &str, prefix: &str) -> String {
    format!("{prefix}_{}", request.strip_prefix("req_").unwrap_or(request))
}

fn function_id(request: &str, index: usize) -> String {
    format!("{}_{index}", response_id(request, "fc"))
}

fn output_text(text: String, annotations: Vec<super::citations::ResponsesAnnotation>) -> OutputText {
    OutputText {
        kind: "output_text",
        text,
        annotations,
        logprobs: [],
    }
}

#[derive(Default)]
pub(super) struct Stream {
    sequence: u64,
    output_ids: Vec<String>,
    tools: BTreeMap<u8, StreamingTool>,
}

#[derive(Default)]
struct StreamingTool {
    id: Option<String>,
    name: Option<String>,
    arguments: String,
    output_index: Option<usize>,
}

impl Stream {
    pub(super) fn created(&mut self, lifecycle: &TextLifecycle<'_>, metadata: RequestMetadata) -> [Event; 2] {
        let envelope = lifecycle.response(metadata);
        [
            self.event("response.created", json!({"response":envelope})),
            self.event("response.in_progress", json!({"response":envelope})),
        ]
    }

    fn start_item(&mut self, lifecycle: &TextLifecycle<'_>) -> (usize, [Event; 2]) {
        let item = lifecycle.item("in_progress", Vec::new());
        let index = self.output_ids.len();
        self.output_ids.push(item.id.clone());
        (index, [
            self.event("response.output_item.added", json!({"output_index":index,"item":item})),
            self.event("response.content_part.added", json!({
                "output_index":index,"item_id":item.id,"content_index":0,"part":output_text(String::new(), Vec::new())
            })),
        ])
    }

    pub(super) fn delta(&mut self, lifecycle: &TextLifecycle<'_>, delta: ChatDelta) -> Vec<Event> {
        let mut events = Vec::new();
        if let Some(text) = delta.content.filter(|text| !text.is_empty()) {
            let id = lifecycle.id("msg");
            let index = match self.output_ids.iter().position(|item| item == &id) {
                Some(index) => index,
                None => {
                    let (index, start) = self.start_item(lifecycle);
                    events.extend(start);
                    index
                }
            };
            events.push(self.event("response.output_text.delta", json!({
                "output_index":index,"item_id":id,"content_index":0,"delta":text,"logprobs":[]
            })));
        }
        for delta in delta.tool_calls {
            let mut new_item = None;
            let item_id = lifecycle.function_id(usize::from(delta.index));
            let tool = self.tools.entry(delta.index).or_default();
            if let Some(id) = delta.id { tool.id = Some(id); }
            let mut argument_delta = None;
            if let Some(function) = delta.function {
                if let Some(name) = function.name { tool.name = Some(name); }
                if let Some(arguments) = function.arguments {
                    if tool.output_index.is_none() {
                        tool.arguments.push_str(&arguments);
                    } else {
                        argument_delta = Some(arguments);
                    }
                }
            }
            if let (None, Some(id), Some(name)) = (tool.output_index, tool.id.as_ref(), tool.name.as_ref()) {
                tool.output_index = Some(self.output_ids.len());
                self.output_ids.push(item_id.clone());
                new_item = Some(OutputFunctionCall {
                    id: item_id.clone(), kind: "function_call", status: "in_progress",
                    call_id: id.clone(), name: name.clone(), arguments: String::new(),
                });
                argument_delta = Some(std::mem::take(&mut tool.arguments));
            }
            let Some(index) = tool.output_index else { continue };
            if let Some(item) = new_item {
                events.push(self.event("response.output_item.added", json!({"output_index":index,"item":item})));
            }
            if let Some(arguments) = argument_delta.filter(|arguments| !arguments.is_empty()) {
                events.push(self.event("response.function_call_arguments.delta", json!({
                    "output_index":index,"item_id":item_id,"delta":arguments,
                })));
            }
        }
        events
    }

    pub(super) fn finish(&mut self, lifecycle: &TextLifecycle<'_>, mut response: Envelope) -> Vec<Event> {
        let mut events = Vec::new();
        if self.output_ids.is_empty() && matches!(response.output.first(), Some(OutputItem::Message(_))) {
            events.extend(self.start_item(lifecycle).1);
        }
        response.output.sort_by_key(|item| self.output_ids.iter().position(|id| id == item.id()));
        for (index, item) in response.output.iter().enumerate() {
            match item {
                OutputItem::Message(item) => {
                    let part = &item.content[0];
                    events.push(self.event("response.output_text.done", json!({
                        "output_index":index,"item_id":item.id,"content_index":0,"text":part.text,"logprobs":[]
                    })));
                    events.push(self.event("response.content_part.done", json!({
                        "output_index":index,"item_id":item.id,"content_index":0,"part":part
                    })));
                }
                OutputItem::FunctionCall(item) => events.push(self.event(
                    "response.function_call_arguments.done", json!({
                        "output_index":index,"item_id":item.id,"arguments":item.arguments,"name":item.name
                    }),
                )),
            }
            events.push(self.event("response.output_item.done", json!({"output_index":index,"item":item})));
        }
        let terminal_type = if response.status == "incomplete" {
            "response.incomplete"
        } else {
            "response.completed"
        };
        events.push(self.event(terminal_type, json!({"response":response})));
        events
    }

    pub(super) fn error(error: ChatError, sequence: u64) -> Event {
        Self {
            sequence,
            ..Self::default()
        }
        .event("error", error.responses_data())
    }

    fn event(&mut self, kind: &'static str, mut body: Value) -> Event {
        body["type"] = json!(kind);
        body["sequence_number"] = json!(self.sequence);
        self.sequence += 1;
        Event::default().event(kind).data(body.to_string())
    }
}

pub(super) fn json_error(error: JsonRejection) -> ChatError {
    match error.status() {
        StatusCode::PAYLOAD_TOO_LARGE | StatusCode::UNSUPPORTED_MEDIA_TYPE => {
            super::json_error(error)
        }
        _ => ChatError::parameter(
            "invalid_request",
            "Use a model alias and a string or a list of plain-text input messages.",
            "input",
        ),
    }
}
