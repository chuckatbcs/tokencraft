use std::time::{Duration, Instant, SystemTime};

use reqwest::header::{
    HeaderMap, HeaderValue, ACCEPT, AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE, ETAG, IF_NONE_MATCH, LOCATION, RETRY_AFTER,
};
use reqwest::{Client, Method, RequestBuilder, Response, StatusCode, Url};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::Value;

use crate::chat_batches::{chat_batch_path, ChatBatch, ChatBatchEvaluationSuite, ChatBatchInput, ChatBatchOptions, ChatBatchPage,
    ChatSynthesisInput, ChatSynthesisQuote};
use crate::background_responses::{
    native_response_id, BackgroundResponse, BackgroundResponseOptions, BackgroundResponseReceipt, ResponseStatus,
};
use crate::compatible_chat::{
    ChatCacheStatus, ChatCompletion, ChatCompletionResult, ChatResponseHealingOutcome, CompatibleChatOptions,
    CompatibleChatReceipt, ROUTING_METADATA_HEADER,
};
use crate::content::{validate_artifact_ref, verify_download, MAX_ARTIFACT_BYTES};
use crate::decisions::{DecisionReceipt, DecisionRequest, DecisionView};
use crate::extractions::{ExtractionReceipt, ExtractionRequest, ExtractionView};
use crate::audio::{AudioCatalogOperation, AudioModel, AudioModelList, FormattedTranscription, MAX_SPEECH_BYTES, SpeechRequest, SpeechResult, TranscriptionFormat, TranscriptionRequest, TranscriptionResult, TranscriptionUpload, invalid_audio, read_transcript};
use crate::embeddings::{CompatibleInferenceOptions, CompatibleInferenceReceipt, EmbeddingList, EmbeddingRequest, EmbeddingResult};
use crate::rerank::{RankedMultimodalSource, RerankInput, RerankMultimodalInput, RerankMultimodalResult, RerankOptions, RerankResponse, RerankResult};
use crate::generation_metadata::GenerationMetadata;
use crate::request_sessions::{RequestSessionDetail, RequestSessionList, RequestSessionOptions};
use crate::router_activity::{ChatRouter, RouterActivity, RouterActivityOptions};
use crate::inference_apps::{self, InferenceAppAuthorization, InferenceAppExchange, InferenceAppToken};
use crate::inference::{WebFetchProviderResult, WebFetchRequest, WebSearchProviderResult, WebSearchRequest};
use crate::management_keys::{ManagedInferenceKeyBudget, ManagedInferenceKeyInput, ManagedInferenceKeyPage, ManagedInferenceKeyReceipt,
    checked_inference_key_id, credential_response_error};
use crate::endpoint_performance::{valid_catalog_identifier, EndpointPerformance, EndpointPerformanceOptions, PerformanceEndpointInventory};
use crate::benchmarks::{CodingBenchmarkRequirement, ModelBenchmarkOptions, ModelBenchmarkReport, ModelBenchmarkScope};
use crate::images::{ImageGeneration, ImageGenerationInput, ImageGenerationQuote, ImageGenerationReceipt, ImagePreview, ImagePreviewFrame};
use crate::videos::{VideoGeneration, VideoGenerationInput, VideoGenerationQuote, VideoGenerationReceipt, VideoHistoryPage, VideoPreview};
use crate::WorkloadIdentityToken;
use crate::trace::{submit_traceparent, OtlpTrace, RequestTraceSnapshot, TraceBaseline};
use crate::{
    valid_id, AnalyticsClassification, AnalyticsMetadata, AnalyticsReportSpec, ArtifactRef, AudioProviderResult, Catalog, ChatMessage, ChatOptions, CurrentKey, CurrentKeyKind, DiagnosticRequestPage, Error, ImageProviderResult,
    AttributedRequest, AttributedRequestFilters, AttributedRequestPage, CatalogReleaseFeed, FilteredUsageReport,
    InferenceOptions, InferenceProviderResult, InferenceRequest, ListOptions, MeshProviderResult, Message, ModelCatalog, ModelDataFilters, ModelFilters,
    CompatibleModelOptions, CompatibleModels, ModelDiscoverySort, ModelInputModality, ModelMetadataFilters, ModelOffers, ModelOutputModality,
    ModelRetirementImpact, ModelRetirementImpactRange, ModelRetirementSchedule,
    ModelSupportedParameter, OperationFeature, PolicySetting, ProjectProviderDirectory, Provider, ProviderPath,
    OfferThresholds, OperationInput, ProviderResult, Quote, QuoteInput, QuoteOptions, Receipt, RequestDiagnostic, RequestEvents, RequestFilters,
    ReasoningEffort, RequestHistogram, RequestPage, RequestStatus, RequestTrace, ResponseCacheActivity, ResponseCacheActivityOptions, RoutePreview, RoutePreviewOptions, ServiceTier, SubmitOptions,
    UsageFilters, UsageGrouping, UsageOptions, UsageReport, VerifiedArtifact, VideoProviderResult, WaitOptions,
};

#[derive(Clone)]
pub struct TokenCraftClient {
    origin: Url,
    bearer: Option<HeaderValue>,
    http: Client,
    app_ref: Option<String>,
    submit_traceparent: Option<HeaderValue>,
    timeout: Duration,
    submit_max_attempts: u8,
    download_max_attempts: u8,
    usage_max_attempts: u8,
}

impl TokenCraftClient {
    /// Queue a typed decision. Retry with the same key and input to recover admission.
    pub async fn submit_decision(&self, input: &DecisionRequest, idempotency_key: &str) -> Result<DecisionReceipt, Error> {
        validate_idempotency_key(idempotency_key)?;
        let mut input = input.clone();
        if input.app_ref.is_none() {
            input.app_ref.clone_from(&self.app_ref);
        }
        let mut request = self.request(Method::POST, "v1/decisions", true)?
            .header("Idempotency-Key", idempotency_key)
            .json(&input);
        if let Some(traceparent) = &self.submit_traceparent {
            request = request.header("traceparent", traceparent.clone());
        }
        let (response, status, headers): (DecisionReceipt, _, _) = self.send_idempotent(request).await?;
        check_native_receipt(&response.receipt, status, &headers)?;
        if response.decision_url.split('?').next() != Some(format!("/v1/decisions/{}", response.receipt.id).as_str())
            || headers.get(LOCATION).and_then(|location| location.to_str().ok()) != Some(response.decision_url.as_str())
        {
            return Err(Error::Gateway {
                status, code: "invalid_response".into(),
                message: "the gateway returned an inconsistent decision receipt".into(), request_id: None,
            });
        }
        Ok(response)
    }

    pub async fn decision(&self, id: &str, client_ref: Option<&str>) -> Result<DecisionView, Error> {
        if !valid_id(id, "req_") {
            return Err(Error::InvalidInput("supply a valid TokenCraft request ID"));
        }
        let mut request = self.request(Method::GET, &format!("v1/decisions/{id}"), true)?
            .header(CACHE_CONTROL, "no-store");
        if let Some(client_ref) = client_ref {
            request = request.query(&[("client_ref", client_ref)]);
        }
        let value: DecisionView = self.send(request, Some(id)).await?;
        check_request_id(&value.id, id)?;
        Ok(value)
    }

    /// Queue typed field extraction. Retry with the same key and input to recover admission.
    pub async fn submit_extraction(&self, input: &ExtractionRequest, idempotency_key: &str) -> Result<ExtractionReceipt, Error> {
        self.submit_extraction_request(input, idempotency_key, false).await
    }

    /// Queue typed extraction with verified excerpts. Supply inline text without attachments.
    pub async fn submit_extraction_with_source_evidence(&self, input: &ExtractionRequest, idempotency_key: &str) -> Result<ExtractionReceipt, Error> {
        self.submit_extraction_request(input, idempotency_key, true).await
    }

    async fn submit_extraction_request(&self, input: &ExtractionRequest, idempotency_key: &str, source_evidence: bool) -> Result<ExtractionReceipt, Error> {
        #[derive(serde::Serialize)]
        struct Body<'a> {
            #[serde(flatten)]
            input: &'a ExtractionRequest,
            #[serde(skip_serializing_if = "std::ops::Not::not")]
            source_evidence: bool,
        }
        validate_idempotency_key(idempotency_key)?;
        let mut input = input.clone();
        if input.app_ref.is_none() {
            input.app_ref.clone_from(&self.app_ref);
        }
        let mut request = self.request(Method::POST, "v1/extractions", true)?
            .header("Idempotency-Key", idempotency_key)
            .json(&Body { input: &input, source_evidence });
        if let Some(traceparent) = &self.submit_traceparent {
            request = request.header("traceparent", traceparent.clone());
        }
        let (response, status, headers): (ExtractionReceipt, _, _) = self.send_idempotent(request).await?;
        check_native_receipt(&response.receipt, status, &headers)?;
        if response.extraction_url.split('?').next() != Some(format!("/v1/extractions/{}", response.receipt.id).as_str())
            || headers.get(LOCATION).and_then(|location| location.to_str().ok()) != Some(response.extraction_url.as_str())
        {
            return Err(Error::Gateway {
                status, code: "invalid_response".into(),
                message: "the gateway returned an inconsistent extraction receipt".into(), request_id: None,
            });
        }
        Ok(response)
    }

    pub async fn extraction(&self, id: &str, client_ref: Option<&str>) -> Result<ExtractionView, Error> {
        if !valid_id(id, "req_") {
            return Err(Error::InvalidInput("supply a valid TokenCraft request ID"));
        }
        let mut request = self.request(Method::GET, &format!("v1/extractions/{id}"), true)?
            .header(CACHE_CONTROL, "no-store");
        if let Some(client_ref) = client_ref {
            request = request.query(&[("client_ref", client_ref)]);
        }
        let value: ExtractionView = self.send(request, Some(id)).await?;
        check_request_id(&value.id, id)?;
        Ok(value)
    }

    /// Rank candidate documents and retain the native receipt for usage and cost.
    pub async fn rerank(&self, input: &RerankInput, options: RerankOptions<'_>) -> Result<RerankResult, Error> {
        let (ranking, receipt): (RerankResponse, _) = self.compatible_inference("v1/rerank", input, options).await?;
        ranking.checked(input, receipt)
    }

    /// Rerank scoped image uploads alongside text documents on a reviewed multimodal offer.
    pub async fn rerank_multimodal(&self, input: &RerankMultimodalInput, options: RerankOptions<'_>) -> Result<RerankMultimodalResult, Error> {
        let (ranking, receipt): (RerankResponse<RankedMultimodalSource>, _) =
            self.compatible_inference("v1/rerank", input, options).await?;
        ranking.checked_multimodal(input, receipt)
    }

    /// Queue 1–32 chat rows. Reuse the same key and inputs to recover admission.
    pub async fn create_chat_batch(
        &self, requests: &[ChatBatchInput], idempotency_key: &str, options: ChatBatchOptions<'_>,
    ) -> Result<ChatBatch, Error> {
        self.submit_chat_batch(requests, None, idempotency_key, options).await
    }

    /// Queue a complete case-major comparison and verify the saved suite receipt.
    pub async fn create_evaluation_chat_batch(
        &self, requests: &[ChatBatchInput], suite: &ChatBatchEvaluationSuite,
        idempotency_key: &str, options: ChatBatchOptions<'_>,
    ) -> Result<ChatBatch, Error> {
        if !suite.valid() {
            return Err(Error::InvalidInput("supply a valid evaluation suite slug and revision"));
        }
        let batch = self.submit_chat_batch(requests, Some(suite), idempotency_key, options).await?;
        if batch.summary.evaluation_suite.as_ref() != Some(suite) {
            return Err(Error::Gateway {
                status: reqwest::StatusCode::OK, code: "invalid_response".into(),
                message: "the gateway returned a different evaluation suite binding".into(), request_id: None,
            });
        }
        Ok(batch)
    }

    async fn submit_chat_batch(
        &self, requests: &[ChatBatchInput], suite: Option<&ChatBatchEvaluationSuite>,
        idempotency_key: &str, options: ChatBatchOptions<'_>,
    ) -> Result<ChatBatch, Error> {
        if !(1..=32).contains(&requests.len()) {
            return Err(Error::InvalidInput("supply 1 to 32 chat batch rows"));
        }
        validate_idempotency_key(idempotency_key)?;
        let body = match suite {
            Some(reference) => serde_json::json!({ "requests": requests, "evaluation_suite": reference }),
            None => serde_json::json!({ "requests": requests }),
        };
        let mut request = self.chat_batch_request(Method::POST, "v1/chat/batches", options.client_ref)?
            .header("Idempotency-Key", idempotency_key)
            .json(&body);
        if let Some(app_ref) = &self.app_ref {
            request = request.header("X-TokenCraft-App-Ref", app_ref);
        }
        if let Some(id) = options.webhook_subscription_id {
            request = request.header("X-TokenCraft-Webhook-Subscription-Id", id);
        }
        if let Some(max_cost) = options.max_cost_nanos {
            if max_cost > 1_000_000_000_000 {
                return Err(Error::InvalidInput("max cost must be at most 1,000,000,000,000 nano-USD"));
            }
            request = request.header("X-TokenCraft-Max-Cost-Nanos", max_cost);
        }
        let (value, _, _): (ChatBatch, _, _) = self.send_idempotent(request).await?;
        value.checked(None)
    }

    pub async fn chat_batches(&self, before: Option<&str>, limit: Option<u8>, client_ref: Option<&str>) -> Result<ChatBatchPage, Error> {
        let mut request = self.chat_batch_request(Method::GET, "v1/chat/batches", client_ref)?;
        if let Some(cursor) = before {
            chat_batch_path(cursor)?;
            request = request.query(&[("before", cursor)]);
        }
        if let Some(limit) = limit {
            if !(1..=50).contains(&limit) {
                return Err(Error::InvalidInput("use a chat batch page size from 1 to 50"));
            }
            request = request.query(&[("limit", limit)]);
        }
        let page: ChatBatchPage = self.send(request, None).await?;
        page.checked()
    }

    pub async fn chat_batch(&self, id: &str, client_ref: Option<&str>) -> Result<ChatBatch, Error> {
        let request = self.chat_batch_request(Method::GET, &chat_batch_path(id)?, client_ref)?;
        let batch: ChatBatch = self.send(request, None).await?;
        batch.checked(Some(id))
    }

    pub async fn quote_chat_synthesis(
        &self, batch: &str, input: &ChatSynthesisInput<'_>, client_ref: Option<&str>,
    ) -> Result<ChatSynthesisQuote, Error> {
        let path = format!("{}/synthesis/quote", chat_batch_path(batch)?);
        let request = self.chat_batch_request(Method::POST, &path, client_ref)?.json(input);
        let quote: ChatSynthesisQuote = self.send(request, None).await?;
        quote.checked(batch, input)
    }

    /// Use the quoted input and a stable key to recover the same synthesis after interruption.
    pub async fn submit_chat_synthesis(
        &self, batch: &str, input: &ChatSynthesisInput<'_>, quote: &ChatSynthesisQuote,
        idempotency_key: &str, client_ref: Option<&str>,
    ) -> Result<Receipt, Error> {
        validate_idempotency_key(idempotency_key)?;
        let path = format!("{}/synthesis", chat_batch_path(batch)?);
        let mut request = self.chat_batch_request(Method::POST, &path, client_ref)?
            .header("Idempotency-Key", idempotency_key)
            .json(&serde_json::json!({ "input": input, "quote_id": quote.quote.id }));
        if let Some(traceparent) = &self.submit_traceparent {
            request = request.header("traceparent", traceparent.clone());
        }
        let (response, status, headers) = self.send_idempotent(request).await?;
        check_native_receipt(&response, status, &headers)?;
        Ok(response)
    }

    pub async fn cancel_queued_chat_batch(&self, id: &str, client_ref: Option<&str>) -> Result<ChatBatch, Error> {
        let path = format!("{}/cancel", chat_batch_path(id)?);
        let request = self.chat_batch_request(Method::POST, &path, client_ref)?;
        let batch: ChatBatch = self.send(request, None).await?;
        batch.checked(Some(id))
    }

    fn chat_batch_request(&self, method: Method, path: &str, client_ref: Option<&str>) -> Result<RequestBuilder, Error> {
        let mut request = self.request(method, path, true)?.header(CACHE_CONTROL, "no-store");
        if let Some(client_ref) = client_ref {
            request = request.header("X-TokenCraft-Client-Ref", client_ref);
        }
        Ok(request)
    }

    /// Exchange an OIDC workload assertion without using a long-lived API key.
    pub async fn exchange_workload_identity(
        &self,
        binding: &str,
        subject_token: &str,
    ) -> Result<WorkloadIdentityToken, Error> {
        if !(1..=64).contains(&binding.len())
            || !binding.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
            || !(1..=16_384).contains(&subject_token.len())
        {
            return Err(Error::InvalidInput("supply a configured binding and a bounded workload assertion"));
        }
        let request = self.request(Method::POST, "v1/auth/workload-exchange", false)?
            .header(CACHE_CONTROL, "no-store")
            .json(&serde_json::json!({ "binding": binding, "subject_token": subject_token }));
        let token: WorkloadIdentityToken = self.send(request, None).await?;
        let valid_bearer = token.access_token.strip_prefix("tc_project_").is_some_and(|suffix|
            suffix.len() == 64 && suffix.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)));
        if valid_bearer && token.token_type == "Bearer" && token.expires_in > 0
            && !token.expires_at.is_empty()
            && valid_id(&token.account_id, "acct_") && valid_id(&token.project_id, "proj_")
            && valid_id(&token.principal_id, "svc_") && valid_id(&token.credential_id, "pkey_") {
            return Ok(token);
        }
        Err(Error::Gateway {
            status: StatusCode::OK, code: "invalid_response".into(),
            message: "the gateway returned an invalid workload credential".into(), request_id: None,
        })
    }

    /// Build a browser consent URL for a registered inference app.
    pub fn inference_app_authorization_url(&self, input: InferenceAppAuthorization<'_>) -> Result<Url, Error> {
        inference_apps::validate_app(input.client_id, input.redirect_uri)?;
        if !(16..=128).contains(&input.state.len()) || !inference_apps::unreserved(input.state)
            || !inference_apps::digest(input.code_challenge)
        {
            return Err(Error::InvalidInput("supply the app's state and S256 code challenge"));
        }
        let mut url = self.origin.join("inference/oauth/authorize")
            .map_err(|_| Error::InvalidInput("invalid inference app consent URL"))?;
        url.query_pairs_mut().extend_pairs([
            ("response_type", "code"), ("client_id", input.client_id), ("redirect_uri", input.redirect_uri),
            ("state", input.state), ("code_challenge", input.code_challenge), ("code_challenge_method", "S256"),
        ]);
        Ok(url)
    }

    /// Exchange a one-time app authorization code. Verify the callback state and issuer first.
    pub async fn exchange_inference_app_code(&self, input: InferenceAppExchange<'_>) -> Result<InferenceAppToken, Error> {
        inference_apps::validate_app(input.client_id, input.redirect_uri)?;
        if !inference_apps::digest(input.code) || !(43..=128).contains(&input.code_verifier.len())
            || !inference_apps::unreserved(input.code_verifier)
        {
            return Err(Error::InvalidInput("supply a valid authorization code and PKCE verifier"));
        }
        let request = self.request(Method::POST, "v1/auth/inference/token", false)?
            .header(CACHE_CONTROL, "no-store")
            .json(&serde_json::json!({ "grant_type": "authorization_code", "client_id": input.client_id,
                "redirect_uri": input.redirect_uri, "code": input.code, "code_verifier": input.code_verifier }));
        let token: InferenceAppToken = self.send(request, None).await?;
        let valid_bearer = token.access_token.strip_prefix("tc_project_").is_some_and(|suffix|
            suffix.len() == 64 && suffix.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)));
        if valid_bearer && token.token_type == "Bearer" && (1..=2_592_000).contains(&token.expires_in)
            && !token.expires_at.is_empty() && valid_id(&token.key_id, "pkey_") && token.client_id == input.client_id
        {
            return Ok(token);
        }
        Err(Error::Gateway { status: StatusCode::OK, code: "invalid_response".into(),
            message: "the gateway returned an inconsistent inference app credential".into(), request_id: None })
    }

    /// Inspect the API key presented by this client.
    pub async fn current_key(&self) -> Result<CurrentKey, Error> {
        #[derive(serde::Deserialize)]
        struct Envelope {
            data: CurrentKey,
        }
        let request = self.request(Method::GET, "v1/key", true)?.header(CACHE_CONTROL, "no-store");
        let Envelope { data } = self.send(request, None).await?;
        let valid_key = match data.kind {
            CurrentKeyKind::Project => valid_id(&data.credential_id, "pkey_") && data.expires_at.is_some()
                && data.project_id.as_deref().is_some_and(|id| valid_id(id, "proj_"))
                && data.principal_id.as_deref().is_some_and(|id| valid_id(id, "svc_") && id == data.api_key_ref),
            CurrentKeyKind::Account => valid_id(&data.credential_id, "key_") && data.credential_id == data.api_key_ref
                && data.principal_id.is_none() && data.project_id.as_deref().is_none_or(|id| valid_id(id, "proj_")),
        };
        if valid_key && valid_id(&data.account_id, "acct_") {
            return Ok(data);
        }
        Err(Error::Gateway {
            status: StatusCode::OK, code: "invalid_response".into(),
            message: "the gateway returned inconsistent current key metadata".into(), request_id: None,
        })
    }

    /// Submit a compatible Chat Completions object and retain the native receipt.
    /// The request runs once as a buffered call. An explicit key enables gateway replay.
    pub async fn chat_completion(
        &self,
        input: &Value,
        options: CompatibleChatOptions<'_>,
    ) -> Result<ChatCompletionResult, Error> {
        self.chat_completion_request(input, options, false).await
    }

    /// Submit buffered chat with opt-in inline routing evidence.
    pub async fn chat_completion_with_routing_metadata(
        &self, input: &Value, options: CompatibleChatOptions<'_>,
    ) -> Result<ChatCompletionResult, Error> {
        self.chat_completion_request(input, options, true).await
    }

    async fn chat_completion_request(
        &self, input: &Value, options: CompatibleChatOptions<'_>, routing_metadata: bool,
    ) -> Result<ChatCompletionResult, Error> {
        let mut body = input.as_object().cloned().ok_or(Error::InvalidInput("supply a chat completion JSON object"))?;
        body.insert("stream".into(), Value::Bool(false));
        let mut request = self.request(Method::POST, "v1/chat/completions", true)?
            .header(CACHE_CONTROL, "no-store")
            .json(&body);
        if routing_metadata {
            request = request.header(ROUTING_METADATA_HEADER, "enabled");
        }
        if let Some(key) = options.idempotency_key {
            validate_idempotency_key(key)?;
            request = request.header("Idempotency-Key", key);
        }
        if let Some(max_cost) = options.max_cost_nanos {
            if max_cost > 1_000_000_000_000 {
                return Err(Error::InvalidInput("max cost must be at most 1,000,000,000,000 nano-USD"));
            }
            request = request.header("X-TokenCraft-Max-Cost-Nanos", max_cost);
        }
        if let Some(ttl) = options.cache_ttl_seconds {
            if !(1..=300).contains(&ttl) {
                return Err(Error::InvalidInput("cache TTL must be from 1 to 300 seconds"));
            }
            request = request.header("X-TokenCraft-Cache-TTL", ttl);
        } else if options.cache_response {
            request = request.header("X-TokenCraft-Cache", "true");
        }
        if let Some(client_ref) = options.client_ref {
            request = request.header("X-TokenCraft-Client-Ref", client_ref);
        }
        if let Some(app_ref) = &self.app_ref {
            request = request.header("X-TokenCraft-App-Ref", app_ref);
        }
        if let Some(id) = options.webhook_subscription_id {
            request = request.header("X-TokenCraft-Webhook-Subscription-Id", id);
        }
        if let Some(traceparent) = &self.submit_traceparent {
            request = request.header("traceparent", traceparent.clone());
        }
        let response = request.send().await.map_err(|source| Error::from_http(source, None))?;
        let (response, request_id) = Self::checked_response(response, None).await?;
        let status = response.status();
        let invalid = || Error::Gateway {
            status,
            code: "invalid_response".into(),
            message: "the chat completion did not match its native receipt".into(),
            request_id: request_id.clone(),
        };
        let id = request_id.as_deref().ok_or_else(invalid)?;
        let location = format!("/v1/requests/{id}");
        let headers = response.headers();
        if headers.get(LOCATION).and_then(|value| value.to_str().ok()) != Some(location.as_str()) {
            return Err(invalid());
        }
        let preset = headers.get("tokencraft-chat-preset").and_then(|value| value.to_str().ok()).map(str::to_owned);
        let cache_status = headers.get("tokencraft-cache-status").and_then(|value| value.to_str().ok())
            .and_then(ChatCacheStatus::from_header);
        let response_healing = headers.get("tokencraft-response-healing").and_then(|value| value.to_str().ok())
            .and_then(ChatResponseHealingOutcome::from_success_header);
        let context_messages_dropped = headers.get("tokencraft-context-messages-dropped")
            .and_then(|value| value.to_str().ok()).and_then(|value| value.parse().ok()).filter(|count| *count <= 16);
        let tool_results_truncated = headers.get("tokencraft-tool-results-truncated")
            .and_then(|value| value.to_str().ok()).and_then(|value| value.parse().ok()).filter(|count| *count <= 16);
        let completion: ChatCompletion = response.json().await.map_err(|source| Error::from_http(source, request_id.clone()))?;
        if completion.id != id || completion.object != "chat.completion" {
            return Err(invalid());
        }
        Ok(ChatCompletionResult { completion, receipt: CompatibleChatReceipt {
            request_id: id.to_owned(), location, preset, cache_status, response_healing, context_messages_dropped, tool_results_truncated,
        } })
    }

    /// Admit a compatible Responses input and return its durable background receipt.
    pub async fn submit_background_response(
        &self,
        input: &Value,
        options: BackgroundResponseOptions<'_>,
    ) -> Result<BackgroundResponseReceipt, Error> {
        self.submit_background_response_request(input, options, false).await
    }

    /// Admit a durable background response with opt-in routing evidence.
    pub async fn submit_background_response_with_routing_metadata(
        &self, input: &Value, options: BackgroundResponseOptions<'_>,
    ) -> Result<BackgroundResponseReceipt, Error> {
        self.submit_background_response_request(input, options, true).await
    }

    async fn submit_background_response_request(
        &self, input: &Value, options: BackgroundResponseOptions<'_>, routing_metadata: bool,
    ) -> Result<BackgroundResponseReceipt, Error> {
        validate_idempotency_key(options.idempotency_key)?;
        let mut body = input.as_object().cloned().ok_or(Error::InvalidInput("supply a Responses JSON object"))?;
        if body.get("stream").and_then(Value::as_bool) == Some(true) {
            return Err(Error::InvalidInput("background responses use buffered output"));
        }
        body.insert("background".into(), Value::Bool(true));
        let mut request = self.request(Method::POST, "v1/responses", true)?
            .header(CACHE_CONTROL, "no-store")
            .header("Idempotency-Key", options.idempotency_key)
            .json(&body);
        if routing_metadata {
            request = request.header(ROUTING_METADATA_HEADER, "enabled");
        }
        if let Some(cap) = options.max_cost_nanos {
            if cap > 1_000_000_000_000 {
                return Err(Error::InvalidInput("max cost must be at most 1,000,000,000,000 nano-USD"));
            }
            request = request.header("X-TokenCraft-Max-Cost-Nanos", cap);
        }
        if let Some(client) = options.client_ref {
            request = request.header("X-TokenCraft-Client-Ref", client);
        }
        if let Some(app) = &self.app_ref {
            request = request.header("X-TokenCraft-App-Ref", app);
        }
        if let Some(webhook) = options.webhook_subscription_id {
            request = request.header("X-TokenCraft-Webhook-Subscription-Id", webhook);
        }
        if let Some(traceparent) = &self.submit_traceparent {
            request = request.header("traceparent", traceparent.clone());
        }
        let (receipt, status, headers): (BackgroundResponseReceipt, _, _) = self.send_idempotent(request).await?;
        if !matches!(status, StatusCode::OK | StatusCode::ACCEPTED) || !receipt.valid(None)
            || receipt.status != ResponseStatus::Queued
            || headers.get(LOCATION).and_then(|value| value.to_str().ok()) != Some(receipt.response_url.as_str())
            || headers.get("TokenCraft-Request-Id").and_then(|value| value.to_str().ok()) != Some(receipt.request_id.as_str())
        {
            return Err(Error::Gateway { status, code: "invalid_response".into(),
                message: "the gateway returned an inconsistent background receipt".into(), request_id: None });
        }
        Ok(receipt)
    }

    /// Read durable status and the current retained output, when available.
    pub async fn background_response(&self, id: &str, client_ref: Option<&str>) -> Result<BackgroundResponse, Error> {
        self.background_response_request(Method::GET, id, client_ref, false).await
    }

    /// Read a durable background response with opt-in routing evidence.
    pub async fn background_response_with_routing_metadata(&self, id: &str, client_ref: Option<&str>) -> Result<BackgroundResponse, Error> {
        self.background_response_request(Method::GET, id, client_ref, true).await
    }

    /// Cancel a background response before paid provider dispatch.
    pub async fn cancel_background_response(&self, id: &str, client_ref: Option<&str>) -> Result<BackgroundResponse, Error> {
        self.background_response_request(Method::POST, id, client_ref, false).await
    }

    async fn background_response_request(
        &self, method: Method, id: &str, client_ref: Option<&str>, routing_metadata: bool,
    ) -> Result<BackgroundResponse, Error> {
        let request_id = native_response_id(id)?;
        let cancellation = method == Method::POST;
        let suffix = if cancellation { "/cancel" } else { "" };
        let mut request = self.request(method, &format!("v1/responses/{id}{suffix}"), true)?
            .header(CACHE_CONTROL, "no-store");
        if routing_metadata {
            request = request.header(ROUTING_METADATA_HEADER, "enabled");
        }
        if let Some(client) = client_ref {
            request = request.query(&[("client_ref", client)]);
        }
        let view: BackgroundResponse = self.send(request, Some(&request_id)).await?;
        if !view.receipt.valid(Some(id)) || (cancellation && view.receipt.status != ResponseStatus::Cancelled) {
            return Err(Error::Gateway { status: StatusCode::OK, code: "invalid_response".into(),
                message: "the gateway returned an inconsistent background response".into(), request_id: Some(request_id) });
        }
        Ok(view)
    }

    /// Embed one or more texts and retain their native inference receipt.
    pub async fn embeddings(
        &self,
        input: &EmbeddingRequest,
        options: CompatibleInferenceOptions<'_>,
    ) -> Result<EmbeddingResult, Error> {
        let (embeddings, receipt): (EmbeddingList, _) = self.compatible_inference("v1/embeddings", input, options).await?;
        if !embeddings.matches(input) {
            return Err(Error::Gateway {
                status: StatusCode::OK,
                code: "invalid_response".into(),
                message: "the embedding vectors do not match the submitted inputs".into(),
                request_id: Some(receipt.request_id),
            });
        }
        Ok(EmbeddingResult { embeddings, receipt })
    }

    /// Synthesize speech and verify its WAV bytes against the gateway digest.
    pub async fn speech(&self, input: &SpeechRequest, options: CompatibleInferenceOptions<'_>) -> Result<SpeechResult, Error> {
        let request = self.request(Method::POST, "v1/audio/speech", true)?.header(ACCEPT, "audio/wav").json(input);
        let (response, receipt) = self.send_compatible_inference(request, options).await?;
        let mime = response.headers().get(CONTENT_TYPE).and_then(|value| value.to_str().ok());
        if mime != Some("audio/wav") {
            return Err(invalid_audio(response.status(), &receipt, "the gateway did not return WAV audio"));
        }
        let audio = verify_download(response, &receipt.request_id, None, MAX_SPEECH_BYTES).await?;
        Ok(SpeechResult { audio, receipt })
    }

    /// Transcribe scoped audio or an inline base64 recording.
    pub async fn transcribe(&self, input: &TranscriptionRequest, options: CompatibleInferenceOptions<'_>) -> Result<TranscriptionResult, Error> {
        self.transcribe_with_format(input, TranscriptionFormat::Json, options).await
    }

    /// Transcribe scoped or inline audio with an explicit output format and optional timestamps.
    pub async fn transcribe_with_format(&self, input: &TranscriptionRequest, format: TranscriptionFormat<'_>,
        options: CompatibleInferenceOptions<'_>) -> Result<TranscriptionResult, Error> {
        let timestamps = format.granularities()?;
        let request = self.request(Method::POST, "v1/audio/transcriptions", true)?;
        let request = if timestamps.is_empty() { request.json(input) } else {
            request.json(&FormattedTranscription { input, response_format: "verbose_json", timestamp_granularities: timestamps })
        };
        let (response, receipt) = self.send_compatible_inference(request, options).await?;
        read_transcript(response, receipt, timestamps).await
    }

    /// Transcribe a multipart recording. Supply the same idempotency key to recover the receipt.
    pub async fn transcribe_upload(&self, input: TranscriptionUpload<'_>, options: CompatibleInferenceOptions<'_>) -> Result<TranscriptionResult, Error> {
        self.transcribe_upload_with_format(input, TranscriptionFormat::Json, options).await
    }

    /// Transcribe a multipart recording with an explicit output format and optional timestamps.
    pub async fn transcribe_upload_with_format(&self, input: TranscriptionUpload<'_>, format: TranscriptionFormat<'_>,
        options: CompatibleInferenceOptions<'_>) -> Result<TranscriptionResult, Error> {
        let timestamps = format.granularities()?;
        let request = self.request(Method::POST, "v1/audio/transcriptions", true)?.multipart(input.multipart(timestamps)?);
        let (response, receipt) = self.send_compatible_inference(request, options).await?;
        read_transcript(response, receipt, timestamps).await
    }

    pub(super) async fn compatible_inference<T: DeserializeOwned>(
        &self,
        path: &str,
        body: &impl Serialize,
        options: CompatibleInferenceOptions<'_>,
    ) -> Result<(T, CompatibleInferenceReceipt), Error> {
        let request = self.request(Method::POST, path, true)?.json(body);
        let (response, receipt) = self.send_compatible_inference(request, options).await?;
        let payload = response.json().await.map_err(|source| Error::from_http(source, Some(receipt.request_id.clone())))?;
        Ok((payload, receipt))
    }

    async fn send_compatible_inference(
        &self, request: RequestBuilder, options: CompatibleInferenceOptions<'_>,
    ) -> Result<(Response, CompatibleInferenceReceipt), Error> {
        let mut request = request.header(CACHE_CONTROL, "no-store");
        if let Some(key) = options.idempotency_key {
            validate_idempotency_key(key)?;
            request = request.header("Idempotency-Key", key);
        }
        if let Some(max_cost) = options.max_cost_nanos {
            if max_cost > 1_000_000_000_000 {
                return Err(Error::InvalidInput("max cost must be at most 1,000,000,000,000 nano-USD"));
            }
            request = request.header("X-TokenCraft-Max-Cost-Nanos", max_cost);
        }
        if let Some(client_ref) = options.client_ref {
            request = request.header("X-TokenCraft-Client-Ref", client_ref);
        }
        if let Some(app_ref) = &self.app_ref {
            request = request.header("X-TokenCraft-App-Ref", app_ref);
        }
        if let Some(subscription_id) = options.webhook_subscription_id {
            request = request.header("X-TokenCraft-Webhook-Subscription-Id", subscription_id);
        }
        if let Some(traceparent) = &self.submit_traceparent {
            request = request.header("traceparent", traceparent.clone());
        }
        let response = request.send().await.map_err(|source| Error::from_http(source, None))?;
        let (response, request_id) = Self::checked_response(response, None).await?;
        let invalid = || Error::Gateway {
            status: response.status(), code: "invalid_response".into(),
            message: "the inference response did not match its native receipt".into(),
            request_id: request_id.clone(),
        };
        let id = request_id.as_deref().ok_or_else(invalid)?;
        let location = format!("/v1/requests/{id}");
        if response.headers().get(LOCATION).and_then(|value| value.to_str().ok()) != Some(location.as_str()) {
            return Err(invalid());
        }
        Ok((response, CompatibleInferenceReceipt { request_id: id.to_owned(), location }))
    }

    pub fn new(base_url: &str, api_key: Option<&str>) -> Result<Self, Error> {
        Self::with_timeout(base_url, api_key, Duration::from_secs(30))
    }

    pub fn with_timeout(
        base_url: &str,
        api_key: Option<&str>,
        timeout: Duration,
    ) -> Result<Self, Error> {
        validate_duration(timeout)?;
        let invalid_url = || {
            Error::InvalidInput(
                "use HTTPS or loopback HTTP without URL credentials, query or fragment",
            )
        };
        let mut origin = Url::parse(base_url).map_err(|_| invalid_url())?;
        let loopback = matches!(origin.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if !(origin.scheme() == "https" || (origin.scheme() == "http" && loopback))
            || !origin.username().is_empty()
            || origin.password().is_some()
            || origin.query().is_some()
            || origin.fragment().is_some()
        {
            return Err(invalid_url());
        }
        if !origin.path().ends_with('/') {
            origin
                .path_segments_mut()
                .map_err(|_| invalid_url())?
                .push("");
        }

        let bearer = api_key
            .map(|value| {
                let invalid = || Error::InvalidInput("supply a valid TokenCraft API key");
                if value.is_empty()
                    || value.len() > 512
                    || !value.bytes().all(|byte| byte.is_ascii_graphic())
                {
                    return Err(invalid());
                }
                let mut header =
                    HeaderValue::from_str(&format!("Bearer {value}")).map_err(|_| invalid())?;
                header.set_sensitive(true);
                Ok(header)
            })
            .transpose()?;

        let mut builder = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(timeout);
        if loopback {
            builder = builder.no_proxy();
        }
        let http = builder
            .build()
            .map_err(|source| Error::from_http(source, None))?;
        Ok(Self {
            origin,
            bearer,
            http,
            app_ref: None,
            submit_traceparent: None,
            timeout,
            submit_max_attempts: 1,
            download_max_attempts: 1,
            usage_max_attempts: 1,
        })
    }

    pub async fn catalog(&self) -> Result<Catalog, Error> {
        self.send(self.request(Method::GET, "v1/catalog/offers", false)?, None)
            .await
    }

    /// Read public model additions, retirements, and alias promotions.
    pub async fn catalog_releases(&self, before: Option<i32>, limit: Option<u8>) -> Result<CatalogReleaseFeed, Error> {
        if before.is_some_and(|sequence| sequence <= 0) {
            return Err(Error::InvalidInput("catalog release cursor must be a positive sequence"));
        }
        if limit.is_some_and(|size| !(1..=20).contains(&size)) {
            return Err(Error::InvalidInput("catalog release limit must be 1 to 20"));
        }
        let mut request = self.request(Method::GET, "v1/catalog/releases", false)?.header(CACHE_CONTROL, "no-store");
        if let Some(before) = before {
            request = request.query(&[("before", before)]);
        }
        if let Some(limit) = limit {
            request = request.query(&[("limit", limit)]);
        }
        self.send(request, None).await
    }

    /// Read scheduled retirements in the key's project, or the public catalog without a key.
    pub async fn model_retirements(&self) -> Result<ModelRetirementSchedule, Error> {
        let (path, authenticated) = if self.bearer.is_some() {
            ("v1/catalog/retirements/scoped", true)
        } else {
            ("v1/catalog/retirements", false)
        };
        self.send(self.request(Method::GET, path, authenticated)?.header(CACHE_CONTROL, "no-store"), None).await
    }

    /// Requires catalog visibility and request-read access for the exact model and client.
    pub async fn model_retirement_impact(
        &self, model: &str, range: ModelRetirementImpactRange, client_ref: Option<&str>,
    ) -> Result<ModelRetirementImpact, Error> {
        if !valid_catalog_identifier(model) || client_ref.is_some_and(|client| !valid_catalog_identifier(client)) {
            return Err(Error::InvalidInput("supply a valid concrete model and optional client reference"));
        }
        let path = format!("v1/catalog/retirements/scoped/{model}/impact");
        let mut request = self.request(Method::GET, &path, true)?
            .header(CACHE_CONTROL, "no-store").query(&[("range", range)]);
        if let Some(client) = client_ref {
            request = request.header("X-TokenCraft-Client-Ref", client);
        }
        self.send(request, None).await
    }

    /// Discover models in the key's project, or the public catalog without a key.
    pub async fn models(&self) -> Result<ModelCatalog, Error> {
        match self.bearer {
            Some(_) => self.models_scoped().await,
            None => self.models_public().await,
        }
    }

    pub async fn models_public(&self) -> Result<ModelCatalog, Error> {
        self.send(self.request(Method::GET, "v1/catalog/models", false)?, None).await
    }

    /// Requires a key that can submit project requests.
    pub async fn models_scoped(&self) -> Result<ModelCatalog, Error> {
        self.send(self.request(Method::GET, "v1/catalog/models/scoped", true)?, None).await
    }

    /// Read reviewed benchmarks in the key's project, or in the public catalog without a key.
    pub async fn model_benchmarks(
        &self, models: &[&str], options: ModelBenchmarkOptions<'_>,
    ) -> Result<ModelBenchmarkReport, Error> {
        let mut distinct = std::collections::BTreeSet::new();
        if !(1..=8).contains(&models.len())
            || models.iter().any(|name| !valid_catalog_identifier(name) || !distinct.insert(*name))
        {
            return Err(Error::InvalidInput("supply one to eight distinct catalog model names"));
        }
        if options.series.is_some_and(|series| !valid_catalog_identifier(series)) {
            return Err(Error::InvalidInput("supply a valid benchmark series identifier"));
        }
        let scoped = options.scope.map_or(self.bearer.is_some(), |scope| scope == ModelBenchmarkScope::Project);
        if !scoped && options.client_ref.is_some() {
            return Err(Error::InvalidInput("a client reference requires project benchmark scope"));
        }
        let path = if scoped { "v1/catalog/benchmarks/scoped" } else { "v1/catalog/benchmarks" };
        let models = models.join(",");
        let mut query = vec![("models", models.as_str())];
        if let Some(series) = options.series { query.push(("series", series)); }
        if let Some(client_ref) = options.client_ref { query.push(("client_ref", client_ref)); }
        let request = self.request(Method::GET, path, scoped)?.query(&query).header(CACHE_CONTROL, "no-store");
        self.send(request, None).await
    }

    /// Apply discovery filters in the key's project, or in the public catalog without a key.
    pub async fn models_filtered(&self, filters: &ModelFilters<'_>) -> Result<ModelCatalog, Error> {
        match self.bearer {
            Some(_) => self.models_scoped_filtered(filters).await,
            None => self.models_public_filtered(filters).await,
        }
    }

    pub async fn models_public_filtered(&self, filters: &ModelFilters<'_>) -> Result<ModelCatalog, Error> {
        self.models_public_with_data_filters(filters, ModelDataFilters::default()).await
    }

    /// Requires a key that can submit project requests.
    pub async fn models_scoped_filtered(&self, filters: &ModelFilters<'_>) -> Result<ModelCatalog, Error> {
        self.filter_models("v1/catalog/models/scoped", true, filters, None,
            ModelDataFilters::default(), ModelMetadataFilters::default()).await
    }

    /// List the native project catalog with server ordering, pagination and matching offer evidence.
    pub async fn models_scoped_with_options(&self, options: &CompatibleModelOptions<'_>) -> Result<ModelCatalog, Error> {
        self.models_scoped_with_data_filters(options, ModelDataFilters::default()).await
    }

    /// List project models in the compatible envelope with matching chat offer details.
    pub async fn compatible_models(&self, options: &CompatibleModelOptions<'_>) -> Result<CompatibleModels, Error> {
        self.compatible_models_with_data_filters(options, ModelDataFilters::default()).await
    }

    /// Filter the public catalog by declared geography and retention.
    pub async fn models_public_with_data_filters(
        &self, filters: &ModelFilters<'_>, data: ModelDataFilters<'_>,
    ) -> Result<ModelCatalog, Error> {
        self.models_public_with_model_metadata(filters, data, ModelMetadataFilters::default()).await
    }

    /// Apply geography and retention to native project discovery before ordering and pagination.
    pub async fn models_scoped_with_data_filters(
        &self, options: &CompatibleModelOptions<'_>, data: ModelDataFilters<'_>,
    ) -> Result<ModelCatalog, Error> {
        self.models_scoped_with_model_metadata(options, data, ModelMetadataFilters::default()).await
    }

    /// Read offer-attributed project models matching declared geography and retention.
    pub async fn compatible_models_with_data_filters(
        &self, options: &CompatibleModelOptions<'_>, data: ModelDataFilters<'_>,
    ) -> Result<CompatibleModels, Error> {
        self.compatible_models_with_model_metadata(options, data, ModelMetadataFilters::default()).await
    }

    /// Filter public models by exact reviewed authors or model family.
    pub async fn models_public_with_model_metadata(
        &self, filters: &ModelFilters<'_>, data: ModelDataFilters<'_>, metadata: ModelMetadataFilters<'_>,
    ) -> Result<ModelCatalog, Error> {
        self.filter_models("v1/catalog/models", false, filters, None, data, metadata).await
    }

    /// Filter the scoped native catalog with reviewed model metadata and matching offer evidence.
    pub async fn models_scoped_with_model_metadata(
        &self, options: &CompatibleModelOptions<'_>, data: ModelDataFilters<'_>, metadata: ModelMetadataFilters<'_>,
    ) -> Result<ModelCatalog, Error> {
        self.filter_models("v1/catalog/models/scoped", true, &options.filters, Some(options), data, metadata).await
    }

    /// Filter compatible scoped models by reviewed authors or family.
    pub async fn compatible_models_with_model_metadata(
        &self, options: &CompatibleModelOptions<'_>, data: ModelDataFilters<'_>, metadata: ModelMetadataFilters<'_>,
    ) -> Result<CompatibleModels, Error> {
        self.filter_models("v1/models", true, &options.filters, Some(options), data, metadata).await
    }

    async fn filter_models<T: DeserializeOwned>(
        &self, path: &str, scoped: bool, filters: &ModelFilters<'_>, options: Option<&CompatibleModelOptions<'_>>,
        data: ModelDataFilters<'_>, metadata: ModelMetadataFilters<'_>,
    ) -> Result<T, Error> {
        if data.region.is_some_and(|region| !(2..=32).contains(&region.len())
            || !region.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
            || region.split('-').any(|part| part.is_empty() || !part.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())))
        {
            return Err(Error::InvalidInput("supply an exact lowercase catalog region identifier"));
        }
        let valid_metadata_id = |value: &str| !value.is_empty() && value.len() <= 64
            && value.split('-').all(|part| !part.is_empty()
                && part.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit()));
        let authors = metadata.model_authors;
        if authors.len() > 16 || authors.iter().any(|author| !valid_metadata_id(author))
            || authors.iter().collect::<std::collections::BTreeSet<_>>().len() != authors.len()
        {
            return Err(Error::InvalidInput("supply up to sixteen distinct lowercase model author IDs"));
        }
        if metadata.arch.is_some_and(|arch| !valid_metadata_id(arch)) {
            return Err(Error::InvalidInput("supply an exact lowercase model family ID"));
        }
        #[derive(Serialize)]
        struct Query<'a> {
            q: Option<&'a str>,
            input_modalities: Option<String>,
            output_modalities: Option<String>,
            operation: Option<crate::OperationKind>,
            features: Option<String>,
            provider: Option<&'a Provider>,
            model_authors: Option<String>,
            arch: Option<&'a str>,
        }
        let query = Query {
            q: filters.q,
            input_modalities: csv(filters.input_modalities, ModelInputModality::as_str),
            output_modalities: csv(filters.output_modalities, ModelOutputModality::as_str),
            operation: filters.operation,
            features: csv(filters.features, OperationFeature::as_str),
            provider: filters.provider,
            model_authors: (!authors.is_empty()).then(|| authors.join(",")),
            arch: metadata.arch,
        };
        let mut request = self.request(Method::GET, path, scoped)?.query(&query).query(&data);
        if let Some(options) = options {
            #[derive(Serialize)]
            struct Controls {
                context: Option<u32>,
                min_completion_tokens: Option<u32>,
                supported_parameters: Option<String>,
                quantizations: Option<String>,
                sort: Option<ModelDiscoverySort>,
                limit: Option<u16>,
                offset: Option<u32>,
            }
            request = request.query(&Controls {
                context: options.context,
                min_completion_tokens: options.min_completion_tokens,
                supported_parameters: csv(options.supported_parameters, ModelSupportedParameter::as_str),
                quantizations: csv(options.quantizations, crate::ChatQuantization::as_str),
                sort: options.sort,
                limit: options.limit,
                offset: options.offset,
            });
        }
        self.send(request, None).await
    }

    /// Read configured offers visible to the key's project for one model alias.
    pub async fn model_offers(&self, model: &str) -> Result<ModelOffers, Error> {
        self.read_model_offers(model, "v1/catalog/models", "offers").await
    }

    /// Inspect catalog declarations in the credential's project and client scope.
    pub async fn project_provider_directory(&self) -> Result<ProjectProviderDirectory, Error> {
        let request = self.request(Method::GET, "v1/catalog/providers/scoped", true)?.header(CACHE_CONTROL, "no-store");
        self.send(request, None).await
    }

    /// Inspect project-visible offers with an exact declared retention tier.
    pub async fn project_provider_directory_with_retention_tier(
        &self, tier: crate::RetentionTier,
    ) -> Result<ProjectProviderDirectory, Error> {
        let request = self.request(Method::GET, "v1/catalog/providers/scoped", true)?
            .header(CACHE_CONTROL, "no-store").query(&[("retention_tier", tier)]);
        self.send(request, None).await
    }

    /// List provider offers visible to this credential for scoped history.
    pub async fn performance_endpoints(&self, client_ref: Option<&str>) -> Result<PerformanceEndpointInventory, Error> {
        let mut request = self.request(Method::GET, "v1/catalog/performance/endpoints", true)?;
        if let Some(client_ref) = client_ref {
            request = request.query(&[("client_ref", client_ref)]);
        }
        self.send(request, None).await
    }

    /// Read observed outcomes and timing from the current provider binding.
    pub async fn endpoint_performance(
        &self, model: &str, offer_id: &str, options: EndpointPerformanceOptions<'_>,
    ) -> Result<EndpointPerformance, Error> {
        if !valid_catalog_identifier(model) || !valid_catalog_identifier(offer_id) {
            return Err(Error::InvalidInput("supply valid catalog model and offer identifiers"));
        }
        let path = format!("v1/catalog/models/{model}/offers/{offer_id}/performance");
        let request = self.request(Method::GET, &path, true)?.query(&options);
        self.send(request, None).await
    }

    /// Discover scoped image models and workload profiles.
    pub async fn image_models(&self) -> Result<ModelCatalog, Error> {
        self.send(self.request(Method::GET, "v1/images/models", true)?.header(CACHE_CONTROL, "no-store"), None).await
    }

    /// List reviewed audio capabilities in this credential's project and client scope.
    pub async fn audio_models(&self, operation: AudioCatalogOperation, client_ref: Option<&str>) -> Result<AudioModelList, Error> {
        let mut request = self.request(Method::GET, operation.model_path(), true)?.header(CACHE_CONTROL, "no-store");
        if let Some(client_ref) = client_ref {
            request = request.query(&[("client_ref", client_ref)]);
        }
        self.send(request, None).await
    }

    /// Read the scoped offers for an audio model or release alias.
    pub async fn audio_model(&self, operation: AudioCatalogOperation, model: &str, client_ref: Option<&str>) -> Result<AudioModel, Error> {
        if !valid_catalog_identifier(model) {
            return Err(Error::InvalidInput("supply a valid catalog model alias"));
        }
        let path = format!("{}/{model}", operation.model_path());
        let mut request = self.request(Method::GET, &path, true)?.header(CACHE_CONTROL, "no-store");
        if let Some(client_ref) = client_ref {
            request = request.query(&[("client_ref", client_ref)]);
        }
        self.send(request, None).await
    }

    /// Read per-offer capabilities and rates for a visible image model.
    pub async fn image_endpoints(&self, model: &str) -> Result<ModelOffers, Error> {
        self.read_model_offers(model, "v1/images/models", "endpoints").await
    }

    async fn read_model_offers(&self, model: &str, root: &str, suffix: &str) -> Result<ModelOffers, Error> {
        if !valid_catalog_identifier(model) {
            return Err(Error::InvalidInput("supply a valid catalog model alias"));
        }
        let path = format!("{root}/{model}/{suffix}");
        self.send(self.request(Method::GET, &path, true)?, None).await
    }

    /// Preview an image request without admitting it.
    pub async fn preview_image(&self, input: &ImageGenerationInput) -> Result<ImageGenerationQuote, Error> {
        if input.quote_id.is_some() {
            return Err(Error::InvalidInput("omit quote_id from an image preview"));
        }
        let request = self.request(Method::POST, "v1/images", true)?.json(&ImagePreview { input, dry_run: true });
        self.send(request, None).await
    }

    /// Admit an image generation or edit. Reuse the same key and inputs to recover admission.
    pub async fn submit_image(&self, input: &ImageGenerationInput, idempotency_key: &str) -> Result<ImageGenerationReceipt, Error> {
        validate_idempotency_key(idempotency_key)?;
        let mut input = input.clone();
        if input.app_ref.is_none() {
            input.app_ref.clone_from(&self.app_ref);
        }
        let mut request = self.request(Method::POST, "v1/images", true)?
            .header("Idempotency-Key", idempotency_key).json(&input);
        if let Some(traceparent) = &self.submit_traceparent {
            request = request.header("traceparent", traceparent.clone());
        }
        let (response, status, headers): (ImageGenerationReceipt, _, _) = self.send_idempotent(request).await?;
        check_native_receipt(&response.receipt, status, &headers)?;
        if response.image_url.split('?').next() != Some(format!("/v1/images/{}", response.receipt.id).as_str())
            || headers.get(LOCATION).and_then(|location| location.to_str().ok()) != Some(response.image_url.as_str())
        {
            return Err(Error::Gateway {
                status, code: "invalid_response".into(),
                message: "the gateway returned an inconsistent image receipt".into(), request_id: None,
            });
        }
        Ok(response)
    }

    /// Read image status and artifact references. Use verified artifact download for the image bytes.
    pub async fn image(&self, id: &str, client_ref: Option<&str>) -> Result<ImageGeneration, Error> {
        if !valid_id(id, "req_") {
            return Err(Error::InvalidInput("supply a valid TokenCraft request ID"));
        }
        let mut request = self.request(Method::GET, &format!("v1/images/{id}"), true)?
            .header(CACHE_CONTROL, "no-store");
        if let Some(client_ref) = client_ref {
            request = request.query(&[("client_ref", client_ref)]);
        }
        let value: ImageGeneration = self.send(request, Some(id)).await?;
        check_request_id(&value.id, id)?;
        Ok(value)
    }

    /// Read a verified live partial PNG, advancing only beyond the supplied cursor.
    pub async fn image_preview_frame(&self, id: &str, client_ref: Option<&str>, after: u8) -> Result<Option<ImagePreviewFrame>, Error> {
        if !valid_id(id, "req_") || after > 2 {
            return Err(Error::InvalidInput("supply a valid request ID and preview cursor from 0 to 2"));
        }
        let mut request = self.request(Method::GET, &format!("v1/images/{id}/preview"), true)?
            .header(CACHE_CONTROL, "no-store")
            .query(&[("after", after)]);
        if let Some(client_ref) = client_ref {
            request = request.query(&[("client_ref", client_ref)]);
        }
        let response = request.send().await.map_err(|source| Error::from_http(source, Some(id.to_owned())))?;
        if response.status() == StatusCode::NO_CONTENT {
            return Ok(None);
        }
        let sequence = response.headers().get("x-tokencraft-preview-sequence")
            .and_then(|value| value.to_str().ok()).and_then(|value| value.parse::<u8>().ok());
        let image = crate::content::verify_download(response, id, None, 2 * 1024 * 1024).await?;
        let sequence = sequence.filter(|sequence| (*sequence > after) && (*sequence <= 2) && image.content_type == "image/png")
            .ok_or_else(|| Error::Gateway {
                status: StatusCode::OK, code: "invalid_artifact".into(),
                message: "the gateway returned an invalid image preview".into(), request_id: Some(id.to_owned()),
            })?;
        Ok(Some(ImagePreviewFrame { sequence, image }))
    }

    /// Discover scoped video models and operation profiles.
    pub async fn video_models(&self) -> Result<ModelCatalog, Error> {
        self.send(self.request(Method::GET, "v1/videos/models", true)?.header(CACHE_CONTROL, "no-store"), None).await
    }

    /// Read video capabilities and configured rates for each visible offer.
    pub async fn video_endpoints(&self, model: &str) -> Result<ModelOffers, Error> {
        self.read_model_offers(model, "v1/videos/models", "endpoints").await
    }

    /// Preview a video request without admitting it.
    pub async fn preview_video(&self, input: &VideoGenerationInput) -> Result<VideoGenerationQuote, Error> {
        if input.quote_id.is_some() {
            return Err(Error::InvalidInput("omit quote_id from a video preview"));
        }
        let request = self.request(Method::POST, "v1/videos", true)?.json(&VideoPreview { input, dry_run: true });
        self.send(request, None).await
    }

    /// Admit a video request. Reuse the same key and inputs to recover admission.
    pub async fn submit_video_generation(&self, input: &VideoGenerationInput, idempotency_key: &str) -> Result<VideoGenerationReceipt, Error> {
        validate_idempotency_key(idempotency_key)?;
        let mut input = input.clone();
        if input.app_ref.is_none() {
            input.app_ref.clone_from(&self.app_ref);
        }
        let mut request = self.request(Method::POST, "v1/videos", true)?
            .header("Idempotency-Key", idempotency_key).json(&input);
        if let Some(traceparent) = &self.submit_traceparent {
            request = request.header("traceparent", traceparent.clone());
        }
        let (response, status, headers): (VideoGenerationReceipt, _, _) = self.send_idempotent(request).await?;
        check_native_receipt(&response.receipt, status, &headers)?;
        if response.video_url.split('?').next() != Some(format!("/v1/videos/{}", response.receipt.id).as_str())
            || headers.get(LOCATION).and_then(|location| location.to_str().ok()) != Some(response.video_url.as_str())
        {
            return Err(Error::Gateway {
                status, code: "invalid_response".into(),
                message: "the gateway returned an inconsistent video receipt".into(), request_id: None,
            });
        }
        Ok(response)
    }

    /// Read durable video status and any verified output reference.
    pub async fn video(&self, id: &str, client_ref: Option<&str>) -> Result<VideoGeneration, Error> {
        let request = self.video_request(id, "", client_ref)?.header(CACHE_CONTROL, "no-store");
        let value: VideoGeneration = self.send(request, Some(id)).await?;
        check_request_id(&value.job.id, id)?;
        Ok(value)
    }

    /// List scoped video jobs across native and dedicated admission routes.
    pub async fn list_videos(&self, filters: AttributedRequestFilters<'_>) -> Result<VideoHistoryPage, Error> {
        if filters.filters.after.is_some_and(|id| !valid_id(id, "req_")) {
            return Err(Error::InvalidInput("supply a valid video history cursor"));
        }
        let request = self.request(Method::GET, "v1/videos", true)?.header(CACHE_CONTROL, "no-store").query(&filters);
        let page: VideoHistoryPage = self.send(request, None).await?;
        if page.next_after.as_deref().is_some_and(|id| !valid_id(id, "req_")) || page.videos.iter().any(|row| {
            !valid_id(&row.id, "req_") || !valid_id(&row.project_id, "proj_")
                || filters.filters.client_ref.is_some_and(|client| row.client_ref.as_deref() != Some(client))
        }) {
            return Err(Error::Gateway {
                status: StatusCode::OK, code: "invalid_response".into(),
                message: "the gateway returned an inconsistent video history page".into(), request_id: None,
            });
        }
        Ok(page)
    }

    /// Download the warm MP4 and verify it against the saved reference.
    pub async fn download_video(&self, generation: &VideoGeneration, client_ref: Option<&str>) -> Result<VerifiedArtifact, Error> {
        let video = generation.video.as_ref().filter(|video| video.content_type == "video/mp4" && video.artifact.slot == 0)
            .ok_or(Error::InvalidInput("supply a saved MP4 video output reference"))?;
        validate_artifact_ref(&video.artifact)?;
        let id = &generation.job.id;
        let request = self.video_request(id, "/content", client_ref)?;
        let artifact = self.download_verified(request, id, Some(&video.artifact), MAX_ARTIFACT_BYTES as usize).await?;
        if artifact.content_type != "video/mp4" {
            return Err(Error::Gateway {
                status: StatusCode::OK, code: "invalid_artifact".into(),
                message: "the gateway artifact content type was not video/mp4".into(), request_id: Some(id.clone()),
            });
        }
        Ok(artifact)
    }

    fn video_request(&self, id: &str, suffix: &str, client_ref: Option<&str>) -> Result<RequestBuilder, Error> {
        if !valid_id(id, "req_") {
            return Err(Error::InvalidInput("supply a valid TokenCraft request ID"));
        }
        let mut request = self.request(Method::GET, &format!("v1/videos/{id}{suffix}"), true)?;
        if let Some(client_ref) = client_ref {
            request = request.query(&[("client_ref", client_ref)]);
        }
        Ok(request)
    }

    pub async fn quote(&self, input: &QuoteInput) -> Result<Quote, Error> {
        match self.bearer {
            Some(_) => self.quote_scoped(input).await,
            None => self.quote_public(input).await,
        }
    }

    /// Request an ordered provider preference. Pass an empty list to select by lowest estimate.
    pub async fn quote_with_preferred_providers(
        &self,
        input: &QuoteInput,
        providers: &[Provider],
    ) -> Result<Quote, Error> {
        self.quote_with_options(
            input,
            QuoteOptions {
                preferred_providers: Some(providers),
                ..QuoteOptions::default()
            },
        )
        .await
    }

    /// Quote with request-level routing requirements or project attribution.
    pub async fn quote_with_options(
        &self,
        input: &QuoteInput,
        options: QuoteOptions<'_>,
    ) -> Result<Quote, Error> {
        self.quote_with_requirements(input, options, None, &[], None, ChatQuoteControls::default()).await
    }

    /// Quote Auto Code with an explicit, operator-reviewed coding score floor.
    pub async fn quote_with_coding_benchmark(
        &self,
        input: &QuoteInput,
        options: QuoteOptions<'_>,
        coding_benchmark: CodingBenchmarkRequirement,
    ) -> Result<Quote, Error> {
        let controls = ChatQuoteControls { coding_benchmark: Some(coding_benchmark), ..Default::default() };
        self.quote_with_requirements(input, options, None, &[], None, controls).await
    }

    /// Quote an explicitly selected operator tier, preserving the tier on submission.
    pub async fn quote_with_service_tier(
        &self,
        input: &QuoteInput,
        service_tier: ServiceTier,
        options: QuoteOptions<'_>,
    ) -> Result<Quote, Error> {
        let controls = ChatQuoteControls { service_tier: Some(service_tier), ..Default::default() };
        self.quote_with_requirements(input, options, None, &[], None, controls).await
    }

    /// Quote a declared native reasoning effort and optionally require a service tier.
    pub async fn quote_with_reasoning_effort(
        &self,
        input: &QuoteInput,
        reasoning_effort: ReasoningEffort,
        service_tier: Option<ServiceTier>,
        options: QuoteOptions<'_>,
    ) -> Result<Quote, Error> {
        let controls = ChatQuoteControls { service_tier, reasoning_effort: Some(reasoning_effort), ..Default::default() };
        self.quote_with_requirements(input, options, None, &[], None, controls).await
    }

    /// Quote a declared native reasoning token budget within the total completion limit.
    pub async fn quote_with_reasoning_budget(
        &self,
        input: &QuoteInput,
        max_tokens: u32,
        service_tier: Option<ServiceTier>,
        options: QuoteOptions<'_>,
    ) -> Result<Quote, Error> {
        let controls = ChatQuoteControls { service_tier, reasoning_max_tokens: Some(max_tokens), ..Default::default() };
        self.quote_with_requirements(input, options, None, &[], None, controls).await
    }

    /// Quote an exact operation using scoped assets and output requirements.
    ///
    /// Keep the returned quote for submission. The SDK sends back the normalized
    /// operation, including its asset references, on every submission attempt.
    pub async fn quote_operation(
        &self,
        input: &QuoteInput,
        operation: &OperationInput,
        options: QuoteOptions<'_>,
    ) -> Result<Quote, Error> {
        self.quote_with_fallbacks(input, options, Some(operation), &[])
            .await
    }

    /// Quote explicit same-model alternatives that the gateway may use after a
    /// definitive rejection of the primary offer. Omit alternatives to keep the
    /// original quote behavior.
    pub async fn quote_with_fallbacks(
        &self,
        input: &QuoteInput,
        options: QuoteOptions<'_>,
        operation: Option<&OperationInput>,
        fallback_offer_ids: &[String],
    ) -> Result<Quote, Error> {
        if self.bearer.is_none() {
            return Err(Error::MissingKey);
        }
        self.quote_with_requirements(input, options, operation, fallback_offer_ids, None, ChatQuoteControls::default())
            .await
    }

    /// Limit a scoped queued-media quote to offers that meet observed delivery thresholds.
    pub async fn quote_with_thresholds(
        &self,
        input: &QuoteInput,
        options: QuoteOptions<'_>,
        operation: Option<&OperationInput>,
        fallback_offer_ids: &[String],
        offer_thresholds: &OfferThresholds,
    ) -> Result<Quote, Error> {
        if self.bearer.is_none() {
            return Err(Error::MissingKey);
        }
        self.quote_with_requirements(input, options, operation, fallback_offer_ids, Some(offer_thresholds), ChatQuoteControls::default())
            .await
    }

    async fn quote_with_requirements(
        &self,
        input: &QuoteInput,
        options: QuoteOptions<'_>,
        operation: Option<&OperationInput>,
        fallback_offer_ids: &[String],
        offer_thresholds: Option<&OfferThresholds>,
        chat_controls: ChatQuoteControls,
    ) -> Result<Quote, Error> {
        let scoped = self.bearer.is_some();
        if !scoped && (options.client_ref.is_some() || options.pinned_offer_id.is_some()) {
            return Err(Error::MissingKey);
        }
        let path = if scoped { "v1/quotes/scoped" } else { "v1/quotes" };
        let mut request = self.request(Method::POST, path, scoped)?;
        if let Some(offer) = options.pinned_offer_id {
            request = request.query(&[("pinned_offer_id", offer)]);
        }
        if let Some(client) = options.client_ref {
            request = request.query(&[("client_ref", client)]);
        }
        let body = QuoteBody {
            input,
            options,
            operation,
            fallback_offer_ids,
            offer_thresholds,
            chat_controls,
        };
        self.send(request.json(&body), None).await
    }

    pub async fn quote_public(&self, input: &QuoteInput) -> Result<Quote, Error> {
        let request = self.request(Method::POST, "v1/quotes", false)?.json(input);
        self.send(request, None).await
    }

    pub async fn quote_scoped(&self, input: &QuoteInput) -> Result<Quote, Error> {
        let request = self
            .request(Method::POST, "v1/quotes/scoped", true)?
            .json(input);
        self.send(request, None).await
    }

    /// Quote using the same client attribution that will be sent with the request.
    pub async fn quote_scoped_for_client(
        &self,
        input: &QuoteInput,
        client_ref: &str,
    ) -> Result<Quote, Error> {
        self.quote_with_options(
            input,
            QuoteOptions {
                client_ref: Some(client_ref),
                ..QuoteOptions::default()
            },
        )
        .await
    }

    /// Quote exactly one eligible gateway offer. Submitting the quote preserves the pin.
    pub async fn quote_offer(
        &self,
        input: &QuoteInput,
        offer_id: &str,
        client_ref: Option<&str>,
    ) -> Result<Quote, Error> {
        self.quote_with_options(
            input,
            QuoteOptions {
                client_ref,
                pinned_offer_id: Some(offer_id),
                ..QuoteOptions::default()
            },
        )
        .await
    }

    /// Set the application reference on submissions made by this client.
    pub fn with_app_ref(mut self, app_ref: impl Into<String>) -> Self {
        self.app_ref = Some(app_ref.into());
        self
    }

    /// Link native submissions to a caller span. Clone a shared client for each caller context.
    pub fn with_submit_traceparent(mut self, value: &str) -> Result<Self, Error> {
        self.submit_traceparent = Some(submit_traceparent(value)?);
        Ok(self)
    }

    /// Allow up to 8 attempts on native submissions and workflow invocations, including the first.
    ///
    /// Retries share the client's timeout and reuse the same body and idempotency key.
    /// They cover interrupted transfers and HTTP 429 or 503 with a valid Retry-After.
    pub fn with_submit_max_attempts(mut self, attempts: u8) -> Result<Self, Error> {
        if !(1..=8).contains(&attempts) {
            return Err(Error::InvalidInput("supply 1 to 8 submission attempts"));
        }
        self.submit_max_attempts = attempts;
        Ok(self)
    }

    /// Allow up to 8 attempts for artifact and workflow output downloads, including the first.
    ///
    /// Retries cover interrupted transfers and HTTP 429 or 503 with a valid Retry-After.
    /// All attempts and the final verified transfer share the client's timeout.
    /// The default is one attempt.
    pub fn with_download_max_attempts(mut self, attempts: u8) -> Result<Self, Error> {
        if !(1..=8).contains(&attempts) {
            return Err(Error::InvalidInput("supply 1 to 8 download attempts"));
        }
        self.download_max_attempts = attempts;
        Ok(self)
    }

    /// Allow up to 8 attempts for a Usage page, including the first.
    ///
    /// The default is one attempt. A retry requires HTTP 429 or 503 with a
    /// valid Retry-After. Every attempt shares the client's timeout.
    pub fn with_usage_max_attempts(mut self, attempts: u8) -> Result<Self, Error> {
        if !(1..=8).contains(&attempts) {
            return Err(Error::InvalidInput("supply 1 to 8 usage attempts"));
        }
        self.usage_max_attempts = attempts;
        Ok(self)
    }

    pub async fn submit(
        &self,
        quote: &Quote,
        options: SubmitOptions<'_>,
    ) -> Result<Receipt, Error> {
        self.submit_request(quote, options, MediaPrompts::default(), None)
            .await
    }

    /// Submit scoped chat messages with a native quote. Quote the same ordered asset references
    /// under `OperationKind::Chat` with `OperationFeature::TextOutput` before submitting.
    pub async fn submit_chat(
        &self,
        quote: &Quote,
        messages: &[ChatMessage<'_>],
        options: SubmitOptions<'_>,
    ) -> Result<Receipt, Error> {
        if options.messages.is_some() || options.image_prompt.is_some() {
            return Err(Error::InvalidInput("supply chat messages only in the messages argument"));
        }
        self.submit_request(quote, options, MediaPrompts::default(), Some(messages))
            .await
    }

    /// Submit a connector operation with the normal durable request receipt.
    ///
    /// Use the same key and input when recovering an interrupted submission.
    pub async fn infer(
        &self,
        input: &InferenceRequest<'_>,
        options: InferenceOptions<'_>,
    ) -> Result<Receipt, Error> {
        self.submit_typed_inference("v1/inference", input, options).await
    }

    /// Admit a public-source search on one exact reviewed offer.
    pub async fn submit_web_search(
        &self, input: &WebSearchRequest<'_>, options: InferenceOptions<'_>,
    ) -> Result<Receipt, Error> {
        self.submit_typed_inference("v1/search", input, options).await
    }

    /// Admit one cached public-page lookup on an exact reviewed offer.
    pub async fn submit_web_fetch(
        &self, input: &WebFetchRequest<'_>, options: InferenceOptions<'_>,
    ) -> Result<Receipt, Error> {
        self.submit_typed_inference("v1/web/fetch", input, options).await
    }

    async fn submit_typed_inference(
        &self, path: &str, input: &impl Serialize, options: InferenceOptions<'_>,
    ) -> Result<Receipt, Error> {
        validate_idempotency_key(options.idempotency_key)?;
        let mut request = self.request(Method::POST, path, true)?
            .header("Idempotency-Key", options.idempotency_key)
            .json(input);
        if let Some(reference) = options.client_ref {
            request = request.header("X-TokenCraft-Client-Ref", reference);
        }
        if let Some(reference) = &self.app_ref {
            request = request.header("X-TokenCraft-App-Ref", reference);
        }
        if let Some(subscription) = options.webhook_subscription_id {
            request = request.header("X-TokenCraft-Webhook-Subscription-Id", subscription);
        }
        self.send_native_receipt(request).await
    }

    pub async fn submit_video(
        &self,
        quote: &Quote,
        video_prompt: &str,
        options: SubmitOptions<'_>,
    ) -> Result<Receipt, Error> {
        self.submit_request(
            quote,
            options,
            MediaPrompts {
                video_prompt: Some(video_prompt),
                ..Default::default()
            },
            None,
        )
        .await
    }

    pub async fn submit_audio(
        &self,
        quote: &Quote,
        audio_prompt: &str,
        options: SubmitOptions<'_>,
    ) -> Result<Receipt, Error> {
        self.submit_request(
            quote,
            options,
            MediaPrompts {
                audio_prompt: Some(audio_prompt),
                ..Default::default()
            },
            None,
        )
        .await
    }

    pub async fn submit_mesh(
        &self,
        quote: &Quote,
        mesh_prompt: &str,
        options: SubmitOptions<'_>,
    ) -> Result<Receipt, Error> {
        self.submit_request(
            quote,
            options,
            MediaPrompts {
                mesh_prompt: Some(mesh_prompt),
                ..Default::default()
            },
            None,
        )
        .await
    }

    async fn submit_request(
        &self,
        quote: &Quote,
        options: SubmitOptions<'_>,
        prompts: MediaPrompts<'_>,
        chat: Option<&[ChatMessage<'_>]>,
    ) -> Result<Receipt, Error> {
        let key = options.idempotency_key;
        validate_idempotency_key(key)?;
        let input = &quote.input;
        let routing = quote.routing.as_ref();
        // Older saved Rust quotes only retained explicit precedence settings under routing.
        let quote_options = QuoteOptions {
            preferred_providers: input.preferred_providers.as_deref().or_else(|| {
                routing
                    .and_then(|policy| policy.provider_preference.as_ref())
                    .and_then(PolicySetting::request_value)
                    .map(Vec::as_slice)
            }),
            min_quality: input.min_quality.or_else(|| {
                routing
                    .and_then(|policy| policy.min_quality.as_ref())
                    .and_then(PolicySetting::request_value)
                    .copied()
            }),
            min_usage_accounts: input.min_usage_accounts.or_else(|| {
                routing
                    .and_then(|policy| policy.min_usage_accounts.as_ref())
                    .and_then(PolicySetting::request_value)
                    .copied()
            }),
            data_requirements: input.data_requirements.as_ref(),
            ..QuoteOptions::default()
        };
        let body = SubmitBody {
            quote_id: &quote.id,
            pinned_offer_id: quote.pinned_offer_id.as_deref(),
            input: QuoteBody {
                input: &input.base,
                options: quote_options,
                operation: input.operation.as_ref(),
                fallback_offer_ids: &input.fallback_offer_ids,
                offer_thresholds: input.offer_thresholds.as_ref(),
                chat_controls: ChatQuoteControls {
                    service_tier: input.service_tier,
                    reasoning_effort: input.reasoning_effort,
                    reasoning_max_tokens: input.reasoning_max_tokens,
                    coding_benchmark: input.coding_benchmark.clone(),
                },
            },
            client_ref: options.client_ref,
            app_ref: self.app_ref.as_deref(),
            delivery: options
                .webhook_subscription_id
                .map(|webhook_subscription_id| Delivery {
                    webhook_subscription_id,
                }),
            messages: chat.map(SubmitMessages::Parts)
                .or_else(|| options.messages.map(SubmitMessages::Text)),
            image_prompt: options.image_prompt,
            prompts,
            chat_options: options.chat_options,
        };
        let request = self
            .request(Method::POST, "v1/requests", true)?
            .header("Idempotency-Key", key)
            .json(&body);
        self.send_native_receipt(request).await
    }

    async fn send_native_receipt(&self, mut request: RequestBuilder) -> Result<Receipt, Error> {
        if let Some(traceparent) = &self.submit_traceparent {
            request = request.header("traceparent", traceparent.clone());
        }
        let (receipt, status, headers): (Receipt, _, _) = self.send_idempotent(request).await?;
        check_native_receipt(&receipt, status, &headers)?;
        Ok(receipt)
    }

    pub(super) async fn send_idempotent<T: DeserializeOwned>(
        &self,
        request: RequestBuilder,
    ) -> Result<(T, StatusCode, HeaderMap), Error> {
        if self.submit_max_attempts == 1 {
            let response = request.send().await.map_err(|source| Error::from_http(source, None))?;
            return Self::decode_submission(response, None).await;
        }

        let request = request.build().map_err(|source| Error::from_http(source, None))?;
        let mut remaining = self.submit_max_attempts;
        let mut request_id = None;
        let deadline = tokio::time::Instant::now() + self.timeout;
        let result = tokio::time::timeout_at(deadline, async {
            loop {
                if tokio::time::Instant::now() >= deadline {
                    return Err(Error::Timeout { request_id: request_id.clone() });
                }
                remaining -= 1;
                let may_retry = remaining > 0;
                let attempt_number = self.submit_max_attempts - remaining;
                let attempt = request.try_clone()
                    .ok_or(Error::InvalidInput("submission body cannot be replayed"))?;
                let response = match self.http.execute(attempt).await {
                    Ok(response) => response,
                    Err(source) if may_retry && source.is_request() && !source.is_timeout() => {
                        tokio::time::sleep(transport_backoff(attempt_number)).await;
                        continue;
                    }
                    Err(source) => return Err(Error::from_http(source, request_id.clone())),
                };
                if let Some(id) = response_request_id(&response) {
                    request_id = Some(id.to_owned());
                }
                if may_retry && retryable(response.status()) {
                    if let Some(delay) = retry_after(&response) {
                        drop(response);
                        tokio::time::sleep(delay.min(self.timeout)).await;
                        continue;
                    }
                }
                let successful = response.status().is_success();
                match Self::decode_submission(response, request_id.as_deref()).await {
                    Err(Error::Transport { .. }) if successful && may_retry => {
                        tokio::time::sleep(transport_backoff(attempt_number)).await;
                    }
                    result => return result,
                }
            }
        }).await;
        result.map_err(|_| Error::Timeout { request_id })?
    }

    async fn decode_submission<T: DeserializeOwned>(
        response: Response,
        id_hint: Option<&str>,
    ) -> Result<(T, StatusCode, HeaderMap), Error> {
        let (response, request_id) = Self::checked_response(response, id_hint).await?;
        let status = response.status();
        let headers = response.headers().clone();
        let value = response.json().await.map_err(|source| Error::from_http(source, request_id))?;
        Ok((value, status, headers))
    }

    pub async fn get(&self, id: &str) -> Result<RequestTrace, Error> {
        let request = self.request_for(Method::GET, id, "")?;
        let trace: RequestTrace = self.send(request, Some(id)).await?;
        check_request_id(&trace.id, id)?;
        Ok(trace)
    }

    /// Read scoped route, timing, token, and cost evidence for one request.
    pub async fn generation_metadata(&self, id: &str, client_ref: Option<&str>) -> Result<GenerationMetadata, Error> {
        if !valid_id(id, "req_") {
            return Err(Error::InvalidInput("supply a valid TokenCraft request ID"));
        }
        let mut request = self.request(Method::GET, &format!("v1/generations/{id}"), true)?.header(CACHE_CONTROL, "no-store");
        if let Some(reference) = client_ref {
            request = request.header("X-TokenCraft-Client-Ref", reference);
        }
        let value: GenerationMetadata = self.send(request, Some(id)).await?;
        let scope = format!("account_id={}&project_id={}", value.account_id, value.project_id);
        if value.id != id || !valid_id(&value.account_id, "acct_") || !valid_id(&value.project_id, "proj_")
            || value.request_url != format!("/v1/requests/{id}?{scope}")
            || value.trace_url != format!("/v1/requests/{id}/trace?{scope}") {
            return Err(Error::Gateway {
                status: StatusCode::OK, code: "invalid_response".into(),
                message: "the generation did not match the requested TokenCraft ID and scope".into(),
                request_id: Some(id.to_owned()),
            });
        }
        Ok(value)
    }

    /// Read request status and any recorded API key attribution.
    pub async fn get_attributed(&self, id: &str) -> Result<AttributedRequest, Error> {
        let request = self.request_for(Method::GET, id, "")?
            .header(CACHE_CONTROL, "no-store");
        let trace: AttributedRequest = self.send(request, Some(id)).await?;
        check_request_id(&trace.request.id, id)?;
        Ok(trace)
    }

    pub async fn events(&self, id: &str) -> Result<RequestEvents, Error> {
        let request = self.request_for(Method::GET, id, "/events")?;
        let events: RequestEvents = self.send(request, Some(id)).await?;
        check_request_id(&events.id, id)?;
        Ok(events)
    }

    /// Read the request's recorded timing, logs, and provider attempts.
    pub async fn trace(&self, id: &str) -> Result<RequestTraceSnapshot, Error> {
        let request = self.request_for(Method::GET, id, "/trace")?;
        let trace: RequestTraceSnapshot = self.send(request, Some(id)).await?;
        check_request_id(&trace.evidence.request_id, id)?;
        Ok(trace)
    }

    /// Download the request's redacted trace as an OTLP/HTTP JSON document.
    pub async fn trace_otlp(&self, id: &str) -> Result<OtlpTrace, Error> {
        let request = self.request_for(Method::GET, id, "/trace/otlp")?;
        self.send(request, Some(id)).await
    }

    /// Compare request timings with prior successful requests on the same route.
    pub async fn trace_baseline(&self, id: &str) -> Result<TraceBaseline, Error> {
        let request = self.request_for(Method::GET, id, "/trace/baseline")?;
        self.send(request, Some(id)).await
    }

    pub async fn provider_path(&self, id: &str) -> Result<Option<ProviderPath>, Error> {
        #[derive(serde::Deserialize)]
        struct Evidence {
            request_id: String,
        }
        #[derive(serde::Deserialize)]
        struct Trace {
            provider_path: Option<ProviderPath>,
            evidence: Option<Evidence>,
        }
        let request = self.request_for(Method::GET, id, "/trace")?;
        let trace: Trace = self.send(request, Some(id)).await?;
        if let Some(evidence) = trace.evidence {
            check_request_id(&evidence.request_id, id)?;
        }
        Ok(trace.provider_path)
    }

    pub async fn preview_route(
        &self,
        id: &str,
        options: &RoutePreviewOptions,
    ) -> Result<RoutePreview, Error> {
        let request = self.request_for(Method::POST, id, "/route-preview")?.json(options);
        self.send(request, Some(id)).await
    }

    pub async fn result(&self, id: &str) -> Result<ProviderResult, Error> {
        let request = self.request_for(Method::GET, id, "/result")?;
        self.send(request, Some(id)).await
    }

    pub async fn image_result(&self, id: &str) -> Result<ImageProviderResult, Error> {
        let request = self.request_for(Method::GET, id, "/result")?;
        self.send(request, Some(id)).await
    }

    pub async fn video_result(&self, id: &str) -> Result<VideoProviderResult, Error> {
        let request = self.request_for(Method::GET, id, "/result")?;
        self.send(request, Some(id)).await
    }

    pub async fn audio_result(&self, id: &str) -> Result<AudioProviderResult, Error> {
        let request = self.request_for(Method::GET, id, "/result")?;
        self.send(request, Some(id)).await
    }

    /// Read a verified speech artifact or a typed structured inference result.
    pub async fn inference_result(&self, id: &str) -> Result<InferenceProviderResult, Error> {
        let request = self.request_for(Method::GET, id, "/result")?;
        self.send(request, Some(id)).await
    }

    /// Read the retained structured output of an authorized web search receipt.
    pub async fn web_search_result(&self, id: &str, client_ref: Option<&str>) -> Result<WebSearchProviderResult, Error> {
        let mut request = self.request_for(Method::GET, id, "/result")?.header(CACHE_CONTROL, "no-store");
        if let Some(reference) = client_ref {
            request = request.header("X-TokenCraft-Client-Ref", reference);
        }
        self.send(request, Some(id)).await
    }

    /// Read the retained page or cache miss of an authorized web fetch receipt.
    pub async fn web_fetch_result(&self, id: &str, client_ref: Option<&str>) -> Result<WebFetchProviderResult, Error> {
        let mut request = self.request_for(Method::GET, id, "/result")?.header(CACHE_CONTROL, "no-store");
        if let Some(reference) = client_ref {
            request = request.header("X-TokenCraft-Client-Ref", reference);
        }
        self.send(request, Some(id)).await
    }

    pub async fn mesh_result(&self, id: &str) -> Result<MeshProviderResult, Error> {
        let request = self.request_for(Method::GET, id, "/result")?;
        self.send(request, Some(id)).await
    }

    pub async fn cancel(&self, id: &str) -> Result<RequestTrace, Error> {
        let request = self
            .request_for(Method::POST, id, "/cancel")?
            .json(&serde_json::json!({}));
        let trace: RequestTrace = self.send(request, Some(id)).await?;
        check_request_id(&trace.id, id)?;
        Ok(trace)
    }

    pub async fn list(&self, filters: ListOptions<'_>) -> Result<RequestPage, Error> {
        self.list_filtered(RequestFilters {
            client_ref: filters.client_ref,
            after: filters.after,
            ..Default::default()
        }).await
    }

    pub async fn list_filtered(&self, filters: RequestFilters<'_>) -> Result<RequestPage, Error> {
        self.send(self.history_request(&filters)?, None).await
    }

    /// List opaque conversation groups of scoped chat receipts.
    pub async fn request_sessions(&self, options: RequestSessionOptions<'_>) -> Result<RequestSessionList, Error> {
        self.read_sessions("v1/requests/sessions", options).await
    }

    /// Read exact window totals and paged request receipts for an opaque session ID.
    pub async fn request_session(&self, id: &str, options: RequestSessionOptions<'_>) -> Result<RequestSessionDetail, Error> {
        if !id.strip_prefix("ses_").is_some_and(|digest| digest.len() == 64
            && digest.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
        {
            return Err(Error::InvalidInput("supply an opaque session ID from request_sessions"));
        }
        self.read_sessions(&format!("v1/requests/sessions/{id}"), options).await
    }

    async fn read_sessions<T: DeserializeOwned>(&self, path: &str, options: RequestSessionOptions<'_>) -> Result<T, Error> {
        if options.after.is_some() && (options.from.is_none() || options.to.is_none()) {
            return Err(Error::InvalidInput("repeat the session window's from and to bounds when paging"));
        }
        self.send(self.request(Method::GET, path, true)?.query(&options).header(CACHE_CONTROL, "no-store"), None).await
    }

    /// Count scoped requests by UTC admission day and current status.
    pub async fn request_histogram(&self, filters: AttributedRequestFilters<'_>) -> Result<RequestHistogram, Error> {
        if filters.filters.after.is_some() {
            return Err(Error::InvalidInput("request histograms do not accept a page cursor"));
        }
        let request = self.request(Method::GET, "v1/requests/histogram", true)?
            .header(CACHE_CONTROL, "no-store")
            .query(&filters);
        self.send(request, None).await
    }

    /// Report recorded outcomes and cost coverage by UTC admission day and active route.
    pub async fn router_activity(&self, router: ChatRouter, options: RouterActivityOptions<'_>) -> Result<RouterActivity, Error> {
        let request = self.request(Method::GET, "v1/requests/router-activity", true)?
            .header(CACHE_CONTROL, "no-store")
            .query(&[("router", router)])
            .query(&options);
        self.send(request, None).await
    }

    /// List a page with stable API key and exact credential filters.
    pub async fn list_attributed(
        &self,
        filters: AttributedRequestFilters<'_>,
    ) -> Result<AttributedRequestPage, Error> {
        let request = self.history_request(&filters)?;
        let page: AttributedRequestPage = self.send(request, None).await?;
        if filters.diagnostic.is_some_and(|diagnostic| page.diagnostic != Some(diagnostic)) {
            return Err(Error::Gateway {
                status: StatusCode::OK,
                code: "invalid_response".into(),
                message: "the gateway did not confirm the requested diagnostic filter".into(),
                request_id: None,
            });
        }
        Ok(page)
    }

    fn history_request(&self, filters: &impl Serialize) -> Result<RequestBuilder, Error> {
        Ok(self.request(Method::GET, "v1/requests", true)?
            .header(CACHE_CONTROL, "no-store")
            .query(filters))
    }

    pub async fn list_diagnostic(
        &self,
        filters: RequestFilters<'_>,
        diagnostic: RequestDiagnostic,
    ) -> Result<DiagnosticRequestPage, Error> {
        let request = self.history_request(&filters)?.query(&[("diagnostic", diagnostic)]);
        self.send(request, None).await
    }

    /// List inference credential metadata using a management bearer.
    pub async fn managed_inference_keys(&self, before: Option<&str>, limit: Option<u8>) -> Result<ManagedInferenceKeyPage, Error> {
        if let Some(before) = before { checked_inference_key_id(before)?; }
        if limit.is_some_and(|size| !(1..=100).contains(&size)) {
            return Err(Error::InvalidInput("credential inventory limit must be 1 to 100"));
        }
        let mut request = self.request(Method::GET, "v1/management/inference-keys", true)?.header(CACHE_CONTROL, "no-store");
        if let Some(before) = before { request = request.query(&[("before", before)]); }
        if let Some(limit) = limit { request = request.query(&[("limit", limit)]); }
        self.send(request, None).await
    }

    pub async fn issue_managed_inference_key(&self, input: &ManagedInferenceKeyInput, idempotency_key: &str)
        -> Result<ManagedInferenceKeyReceipt, Error>
    {
        self.management_issuance("v1/management/inference-keys", input, idempotency_key).await
    }

    /// Issue a managed inference key with an exact-credential budget already applied.
    pub async fn issue_managed_inference_key_with_budget(
        &self, input: &ManagedInferenceKeyInput, budget: &ManagedInferenceKeyBudget, idempotency_key: &str,
    ) -> Result<ManagedInferenceKeyReceipt, Error> {
        #[derive(Serialize)]
        struct Issuance<'a> {
            #[serde(flatten)]
            input: &'a ManagedInferenceKeyInput,
            budget: &'a ManagedInferenceKeyBudget,
        }
        self.management_issuance("v1/management/inference-keys", &Issuance { input, budget }, idempotency_key).await
    }

    pub async fn rotate_managed_inference_key(&self, id: &str, expires_in_days: Option<u16>, idempotency_key: &str)
        -> Result<ManagedInferenceKeyReceipt, Error>
    {
        checked_inference_key_id(id)?;
        self.management_issuance(&format!("v1/management/inference-keys/{id}/rotate"),
            &serde_json::json!({"expires_in_days": expires_in_days}), idempotency_key).await
    }

    pub async fn revoke_managed_inference_key(&self, id: &str) -> Result<(), Error> {
        checked_inference_key_id(id)?;
        let response = self.request(Method::DELETE, &format!("v1/management/inference-keys/{id}"), true)?
            .header(CACHE_CONTROL, "no-store").send().await.map_err(|source| Error::from_http(source, None))?;
        let (response, _) = Self::checked_response(response, None).await?;
        if response.status() != StatusCode::NO_CONTENT {
            return Err(credential_response_error(response.status(), "the gateway did not confirm credential revocation"));
        }
        Ok(())
    }

    async fn management_issuance(&self, path: &str, input: &impl Serialize, idempotency_key: &str)
        -> Result<ManagedInferenceKeyReceipt, Error>
    {
        validate_idempotency_key(idempotency_key)?;
        let request = self.request(Method::POST, path, true)?.header(CACHE_CONTROL, "no-store")
            .header("Idempotency-Key", idempotency_key).json(input);
        let (receipt, status, _): (ManagedInferenceKeyReceipt, _, _) = self.send_idempotent(request).await?;
        receipt.checked(status)
    }

    pub async fn analytics_metadata(&self) -> Result<AnalyticsMetadata, Error> {
        let request = self.request(Method::GET, "v1/analytics/meta", true)?.header(CACHE_CONTROL, "no-store");
        self.send(request, None).await
    }

    /// Run a Usage configuration. Pin the returned window before paging across UTC midnight.
    pub async fn query_analytics(
        &self, spec: &AnalyticsReportSpec, after: Option<&str>, limit: Option<u16>,
    ) -> Result<FilteredUsageReport, Error> {
        self.analytics_query(spec, after, limit, None).await
    }

    /// Aggregate original requests matching a live label from an exact taxonomy revision.
    pub async fn query_classified_analytics(
        &self, spec: &AnalyticsReportSpec, classification: &AnalyticsClassification, after: Option<&str>, limit: Option<u16>,
    ) -> Result<FilteredUsageReport, Error> {
        self.analytics_query(spec, after, limit, Some(classification)).await
    }

    async fn analytics_query(
        &self, spec: &AnalyticsReportSpec, after: Option<&str>, limit: Option<u16>, classification: Option<&AnalyticsClassification>,
    ) -> Result<FilteredUsageReport, Error> {
        if limit.is_some_and(|value| !(1..=92).contains(&value)) {
            return Err(Error::InvalidInput("analytics limit must be 1 to 92"));
        }
        let mut body = serde_json::json!({"spec": spec, "after": after, "limit": limit});
        if let Some(classification) = classification {
            body["classification"] = serde_json::to_value(classification)
                .map_err(|_| Error::InvalidInput("invalid analytics classification selector"))?;
        }
        let request = self.request(Method::POST, "v1/analytics/query", true)?.header(CACHE_CONTROL, "no-store").json(&body);
        self.read_usage(request, async |response, request_id| Self::decode(response, request_id.as_deref()).await).await
    }

    pub async fn usage(&self, filters: UsageOptions<'_>) -> Result<UsageReport, Error> {
        self.usage_report(filters, None, None).await
    }

    /// Read successful exact-response reuse observed for this credential.
    pub async fn response_cache_activity(&self, filters: ResponseCacheActivityOptions<'_>) -> Result<ResponseCacheActivity, Error> {
        let request = self.request(Method::GET, "v1/usage/response-cache", true)?
            .header(CACHE_CONTROL, "no-store").query(&filters);
        self.read_usage(request, async |response, request_id| Self::decode(response, request_id.as_deref()).await).await
    }

    pub async fn usage_for_app(
        &self,
        app_ref: &str,
        filters: UsageOptions<'_>,
    ) -> Result<UsageReport, Error> {
        self.usage_report(filters, Some(app_ref), None).await
    }

    /// Read a Usage page with optional application, client, and key attribution.
    pub async fn usage_filtered(
        &self,
        filters: UsageFilters<'_>,
    ) -> Result<FilteredUsageReport, Error> {
        self.usage_detailed(filters, None).await
    }

    /// Read a Usage page grouped by the primary dimension and a distinct second dimension.
    pub async fn usage_grouped(
        &self,
        filters: UsageFilters<'_>,
        secondary_group_by: UsageGrouping,
    ) -> Result<FilteredUsageReport, Error> {
        self.usage_detailed(filters, Some(secondary_group_by)).await
    }

    /// Download the complete filtered Usage report as UTF-8 CSV in the key's scope.
    pub async fn usage_csv(
        &self,
        filters: UsageFilters<'_>,
        secondary_group_by: Option<UsageGrouping>,
    ) -> Result<String, Error> {
        if filters.after.is_some() || filters.limit.is_some() {
            return Err(Error::InvalidInput("omit after and limit when exporting usage"));
        }
        let mut headers = HeaderMap::new();
        headers.insert(ACCEPT, HeaderValue::from_static("text/csv"));
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        let request = self.request(Method::GET, "v1/usage.csv", true)?.headers(headers).query(&filters);
        let request = match secondary_group_by {
            Some(group) => request.query(&[("secondary_group_by", group)]),
            None => request,
        };
        self.read_usage(request, read_usage_csv).await
    }

    async fn usage_detailed(
        &self,
        filters: UsageFilters<'_>,
        secondary_group_by: Option<UsageGrouping>,
    ) -> Result<FilteredUsageReport, Error> {
        if filters.limit.is_some_and(|limit| !(1..=92).contains(&limit)) {
            return Err(Error::InvalidInput("usage limit must be 1 to 92"));
        }
        self.usage_report(filters, None, secondary_group_by).await
    }

    async fn usage_report<T: DeserializeOwned>(
        &self,
        filters: impl Serialize,
        app_ref: Option<&str>,
        secondary_group_by: Option<UsageGrouping>,
    ) -> Result<T, Error> {
        let request = self
            .request(Method::GET, "v1/usage", true)?
            .header(CACHE_CONTROL, "no-store")
            .query(&filters);
        let request = match app_ref {
            Some(reference) => request.query(&[("app_ref", reference)]),
            None => request,
        };
        let request = match secondary_group_by {
            Some(group) => request.query(&[("secondary_group_by", group)]),
            None => request,
        };
        self.read_usage(request, async |response, request_id| Self::decode(response, request_id.as_deref()).await).await
    }

    async fn read_usage<T>(
        &self,
        request: RequestBuilder,
        consume: impl AsyncFnOnce(Response, Option<String>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        if self.usage_max_attempts == 1 {
            let response = request.send().await.map_err(|source| Error::from_http(source, None))?;
            let request_id = response_request_id(&response).map(str::to_owned);
            return consume(response, request_id).await;
        }
        let deadline = tokio::time::Instant::now() + self.timeout;
        let mut request_id = None;
        let mut remaining = self.usage_max_attempts;
        let result = tokio::time::timeout_at(deadline, async {
            loop {
                if tokio::time::Instant::now() >= deadline {
                    return Err(Error::Timeout { request_id: request_id.clone() });
                }
                remaining -= 1;
                let attempt = request
                    .try_clone()
                    .ok_or(Error::InvalidInput("usage request cannot be replayed"))?;
                let response = attempt.send().await
                    .map_err(|source| Error::from_http(source, request_id.clone()))?;
                if let Some(id) = response_request_id(&response) {
                    request_id = Some(id.to_owned());
                }
                if remaining > 0 && retryable(response.status()) {
                    if let Some(delay) = retry_after(&response) {
                        drop(response);
                        tokio::time::sleep(delay.min(self.timeout)).await;
                        continue;
                    }
                }
                return consume(response, request_id.clone()).await;
            }
        }).await;
        result.map_err(|_| Error::Timeout { request_id })?
    }

    pub async fn wait(&self, id: &str, options: WaitOptions) -> Result<RequestTrace, Error> {
        let request = self.request_for(Method::GET, id, "")?;
        self.poll(request, id, options, |trace: &RequestTrace| {
            check_request_id(&trace.id, id)?;
            Ok(trace.status.is_terminal() || trace.status == RequestStatus::AwaitingReconciliation)
        })
        .await
    }

    pub(super) async fn poll<T: DeserializeOwned>(
        &self,
        request: RequestBuilder,
        id: &str,
        options: WaitOptions,
        done: impl Fn(&T) -> Result<bool, Error>,
    ) -> Result<T, Error> {
        validate_duration(options.timeout)?;
        validate_duration(options.poll_interval)?;
        tokio::time::timeout(options.timeout, async {
            let mut validator: Option<HeaderValue> = None;
            loop {
                let mut request = request
                    .try_clone()
                    .ok_or(Error::InvalidInput("polling request cannot be replayed"))?;
                if let Some(tag) = &validator {
                    request = request.header(IF_NONE_MATCH, tag.clone());
                }
                let suggested_delay = match Self::poll_once::<T>(request, id, &mut validator).await {
                    Ok((Some(value), _)) if done(&value)? => return Ok(value),
                    Ok((_, delay)) => delay,
                    Err(Error::Transport { .. } | Error::Timeout { .. }) => Duration::ZERO,
                    Err(error) => return Err(error),
                };
                let delay = options.poll_interval.max(suggested_delay);
                tokio::time::sleep(delay.min(options.timeout)).await;
            }
        })
        .await
        .map_err(|_| Error::Timeout {
            request_id: Some(id.to_owned()),
        })?
    }

    async fn poll_once<T: DeserializeOwned>(
        request: RequestBuilder,
        id: &str,
        validator: &mut Option<HeaderValue>,
    ) -> Result<(Option<T>, Duration), Error> {
        let response = request
            .send()
            .await
            .map_err(|source| Error::from_http(source, Some(id.to_owned())))?;
        let status = response.status();
        let suggested_delay = retry_after(&response);
        let unchanged = status == StatusCode::NOT_MODIFIED && validator.is_some();
        let unavailable = retryable(status) && suggested_delay.is_some();
        let delay = suggested_delay.unwrap_or_default();
        if unchanged || unavailable {
            return Ok((None, delay));
        }
        let tag = response.headers().get(ETAG).cloned();
        let value = Self::decode(response, Some(id)).await?;
        *validator = tag;
        Ok((Some(value), delay))
    }

    pub(super) fn request_for(&self, method: Method, id: &str, suffix: &str) -> Result<RequestBuilder, Error> {
        if !valid_id(id, "req_") {
            return Err(Error::InvalidInput("supply a valid TokenCraft request ID"));
        }
        self.request(method, &format!("v1/requests/{id}{suffix}"), true)
    }

    pub(super) fn request(
        &self,
        method: Method,
        path: &str,
        authenticated: bool,
    ) -> Result<RequestBuilder, Error> {
        let url = self
            .origin
            .join(path)
            .map_err(|_| Error::InvalidInput("invalid gateway route"))?;
        let request = self
            .http
            .request(method, url)
            .header(ACCEPT, "application/json");
        if authenticated {
            Ok(request.header(
                AUTHORIZATION,
                self.bearer.as_ref().ok_or(Error::MissingKey)?.clone(),
            ))
        } else {
            Ok(request)
        }
    }

    pub(super) async fn send<T: DeserializeOwned>(
        &self,
        request: RequestBuilder,
        id_hint: Option<&str>,
    ) -> Result<T, Error> {
        let response = request
            .send()
            .await
            .map_err(|source| Error::from_http(source, id_hint.map(str::to_owned)))?;
        Self::decode(response, id_hint).await
    }

    pub(super) async fn download_verified(
        &self,
        request: RequestBuilder,
        id: &str,
        reference: Option<&ArtifactRef>,
        max_bytes: usize,
    ) -> Result<VerifiedArtifact, Error> {
        let mut headers = HeaderMap::new();
        headers.insert(ACCEPT, HeaderValue::from_static("application/octet-stream"));
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        let request = request.headers(headers);

        let deadline = tokio::time::Instant::now() + self.timeout;
        let mut request_id = id.to_owned();
        let mut remaining = self.download_max_attempts;
        let result = tokio::time::timeout_at(deadline, async {
            loop {
                if tokio::time::Instant::now() >= deadline {
                    return Err(Error::Timeout { request_id: Some(request_id.clone()) });
                }
                remaining -= 1;
                let may_retry = remaining > 0;
                let attempt_number = self.download_max_attempts - remaining;
                let attempt = request
                    .try_clone()
                    .ok_or(Error::InvalidInput("download request cannot be replayed"))?;
                let response = match attempt.send().await {
                    Ok(response) => response,
                    Err(source) if may_retry && source.is_request() && !source.is_timeout() => {
                        tokio::time::sleep(transport_backoff(attempt_number)).await;
                        continue;
                    }
                    Err(source) => return Err(Error::from_http(source, Some(request_id.clone()))),
                };
                if let Some(id) = response_request_id(&response) {
                    request_id = id.to_owned();
                }
                if may_retry && retryable(response.status()) {
                    if let Some(delay) = retry_after(&response) {
                        drop(response);
                        tokio::time::sleep(delay.min(self.timeout)).await;
                        continue;
                    }
                }
                match verify_download(response, &request_id, reference, max_bytes).await {
                    Err(Error::Transport { .. }) if may_retry => {
                        tokio::time::sleep(transport_backoff(attempt_number)).await;
                    }
                    result => return result,
                }
            }
        })
        .await;
        result.map_err(|_| Error::Timeout { request_id: Some(request_id) })?
    }

    async fn decode<T: DeserializeOwned>(
        response: Response,
        id_hint: Option<&str>,
    ) -> Result<T, Error> {
        let (response, request_id) = Self::checked_response(response, id_hint).await?;
        response.json().await.map_err(|source| Error::from_http(source, request_id))
    }

    pub(super) async fn checked_response(
        response: Response,
        id_hint: Option<&str>,
    ) -> Result<(Response, Option<String>), Error> {
        let request_id = response_request_id(&response).or(id_hint).map(str::to_owned);
        if response.status().is_success() {
            return Ok((response, request_id));
        }
        Err(Error::from_gateway(response, request_id).await)
    }
}

fn csv<T>(values: &[T], wire_value: fn(&T) -> &'static str) -> Option<String> {
    (!values.is_empty()).then(|| values.iter().map(wire_value).collect::<Vec<_>>().join(","))
}

fn check_request_id(observed: &str, expected: &str) -> Result<(), Error> {
    if observed == expected {
        return Ok(());
    }
    Err(Error::Gateway {
        status: StatusCode::OK,
        code: "invalid_response".into(),
        message: "the response did not match the requested TokenCraft ID".into(),
        request_id: Some(expected.to_owned()),
    })
}

fn check_native_receipt(receipt: &Receipt, status: StatusCode, headers: &HeaderMap) -> Result<(), Error> {
    let mut header_ids = headers.get_all("tokencraft-request-id").iter();
    let header_matches = header_ids.next().is_none_or(|id| id.as_bytes() == receipt.id.as_bytes())
        && header_ids.next().is_none();
    if !matches!(status, StatusCode::OK | StatusCode::ACCEPTED)
        || !valid_id(&receipt.id, "req_")
        || !valid_id(&receipt.project_id, "proj_")
        || receipt.status_url != format!("/v1/requests/{}", receipt.id)
        || !header_matches
    {
        return Err(Error::Gateway {
            status, code: "invalid_response".into(),
            message: "the gateway returned an inconsistent native request receipt".into(), request_id: None,
        });
    }
    Ok(())
}

pub(super) fn validate_idempotency_key(key: &str) -> Result<(), Error> {
    if !(8..=128).contains(&key.len())
        || !key.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b':' | b'-')
        })
    {
        return Err(Error::InvalidInput(
            "use 8 to 128 ASCII letters, numbers or . _ : - in Idempotency-Key",
        ));
    }
    Ok(())
}

async fn read_usage_csv(mut response: Response, request_id: Option<String>) -> Result<String, Error> {
    const MAX_BYTES: usize = 8 * 1024 * 1024;
    let status = response.status();
    if !status.is_success() {
        return Err(Error::from_gateway(response, request_id).await);
    }
    let invalid = || Error::Gateway {
        status, code: "invalid_usage_csv".into(),
        message: "the gateway returned an invalid Usage CSV file".into(), request_id: request_id.clone(),
    };
    let mime = response.headers().get(CONTENT_TYPE).and_then(|header| header.to_str().ok())
        .and_then(|value| value.split(';').next());
    if status != StatusCode::OK || !mime.is_some_and(|value| value.trim().eq_ignore_ascii_case("text/csv"))
        || response.content_length().is_some_and(|size| size > MAX_BYTES as u64)
    {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|source| Error::from_http(source, request_id.clone()))? {
        if chunk.len() > MAX_BYTES - bytes.len() {
            return Err(invalid());
        }
        bytes.extend_from_slice(&chunk);
    }
    if bytes.is_empty() {
        return Err(invalid());
    }
    String::from_utf8(bytes).map_err(|_| invalid())
}

fn response_request_id(response: &Response) -> Option<&str> {
    ["tokencraft-request-id", "x-request-id"].into_iter().find_map(|name| {
        response.headers().get(name)
            .and_then(|value| value.to_str().ok())
            .filter(|value| valid_id(value, "req_"))
    })
}

fn retryable(status: StatusCode) -> bool {
    matches!(status, StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE)
}

fn transport_backoff(attempt_number: u8) -> Duration {
    Duration::from_millis((100 << (attempt_number - 1)).min(1_000))
}

fn retry_after(response: &Response) -> Option<Duration> {
    let mut values = response.headers().get_all(RETRY_AFTER).iter();
    let value = values.next()?.to_str().ok()?.trim();
    if values.next().is_some() || value.is_empty() {
        return None;
    }
    if value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Some(Duration::from_secs(value.parse().unwrap_or(u64::MAX)));
    }
    httpdate::parse_http_date(value).ok()
        .map(|date| date.duration_since(SystemTime::now()).unwrap_or_default())
}

fn validate_duration(value: Duration) -> Result<(), Error> {
    if value.is_zero() || Instant::now().checked_add(value).is_none() {
        return Err(Error::InvalidInput(
            "supply a positive, representable timeout or polling interval",
        ));
    }
    Ok(())
}

#[derive(Serialize)]
struct QuoteBody<'a> {
    #[serde(flatten)]
    input: &'a QuoteInput,
    #[serde(flatten)]
    options: QuoteOptions<'a>,
    #[serde(skip_serializing_if = "Option::is_none")]
    operation: Option<&'a OperationInput>,
    #[serde(skip_serializing_if = "<[String]>::is_empty")]
    fallback_offer_ids: &'a [String],
    #[serde(skip_serializing_if = "Option::is_none")]
    offer_thresholds: Option<&'a OfferThresholds>,
    #[serde(flatten)]
    chat_controls: ChatQuoteControls,
}

#[derive(Default, Serialize)]
struct ChatQuoteControls {
    #[serde(skip_serializing_if = "Option::is_none")]
    service_tier: Option<ServiceTier>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_effort: Option<ReasoningEffort>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_max_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    coding_benchmark: Option<CodingBenchmarkRequirement>,
}

#[derive(Serialize)]
struct SubmitBody<'a> {
    quote_id: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pinned_offer_id: Option<&'a str>,
    input: QuoteBody<'a>,
    client_ref: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    app_ref: Option<&'a str>,
    delivery: Option<Delivery<'a>>,
    messages: Option<SubmitMessages<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image_prompt: Option<&'a str>,
    #[serde(flatten)]
    prompts: MediaPrompts<'a>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chat_options: Option<&'a ChatOptions>,
}

#[derive(Serialize)]
#[serde(untagged)]
enum SubmitMessages<'a> {
    Text(&'a [Message<'a>]),
    Parts(&'a [ChatMessage<'a>]),
}

#[derive(Default, Serialize)]
struct MediaPrompts<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    video_prompt: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    audio_prompt: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    mesh_prompt: Option<&'a str>,
}

#[derive(Serialize)]
struct Delivery<'a> {
    webhook_subscription_id: &'a str,
}
