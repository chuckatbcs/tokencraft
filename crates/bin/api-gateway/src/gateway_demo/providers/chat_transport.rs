use std::{
    time::{Duration, Instant},
};

use chrono::{DateTime, Utc};
use reqwest::{Client, RequestBuilder, Response, StatusCode, Url, header};
use serde::{Deserialize, Serialize};
use serde_json::{value::RawValue, Value};

use super::super::chat_input::{
    AudioOutput, ChatInput, ChatOptions, ChatParameters, ChatResult, ImageOutput, Message,
    OutputModality, ToolCall,
};
use super::super::chat::{citations, response_healing::{self, Outcome as HealingOutcome}};
use super::super::chat::tool_quality::{self, Outcome as ToolQualityOutcome};
use super::super::upstream_labels::provider_label;
use super::local_chat::compute::ComputeStack;

mod stream;
mod compute_evidence;
use compute_evidence::ComputeTrace;
use super::super::compute_evidence::ComputeOutcome;
pub(super) use stream::StreamSink;
pub(in crate::gateway_demo) use stream::purpose as stream_chunk_purpose;

const DEFAULT_MAX_BODY: usize = 512 * 1024;
const MAX_MEDIA_RESULT: usize = 2 * 1024 * 1024;
const MAX_BODY_WITH_MEDIA: usize = 4 * 1024 * 1024;
const MAX_RESULT: usize = 32 * 1024;
const REQUEST_TIMEOUT: Duration = Duration::from_secs(25);
const FAILOVER_WINDOW: Duration = Duration::from_secs(9);
const LEASE_MARGIN: Duration = Duration::from_secs(2);
const UNHEALTHY_COOLDOWN: Duration = Duration::from_secs(5);

pub struct Completion {
    pub result: ChatResult,
    pub response_healing: Option<HealingOutcome>,
    pub tool_quality: Option<ToolQualityOutcome>,
    pub handle: String,
    pub model: Option<String>,
    pub provider: Option<String>,
    pub input_tokens: Option<i32>,
    pub output_tokens: Option<i32>,
    pub reasoning_tokens: Option<i32>,
    pub cached_input_tokens: Option<i32>,
    pub cache_write_input_tokens: Option<i32>,
    pub cost_usd_nanos: Option<i64>,
}

impl Completion {
    fn settle(
        mut self,
        parameters: &ChatParameters,
        heal: bool,
        upstream_model: &str,
        malformed: impl FnOnce(Self) -> SubmitOutcome,
    ) -> SubmitOutcome {
        if self.model.as_deref() == Some(upstream_model) {
            self.tool_quality = tool_quality::classify(parameters, &self.result);
        }
        let reason = self.result.finish_reason.as_deref();
        if reason == Some("stop") && self.result.tool_calls.is_empty() && parameters.requires_tool() {
            self.response_healing = heal.then_some(HealingOutcome::Skipped);
            return SubmitOutcome::InvalidCompletion(self, "provider_required_tool_missing");
        }
        let eligible = reason == Some("stop") && self.result.tool_calls.is_empty()
            && self.result.images.is_empty() && self.result.audio.is_none();
        if parameters.valid_completion(&self.result.text, &self.result.tool_calls, reason) {
            self.response_healing = heal.then_some(if eligible { HealingOutcome::Unchanged } else { HealingOutcome::Skipped });
            return SubmitOutcome::Completed(self);
        }
        if heal && eligible {
            if let Some(text) = parameters.response_format.as_ref()
                .and_then(|format| response_healing::repair(&self.result.text, format))
            {
                self.result.text = text;
                self.result.citations.clear();
                self.response_healing = Some(HealingOutcome::Repaired);
                return SubmitOutcome::Completed(self);
            }
            self.response_healing = Some(HealingOutcome::Unrepairable);
            return SubmitOutcome::InvalidCompletion(self, "provider_structured_output_invalid");
        }
        malformed(self)
    }
}

pub enum SubmitOutcome {
    Completed(Completion),
    InvalidCompletion(Completion, &'static str),
    Interrupted(Completion),
    Rejected(&'static str),
    Uncertain(&'static str),
    UnrecognizedToolReply(ToolQualityOutcome),
}

pub struct ChatClient {
    destination: Destination,
    client: Client,
    reports_billed_usd: bool,
}

enum Destination {
    Direct {
        endpoint: Url,
        credentials: Option<header::HeaderValue>,
        tenant_keys: bool,
    },
    Compute(ComputeStack),
}

pub(super) struct ChatCall<'a> {
    pub model: &'a str,
    pub input: &'a ChatInput,
    pub stream: bool,
    pub dispatch: Option<ChatDispatch<'a>>,
    pub tenant_key: Option<&'a header::HeaderValue>,
}

pub(super) struct ChatDispatch<'a> {
    pub pool: Option<&'a db::PgPool>,
    pub request_id: &'a str,
    pub trace_id: Option<&'a str>,
    pub lease: DateTime<Utc>,
}

impl ChatClient {
    pub(super) fn local(endpoint: Url, token: Option<&str>) -> anyhow::Result<Self> {
        let auth = token
            .map(authorization)
            .transpose()
            .map_err(|_| anyhow::anyhow!("invalid local chat bearer key"))?;
        Self::build(Destination::Direct {
            endpoint,
            credentials: auth,
            tenant_keys: false,
        })
    }

    pub(super) fn tenant(endpoint: Url, token: &str) -> anyhow::Result<Self> {
        let credentials = authorization(token)
            .map_err(|_| anyhow::anyhow!("invalid tenant binding service key"))?;
        Self::build(Destination::Direct { endpoint, credentials: Some(credentials), tenant_keys: true })
    }

    pub(super) fn with_billing_authority(mut self, enabled: bool) -> Self {
        self.reports_billed_usd = enabled;
        self
    }

    pub(super) fn requires_tenant_key(&self) -> bool {
        matches!(&self.destination, Destination::Direct { tenant_keys: true, .. })
    }

    pub(super) fn worker_origin(&self) -> Option<String> {
        match &self.destination {
            Destination::Direct { endpoint, .. } => Some(endpoint.origin().ascii_serialization()),
            Destination::Compute(_) => None,
        }
    }

    pub(super) fn compute_stack(&self) -> Option<&ComputeStack> {
        match &self.destination {
            Destination::Compute(stack) => Some(stack),
            _ => None,
        }
    }

    pub(super) fn compute(stack: ComputeStack) -> anyhow::Result<Self> {
        Self::build(Destination::Compute(stack))
    }

    fn build(destination: Destination) -> anyhow::Result<Self> {
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .connect_timeout(Duration::from_secs(3))
            .timeout(REQUEST_TIMEOUT)
            .build()?;
        Ok(Self {
            destination,
            client,
            reports_billed_usd: false,
        })
    }

    pub(super) fn covers_compute_regions(&self, declared: &[String]) -> bool {
        match &self.destination {
            Destination::Compute(stack) => stack.covers_regions(declared),
            Destination::Direct { .. } => true,
        }
    }

    pub(super) async fn submit_for_run(&self, call: ChatCall<'_>) -> SubmitOutcome {
        let mut response = match self.send(&call).await {
            Ok(response) => response,
            Err(outcome) => return outcome,
        };
        let mut body = Vec::new();
        let max_body = response_limit(&call.input.parameters);
        loop {
            match response.chunk().await {
                Ok(Some(chunk)) if body.len() + chunk.len() <= max_body => {
                    body.extend_from_slice(&chunk)
                }
                Ok(None) => break,
                Ok(Some(_)) => return SubmitOutcome::Uncertain("provider_response_too_large"),
                Err(_) => return SubmitOutcome::Uncertain("provider_transport_interrupted"),
            }
        }
        let malformed = || SubmitOutcome::Uncertain("provider_response_unrecognized");
        match completion(&body, &call.input.parameters, call.model) {
            Some(mut result) => {
                if !self.reports_billed_usd || result.model.as_deref() != Some(call.model) {
                    result.cost_usd_nanos = None;
                }
                if let Some(spec) = &call.input.decision {
                    return if spec.validate_result(&result.result).is_some() {
                        SubmitOutcome::Completed(result)
                    } else {
                        SubmitOutcome::InvalidCompletion(result, "provider_decision_invalid")
                    };
                }
                if let Some(extraction) = &call.input.extraction {
                    return if extraction.validate_completion(&mut result.result, &call.input.messages) {
                        SubmitOutcome::Completed(result)
                    } else {
                        SubmitOutcome::InvalidCompletion(result, "provider_extraction_invalid")
                    };
                }
                result.settle(&call.input.parameters, call.input.response_healing, call.model, |reply| {
                    reply.tool_quality.map_or_else(malformed, SubmitOutcome::UnrecognizedToolReply)
                })
            }
            None => malformed(),
        }
    }

    async fn send(&self, call: &ChatCall<'_>) -> Result<Response, SubmitOutcome> {
        if self.requires_tenant_key() != call.tenant_key.is_some() {
            return Err(SubmitOutcome::Rejected("provider_credential_unavailable"));
        }
        if let Destination::Compute(stack) = &self.destination {
            return self.send_compute(stack, call).await;
        }
        let request = self.direct_request(call).map_err(SubmitOutcome::Rejected)?;
        checked_response(request.send().await)
    }

    fn direct_request(&self, call: &ChatCall<'_>) -> Result<RequestBuilder, &'static str> {
        let Destination::Direct {
            endpoint,
            credentials,
            ..
        } = &self.destination
        else {
            return Err("provider_binding_unavailable");
        };
        let mut request = self.post(endpoint, credentials.clone());
        if let Some(key) = call.tenant_key {
            request = request.header("x-tokencraft-upstream-key", key.clone());
        }
        self.request(request, call)
    }

    async fn send_compute(
        &self,
        stack: &ComputeStack,
        call: &ChatCall<'_>,
    ) -> Result<Response, SubmitOutcome> {
        let Some(dispatch) = &call.dispatch else {
            return Err(SubmitOutcome::Rejected("compute_dispatch_unavailable"));
        };
        let trace = ComputeTrace::new(dispatch)?;
        let retry_until = Instant::now() + FAILOVER_WINDOW;
        let mut reason = "compute_targets_cooling_down";
        let remaining = || {
            (dispatch.lease - Utc::now())
                .to_std()
                .ok()
                .and_then(|remaining| remaining.checked_sub(LEASE_MARGIN))
                .filter(|remaining| !remaining.is_zero())
        };
        use crate::gateway_demo::compute_providers;
        let policy = if let Some(pool) = dispatch.pool {
            Some(tokio::time::timeout(Duration::from_secs(1),
                compute_providers::dispatch_policy(pool, dispatch.request_id))
                .await.ok().and_then(Result::ok)
                .ok_or(SubmitOutcome::Rejected("compute_policy_unavailable"))?)
        } else {
            None
        };
        let account = policy.as_ref().map(|(account, _)| account);
        let order = policy.as_ref().and_then(|(_, policies)| compute_providers::order(policies, &stack.name));
        let targets = stack.ordered_targets(dispatch.request_id, account, order);
        if targets.is_empty() {
            return Err(SubmitOutcome::Rejected("compute_targets_excluded"));
        }
        for target in targets {
            let now = Instant::now();
            let Some(lease_budget) = remaining() else {
                return Err(SubmitOutcome::Rejected("compute_dispatch_deadline"));
            };
            if now >= retry_until {
                break;
            }
            if !target.available(now) {
                continue;
            }
            let request = self.request(self.post(&target.endpoint, target.auth.clone()), call)
                .map_err(SubmitOutcome::Rejected)?;
            let evidence_budget = lease_budget.min(retry_until.saturating_duration_since(Instant::now()));
            let attempt = trace.start(target, stack, evidence_budget).await?;
            let Some(timeout) = remaining().filter(|_| Instant::now() < retry_until) else {
                attempt.record(ComputeOutcome::DeadlineBeforeSend, None).await;
                return Err(SubmitOutcome::Rejected("compute_dispatch_deadline"));
            };
            let result = request.timeout(timeout.min(REQUEST_TIMEOUT)).send().await;
            let (failure, cooldown) = match result {
                Err(ref error) if error.is_connect() => {
                    (ComputeOutcome::ConnectionFailed, UNHEALTHY_COOLDOWN)
                }
                Ok(ref response)
                    if response.status() == StatusCode::TOO_MANY_REQUESTS
                        && target.retries_rate_limit() =>
                {
                    let seconds = response
                        .headers()
                        .get(header::RETRY_AFTER)
                        .and_then(|value| value.to_str().ok())
                        .and_then(|value| value.parse::<u64>().ok())
                        .unwrap_or(2)
                        .clamp(1, 30);
                    (ComputeOutcome::CapacityRejected, Duration::from_secs(seconds))
                }
                result => {
                    let (outcome, unhealthy) = match &result {
                        Ok(response) if response.status().is_success() => {
                            (ComputeOutcome::ResponseStarted, false)
                        }
                        Ok(response) => (ComputeOutcome::UpstreamError, response.status().is_server_error()),
                        Err(_) => (ComputeOutcome::TransportUnconfirmed, true),
                    };
                    if unhealthy {
                        // Avoid this target on fresh requests. The current request may have run.
                        target.cool_down_until(Instant::now() + UNHEALTHY_COOLDOWN);
                    }
                    attempt.record(outcome, result.as_ref().ok()).await;
                    return checked_response(result);
                }
            };
            reason = failure.code();
            target.cool_down_until(Instant::now() + cooldown);
            attempt.record(failure, result.as_ref().ok()).await;
        }
        Err(SubmitOutcome::Rejected(reason))
    }

    fn post(&self, endpoint: &Url, auth: Option<header::HeaderValue>) -> RequestBuilder {
        let request = self.client.post(endpoint.clone());
        match auth {
            Some(auth) => request.header(header::AUTHORIZATION, auth),
            None => request,
        }
    }

    fn request(
        &self,
        request: RequestBuilder,
        call: &ChatCall<'_>,
    ) -> Result<RequestBuilder, &'static str> {
        let input = call.input;
        #[derive(Serialize)]
        struct StreamOptions {
            include_usage: bool,
        }
        #[derive(Serialize)]
        struct WireRequest<'a> {
            model: &'a str,
            messages: &'a [Message],
            #[serde(skip_serializing_if = "Option::is_none")]
            max_tokens: Option<u32>,
            #[serde(skip_serializing_if = "Option::is_none")]
            max_completion_tokens: Option<u32>,
            #[serde(skip_serializing_if = "Option::is_none")]
            reasoning_effort: Option<super::super::reasoning::ReasoningEffort>,
            #[serde(skip_serializing_if = "Option::is_none")]
            extra_body: Option<serde_json::Value>,
            #[serde(skip_serializing_if = "Option::is_none")]
            prompt_cache_key: Option<&'a str>,
            stream: bool,
            #[serde(skip_serializing_if = "Option::is_none")]
            stream_options: Option<StreamOptions>,
            #[serde(flatten)]
            options: ChatOptions,
            #[serde(flatten)]
            parameters: &'a ChatParameters,
        }
        let request = if call.stream {
            request.header(header::ACCEPT, "text/event-stream")
        } else {
            request
        };
        let trace_id = call.dispatch.as_ref().and_then(|dispatch| dispatch.trace_id);
        let request = crate::middleware::trace_context::attach_provider_trace(request, trace_id);
        Ok(request.json(&WireRequest {
            model: call.model,
            messages: &input.messages,
            max_tokens: input.reasoning_effort.is_none().then_some(input.max_tokens),
            max_completion_tokens: input.reasoning_effort.map(|_| input.max_tokens),
            reasoning_effort: input.reasoning_effort,
            extra_body: input.reasoning_budget.map(super::super::reasoning::Budget::wire_extra),
            prompt_cache_key: input.prompt_cache_key.as_deref(),
            stream: call.stream,
            stream_options: call.stream.then_some(StreamOptions {
                include_usage: true,
            }),
            options: input.options,
            parameters: &input.parameters,
        }))
    }
}

fn response_limit(parameters: &ChatParameters) -> usize {
    if parameters.modalities.iter().any(|modality| *modality != OutputModality::Text) {
        MAX_BODY_WITH_MEDIA
    } else {
        DEFAULT_MAX_BODY
    }
}

fn checked_response(result: reqwest::Result<Response>) -> Result<Response, SubmitOutcome> {
    match result {
        Ok(response) if response.status().is_success() => Ok(response),
        Ok(response) => Err(rejection(response.status().as_u16())),
        Err(_) => Err(SubmitOutcome::Uncertain("provider_transport_interrupted")),
    }
}

fn rejection(status: u16) -> SubmitOutcome {
    match status {
        429 => SubmitOutcome::Rejected("provider_rate_limited"),
        400 | 401 | 402 | 403 | 404 | 413 | 422 => {
            SubmitOutcome::Rejected("provider_rejected_request")
        }
        _ => SubmitOutcome::Uncertain("provider_outcome_unconfirmed"),
    }
}

pub(super) fn authorization(key: &str) -> Result<header::HeaderValue, header::InvalidHeaderValue> {
    let mut auth = header::HeaderValue::from_str(&format!("Bearer {key}"))?;
    auth.set_sensitive(true);
    Ok(auth)
}

#[derive(Deserialize)]
struct WireResponse<'a> {
    id: String,
    model: Option<String>,
    provider: Option<Value>,
    #[serde(borrow)]
    choices: Vec<Choice<'a>>,
    usage: Option<Usage>,
}

#[derive(Deserialize)]
struct Choice<'a> {
    finish_reason: Option<String>,
    #[serde(borrow)]
    message: &'a RawValue,
    #[serde(borrow)]
    logprobs: Option<&'a RawValue>,
}

#[derive(Deserialize)]
struct Reply {
    content: Option<String>,
    #[serde(default)]
    tool_calls: Vec<ToolCall>,
    #[serde(default)]
    images: Vec<ImageOutput>,
    audio: Option<AudioOutput>,
}

/// Parse optional evidence independently so invalid metadata cannot invalidate the answer.
#[derive(Deserialize)]
struct CitationMetadata<'a> {
    role: String,
    #[serde(borrow)]
    annotations: Option<&'a RawValue>,
}

#[derive(Default, Deserialize)]
struct Usage {
    prompt_tokens: Option<i32>,
    completion_tokens: Option<i32>,
    completion_tokens_details: Option<Value>,
    prompt_tokens_details: Option<Value>,
    cost: Option<Value>,
}

impl Usage {
    fn reasoning_tokens(&self) -> Option<i32> {
        let total = self.completion_tokens?;
        let count = i32::try_from(
            self.completion_tokens_details.as_ref()?.get("reasoning_tokens")?.as_i64()?,
        ).ok()?;
        (0..=total).contains(&count).then_some(count)
    }

    fn prompt_cache(&self) -> (Option<i32>, Option<i32>) {
        let total = self.prompt_tokens.filter(|total| *total >= 0);
        let (Some(total), Some(details)) = (total, self.prompt_tokens_details.as_ref()) else {
            return (None, None);
        };
        let count = |key: &str| {
            i32::try_from(details.get(key)?.as_i64()?).ok().filter(|value| (0..=total).contains(value))
        };
        let (read, write) = (count("cached_tokens"), count("cache_write_tokens"));
        if i64::from(read.unwrap_or(0)) + i64::from(write.unwrap_or(0)) > i64::from(total) {
            (None, None)
        } else {
            (read, write)
        }
    }

    fn billed_usd_nanos(&self) -> Option<i64> {
        let Value::Number(amount) = self.cost.as_ref()? else { return None };
        crate::gateway_demo::catalog_observations::json_number_with_scale(amount, 9)
            .filter(|amount| *amount >= 0)
    }
}

fn completion(body: &[u8], parameters: &ChatParameters, upstream_model: &str) -> Option<Completion> {
    let mut reply: WireResponse = serde_json::from_slice(body).ok()?;
    let handle = safe_label(reply.id, 160)?;
    if reply.choices.len() != 1 {
        return None;
    }
    let choice = reply.choices.pop()?;
    if choice.finish_reason.as_deref() == Some("error") {
        return None;
    }
    let Reply { content, tool_calls, images, audio } = serde_json::from_str(choice.message.get()).ok()?;
    if tool_calls.len() > 16 || tool_calls.iter().any(|call| !call.valid())
        || (choice.finish_reason.as_deref() == Some("tool_calls")) != !tool_calls.is_empty()
        || (content.is_none() && tool_calls.is_empty() && images.is_empty() && audio.is_none())
        || (!images.is_empty() && (!parameters.modalities.contains(&OutputModality::Image)
            || images.len() > 8 || images.iter().any(|image| !image.valid(MAX_MEDIA_RESULT))))
        || audio.as_ref().is_some_and(|audio| !parameters.modalities.contains(&OutputModality::Audio)
            || !audio.valid(parameters.audio.as_ref().map(|options| options.format), MAX_MEDIA_RESULT))
    {
        return None;
    }
    let text = content.unwrap_or_default();
    if text.len() > MAX_RESULT {
        return None;
    }
    let logprobs = if parameters.logprobs && !text.is_empty()
        && tool_calls.is_empty() && images.is_empty() && audio.is_none()
        && reply.model.as_deref() == Some(upstream_model)
    {
        choice.logprobs.and_then(|raw| crate::gateway_demo::chat::logprobs::read(raw, parameters.top_logprobs))
    } else { None };
    let citations = if choice.finish_reason.as_deref() == Some("stop")
        && reply.model.as_deref() == Some(upstream_model)
        && tool_calls.is_empty() && images.is_empty() && audio.is_none()
    {
        serde_json::from_str::<CitationMetadata<'_>>(choice.message.get()).ok()
            .filter(|metadata| metadata.role == "assistant")
            .map_or_else(Vec::new, |metadata| citations::read(&text, metadata.annotations))
    } else {
        Vec::new()
    };
    let usage = reply.usage.unwrap_or_default();
    let (cached_input_tokens, cache_write_input_tokens) = usage.prompt_cache();
    Some(Completion {
        response_healing: None,
        tool_quality: None,
        result: ChatResult {
            text,
            finish_reason: choice.finish_reason.and_then(|value| safe_label(value, 48)),
            citations,
            tool_calls,
            images,
            audio,
            logprobs,
        },
        handle,
        model: reply.model.and_then(|value| safe_label(value, 160)),
        provider: provider_label(reply.provider.as_ref().and_then(Value::as_str)).map(str::to_owned),
        input_tokens: usage.prompt_tokens.filter(|count| *count >= 0),
        output_tokens: usage.completion_tokens.filter(|count| *count >= 0),
        reasoning_tokens: usage.reasoning_tokens(),
        cached_input_tokens,
        cache_write_input_tokens,
        cost_usd_nanos: usage.billed_usd_nanos(),
    })
}

fn safe_label(value: String, max: usize) -> Option<String> {
    (!value.is_empty() && value.len() <= max && !value.chars().any(char::is_control))
        .then_some(value)
}

#[cfg(test)]
mod tests {
    use super::Usage;
    use serde_json::{json, Value};

    fn prompt_cache(usage: Value) -> (Option<i32>, Option<i32>) {
        serde_json::from_value::<Usage>(usage).unwrap().prompt_cache()
    }

    #[test]
    fn prompt_cache_preserves_reported_zero_and_independent_counts() {
        assert_eq!(prompt_cache(json!({
            "prompt_tokens": 10,
            "prompt_tokens_details": {"cached_tokens": 0, "cache_write_tokens": 10},
        })), (Some(0), Some(10)));
        assert_eq!(prompt_cache(json!({
            "prompt_tokens": 10,
            "prompt_tokens_details": {"cached_tokens": "0", "cache_write_tokens": 0},
        })), (None, Some(0)));
        assert_eq!(prompt_cache(json!({"prompt_tokens": 10})), (None, None));
    }

    #[test]
    fn prompt_cache_rejects_counts_outside_reported_input() {
        for usage in [
            json!({"prompt_tokens": 10, "prompt_tokens_details": {"cached_tokens": -1, "cache_write_tokens": 11}}),
            json!({"prompt_tokens": 10, "prompt_tokens_details": {"cached_tokens": 5, "cache_write_tokens": 6}}),
            json!({"prompt_tokens": 10, "prompt_tokens_details": {"cached_tokens": 0.0}}),
            json!({"prompt_tokens": 10, "prompt_tokens_details": true}),
            json!({"prompt_tokens": -1, "prompt_tokens_details": {"cached_tokens": 0}}),
            json!({"prompt_tokens_details": {"cached_tokens": 0}}),
        ] {
            assert_eq!(prompt_cache(usage), (None, None));
        }
    }

    #[test]
    fn reasoning_tokens_require_an_integer_within_reported_output() {
        for (total, detail, expected) in [
            (json!(7), json!(0), Some(0)),
            (json!(7), json!(7), Some(7)),
            (json!(7), json!(8), None),
            (json!(7), json!(-1), None),
            (json!(7), json!(1.0), None),
            (json!(7), json!("1"), None),
            (json!(null), json!(0), None),
        ] {
            let usage: Usage = serde_json::from_value(json!({
                "completion_tokens": total,
                "completion_tokens_details": {"reasoning_tokens": detail},
            })).unwrap();
            assert_eq!(usage.reasoning_tokens(), expected);
        }
    }
}
