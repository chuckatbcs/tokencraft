use axum::http::{HeaderMap, HeaderValue};
use chrono::{DateTime, Utc};
use db_queries::gateway_requests::{
    self, Admission, AdmissionKey, NewGatewayRequest, NewProviderRun, RequestCorrelation, RequestRow, RequestScope,
};
use db_queries::{gateway_routing_policies, gateway_webhooks};
pub(super) use db_queries::gateway_requests::{CostState, RequestStatus};
use ids::{GatewayProjectId, GatewayRequestId, GatewayWebhookSubscriptionId};
use serde::{de::DeserializeOwned, Deserialize, Serialize};

use super::access::{parse_id, Access};
use super::artifacts::MediaResult;
use super::availability::{AvailabilityInput, RouteAvailability};
use super::catalog::{digest, valid_identifier, Adapter, Catalog};
use super::catalog_refresh::CatalogStore;
use super::chat::{compression::{self, AppliedCompression}, model_routing, presets::PresetReference, provider_routing::{self, ProviderRouting}};
use super::chat::tool_result_limit;
use super::chat_input::{self, validate_messages, ChatInput, ChatOptions, ChatParameters, ChatResult, Message};
use super::plugin_inference::{AdmissionInference, PluginInput};
use super::providers::{
    connector::{MediaInput as ConnectorInput, StoredInput, WorkflowFrame},
    video,
    DispatchInputKind, ProviderRuntime,
};
use super::quote::{Quote, QuoteInput, QuoteProfile, QuoteTarget, Reason, Workload};
use super::chat::responses::context as response_context;
use super::routing_policy::Policies;
use super::upstream_labels::provider_label;
use super::webhooks::WebhookConfig;
use crate::error::{AdmissionRejection as Reject, ApiError, ApiResult};
use crate::middleware::trace_context::{TraceContext, TRACE_ID_HEADER};

pub(crate) const APP_REF: &str = "x-tokencraft-app-ref";
// The 6,000-byte chat input budget can expand sixfold in JSON. Leave room for
// the message envelopes, routing fields, and generation settings.
pub(super) const INLINE_JSON_BYTES: usize = 48 * 1024;

pub(super) fn request_status_schema() -> utoipa::openapi::Object {
    use RequestStatus::*;
    enum_schema([Queued, Running, Succeeded, Canceled, Failed, AwaitingReconciliation])
}

pub(super) fn request_cost_state_schema() -> utoipa::openapi::Object {
    use CostState::*;
    enum_schema([Estimated, MockReported, ProviderReported, SupplierSettled])
}

pub(super) fn enum_schema<T: Serialize, const N: usize>(values: [T; N]) -> utoipa::openapi::Object {
    use utoipa::openapi::schema::{ObjectBuilder, Type};
    let values = values.map(|value| serde_json::to_value(value).expect("request enum serializes"));
    ObjectBuilder::new()
        .schema_type(Type::String)
        .enum_values(Some(values))
        .build()
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = QuotedSubmission)]
pub struct Submission {
    pub account_id: Option<String>,
    pub project_id: Option<String>,
    #[schema(value_type = String, required = true)]
    pub quote_id: Option<String>,
    /// Exact offer pin returned by the scoped quote.
    pub pinned_offer_id: Option<String>,
    pub input: QuoteInput,
    pub client_ref: Option<String>,
    /// Opaque application reference, retained in history and usage.
    pub app_ref: Option<String>,
    pub delivery: Option<DeliveryInput>,
    pub messages: Option<Vec<Message>>,
    pub image_prompt: Option<String>,
    pub video_prompt: Option<String>,
    pub audio_prompt: Option<String>,
    pub mesh_prompt: Option<String>,
    #[serde(default)]
    pub chat_options: ChatOptions,
    #[serde(default)]
    pub chat_parameters: ChatParameters,
    pub inference: Option<PluginInput>,
}

#[derive(Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct DeliveryInput {
    webhook_subscription_id: String,
}

pub(super) enum QuoteSelection {
    Declared(String),
    Consumer { quote_id: String, funding: super::consumer_funding::Selection },
    DeclaredMedia(String),
    ImageEdit { quote_id: Option<String>, source: super::image_edits::Source },
    Automatic,
    Advised(super::adaptive::AdvisorSelection),
    WorkflowPinned,
    WorkflowFrame,
    Chat,
    Decision(super::decisions::AnswerSpec),
    Extraction(super::extractions::Selection),
    Classification(super::classifiers::Selection),
    Synthesis(super::chat_synthesis::Selection),
    ConfiguredChat {
        provider: Option<ProviderRouting>,
        preset: Option<PresetReference>,
        model_fallbacks: Vec<String>,
        session_id: Option<String>,
        response_healing: bool,
        context_compression: bool,
        prompt_cache_key: Option<String>,
        tool_result_max_bytes: Option<u16>,
    },
}

impl QuoteSelection {
    fn declared_quote(&self) -> Option<&String> {
        match self {
            Self::Declared(id) | Self::DeclaredMedia(id) | Self::Consumer { quote_id: id, .. } => Some(id),
            Self::ImageEdit { quote_id, .. } => quote_id.as_ref(),
            Self::Synthesis(selection) => Some(&selection.quote_id),
            _ => None,
        }
    }
}

pub(super) struct AdmissionInput {
    pub selection: QuoteSelection,
    pub pinned_offer_id: Option<String>,
    pub input: QuoteInput,
    pub client_ref: Option<String>,
    pub app_ref: Option<String>,
    pub webhook_subscription_id: Option<String>,
    pub messages: Option<Vec<Message>>,
    pub image_prompt: Option<String>,
    pub video_prompt: Option<String>,
    pub audio_prompt: Option<String>,
    pub mesh_prompt: Option<String>,
    pub chat_options: ChatOptions,
    pub chat_parameters: ChatParameters,
    pub inference: Option<AdmissionInference>,
    pub stream: bool,
}

impl AdmissionInput {
    pub(super) fn validate_prompts(&self) -> ApiResult<()> {
        if let Some(parameter) = self.chat_options.invalid_parameter() {
            return Err(ApiError::BadRequest(format!("invalid {parameter}")));
        }
        if !self.chat_options.is_empty() && self.messages.is_none() {
            return Err(ApiError::BadRequest("chat options require messages".into()));
        }
        if !self.chat_parameters.is_empty() && self.messages.is_none() {
            return Err(ApiError::BadRequest("chat parameters require messages".into()));
        }
        if let Some(parameter) = self.chat_parameters.invalid_parameter() {
            return Err(ApiError::BadRequest(format!("invalid {parameter}")));
        }
        if let Some(inference) = &self.inference {
            let terms = inference.terms()?;
            if self.input.workload != terms.workload
                || self.input.operation.as_ref().is_none_or(|operation| {
                    operation.kind != terms.operation.kind || operation.assets != terms.operation.assets
                })
                || self.messages.is_some() || self.image_prompt.is_some() || self.video_prompt.is_some()
                || self.audio_prompt.is_some() || self.mesh_prompt.is_some()
            {
                return Err(ApiError::BadRequest("inference input does not match the quoted operation".into()));
            }
        } else if matches!(self.input.workload, Workload::Inference { .. }) {
            return Err(ApiError::BadRequest("inference workload requires operation input".into()));
        }
        if self.image_prompt.as_ref().is_some_and(|prompt| {
            self.messages.is_some() || prompt.trim().is_empty() || prompt.len() > 4000
        }) {
            return Err(ApiError::BadRequest(
                "supply one non-empty image prompt of up to 4000 bytes, without chat messages"
                    .into(),
            ));
        }
        if self.video_prompt.as_ref().is_some_and(|prompt| {
            self.messages.is_some()
                || self.image_prompt.is_some()
                || prompt.trim().is_empty()
                || prompt.len() > video::MAX_PROMPT_BYTES
                || !matches!(&self.input.workload, Workload::Video { .. })
        }) {
            return Err(ApiError::BadRequest(
                "supply one non-empty video prompt of up to 2048 bytes for a video workload".into(),
            ));
        }
        if self.audio_prompt.as_ref().is_some_and(|prompt| {
            self.messages.is_some()
                || self.image_prompt.is_some()
                || self.video_prompt.is_some()
                || prompt.trim().is_empty()
                || prompt.len() > 2048
                || !matches!(&self.input.workload, Workload::Audio { .. })
        }) {
            return Err(ApiError::BadRequest(
                "supply one non-empty audio prompt of up to 2048 bytes for an audio workload"
                    .into(),
            ));
        }
        if self.mesh_prompt.as_ref().is_some_and(|prompt| {
            self.messages.is_some()
                || self.image_prompt.is_some()
                || self.video_prompt.is_some()
                || self.audio_prompt.is_some()
                || prompt.trim().is_empty()
                || prompt.chars().count() > 600
                || !matches!(&self.input.workload, Workload::Mesh { .. })
        }) {
            return Err(ApiError::BadRequest(
                "supply one non-empty mesh prompt of up to 600 characters for a mesh workload"
                    .into(),
            ));
        }
        Ok(())
    }
}

impl From<Submission> for AdmissionInput {
    fn from(value: Submission) -> Self {
        Self {
            selection: value
                .quote_id
                .map_or(QuoteSelection::Automatic, QuoteSelection::Declared),
            input: value.input,
            pinned_offer_id: value.pinned_offer_id,
            client_ref: value.client_ref,
            app_ref: value.app_ref,
            webhook_subscription_id: value
                .delivery
                .map(|delivery| delivery.webhook_subscription_id),
            messages: value.messages,
            image_prompt: value.image_prompt,
            video_prompt: value.video_prompt,
            audio_prompt: value.audio_prompt,
            mesh_prompt: value.mesh_prompt,
            chat_options: value.chat_options,
            chat_parameters: value.chat_parameters,
            inference: value.inference.map(Into::into),
            stream: false,
        }
    }
}

#[derive(Serialize, utoipa::ToSchema)]
pub struct AcceptedRequest {
    #[schema(value_type = String)]
    pub id: GatewayRequestId,
    #[schema(value_type = String)]
    pub project_id: GatewayProjectId,
    pub status_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) context_compression: Option<AppliedCompression>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) tool_result_clipping: Option<tool_result_limit::Applied>,
    #[serde(skip)]
    pub(super) resolved_model: Option<String>,
    #[serde(skip)]
    trace_id: Option<String>,
}

impl AcceptedRequest {
    pub(super) fn append_trace_header(&self, headers: &mut HeaderMap) {
        if let Some(value) = self.trace_id.as_deref().and_then(|id| HeaderValue::from_str(id).ok()) {
            headers.insert(TRACE_ID_HEADER, value);
        }
    }
}

pub(super) fn media_quote(
    catalog: &Catalog,
    input: QuoteInput,
    scope: RequestScope<'_>,
    policies: &Policies,
    providers: Option<&ProviderRuntime>,
    availability: &RouteAvailability,
    editing: bool,
) -> ApiResult<Quote> {
    let needs_frame = input.operation.as_ref().is_some_and(|operation| {
        operation.kind == super::capabilities::OperationKind::ImageToVideo
    });
    let editing = editing || input.operation.as_ref().is_some_and(|operation| {
        operation.kind == super::capabilities::OperationKind::ImageEdit
    });
    catalog.scoped_media_quote(input, scope, policies, availability, |offer| {
        providers.is_some_and(|runtime| {
            if editing {
                runtime.accepts_image_edit(offer)
            } else {
                !offer.image_edit && runtime.queue_offer_binding(offer).is_some()
                    && (!needs_frame || runtime.accepts_workflow_frame(offer))
            }
        })
    })
}

pub(super) async fn submit(
    pool: &db::PgPool,
    catalog: &CatalogStore,
    webhooks: Option<&WebhookConfig>,
    providers: Option<&ProviderRuntime>,
    seals: Option<&super::quote_seals::QuoteSeals>,
    access: &Access,
    idempotency_key: &str,
    request: AdmissionInput,
) -> ApiResult<(AcceptedRequest, bool)> {
    // Keep the common admission state out of outer route futures, including MCP.
    Box::pin(submit_inner(pool, catalog, webhooks, providers, seals, access, idempotency_key, request,
        CompatibleAdmission::default(), None, Vec::new()))
        .await.map_err(|error| super::write_capacity::WriteKind::Admission.backpressure(error))
}

#[derive(Default)]
pub(super) struct CompatibleAdmission {
    pub responses_background: bool,
    pub metadata: super::request_metadata::RequestMetadata,
    pub response_context: response_context::Context,
}

pub(super) async fn submit_compatible_chat(
    pool: &db::PgPool,
    catalog: &CatalogStore,
    webhooks: Option<&WebhookConfig>,
    providers: &ProviderRuntime,
    access: &Access,
    idempotency_key: &str,
    request: AdmissionInput,
    options: CompatibleAdmission,
) -> ApiResult<(AcceptedRequest, bool)> {
    Box::pin(submit_inner(pool, catalog, webhooks, Some(providers), None, access, idempotency_key, request,
        options, None, Vec::new()))
        .await.map_err(|error| super::write_capacity::WriteKind::Admission.backpressure(error))
}

pub(super) struct WorkflowAdmission<'a> {
    pub pool: &'a db::PgPool,
    pub catalog: &'a CatalogStore,
    pub providers: Option<&'a ProviderRuntime>,
    pub access: &'a Access,
    pub idempotency_key: &'a str,
    pub run: &'a ids::WorkflowRunId,
    pub lease: i64,
    pub first_frame: Option<Vec<u8>>,
    pub assets: Vec<super::operation_assets::WorkflowAsset>,
}

pub(super) async fn submit_workflow(
    context: WorkflowAdmission<'_>,
    request: AdmissionInput,
) -> ApiResult<(AcceptedRequest, bool)> {
    let WorkflowAdmission { pool, catalog, providers, access, idempotency_key, run, lease, first_frame, assets } = context;
    submit_inner(pool, catalog, None, providers, None, access, idempotency_key, request, CompatibleAdmission::default(),
        Some((run, lease, first_frame)), assets).await
        .map_err(|error| super::write_capacity::WriteKind::Admission.backpressure(error))
}

async fn submit_inner(
    pool: &db::PgPool,
    catalog_store: &CatalogStore,
    webhooks: Option<&WebhookConfig>,
    providers: Option<&ProviderRuntime>,
    seals: Option<&super::quote_seals::QuoteSeals>,
    access: &Access,
    idempotency_key: &str,
    mut request: AdmissionInput,
    compatible: CompatibleAdmission,
    workflow: Option<(&ids::WorkflowRunId, i64, Option<Vec<u8>>)>,
    workflow_assets: Vec<super::operation_assets::WorkflowAsset>,
) -> ApiResult<(AcceptedRequest, bool)> {
    if !valid_idempotency_key(idempotency_key) {
        return Err(ApiError::BadRequest(
            "use 8 to 128 ASCII letters, numbers or . _ : - in Idempotency-Key".into(),
        ));
    }
    let client = access.for_client(request.client_ref.as_deref())?.client_ref;
    let app = request.app_ref.as_deref();
    validate_app_ref(app)?;
    if let Some(quote_id) = request.selection.declared_quote() {
        if !super::quote_seals::valid_id(quote_id) {
            return Err(ApiError::BadRequest("invalid quote_id".into()));
        }
    }
    let pinned_offer = request.pinned_offer_id.as_deref();
    let search = matches!(request.input.workload, Workload::Inference { operation: super::capabilities::OperationKind::WebSearch, .. });
    let fetch = matches!(request.input.workload, Workload::Inference { operation: super::capabilities::OperationKind::WebFetch, .. });
    let exact_web = search || fetch;
    if exact_web && (pinned_offer.is_none() || !request.input.fallback_offer_ids.is_empty() || request.inference.is_none()) {
        let operation = if fetch { "web fetch" } else { "web search" };
        return Err(ApiError::BadRequest(format!("{operation} requires typed input and one exact reviewed offer")));
    }
    if !request.input.fallback_offer_ids.is_empty()
        && !matches!(&request.selection, QuoteSelection::Declared(id) if super::quote_seals::is_sealed(id))
    {
        return Err(ApiError::BadRequest("fallback offers require a signed native quote".into()));
    }
    if request.input.offer_thresholds.is_some() {
        super::route_performance::require_evidence_access(access.can_read_requests)?;
        if !matches!(&request.selection, QuoteSelection::Declared(id) if super::quote_seals::is_sealed(id)) {
            return Err(ApiError::BadRequest("offer thresholds require a signed native quote".into()));
        }
    }
    let workflow_pinned = matches!(request.selection, QuoteSelection::WorkflowPinned);
    let workflow_decision = workflow.is_some() && matches!(request.selection, QuoteSelection::Decision(_));
    let editing = matches!(request.selection, QuoteSelection::ImageEdit { .. })
        || request.input.operation.as_ref().is_some_and(|operation| {
            operation.kind == super::capabilities::OperationKind::ImageEdit
        });
    let first_frame = workflow.as_ref().and_then(|(_, _, frame)| frame.as_ref());
    if (workflow_pinned || workflow_decision) && (workflow.is_none() || pinned_offer.is_none()) {
        return Err(ApiError::BadRequest("workflow execution requires a selected offer".into()));
    }
    if matches!(request.selection, QuoteSelection::WorkflowFrame) && first_frame.is_none() {
        return Err(ApiError::BadRequest("workflow frame routing requires a private first frame".into()));
    }
    if pinned_offer.is_some_and(|id| !super::catalog::valid_identifier(id))
        || (pinned_offer.is_some() && !exact_web && !workflow_pinned && !workflow_decision
            && !matches!(request.selection, QuoteSelection::Declared(_)))
    {
        return Err(ApiError::BadRequest("supply a valid pinned_offer_id with a native quote".into()));
    }
    request.validate_prompts()?;
    if let Some(messages) = &request.messages {
        chat_input::bind_operation(&mut request.input.operation, messages, &request.chat_parameters, request.chat_options)?;
    }
    let prompt_cache = match &mut request.selection {
        QuoteSelection::ConfiguredChat { prompt_cache_key, .. } => prompt_cache_key.take(),
        _ => None,
    }.map(|group| {
        let runtime = providers.ok_or_else(|| ApiError::BadRequest("chat execution is not enabled".into()))?;
        let credential = access.admitting_key_id.as_deref()
            .ok_or_else(|| ApiError::Forbidden("prompt_cache_key requires an API credential".into()))?;
        super::chat::prompt_cache_key::Group::new(
            runtime, RequestScope { client_ref: client, ..access.scope() }, app, credential, &group,
        )
    }).transpose()?;
    if prompt_cache.is_some() {
        use super::capabilities::{Feature, OperationInput, OperationKind};
        let operation = request.input.operation.get_or_insert_with(|| {
            let mut operation = OperationInput::new(OperationKind::Chat);
            operation.features.insert(Feature::TextOutput);
            operation
        });
        operation.features.insert(Feature::PromptCacheKey);
    }
    super::chat::shortcuts::normalize_intent(&mut request.input, &request.selection)?;
    let response_healing = matches!(request.selection, QuoteSelection::ConfiguredChat { response_healing: true, .. });
    let context_compression = matches!(request.selection, QuoteSelection::ConfiguredChat { context_compression: true, .. });
    let tool_result_max_bytes = match &request.selection {
        QuoteSelection::ConfiguredChat { tool_result_max_bytes, .. } => *tool_result_max_bytes,
        _ => None,
    };
    let mut affinity = match &mut request.selection {
        QuoteSelection::ConfiguredChat { session_id, .. } => session_id.take(),
        _ => None,
    }.map(|session| {
        let runtime = providers.ok_or_else(|| ApiError::BadRequest("chat execution is not enabled".into()))?;
        let credential = access.admitting_key_id.as_deref()
            .ok_or_else(|| ApiError::Forbidden("session_id requires an API credential".into()))?;
        let identity = super::chat::session_affinity::Identity::new(
            runtime,
            RequestScope { client_ref: client, ..access.scope() },
            &access.actor_id,
            credential,
            &request.input.model,
            &session,
            request.input.service_tier,
        )?;
        Ok::<_, ApiError>((identity, runtime, credential))
    }).transpose()?;
    let subscription: Option<GatewayWebhookSubscriptionId> = request
        .webhook_subscription_id
        .as_deref()
        .map(|id| parse_id(id, "webhook_subscription_id"))
        .transpose()?;
    let mut fingerprint = request
        .messages
        .as_ref()
        .map(|messages| {
            let runtime = providers
                .ok_or_else(|| ApiError::BadRequest("chat execution is not enabled".into()))?;
            let bytes = if !request.chat_parameters.is_empty() {
                serde_json::to_vec(&(
                    "chat_parameters_v1",
                    request.stream,
                    messages,
                    request.chat_options,
                    &request.chat_parameters,
                ))
            } else if request.stream {
                serde_json::to_vec(&("openrouter_stream_v1", messages, request.chat_options))
            } else if request.chat_options.is_empty() {
                serde_json::to_vec(messages)
            } else {
                serde_json::to_vec(&(messages, request.chat_options))
            }
            .map_err(|_| ApiError::Internal("could not encode chat intent".into()))?;
            Ok::<_, ApiError>(runtime.payloads.fingerprint(&bytes))
        })
        .transpose()?;
    for (kind, domain, prompt) in [
        ("image", "fal_image_v1", &request.image_prompt),
        ("video", "fal_video_v1", &request.video_prompt),
        ("audio", "fal_audio_v1", &request.audio_prompt),
        ("mesh", "fal_mesh_v1", &request.mesh_prompt),
    ] {
        if let Some(prompt) = prompt {
            let runtime = providers
                .ok_or_else(|| ApiError::BadRequest(format!("{kind} execution is not enabled")))?;
            let encoded = serde_json::to_vec(&(domain, prompt))
                .map_err(|_| ApiError::Internal(format!("could not encode {kind} intent")))?;
            fingerprint = Some(runtime.payloads.fingerprint(&encoded));
        }
    }
    if let Some(inference) = &request.inference {
        let runtime = providers
            .ok_or_else(|| ApiError::BadRequest("connector inference is not enabled".into()))?;
        let bytes = inference.intent()
            .map_err(|_| ApiError::Internal("could not encode inference intent".into()))?;
        fingerprint = Some(runtime.payloads.fingerprint(&bytes));
    }
    if let Some(frame) = first_frame {
        let runtime = providers.ok_or_else(|| ApiError::BadRequest("workflow frames require a connector".into()))?;
        let identity = serde_json::to_vec(&(fingerprint.as_deref(), WorkflowFrame::png(frame)))
            .map_err(|_| ApiError::Internal("could not encode workflow frame intent".into()))?;
        fingerprint = Some(runtime.payloads.fingerprint(&identity));
    }
    if !workflow_assets.is_empty() {
        let runtime = providers.ok_or_else(|| ApiError::BadRequest("workflow inputs require a connector".into()))?;
        let asset_identities: Vec<_> = workflow_assets.iter().map(|asset| (asset.role, &asset.sha256)).collect();
        let encoded = serde_json::to_vec(&("workflow-media-v1", &fingerprint, asset_identities))
            .map_err(|_| ApiError::Internal("could not encode workflow media intent".into()))?;
        fingerprint = Some(runtime.payloads.fingerprint(&encoded));
    }
    if let QuoteSelection::ImageEdit { source, .. } = &request.selection {
        if source.png.is_none() || request.image_prompt.is_none() {
            return Err(ApiError::BadRequest("image edit admission requires a prompt and source PNG".into()));
        }
        fingerprint = Some(digest(format!("image-edit-v1/{}/{}", fingerprint.as_deref().unwrap_or_default(), source.sha256)));
    }
    let intent = digest(
        match &request.selection {
            QuoteSelection::WorkflowPinned | QuoteSelection::WorkflowFrame => {
                // First-frame admissions used the pinned marker before selecting eligible routes at admission.
                serde_json::to_vec(&("workflow_pinned", &request.input, &fingerprint))
            }
            QuoteSelection::Declared(quote_id) | QuoteSelection::DeclaredMedia(quote_id)
            | QuoteSelection::ImageEdit { quote_id: Some(quote_id), .. } => {
                match (&subscription, &fingerprint) {
                    (_, Some(fingerprint)) => serde_json::to_vec(&(
                        quote_id,
                        &request.input,
                        &client,
                        &subscription,
                        fingerprint,
                    )),
                    (Some(id), None) => {
                        serde_json::to_vec(&(quote_id, &request.input, &client, id))
                    }
                    (None, None) => serde_json::to_vec(&(quote_id, &request.input, &client)),
                }
            }
            QuoteSelection::Consumer { quote_id, funding } => serde_json::to_vec(&(
                "consumer_funding_v1", quote_id, funding, &request.input, &client, &fingerprint,
            )),
            QuoteSelection::ImageEdit { quote_id: None, .. } => {
                return Err(ApiError::BadRequest("image edit admission requires a quote".into()));
            }
            QuoteSelection::Chat => serde_json::to_vec(&(
                "chat_completions_v1",
                &request.input,
                &client,
                &subscription,
                &fingerprint,
            )),
            QuoteSelection::Decision(spec) if workflow_decision => serde_json::to_vec(&(
                "workflow_decision_v1", &request.input, &client, pinned_offer, spec, &fingerprint,
            )),
            QuoteSelection::Decision(spec) => serde_json::to_vec(&(
                "decision_v1", &request.input, &client, spec, &fingerprint,
            )),
            QuoteSelection::Extraction(extraction) => serde_json::to_vec(&(
                if extraction.source_evidence { "extraction_evidence_v1" } else { "extraction_v1" },
                &request.input, &client, &extraction.fields, &fingerprint,
            )),
            QuoteSelection::Classification(classifier) => serde_json::to_vec(&(
                "classification_v1", classifier.provenance(), &request.input, &client, &fingerprint,
            )),
            QuoteSelection::Synthesis(synthesis) => {
                let runtime = providers.ok_or_else(|| ApiError::ServiceUnavailable("chat execution is unavailable".into()))?;
                serde_json::to_vec(&("chat-synthesis-v1", synthesis.intent(runtime)?, &client))
            }
            QuoteSelection::ConfiguredChat { provider, preset, model_fallbacks, .. } if model_fallbacks.is_empty() => serde_json::to_vec(&(
                "configured_chat_v1",
                &request.input,
                provider,
                preset,
                &client,
                &subscription,
                &fingerprint,
            )),
            QuoteSelection::ConfiguredChat { provider, preset, model_fallbacks, .. } => serde_json::to_vec(&(
                "chat_model_fallback_v1",
                &request.input,
                model_fallbacks,
                provider,
                preset,
                &client,
                &subscription,
                &fingerprint,
            )),
            QuoteSelection::Advised(selection) => serde_json::to_vec(&(
                "advisor_media_v1",
                selection.source,
                &request.input,
                &client,
                &subscription,
                &fingerprint,
            )),
            QuoteSelection::Automatic => serde_json::to_vec(&(
                "automatic_media_v1",
                &request.input,
                &client,
                &subscription,
                &fingerprint,
            )),
        }
        .map_err(|_| ApiError::Internal("could not encode request intent".into()))?,
    );
    // Requests submitted before app attribution keep their original intent digest.
    let intent = match app {
        Some(reference) => digest(format!("{intent}:{reference}")),
        None => intent,
    };
    let intent = match pinned_offer {
        Some(offer) => digest(format!("{intent}:offer:{offer}")),
        None => intent,
    };
    let intent = match &affinity {
        Some((session, ..)) => digest(format!("{intent}:session:{}", session.intent)),
        None => intent,
    };
    let intent = if response_healing { digest(format!("{intent}:response-healing-v1")) } else { intent };
    let intent = if context_compression { digest(format!("{intent}:context-compression-v1")) } else { intent };
    let intent = match tool_result_max_bytes {
        Some(limit) => digest(format!("{intent}:tool-result-limit-v1:{limit}")),
        None => intent,
    };
    let intent = match &prompt_cache {
        Some(group) => digest(format!("{intent}:prompt-cache-key-v1:{}", group.intent)),
        None => intent,
    };
    let intent = if compatible.responses_background { digest(format!("{intent}:responses-background-v1")) } else { intent };
    let request_labels = (!compatible.metadata.is_empty()).then(|| compatible.metadata.encode()).transpose()?;
    let intent = if let Some(labels) = request_labels.as_deref() {
        let runtime = providers.ok_or_else(|| ApiError::BadRequest("chat execution is not enabled".into()))?;
        let fingerprint = runtime.payloads.fingerprint(labels);
        digest(format!("{intent}:request-metadata-v1:{fingerprint}"))
    } else {
        intent
    };
    let intent = compatible.response_context.bind_intent(intent, access.admitting_key_id.as_deref());
    let idempotency_digest = digest(idempotency_key);
    let key = AdmissionKey {
        scope: access.scope(),
        actor_id: &access.actor_id,
        idempotency_digest: &idempotency_digest,
    };
    // The fingerprint above covers the original messages. Only dispatch and
    // retained prompt history use the projected, bounded representation.
    let tool_result_clipping = tool_result_max_bytes.zip(request.messages.as_deref_mut())
        .map(|(limit, messages)| tool_result_limit::apply(messages, limit));
    if let QuoteSelection::ImageEdit { source, .. } = &request.selection {
        // An exact replay matches the validated source digest in the committed intent.
        // Decode a new source outside the transaction so admission locks stay short.
        if let Some(accepted) = replay_before_asset_resolution(pool, access, key, &intent).await? {
            return Ok((accepted, true));
        }
        source.validate_png().await?;
    }
    let mut attachments = Ok(super::operation_assets::Attachments::default());
    let mut chat_asset_archive = Ok(None);
    let mut inferred_payload = Ok(None);
    if !workflow_assets.is_empty() && request.messages.is_some() {
        if let Some(accepted) = replay_before_asset_resolution(pool, access, key, &intent).await? {
            return Ok((accepted, true));
        }
        chat_asset_archive = async {
            let (Some(messages), Workload::Text { max_input_tokens, max_output_tokens }) =
                (&mut request.messages, &mut request.input.workload)
            else {
                return Err(ApiError::Internal("workflow chat requires a text workload".into()));
            };
            let archived = if providers.is_some_and(|runtime| runtime.content_archive.is_some()) {
                let references: Vec<_> = workflow_assets.iter().map(|asset| {
                    serde_json::json!({ "kind": asset.role, "source": asset.origin })
                }).collect();
                Some(serde_json::to_vec(&serde_json::json!({
                    "messages": &messages,
                    "max_tokens": max_output_tokens,
                    "options": request.chat_options,
                    "parameters": &request.chat_parameters,
                    "stream": request.stream,
                    "workflow_assets": references,
                })).map_err(|_| ApiError::Internal("could not record workflow chat references".into()))?)
            } else {
                None
            };
            let operation = chat_input::attach_workflow_assets(messages, workflow_assets).await?;
            *max_input_tokens = chat_input::message_input_bound(messages)
                .ok_or_else(|| ApiError::BadRequest("workflow chat assets exceed the input limit".into()))?;
            request.input.operation = Some(operation);
            Ok(archived)
        }.await;
    } else if !matches!(request.selection, QuoteSelection::WorkflowFrame)
        && request.input.operation.as_ref().is_some_and(|operation| {
            matches!(operation.kind, super::capabilities::OperationKind::ImageToVideo | super::capabilities::OperationKind::ImageEdit)
                || !operation.assets.is_empty()
        })
    {
        // An accepted replay does not depend on an input that may now be expired.
        if let Some(accepted) = replay_before_asset_resolution(pool, access, key, &intent).await? {
            return Ok((accepted, true));
        }
        let scope = RequestScope { client_ref: client, ..key.scope };
        if !workflow_assets.is_empty() {
            attachments = async {
                let operation = request.input.operation.as_mut().ok_or_else(|| {
                    ApiError::Internal("missing workflow operation".into())
                })?;
                super::operation_assets::workflow_attachments(operation, workflow_assets).await
            }.await;
        } else if let Some(messages) = &mut request.messages {
            chat_asset_archive = async {
                super::operation_assets::verify(pool, scope, access, request.input.operation.as_mut()).await?;
                let Workload::Text { max_input_tokens, max_output_tokens } = &mut request.input.workload else {
                    return Err(ApiError::BadRequest("chat assets require a chat workload".into()));
                };
                let archived = if providers.is_some_and(|runtime| runtime.content_archive.is_some()) {
                    // Preserve scoped references in content history rather than extending asset retention.
                    Some(serde_json::to_vec(&serde_json::json!({
                        "messages": &messages,
                        "max_tokens": max_output_tokens,
                        "options": request.chat_options,
                        "parameters": &request.chat_parameters,
                        "stream": request.stream,
                    })).map_err(|_| ApiError::Internal("could not record chat asset references".into()))?)
                } else {
                    None
                };
                chat_input::materialize_assets(
                    pool, scope, access, providers, request.input.operation.as_ref(), messages,
                ).await?;
                if matches!(request.selection, QuoteSelection::Chat | QuoteSelection::ConfiguredChat { .. } | QuoteSelection::Extraction(_)) {
                    let bound = chat_input::message_input_bound(messages)
                        .ok_or_else(|| ApiError::BadRequest("chat assets exceed the input limit".into()))?;
                    *max_input_tokens = bound + request.chat_parameters.input_bound().unwrap_or(0);
                }
                Ok(archived)
            }.await;
        } else if let Some(inference) = &request.inference {
            inferred_payload = async {
                super::operation_assets::verify(pool, scope, access, request.input.operation.as_mut()).await?;
                inference.materialize(pool, scope, access, providers).await.map(Some)
            }.await;
        } else {
            attachments = async {
                super::operation_assets::verify(pool, scope, access, request.input.operation.as_mut()).await?;
                super::operation_assets::load_attachments(pool, scope, access, providers, request.input.operation.as_ref()).await
            }.await;
        }
    }
    if inferred_payload.as_ref().is_ok_and(Option::is_none) {
        if let Some(inference) = &request.inference {
            let scope = RequestScope { client_ref: client, ..key.scope };
            inferred_payload = inference.materialize(pool, scope, access, providers).await.map(Some);
        }
    }
    // Explicit workflow overrides need the same verified geometry as other typed frame inputs.
    let frame_dimensions = match first_frame.filter(|_| {
        matches!(request.selection, QuoteSelection::WorkflowFrame) && request.input.operation.is_some()
    }) {
        Some(frame) => crate::image_input::process(
            axum::body::Bytes::copy_from_slice(frame),
            Some(super::artifacts::PNG.into()),
            |_, image| Ok(super::capabilities::Dimensions { width: image.width(), height: image.height() }),
        ).await.map(Some),
        None => Ok(None),
    };
    // Admission limits use fresh reads after acquiring their locks.
    let mut admission = super::write_capacity::WriteKind::Admission.begin(pool, key.scope.account).await?;
    let tx = admission.transaction();
    // Resolve concurrent retries before checking mutable quotes and routing state.
    // Workflow children already serialize on their parent run's lease below.
    if workflow.is_none() {
        gateway_requests::lock_admission_key(tx, key).await?;
        access.lock_mutation_subject(tx).await?;
        if compatible.response_context.active() || matches!(request.selection, QuoteSelection::Synthesis(_)) {
            access.lock_request_read_authority(tx).await?;
        }
    } else {
        // The parent's accepted run and current worker lease authorize its children.
        gateway_routing_policies::lock_for_admission(&mut **tx, key.scope.account).await?;
    }
    let workflow_lease = workflow.as_ref().map(|(run, lease, _)| (*run, *lease));
    let lease_ended = || ApiError::Conflict("workflow execution is no longer active".into());
    let (workflow_budget, workflow_app) = if let Some((run, lease)) = workflow_lease {
        let locked = db_queries::workflows::lock_active_run(&mut **tx, run, lease).await?
            .ok_or_else(lease_ended)?;
        (locked.budget_month_start.map(|month| (run, month)), locked.application_id)
    } else {
        (None, None)
    };
    if let Some(accepted) = replay(tx, access, key, &intent).await? {
        return Ok((accepted, true));
    }
    let attachments = attachments?;
    let frame_dimensions = frame_dimensions?;
    let chat_asset_archive = chat_asset_archive?;
    let mut infer_with_scope = inferred_payload?;
    if workflow.is_none() && db::admission_control::lock_and_read_pause(tx).await? {
        // The pause can wait behind an earlier admission of this same intent.
        return replay(tx, access, key, &intent).await?
            .map(|accepted| (accepted, true))
            .ok_or(ApiError::AdmissionsPaused);
    }

    let upload_ids = super::operation_assets::upload_ids(request.input.operation.as_ref());
    let routing_started = std::time::Instant::now();
    let snapshot = catalog_store.current();
    let catalog = snapshot.as_ref();
    // The encrypted inference intent already binds this value. Add it after the
    // original digest so accepted speech requests replay across catalog changes.
    let mut legacy_speech_quote = None;
    if let Some(voice) = request.inference.as_ref().and_then(AdmissionInference::speech_voice) {
        if request.selection.declared_quote().is_some() {
            legacy_speech_quote = Some(request.input.clone());
        }
        if let Some(operation) = &mut request.input.operation {
            operation.speech_voice = Some(voice.to_owned());
        }
    }
    let mut policies = Policies::load_for(&mut **tx, key.scope, access).await?;
    let evidence_scope = RequestScope { client_ref: client, ..key.scope };
    let mut synthesis_panel = if let QuoteSelection::Synthesis(selection) = &request.selection {
        access.lock_submission_authority(tx).await?;
        let _permit = super::read_capacity::reserve_result_buffer()?;
        let runtime = providers.ok_or_else(|| ApiError::ServiceUnavailable("chat execution is unavailable".into()))?;
        let mut panel = selection.prepare(tx, runtime, evidence_scope, catalog).await?;
        panel.route_input(&mut request.input, &policies)?;
        request.messages = Some(panel.take_messages());
        Some(panel)
    } else {
        None
    };
    let shortcut = super::chat::shortcuts::apply(&mut request.input, &mut request.selection, catalog, evidence_scope, &policies)?;
    let response_turn = if compatible.response_context.store {
        Some(request.messages.as_deref().and_then(chat_input::Message::final_user_text)
            .ok_or_else(|| ApiError::BadRequest("stored responses require one user text turn".into()))?)
    } else {
        None
    };
    if let Some(parent) = compatible.response_context.parent.as_ref() {
        let runtime = providers.ok_or_else(|| ApiError::BadRequest("chat execution is not enabled".into()))?;
        let history = response_context::for_admission(tx, runtime, evidence_scope, access, parent).await?;
        let assembled = request.messages.as_mut().ok_or_else(|| ApiError::Internal("response input is unavailable".into()))?;
        let first_inherited = assembled.len().saturating_sub(1);
        let inherited = first_inherited..first_inherited + history.len();
        response_context::prepend_history(assembled, history);
        let oversized = || ApiError::BadRequest("response context exceeds the supported text input limit".into());
        let original = chat_input::message_input_bound(assembled).ok_or_else(oversized)?;
        if let Some(rules) = policies.outbound_chat_rules()? {
            rules.enforce(assembled).map_err(|id| {
                ApiError::OutboundChatTextBlocked(format!("Project chat content rule '{id}' blocked user text."))
            })?;
        }
        let routed = chat_input::message_input_bound(assembled).ok_or_else(oversized)?;
        assembled.drain(inherited);
        let Workload::Text { max_input_tokens, .. } = &mut request.input.workload else {
            return Err(ApiError::Internal("response context requires a text workload".into()));
        };
        *max_input_tokens = original.max(routed) + request.chat_parameters.input_bound().unwrap_or(0);
    } else if let Some(messages) = request.messages.as_deref_mut().filter(|_| synthesis_panel.is_none()) {
        if let Some(rules) = policies.outbound_chat_rules()? {
            let exact = matches!(&request.selection, QuoteSelection::Extraction(selection) if selection.source_evidence);
            super::extractions::enforce_source_policy(&rules, messages, exact).map_err(|error| match error {
                super::extractions::SourcePolicyError::Blocked(id) =>
                    ApiError::OutboundChatTextBlocked(format!("Project chat content rule '{id}' blocked user text.")),
                super::extractions::SourcePolicyError::Changed =>
                    ApiError::OutboundChatTextBlocked("Source evidence requires unchanged input under the project chat content policy.".into()),
            })?;
        }
    }
    if let Some(super::plugin_inference::Payload::ChatBatch { rows }) = infer_with_scope.as_mut() {
        if let Some(rules) = policies.outbound_chat_rules()? {
            super::provider_chat_batch::enforce_outbound(rows, &rules).map_err(|id| {
                ApiError::OutboundChatTextBlocked(format!("Project chat content rule '{id}' blocked user text."))
            })?;
        }
    }
    let compatible_provider = match &request.selection {
        QuoteSelection::Chat => Some(None),
        QuoteSelection::ConfiguredChat { provider, .. } => Some(provider.as_ref()),
        _ => None,
    };
    if let Some(provider) = compatible_provider {
        policies.apply_chat_provider_default(&request.input, provider, affinity.is_some())?;
    }
    if let QuoteSelection::Advised(selection) = &request.selection {
        selection.validate_policy(&policies)?;
    }
    let profile = match &request.selection {
        QuoteSelection::Chat | QuoteSelection::ConfiguredChat { .. }
        | QuoteSelection::Decision(_) | QuoteSelection::Extraction(_) | QuoteSelection::Classification(_)
        | QuoteSelection::Synthesis(_) => QuoteProfile::Chat,
        QuoteSelection::Automatic if exact_web => QuoteProfile::Native,
        QuoteSelection::Automatic | QuoteSelection::DeclaredMedia(_) | QuoteSelection::Advised(_)
        | QuoteSelection::ImageEdit { .. } => QuoteProfile::QueueMedia,
        QuoteSelection::Declared(_) | QuoteSelection::Consumer { .. }
        | QuoteSelection::WorkflowPinned | QuoteSelection::WorkflowFrame => QuoteProfile::Native,
    };
    let chat = profile == QuoteProfile::Chat;
    let tool_quality_cohort = providers.and_then(|runtime| {
        super::chat::tool_quality::cohort(runtime, evidence_scope, &request.chat_parameters)
    });
    let model_order = match &request.selection {
        QuoteSelection::ConfiguredChat { model_fallbacks, .. } if !model_fallbacks.is_empty() => {
            std::iter::once(&request.input.model).chain(model_fallbacks).cloned().collect::<Vec<_>>()
        }
        _ => Vec::new(),
    };
    let availability = RouteAvailability::load_for_models(&mut **tx, AvailabilityInput {
        scope: evidence_scope, catalog, providers, quote: &request.input, policies: &policies,
    }, &model_order).await?;
    let mut quote = if !model_order.is_empty() {
        let QuoteSelection::ConfiguredChat { provider, .. } = &request.selection else { unreachable!() };
        model_routing::quote_with_tool_quality(&mut **tx, AvailabilityInput {
            scope: evidence_scope, catalog, providers, quote: &request.input, policies: &policies,
        }, &availability, &model_order, provider.as_ref(), tool_quality_cohort.as_deref()).await?
    } else if let QuoteSelection::Consumer { funding, .. } = &request.selection {
        super::consumer_funding::quote(
            tx, catalog, providers, access, evidence_scope, &policies, &availability, request.input, funding,
        ).await?
    } else if matches!(request.selection, QuoteSelection::WorkflowFrame) {
        let mut input = request.input;
        let mut operation = super::capabilities::OperationInput::new(super::capabilities::OperationKind::ImageToVideo);
        if let Some(requested) = input.operation.take() {
            operation.output = requested.output;
        }
        operation.verified_inputs.push(super::capabilities::InputMetadata {
            kind: super::capabilities::InputKind::FirstFrame, media_type: super::artifacts::PNG.to_owned(),
            dimensions: frame_dimensions,
            byte_length: first_frame.and_then(|frame| u32::try_from(frame.len()).ok())
                .ok_or_else(|| ApiError::BadRequest("invalid workflow frame length".into()))?,
        });
        input.operation = Some(operation);
        catalog.scoped_workflow_frame_quote(input, evidence_scope, &policies, &availability, |offer| {
            !offer.image_edit && providers.is_some_and(|runtime| runtime.accepts_workflow_frame(offer))
        })?
    } else if profile == QuoteProfile::QueueMedia {
        let has_prompt = match request.input.workload {
            Workload::Image { .. } => request.image_prompt.is_some(),
            Workload::Video { .. } => request.video_prompt.is_some(),
            Workload::Audio { .. } => request.audio_prompt.is_some(),
            Workload::Mesh { .. } => request.mesh_prompt.is_some(),
            Workload::Text { .. } => false,
            Workload::Inference { .. } => request.inference.is_some(),
        };
        if !has_prompt {
            return Err(ApiError::BadRequest(
                "supply a prompt matching the media workload".into(),
            ));
        }
        media_quote(catalog, request.input, key.scope, &policies, providers, &availability, editing)?
    } else {
        let target = match (&request.selection, pinned_offer) {
            (_, Some(offer)) => QuoteTarget::Offer(offer),
            (QuoteSelection::ConfiguredChat { provider: Some(routing), .. }, _) => QuoteTarget::RoutedChat(routing),
            (_, None) if chat => QuoteTarget::Chat,
            _ => QuoteTarget::Any,
        };
        let quote_scope = if synthesis_panel.is_some() { evidence_scope } else { key.scope };
        catalog.scoped_quote(request.input, quote_scope, &policies, &availability, target)?
    };
    if context_compression {
        let messages = request.messages.as_mut()
            .ok_or_else(|| ApiError::Internal("context compression requires chat messages".into()))?;
        compression::apply(catalog, key.scope, &policies, &availability, &mut quote, messages)?;
    }
    let ranked = if model_order.is_empty() {
        super::route_performance::rank_with_tool_quality(
            &mut **tx, evidence_scope, catalog, providers, quote, tool_quality_cohort.as_deref(),
        ).await?
    } else { quote };
    let mut quote = match &request.selection {
        QuoteSelection::Advised(selection) => super::adaptive::concrete_quote(
            tx,
            super::adaptive::AdvisorRoute { scope: evidence_scope, catalog, providers,
                policies: &policies, availability: &availability },
            ranked,
            selection.source,
        ).await?,
        _ => ranked,
    };
    let mut quote_duration = routing_started.elapsed();
    if let QuoteSelection::ImageEdit { source, .. } = &request.selection {
        source.bind_quote(&mut quote);
    }
    if let Some(panel) = &synthesis_panel {
        panel.bind_quote(&mut quote);
    }
    let mut legacy_quote = false;
    if let Some(quote_id) = request.selection.declared_quote() {
        let verify = |quote: &Quote| -> ApiResult<Option<chrono::DateTime<Utc>>> {
            if super::quote_seals::is_sealed(quote_id) {
                let seals = seals.ok_or_else(|| ApiError::Internal("quote signer unavailable".into()))?;
                seals.verify(quote_id, quote, evidence_scope, Utc::now()).map(Some)
            } else if &quote.id == quote_id {
                Ok(None)
            } else {
                Err(ApiError::QuoteStale)
            }
        };
        let expires = match verify(&quote) {
            Err(ApiError::QuoteStale) if legacy_speech_quote.is_some() => {
                let started = std::time::Instant::now();
                let general = catalog.scoped_quote(legacy_speech_quote.expect("speech quote input"), key.scope,
                    &policies, &availability, pinned_offer.map_or(QuoteTarget::Any, QuoteTarget::Offer))?;
                let general = super::route_performance::rank(&mut **tx, evidence_scope, catalog, providers, general).await?;
                quote_duration += started.elapsed();
                if quote.selected_offer_id != general.selected_offer_id
                    || quote.selected_candidate().is_none()
                    || quote.fallback_max_estimated_usd_nanos != general.fallback_max_estimated_usd_nanos
                {
                    return Err(ApiError::QuoteStale);
                }
                verify(&general)?
            }
            result => result?,
        };
        if let Some(expires) = expires {
            quote.id.clone_from(quote_id);
            quote.expires_at = Some(expires);
        } else {
            legacy_quote = true;
        }
    }
    quote.chat_options = request.chat_options;
    quote.tool_result_clipping = tool_result_clipping;
    quote.chat_routing_shortcut = shortcut;
    quote.profile = Some(profile);
    quote.responses_background = compatible.responses_background;
    if let QuoteSelection::Decision(spec) = &request.selection {
        quote.decision = Some(spec.clone());
    }
    if let QuoteSelection::Extraction(selection) = &request.selection {
        quote.extraction = Some(selection.fields.clone());
        quote.extraction_source_evidence = selection.source_evidence;
    }
    if let QuoteSelection::Classification(classifier) = &request.selection {
        quote.classification = Some(classifier.provenance().clone());
    }
    let route_selection_started = std::time::Instant::now();
    if let Some((session, runtime, credential)) = &mut affinity {
        if let Some(model) = &quote.resolved_model {
            session.pin_route(runtime, model);
        }
        super::chat::session_affinity::apply(&mut **tx, evidence_scope, credential, session, catalog, runtime, &mut quote).await?;
    }
    if let QuoteSelection::ConfiguredChat { preset, .. } = &request.selection {
        provider_routing::approve_fallbacks(&mut quote, catalog, providers);
        quote.chat_preset.clone_from(preset);
    }
    quote.fallback_max_estimated_usd_nanos = quote.fallback_reservation();
    if quote.input.provider.as_ref().is_some_and(|provider| !policies.allows_provider(provider)) {
        return Err(ApiError::Forbidden("the requested provider is blocked by routing policy".into()));
    }
    let selected = quote
        .candidates
        .first()
        .filter(|c| Some(&c.offer_id) == quote.selected_offer_id.as_ref())
        .ok_or_else(|| {
            if quote.input.provider.as_ref().is_some_and(|provider| quote.candidates.iter().any(|candidate| {
                &candidate.provider == provider && candidate.reason == Reason::ProviderPolicyExcluded
            })) {
                return ApiError::ChatRouteUnavailable(Reject::ProviderPolicy, "the requested provider is blocked by routing policy".into());
            }
            if quote.candidates.iter().any(|candidate| candidate.reason == Reason::ProviderCredentialUnavailable) {
                return ApiError::ProviderCredentialUnavailable;
            }
            if quote.candidates.iter().any(|candidate| candidate.reason == Reason::ProviderCredentialModelExcluded) {
                return ApiError::ChatRouteUnavailable(Reject::ProviderPolicy,
                    "the provider credential does not allow the requested model".into());
            }
            if quote.candidates.iter().any(|candidate| candidate.reason == Reason::QueueCoolingDown) {
                return ApiError::ServiceUnavailable("eligible provider queues are cooling down; request a fresh quote".into());
            }
            if quote.candidates.iter().any(|candidate| candidate.reason == Reason::OfferDispatchHeld) {
                return ApiError::ServiceUnavailable("an operator paused the matching provider offer; request a fresh quote after the hold".into());
            }
            if quote.input.selects_model() && quote.candidates.iter().any(|candidate| matches!(
                candidate.reason, Reason::InsufficientModelRatings | Reason::BelowModelQuality | Reason::BelowModelUsage
            )) {
                return ApiError::BadRequest("no eligible model meets the community thresholds".into());
            }
            if quote.input.offer_thresholds.is_some() {
                return ApiError::ChatRouteUnavailable(Reject::OfferRequirements, "no eligible route meets the requested offer thresholds".into());
            }
            if quote.candidates.iter().any(|candidate| candidate.reason == Reason::ProviderAssuranceUnmet) {
                return ApiError::ChatRouteUnavailable(Reject::DataHandling, "no offer has a current review covering the required data handling".into());
            }
            if quote.candidates.iter().any(|candidate| matches!(
                candidate.reason, Reason::ProviderRegionUnmet | Reason::ProviderRetentionUnmet
                    | Reason::ProviderRetentionPurposeUnmet | Reason::ProviderTrainingUnmet
            )) {
                return ApiError::ChatRouteUnavailable(Reject::DataHandling, "no offer meets the provider data handling requirements".into());
            }
            if chat
                && quote
                    .candidates
                    .iter()
                    .any(|candidate| candidate.reason == Reason::AboveCostCap)
            {
                ApiError::ChatRouteUnavailable(Reject::EstimateCap, "no chat offer meets the estimated cost cap".into())
            } else if quote.candidates.iter().any(|candidate| candidate.reason == Reason::ReasoningEffortUnsupported) {
                ApiError::BadRequest("no eligible offer supports the requested reasoning effort".into())
            } else if quote.candidates.iter().any(|candidate| candidate.reason == Reason::ReasoningBudgetUnsupported) {
                ApiError::BadRequest("no eligible offer declares the requested reasoning token budget".into())
            } else if quote.candidates.iter().any(|candidate| candidate.reason == Reason::QuantizationUnsupported) {
                ApiError::BadRequest("no eligible offer declares the requested quantization".into())
            } else if quote.candidates.iter().any(|candidate| candidate.reason == Reason::ProviderUnitPriceExceeded) {
                ApiError::BadRequest("no eligible chat offer meets the requested provider unit price ceilings".into())
            } else if request.chat_options.has_advanced_sampling()
                && quote.candidates.iter().any(|candidate| candidate.reason == Reason::OperationUnsupported)
            {
                ApiError::BadRequest("no eligible chat offer supports the requested sampling controls and operation together".into())
            } else if request.chat_parameters.logprobs && quote.candidates.iter().any(|candidate| candidate.reason == Reason::OperationUnsupported) {
                ApiError::BadRequest("no eligible chat offer supports the requested logprobs and operation together".into())
            } else if let Some(error) = quote.candidates.iter().find_map(|candidate| candidate.reason.chat_limit_error()) {
                error
            } else if quote.input.is_zero_rated() {
                ApiError::BadRequest("no zero-rated chat offer matches this request".into())
            } else if quote.candidates.iter().any(|candidate| matches!(
                candidate.reason, Reason::CodingBenchmarkUnavailable | Reason::BelowCodingScore
            )) {
                ApiError::ChatRouteUnavailable(Reject::OfferRequirements, "no reviewed coding offer meets the requested benchmark score".into())
            } else if quote.input.is_auto_code() {
                ApiError::BadRequest("no reviewed coding offer matches this request and estimate cap".into())
            } else if !quote.model_order.is_empty() {
                ApiError::ChatRouteUnavailable(Reject::NoEligibleOffer, "none of the requested chat models has an eligible offer".into())
            } else if !quote.input.selects_model() && !quote.input.is_chat_router()
                && quote.candidates.iter().any(|candidate| candidate.reason == Reason::ModelRetired)
            {
                ApiError::BadRequest("the requested model has reached its scheduled retirement".into())
            } else if quote.candidates.iter().all(|candidate| candidate.service_tier != quote.input.service_tier) {
                ApiError::ChatRouteUnavailable(Reject::NoEligibleOffer, "no offer matches the requested service tier".into())
            } else if quote.provider_routing.is_some() {
                ApiError::ChatRouteUnavailable(Reject::OfferRequirements, "no chat offer matches the requested provider routing controls".into())
            } else {
                ApiError::ChatRouteUnavailable(Reject::NoEligibleOffer, "no offer matches this quote".into())
            }
        })?;
    let estimate = selected
        .estimated_usd_nanos
        .ok_or_else(|| ApiError::Internal("selected offer is missing a price".into()))?;
    let reservation = quote.fallback_reservation().unwrap_or(estimate);
    let offer = catalog
        .offers
        .iter()
        .find(|offer| offer.id == selected.offer_id)
        .ok_or_else(|| ApiError::Internal("selected offer is missing from catalog".into()))?;
    let routing_decision_us = super::routing_decision_timing::observe(quote_duration, route_selection_started.elapsed());
    let snapshot = serde_json::to_value(&quote)
        .map_err(|_| ApiError::Internal("could not encode quote snapshot".into()))?;
    let id = GatewayRequestId::generate();
    if legacy_quote && (offer.adapter != Adapter::Mock || quote.routing.is_some()) {
        return Err(ApiError::QuoteStale);
    }
    let admission_deadline = quote
        .expires_at
        .into_iter()
        .chain(selected.rate_evidence.as_ref().map(|rate| rate.valid_until))
        .min();
    if (first_frame.is_some() || attachments.primary.as_ref().is_some_and(|(purpose, _)| *purpose == "workflow-frame"))
        && !providers.is_some_and(|runtime| runtime.accepts_workflow_frame(offer))
    {
        return Err(ApiError::Conflict("the selected connector cannot use a workflow frame".into()));
    }
    let attachment = match &mut request.selection {
        QuoteSelection::ImageEdit { source, .. } => source.png.take().map(|png| ("source-image", png.into())),
        _ => attachments.primary.or_else(|| workflow.and_then(|(_, _, frame)| frame).map(|png| ("workflow-frame", png))),
    };
    let has_additional = !attachments.additional.is_empty();
    let staged_attachment = if has_additional {
        use super::providers::connector::{StagedAttachments, STAGED_ATTACHMENTS_FIELD};
        let encoded = serde_json::to_vec(&StagedAttachments {
            primary: attachment.as_ref().map(|(_, png)| WorkflowFrame::png(png)),
            additional: attachments.additional,
        }).map_err(|_| ApiError::Internal("could not encode the operation assets".into()))?;
        Some((STAGED_ATTACHMENTS_FIELD, encoded))
    } else {
        attachment
    };
    let mut staged_assets = staged_attachment.map(|(purpose, bytes)| {
        providers.and_then(|runtime| runtime.payloads.seal(id.as_str(), purpose, bytes))
            .ok_or_else(|| ApiError::Internal("could not seal the request assets".into()))
    }).transpose()?;
    let verified_for_fallback = || {
        if quote.input.fallback_offer_ids.is_empty() {
            Vec::new()
        } else {
            quote.input.operation.as_ref().map(|operation| operation.verified_inputs.clone()).unwrap_or_default()
        }
    };
    let mut archived_input = None;
    let provider_payload = match offer.adapter {
        Adapter::Mock
            if request.messages.is_none()
                && request.image_prompt.is_none()
                && request.video_prompt.is_none()
                && request.audio_prompt.is_none()
                && request.mesh_prompt.is_none()
                && request.inference.is_none() =>
        {
            None
        }
        Adapter::Mock => {
            return Err(ApiError::BadRequest(
                "the selected fixture does not accept prompt content".into(),
            ))
        }
        Adapter::OpenAiCompatibleChat => {
            let runtime = providers
                .ok_or_else(|| ApiError::BadRequest("chat execution is not enabled".into()))?;
            let (_, binding) = runtime
                .chat_offer(offer)
                .ok_or_else(|| ApiError::BadRequest("chat execution is not enabled".into()))?;
            let messages = request.messages.ok_or_else(|| {
                ApiError::BadRequest("messages are required for this chat offer".into())
            })?;
            let Workload::Text {
                max_input_tokens,
                max_output_tokens,
            } = quote.input.workload
            else {
                return Err(ApiError::Internal(
                    "chat offer has an incompatible workload".into(),
                ));
            };
            let remaining_input_budget = max_input_tokens.saturating_sub(
                request.chat_parameters.input_bound().expect("validated chat parameters"),
            );
            if !validate_messages(&messages, remaining_input_budget) {
                return Err(ApiError::BadRequest("supply valid messages within the quoted input limit".into()));
            }
            let mut input = ChatInput {
                messages,
                max_tokens: max_output_tokens,
                prompt_cache_key: None,
                reasoning_effort: quote.input.reasoning_effort,
                reasoning_budget: None,
                options: request.chat_options,
                parameters: request.chat_parameters,
                stream: request.stream,
                response_healing,
                decision: None,
                extraction: None,
            };
            let encode_error = |_| ApiError::Internal("could not encode provider payload".into());
            let quantizations = quote.provider_routing.as_ref().and_then(ProviderRouting::quantizations);
            let max_price = quote.provider_routing.as_ref().and_then(ProviderRouting::max_price);
            if runtime.content_archive.is_some() && chat_asset_archive.is_none()
                && (compatible.response_context.parent.is_some() || quote.input.reasoning_max_tokens.is_some()
                    || quote.decision.is_some() || quote.extraction.is_some() || prompt_cache.is_some()
                    || quantizations.is_some() || max_price.is_some())
            {
                let archive = serde_json::to_vec(&input).map_err(encode_error)?;
                archived_input = Some(runtime.payloads.seal(id.as_str(), "input", archive)
                    .ok_or_else(|| ApiError::Internal("could not seal archived structured input".into()))?);
            }
            let body = if let Some(decision) = &quote.decision {
                serde_json::to_vec(&super::decisions::Dispatch { chat: &input, decision }).map_err(encode_error)?
            } else if let Some(extraction) = &quote.extraction {
                serde_json::to_vec(&super::extractions::Dispatch {
                    chat: &input, extraction, source_evidence: quote.extraction_source_evidence,
                }).map_err(encode_error)?
            } else if quantizations.is_some() || max_price.is_some() {
                serde_json::to_vec(&super::chat::quantization::Dispatch {
                    chat: &input, requested_quantizations: quantizations, max_price,
                    prompt_cache_namespace: prompt_cache.as_ref().map(|group| &group.namespace),
                }).map_err(encode_error)?
            } else if let Some(group) = &prompt_cache {
                serde_json::to_vec(&super::chat::prompt_cache_key::Dispatch {
                    chat: &input, prompt_cache_namespace: &group.namespace,
                }).map_err(encode_error)?
            } else if let QuoteSelection::Classification(classifier) = &request.selection {
                // The worker must reload the authorized source. Do not store a copy in this child.
                input.messages.clear();
                serde_json::to_vec(&super::classifiers::Dispatch { chat: &input, classification: &classifier.reference }).map_err(encode_error)?
            } else if let (QuoteSelection::Synthesis(selection), Some(panel)) = (&request.selection, synthesis_panel.take()) {
                selection.dispatch(input, &panel, client, remaining_input_budget)?
            } else {
                serde_json::to_vec(&input).map_err(encode_error)?
            };
            let body = if let Some(tokens) = quote.input.reasoning_max_tokens {
                let budget = offer.reasoning_budget(tokens)
                    .ok_or_else(|| ApiError::Internal("selected offer lacks the reasoning token budget".into()))?;
                super::reasoning::Dispatch::wrap(budget, &body)?
            } else {
                body
            };
            let body = if let Some(parent) = compatible.response_context.parent.as_ref() {
                response_context::Dispatch::wrap(parent, remaining_input_budget, &body)?
            } else {
                body
            };
            let dispatch = runtime.payloads.seal_dispatch(
                id.as_str(), DispatchInputKind::Chat, body, verified_for_fallback(),
            )?;
            staged_assets = dispatch.staged;
            if let Some(archive) = chat_asset_archive {
                archived_input = Some(runtime.payloads.seal(id.as_str(), "input", archive)
                    .ok_or_else(|| ApiError::Internal("could not seal archived chat references".into()))?);
            }
            let model = offer.upstream_model.as_deref().ok_or_else(|| {
                ApiError::Internal("chat offer is missing a model mapping".into())
            })?;
            Some((binding, model, dispatch.inline))
        }
        Adapter::ConnectorQueue => {
            let (runtime, binding) = providers
                .and_then(|runtime| runtime.queue_offer_binding(offer).map(|binding| (runtime, binding)))
                .ok_or_else(|| ApiError::BadRequest("connector execution is not enabled".into()))?;
            let ratio = || selected.applied_aspect_ratio.clone()
                .ok_or_else(|| ApiError::Internal("media offer is missing a quoted aspect ratio".into()));
            let prompt = |prompt: Option<String>| prompt
                .ok_or_else(|| ApiError::BadRequest("a prompt is required for this connector offer".into()));
            let input = match &quote.input.workload {
                Workload::Image { count, .. } if editing => ConnectorInput::ImageEdit {
                    prompt: prompt(request.image_prompt)?, count: *count, aspect_ratio: ratio()?, source_image: None,
                    output: selected.applied_output.clone(), assets: Vec::new(),
                },
                Workload::Image { count, .. } => ConnectorInput::Image {
                    prompt: prompt(request.image_prompt)?, count: *count, aspect_ratio: ratio()?,
                    preview: quote.input.operation.as_ref()
                        .is_some_and(|operation| operation.features.contains(&super::capabilities::Feature::ImagePreviews)),
                    output: selected.applied_output.clone(), assets: Vec::new(),
                },
                Workload::Video { duration_seconds, resolution, .. } => ConnectorInput::Video {
                    prompt: prompt(request.video_prompt)?, duration_seconds: *duration_seconds,
                    aspect_ratio: ratio()?, resolution: resolution.clone(), first_frame: None,
                    output: selected.applied_output.clone(), assets: Vec::new(),
                },
                Workload::Audio { duration_seconds, format } => ConnectorInput::Audio {
                    prompt: prompt(request.audio_prompt)?, duration_seconds: *duration_seconds,
                    format: format.clone(), assets: Vec::new(),
                },
                Workload::Mesh { format } => ConnectorInput::Mesh {
                    prompt: prompt(request.mesh_prompt)?, format: format.clone(), assets: Vec::new(),
                },
                Workload::Inference { .. } => {
                    let input = request.inference.as_ref()
                        .ok_or_else(|| ApiError::BadRequest("inference input is required".into()))?;
                    let payload = infer_with_scope
                        .ok_or_else(|| ApiError::Internal("missing staged inference input".into()))?;
                    if runtime.content_archive.as_ref().is_some_and(|store| store.retain_media) {
                        if let Some(metadata) = input.retained_reference()
                            .map_err(|_| ApiError::Internal("could not archive inference asset reference".into()))?
                        {
                            archived_input = Some(runtime.payloads.seal(id.as_str(), "input", metadata)
                                .ok_or_else(|| ApiError::Internal("could not seal inference asset reference".into()))?);
                        }
                    }
                    ConnectorInput::Inference { operation: payload }
                }
                Workload::Text { .. } => return Err(ApiError::Internal("connector offer has an incompatible workload".into())),
            };
            let invalid = || ApiError::Internal("could not encode connector payload".into());
            let body = if staged_assets.is_some() {
                if runtime.content_archive.as_ref().is_some_and(|store| store.retain_media) {
                    let metadata = serde_json::to_vec(&input).map_err(|_| invalid())?;
                    archived_input = Some(runtime.payloads.seal(id.as_str(), "input", metadata)
                        .ok_or_else(invalid)?);
                }
                let verified_inputs = verified_for_fallback();
                let stored = if has_additional {
                    StoredInput::StagedAssets { operation_input: input, verified_inputs }
                } else {
                    StoredInput::StagedFrame { frame_input: input, verified_inputs }
                };
                serde_json::to_vec(&stored).map_err(|_| invalid())?
            } else {
                serde_json::to_vec(&input).map_err(|_| invalid())?
            };
            let encrypted = if matches!(quote.input.workload, Workload::Inference { .. }) {
                let dispatch = runtime.payloads.seal_dispatch(
                    id.as_str(), DispatchInputKind::ConnectorInference, body, verified_for_fallback(),
                )?;
                staged_assets = dispatch.staged;
                dispatch.inline
            } else {
                runtime.payloads.seal(id.as_str(), "input", body)
                    .ok_or_else(|| ApiError::Internal("could not seal connector payload".into()))?
            };
            let model = offer.upstream_model.as_deref().ok_or_else(|| {
                ApiError::Internal("connector offer is missing a model mapping".into())
            })?;
            Some((binding, model, encrypted))
        }
    };
    let limits = super::client_budgets::admission_limits(tx, evidence_scope, workflow_app.as_deref()).await?;
    let trace = TraceContext::admission();
    let new_request = NewGatewayRequest {
        chat_session_group_id: affinity.as_ref().map(|(session, ..)| session.group_id.as_str()),
        id: &id,
        key,
        intent_digest: &intent,
        admitting_key_id: access.admitting_key_id.as_deref(),
        client_ref: client,
        app_ref: app,
        webhook_subscription: subscription.as_ref(),
        model: if quote.input.is_chat_router() { quote.selected_model() } else { &offer.model },
        offer_id: &offer.id,
        provider: offer.provider.as_str(),
        quote: &snapshot,
        adapter: offer.adapter.as_str(),
        mock_latency_ms: offer.mock_latency_ms,
        estimated_usd_nanos: estimate,
        budget_reserved_usd_nanos: reservation,
        workflow_budget_month_start: workflow_budget.map(|(_, month)| month),
        workflow_app_id: workflow_app.as_deref(),
        client_budget: limits.evidence,
        credential: availability.credential(&offer.id),
        routing_decision_us,
        correlation: RequestCorrelation {
            trace_id: &trace.trace_id,
            admission_span_id: &trace.span_id,
            caller: trace.caller.as_ref().map(|link| (link.trace_id.as_str(), link.span_id.as_str())),
        },
    };
    if let Some(subscription) = &subscription {
        let config =
            webhooks.ok_or_else(|| ApiError::BadRequest("webhook delivery is disabled".into()))?;
        let (destination_id, url) =
            gateway_webhooks::authorize_destination(&mut **tx, access.scope(), subscription, client)
                .await?
                .ok_or_else(|| ApiError::NotFound("webhook subscription not found".into()))?;
        if config.matches_destination(&destination_id, &url).is_none() {
            return Err(ApiError::Conflict(
                "webhook destination is unavailable".into(),
            ));
        }
    }
    let inserted = gateway_requests::insert_request(&mut **tx, new_request).await?;
    if inserted {
        if let Some(turn) = response_turn {
            let runtime = providers.ok_or_else(|| ApiError::Internal("chat execution is unavailable".into()))?;
            response_context::enroll(tx, runtime, &id, &compatible.response_context, turn).await?;
        }
        if let Some(labels) = request_labels {
            let sealed = providers.and_then(|runtime| runtime.payloads.seal(id.as_str(), super::request_metadata::PAYLOAD_FIELD, labels))
                .ok_or_else(|| ApiError::Internal("could not seal request metadata".into()))?;
            gateway_requests::metadata::insert(tx, &id, &sealed).await?;
        }
        super::request_capacity::enforce(tx, key.scope, &policies, &offer.provider).await?;
        if let Some((run, _)) = workflow_budget.filter(|_| estimate > 0) {
            if !db_queries::workflows::consume_budget(&mut **tx, run, estimate).await? {
                return Err(ApiError::BudgetExceeded);
            }
        }
        let principal_budget = super::principal_budgets::admission_limit(tx, access, evidence_scope).await?;
        use gateway_requests::monthly_budget::BudgetCheck;
        match gateway_requests::monthly_budget::within_limits(
            tx,
            evidence_scope,
            policies.organization.policy.scope_budgets(),
            policies.project.policy.scope_budgets(),
            &limits.clients,
            principal_budget,
            workflow_budget.map(|(_, month)| month),
        )
        .await? {
            BudgetCheck::WithinLimit => (),
            BudgetCheck::MonthlyExceeded => return Err(ApiError::BudgetExceeded),
            BudgetCheck::ScopeExceeded => return Err(ApiError::ScopeBudgetExceeded),
            BudgetCheck::ClientExceeded => return Err(ApiError::ClientBudgetExceeded),
            BudgetCheck::PrincipalExceeded => return Err(ApiError::PrincipalBudgetExceeded),
        }
        super::credential_budgets::enforce(tx, access, reservation.max(estimate) > 0).await?;
        if matches!(quote.funding, Some(super::consumer_funding::Funding::ManagedCredits { .. })) {
            use db_queries::gateway_credits::{Reservation, reserve};
            match reserve(tx, &id).await? {
                Reservation::Reserved => {}
                Reservation::Paused => return Err(ApiError::ManagedCreditsPaused),
                Reservation::Insufficient => return Err(ApiError::InsufficientCredits),
            }
        }
    }
    if let Some((binding_digest, upstream_model, payload)) =
        provider_payload.as_ref().filter(|_| inserted)
    {
        let approved_fallback_targets =
            super::providers::approved_targets(catalog, providers, &quote.input.fallback_offer_ids, quote.input.service_tier)?;
        gateway_requests::create_provider_run(
            &mut **tx,
            NewProviderRun {
                request: &id,
                binding_digest,
                upstream_model,
                payload,
                approved_fallback_targets: approved_fallback_targets.as_ref(),
                chat_session_digest: affinity.as_ref().map(|(session, ..)| session.route.as_str()),
                tool_quality_cohort: tool_quality_cohort.as_deref(),
            },
        )
        .await?;
        if let QuoteSelection::Classification(classifier) = &request.selection {
            classifier.enroll(tx, key.scope, &id).await?;
        }
        if let Some(assets) = staged_assets.as_deref() {
            gateway_requests::workflow_frames::insert(&mut **tx, &id, assets).await?;
        }
        if let Some(store) = providers.and_then(|runtime| runtime.content_archive.as_ref()) {
            if quote.classification.is_none() && (offer.adapter == Adapter::OpenAiCompatibleChat
                || (offer.adapter == Adapter::ConnectorQueue && store.retain_media))
            {
                let retained = archived_input.as_deref().unwrap_or(payload);
                if retained.len() > super::content_history::MAX_INPUT || (staged_assets.is_some() && archived_input.is_none()) {
                    return Err(ApiError::BadRequest("input exceeds the configured content retention limit".into()));
                }
                gateway_requests::content_history::enroll(tx, &id, store.target(), retained).await?;
            }
        }
    }
    if inserted {
        let retry_after = gateway_requests::submission_limits::consume(tx, key.scope.account).await?;
        // Quote, capacity, and budget checks can take a lease past its deadline.
        if let Some((run, lease)) = workflow_lease {
            db_queries::workflows::lock_active_run(&mut **tx, run, lease).await?
                .ok_or_else(lease_ended)?;
        }
        access.lock_submission_authority(tx).await?;
        super::operation_assets::confirm_uploads(&mut **tx, evidence_scope, &upload_ids).await?;
        // Admission waits can outlast the quote deadline or the loaded revision.
        if admission_deadline.is_some_and(|deadline| Utc::now() >= deadline)
            || catalog_store.current().revision != catalog.revision
        {
            return Err(ApiError::QuoteStale);
        }
        if retry_after > 0 {
            return Err(ApiError::SubmissionRateLimit(retry_after));
        }
    }
    if !inserted {
        let existing = replay(tx, access, key, &intent)
            .await?
            .ok_or_else(|| ApiError::Internal("idempotency admission disappeared".into()))?;
        return Ok((existing, true));
    }
    admission.commit().await?;
    tracing::debug!(request_id = %id, trace_id = %trace.trace_id, span_id = %trace.span_id, "request admitted");
    Ok((accepted(id, key.scope.project, Some(trace.trace_id), quote.resolved_model, quote.context_compression, quote.tool_result_clipping), false))
}

fn accepted(
    id: GatewayRequestId, project_id: &GatewayProjectId, trace_id: Option<String>, resolved_model: Option<String>,
    context_compression: Option<AppliedCompression>, tool_result_clipping: Option<tool_result_limit::Applied>,
) -> AcceptedRequest {
    AcceptedRequest {
        status_url: format!("/v1/requests/{id}"),
        project_id: project_id.clone(),
        id,
        trace_id,
        resolved_model,
        context_compression,
        tool_result_clipping,
    }
}

pub(super) async fn recover_receipt(
    pool: &db::PgPool,
    access: &Access,
    idempotency_key: &str,
) -> ApiResult<(Option<AcceptedRequest>, DateTime<Utc>)> {
    if !valid_idempotency_key(idempotency_key) {
        return Err(ApiError::BadRequest("invalid Idempotency-Key".into()));
    }
    let idempotency_digest = digest(idempotency_key);
    let key = AdmissionKey {
        scope: access.scope(),
        actor_id: &access.actor_id,
        idempotency_digest: &idempotency_digest,
    };
    // A lookup must observe any submission already holding this key's admission
    // lock before reporting it missing. Clients can then recover safely after expiry.
    let capacity = super::read_capacity::LockingRead::Receipt;
    capacity.within_deadline(async {
        let mut read = capacity.begin(pool).await?;
        let transaction = read.transaction();
        gateway_requests::lock_admission_key(&mut **transaction, key).await?;
        access.lock_mutation_subject(transaction).await?;
        access.lock_request_read_authority(transaction).await?;
        let checked_at = Utc::now();
        let admission = gateway_requests::find_admission(&mut **transaction, key).await?;
        read.finish().await?;
        let receipt = admission.map(|row| accepted_from_admission(row, key.scope.project)).transpose()?;
        Ok((receipt, checked_at))
    }).await
}

async fn replay_before_asset_resolution(
    pool: &db::PgPool,
    access: &Access,
    key: AdmissionKey<'_>,
    intent: &str,
) -> ApiResult<Option<AcceptedRequest>> {
    let mut admission = super::write_capacity::WriteKind::Admission.begin(pool, key.scope.account).await?;
    let tx = admission.transaction();
    let Some(existing) = gateway_requests::find_admission(&mut **tx, key).await? else {
        return Ok(None);
    };
    access.lock_mutation_subject(tx).await?;
    access.lock_submission_authority(tx).await?;
    replay_receipt(existing, key, intent).map(Some)
}

async fn replay(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    access: &Access,
    key: AdmissionKey<'_>,
    intent: &str,
) -> ApiResult<Option<AcceptedRequest>> {
    let Some(existing) = gateway_requests::find_admission(&mut **tx, key).await? else {
        return Ok(None);
    };
    access.lock_submission_authority(tx).await?;
    replay_receipt(existing, key, intent).map(Some)
}

fn replay_receipt(existing: Admission, key: AdmissionKey<'_>, intent: &str) -> ApiResult<AcceptedRequest> {
    if existing.intent_digest != intent {
        return Err(ApiError::Conflict(
            "idempotency key was already used for a different request".into(),
        ));
    }
    tracing::debug!(request_id = %existing.id, execution_trace_id = ?existing.trace_id, "request receipt replayed");
    accepted_from_admission(existing, key.scope.project)
}

fn accepted_from_admission(row: Admission, project: &GatewayProjectId) -> ApiResult<AcceptedRequest> {
    let context_compression = row.context_compression.map(serde_json::from_value).transpose()
        .map_err(|_| ApiError::Internal("invalid recorded context compression".into()))?;
    let tool_result_clipping = row.tool_result_clipping.map(serde_json::from_value).transpose()
        .map_err(|_| ApiError::Internal("invalid recorded tool result clipping".into()))?;
    Ok(accepted(row.id, project, row.trace_id, row.resolved_model, context_compression, tool_result_clipping))
}

pub(super) fn validate_app_ref(value: Option<&str>) -> ApiResult<()> {
    validate_reference(value, "app_ref")
}

pub fn validate_client_ref(value: Option<&str>) -> ApiResult<()> {
    validate_reference(value, "client_ref")
}

fn validate_reference(value: Option<&str>, field: &str) -> ApiResult<()> {
    if value.is_some_and(|reference| !valid_identifier(reference)) {
        return Err(ApiError::BadRequest(
            format!("{field} must be an opaque identifier of 1 to 64 characters"),
        ));
    }
    Ok(())
}

pub(super) fn valid_idempotency_key(value: &str) -> bool {
    (8..=128).contains(&value.len())
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
}

pub async fn get<'e, E: sqlx::PgExecutor<'e>>(
    exec: E,
    scope: RequestScope<'_>,
    id: &GatewayRequestId,
) -> ApiResult<RequestView> {
    let row = gateway_requests::get_request(exec, scope, id)
        .await?
        .ok_or_else(|| ApiError::NotFound("request not found".into()))?;
    RequestView::try_from(row)
}

pub(super) async fn read_status(
    pool: &db::PgPool,
    scope: RequestScope<'_>,
    id: &GatewayRequestId,
) -> ApiResult<RequestView> {
    super::read_capacity::status_read(pool, async |connection| get(connection, scope, id).await).await
}

pub async fn cancel(
    pool: &db::PgPool,
    access: &Access,
    id: &GatewayRequestId,
) -> ApiResult<RequestView> {
    cancel_scoped(pool, access, None, id).await
}

pub(super) async fn cancel_scoped(
    pool: &db::PgPool,
    access: &Access,
    client_ref: Option<&str>,
    id: &GatewayRequestId,
) -> ApiResult<RequestView> {
    let scope = access.for_client(client_ref)?;
    let kind = super::write_capacity::WriteKind::Cancellation;
    async {
        let mut cancellation = kind.begin(pool, scope.account).await?;
        let tx = cancellation.transaction();
        gateway_requests::cancel_request(tx, scope, id).await?;
        let request = get(&mut **tx, scope, id).await?;
        access.lock_cancellation_authority(tx).await?;
        if request.status != RequestStatus::Canceled {
            return Err(ApiError::Conflict(
                "Cancellation is available until paid inference starts or the request ends.".into(),
            ));
        }
        cancellation.commit().await?;
        Ok(request)
    }.await.map_err(|error| kind.backpressure(error))
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum EventKind {
    Accepted,
    MockProviderSubmitted,
    MockProviderCompleted,
    Canceled,
    ProviderSubmitStarted,
    ProviderCompleted,
    ProviderFailed,
    ProviderOutcomeUnconfirmed,
    ProviderReconciled,
}

#[derive(Serialize, utoipa::ToSchema)]
pub(super) struct TimelineEvent {
    pub(super) sequence: u8,
    pub(super) kind: EventKind,
    pub(super) at: DateTime<Utc>,
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(tag = "state", rename_all = "snake_case")]
pub(super) enum ProviderRecheck {
    Available { until: DateTime<Utc> },
    Pending { requested_at: DateTime<Utc>, deadline: DateTime<Utc> },
    Finished { requested_at: DateTime<Utc> },
}

#[derive(Serialize, utoipa::ToSchema)]
pub(super) struct TraceCorrelation {
    pub trace_id: String,
    pub admission_span_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caller_trace_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub caller_span_id: Option<String>,
}

#[derive(Serialize, utoipa::ToSchema)]
pub(super) struct AppliedClientBudget {
    revision: i32,
    limit_usd_nanos: i64,
}

#[derive(Serialize, utoipa::ToSchema)]
#[schema(as = NativeRequest)]
pub struct RequestView {
    #[schema(value_type = String)]
    pub(super) id: GatewayRequestId,
    #[schema(value_type = String)]
    project_id: GatewayProjectId,
    pub(super) client_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) api_key_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) credential_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) app_ref: Option<String>,
    #[schema(value_type = super::catalog::Provider)]
    pub(super) provider: String,
    /// Active catalog model for a chat request that selects among models.
    #[serde(skip_serializing_if = "Option::is_none")]
    active_model: Option<String>,
    /// Current route estimate when an approved fallback was scheduled.
    #[serde(skip_serializing_if = "Option::is_none")]
    active_estimated_usd_nanos: Option<i64>,
    #[schema(schema_with = request_cost_state_schema)]
    pub(super) cost_state: CostState,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) webhook_subscription_id: Option<String>,
    #[schema(schema_with = request_status_schema)]
    pub(super) status: RequestStatus,
    pub(super) can_cancel: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) dispatch_paused: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) recheck: Option<ProviderRecheck>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) correlation: Option<TraceCorrelation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    client_budget: Option<AppliedClientBudget>,
    pub(super) quote: Quote,
    pub(super) provider_handle: Option<String>,
    pub(super) mock_reported_usd_nanos: Option<i64>,
    mock_result: Option<MockResult>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream: Option<UpstreamView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) supplier_settlement: Option<SupplierSettlement>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) content_removed_at: Option<DateTime<Utc>>,
    pub(super) events: Vec<TimelineEvent>,
}

#[derive(Serialize)]
pub(super) struct ModelRequestView {
    id: GatewayRequestId,
    created_at: DateTime<Utc>,
    client_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    api_key_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    credential_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) app_ref: Option<String>,
    provider: String,
    pub(super) cost_state: CostState,
    webhook_subscription_id: Option<String>,
    status: RequestStatus,
    can_cancel: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    dispatch_paused: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    recheck: Option<ProviderRecheck>,
    #[serde(skip_serializing_if = "Option::is_none")]
    correlation: Option<TraceCorrelation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    client_budget: Option<AppliedClientBudget>,
    model: String,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    responses_background: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    image_previews: bool,
    estimated_usd_nanos: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    funding: Option<super::consumer_funding::Funding>,
    routing: Option<super::routing_policy::Resolution>,
    chat_options: ChatOptions,
    #[serde(skip_serializing_if = "Option::is_none")]
    context_compression: Option<AppliedCompression>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_result_clipping: Option<tool_result_limit::Applied>,
    #[serde(skip_serializing_if = "super::capabilities::OutputOptions::is_empty")]
    requested_output: super::capabilities::OutputOptions,
    #[serde(skip_serializing_if = "super::capabilities::OutputOptions::is_empty")]
    applied_output: super::capabilities::OutputOptions,
    mock_reported_usd_nanos: Option<i64>,
    mock_result: Option<MockResult>,
    supplier_settlement: Option<SupplierSettlement>,
    #[serde(skip_serializing_if = "Option::is_none")]
    content_removed_at: Option<DateTime<Utc>>,
    upstream: Option<ModelProcessing>,
}

#[derive(Serialize)]
struct ModelProcessing {
    adapter: String,
    result_expires_at: Option<DateTime<Utc>>,
    reported_usd_nanos: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider_charge: Option<ProviderChargeView>,
    input_tokens: Option<i32>,
    output_tokens: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image_usage: Option<super::image_usage::ImageTokenUsage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning_tokens: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cached_input_tokens: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_write_input_tokens: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    prompt_cache_cost: Option<super::prompt_cache_cost::Effect>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response_healing: Option<super::chat::response_healing::Outcome>,
    finish_reason: Option<String>,
    queue_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result_observed_at: Option<DateTime<Utc>>,
}

impl From<RequestView> for ModelRequestView {
    fn from(request: RequestView) -> Self {
        let created_at = request.accepted_at();
        let estimate = request.estimated_usd_nanos();
        let quote = request.quote;
        let requested_output = quote.input.operation.as_ref().map(|operation| operation.output.clone())
            .unwrap_or_default();
        let applied_output = quote.selected_candidate().map(|candidate| candidate.applied_output.clone())
            .unwrap_or_default();
        Self {
            id: request.id,
            created_at,
            client_ref: request.client_ref,
            api_key_ref: request.api_key_ref,
            credential_id: request.credential_id,
            app_ref: request.app_ref,
            provider: request.provider,
            cost_state: request.cost_state,
            webhook_subscription_id: request.webhook_subscription_id,
            status: request.status,
            can_cancel: request.can_cancel,
            dispatch_paused: request.dispatch_paused,
            recheck: request.recheck,
            correlation: request.correlation,
            client_budget: request.client_budget,
            model: request.active_model.unwrap_or_else(|| quote.selected_model().to_owned()),
            responses_background: quote.responses_background,
            image_previews: quote.input.operation.as_ref()
                .is_some_and(|operation| operation.features.contains(&super::capabilities::Feature::ImagePreviews)),
            estimated_usd_nanos: estimate,
            funding: quote.funding,
            routing: quote.routing,
            chat_options: quote.chat_options,
            context_compression: quote.context_compression,
            tool_result_clipping: quote.tool_result_clipping,
            requested_output,
            applied_output,
            mock_reported_usd_nanos: request.mock_reported_usd_nanos,
            mock_result: request.mock_result,
            supplier_settlement: request.supplier_settlement,
            content_removed_at: request.content_removed_at,
            upstream: request.upstream.map(|upstream| ModelProcessing {
                adapter: upstream.adapter,
                result_expires_at: upstream.result_expires_at,
                reported_usd_nanos: upstream.reported_usd_nanos,
                provider_charge: upstream.provider_charge,
                input_tokens: upstream.input_tokens,
                output_tokens: upstream.output_tokens,
                image_usage: upstream.image_usage,
                reasoning_tokens: upstream.reasoning_tokens,
                cached_input_tokens: upstream.cached_input_tokens,
                cache_write_input_tokens: upstream.cache_write_input_tokens,
                prompt_cache_cost: upstream.prompt_cache_cost,
                response_healing: upstream.response_healing,
                finish_reason: upstream.finish_reason,
                queue_state: upstream.queue_state,
                error_code: upstream.error_code,
                result_observed_at: upstream.result_observed_at,
            }),
        }
    }
}

#[derive(Serialize, utoipa::ToSchema)]
pub(super) struct SupplierSettlement {
    pub(super) revision: i32,
    pub(super) amount_usd_nanos: String,
    recorded_at: DateTime<Utc>,
}

#[derive(Serialize, utoipa::ToSchema)]
pub(super) struct ProviderChargeView {
    pub(super) unit: String,
    pub(super) quantity: String,
    pub(super) observed_at: DateTime<Utc>,
}

#[derive(Serialize, utoipa::ToSchema)]
pub struct UpstreamView {
    pub(super) adapter: String,
    pub(super) requested_model: Option<String>,
    pub(super) reported_model: Option<String>,
    pub(super) reported_provider: Option<String>,
    pub(super) finish_reason: Option<String>,
    pub(super) error_code: Option<String>,
    pub(super) result_expires_at: Option<DateTime<Utc>>,
    pub(super) input_tokens: Option<i32>,
    pub(super) output_tokens: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) image_usage: Option<super::image_usage::ImageTokenUsage>,
    /// Provider-reported reasoning tokens included in output_tokens.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) reasoning_tokens: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) cached_input_tokens: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) cache_write_input_tokens: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) prompt_cache_cost: Option<super::prompt_cache_cost::Effect>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) response_healing: Option<super::chat::response_healing::Outcome>,
    pub(super) reported_usd_nanos: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) provider_charge: Option<ProviderChargeView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) accepted_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) result_observed_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    queue_state: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) callback_received_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) callback_recovered_from: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) callback_reconciled_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) credential_version: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) credential_binding: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) credential_scope: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) stream_started_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) stream_detached_at: Option<DateTime<Utc>>,
}

#[derive(Serialize, utoipa::ToSchema)]
pub struct ProviderResultView {
    pub(super) result: ChatResult,
    expires_at: DateTime<Utc>,
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(untagged)]
pub enum NativeProviderResult {
    Chat(ProviderResultView),
    Media {
        result: MediaResult,
        expires_at: DateTime<Utc>,
    },
}

impl NativeProviderResult {
    pub(super) async fn confirm_current(
        &self,
        pool: &db::PgPool,
        access: &Access,
        id: &GatewayRequestId,
    ) -> ApiResult<()> {
        let expires_at = match self {
            Self::Chat(view) => view.expires_at,
            Self::Media { expires_at, .. } => *expires_at,
        };
        let capacity = super::read_capacity::LockingRead::Result;
        capacity.within_deadline(async {
            let mut read = capacity.begin(pool).await?;
            let tx = read.transaction();
            access.lock_mutation_subject(tx).await?;
            access.lock_request_read_authority(tx).await?;
            if !gateway_requests::provider_result_is_current(&mut **tx, access.scope(), id, expires_at).await? {
                return Err(unavailable_provider_result());
            }
            read.finish().await?;
            Ok(())
        }).await
    }
}

fn unavailable_provider_result() -> ApiError {
    ApiError::NotFound("request result is unavailable or expired".into())
}

pub(super) fn decode_provider_result<T: DeserializeOwned>(
    runtime: &ProviderRuntime,
    id: &GatewayRequestId,
    payload: &[u8],
) -> ApiResult<T> {
    let invalid = || ApiError::Internal("could not read stored provider result".into());
    let decoded = runtime.payloads.open_result(id.as_str(), payload).ok_or_else(invalid)?;
    serde_json::from_slice(&decoded).map_err(|_| invalid())
}

pub async fn native_provider_result(
    pool: &db::PgPool,
    runtime: Option<&ProviderRuntime>,
    scope: RequestScope<'_>,
    id: &GatewayRequestId,
) -> ApiResult<NativeProviderResult> {
    let runtime = runtime.ok_or_else(unavailable_provider_result)?;
    let stored = super::read_capacity::result_read(pool, async |connection| {
        gateway_requests::provider_result(connection, scope, id).await?
            .ok_or_else(unavailable_provider_result)
    }).await?;
    let expires_at = stored.expires_at;
    if matches!(stored.adapter.as_str(), "fal_queue" | "kinovi_queue" | "connector_queue") {
        let result = decode_provider_result(runtime, id, &stored.payload)?;
        return Ok(NativeProviderResult::Media { result, expires_at });
    }
    let result = decode_provider_result(runtime, id, &stored.payload)?;
    Ok(NativeProviderResult::Chat(ProviderResultView {
        result,
        expires_at,
    }))
}

#[derive(Serialize, utoipa::ToSchema)]
pub struct RequestEvents {
    #[schema(value_type = String)]
    id: GatewayRequestId,
    events: Vec<TimelineEvent>,
}

impl RequestView {
    pub(super) fn estimated_usd_nanos(&self) -> Option<i64> {
        self.active_estimated_usd_nanos.or_else(|| self.quote.selected_candidate()
            .and_then(|candidate| candidate.estimated_usd_nanos))
    }

    pub(super) fn fixture_output(&self) -> bool {
        self.mock_result.is_some()
    }

    pub(super) fn accepted_at(&self) -> DateTime<Utc> {
        self.events[0].at
    }

    pub fn into_events(self) -> RequestEvents {
        RequestEvents {
            id: self.id,
            events: self.events,
        }
    }
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[schema(as = MockRequestResult)]
enum MockResult {
    Image {
        count: u16,
        aspect_ratio: String,
    },
    Video {
        duration_seconds: u16,
        aspect_ratio: String,
        resolution: String,
    },
    Audio {
        duration_seconds: u16,
        format: String,
    },
    Mesh {
        format: String,
    },
    Text {
        text: &'static str,
    },
}

impl TryFrom<RequestRow> for RequestView {
    type Error = ApiError;

    fn try_from(row: RequestRow) -> ApiResult<Self> {
        let quote = Quote::deserialize(&row.quote)
            .map_err(|_| ApiError::Internal("could not decode stored quote snapshot".into()))?;
        let prompt_cache_cost = super::prompt_cache_cost::recorded(&row, &quote);
        let mut events = vec![TimelineEvent {
            sequence: 1,
            kind: EventKind::Accepted,
            at: row.created_at,
        }];
        let mock = row.adapter == "mock";
        let image_usage = if row.adapter == "connector_queue" && row.completed_at.is_some()
            && matches!(quote.input.workload, Workload::Image { .. })
        {
            row.input_tokens.zip(row.output_tokens).and_then(|(input, output)| {
                super::image_usage::ImageTokenUsage::recorded(input, output, row.input_image_tokens, row.input_text_tokens)
            })
        } else {
            None
        };
        if let Some(at) = row.submitted_at {
            events.push(TimelineEvent {
                sequence: 2,
                kind: if mock {
                    EventKind::MockProviderSubmitted
                } else {
                    EventKind::ProviderSubmitStarted
                },
                at,
            });
        }
        if let (Some(unconfirmed), Some(callback)) = (
            row.provider_callback_recovered_from,
            row.provider_callback_reconciled_at.or(row.provider_callback_at),
        ) {
            events.push(TimelineEvent {
                sequence: 3,
                kind: EventKind::ProviderOutcomeUnconfirmed,
                at: unconfirmed,
            });
            events.push(TimelineEvent {
                sequence: 4,
                kind: EventKind::ProviderReconciled,
                at: callback,
            });
        }
        if let Some(from) = row.provider_recheck_unconfirmed_at {
            events.push(TimelineEvent {
                sequence: (events.len() + 1) as u8,
                kind: EventKind::ProviderOutcomeUnconfirmed,
                at: from,
            });
        }
        if let Some(at) = row.completed_at {
            events.push(TimelineEvent {
                sequence: (events.len() + 1) as u8,
                kind: if mock {
                    EventKind::MockProviderCompleted
                } else {
                    EventKind::ProviderCompleted
                },
                at,
            });
        }
        if let Some(at) = row.canceled_at {
            events.push(TimelineEvent {
                sequence: (events.len() + 1) as u8,
                kind: EventKind::Canceled,
                at,
            });
        }
        if let Some(at) = row.failed_at {
            events.push(TimelineEvent {
                sequence: (events.len() + 1) as u8,
                kind: EventKind::ProviderFailed,
                at,
            });
        }
        if let Some(at) = row.uncertain_at.filter(|at| Some(*at) != row.provider_recheck_unconfirmed_at) {
            events.push(TimelineEvent {
                sequence: (events.len() + 1) as u8,
                kind: EventKind::ProviderOutcomeUnconfirmed,
                at,
            });
        }
        let applied_aspect_ratio = quote
            .candidates
            .iter()
            .find(|candidate| Some(&candidate.offer_id) == quote.selected_offer_id.as_ref())
            .and_then(|candidate| candidate.applied_aspect_ratio.as_ref());
        let mock_result = row
            .completed_at
            .filter(|_| mock && !matches!(quote.input.workload, Workload::Inference { .. }))
            .map(|_| match &quote.input.workload {
                Workload::Image {
                    count,
                    aspect_ratio,
                    ..
                } => MockResult::Image {
                    count: *count,
                    aspect_ratio: applied_aspect_ratio.unwrap_or(aspect_ratio).clone(),
                },
                Workload::Video {
                    duration_seconds,
                    aspect_ratio,
                    resolution,
                    ..
                } => MockResult::Video {
                    duration_seconds: *duration_seconds,
                    aspect_ratio: applied_aspect_ratio.unwrap_or(aspect_ratio).clone(),
                    resolution: resolution.clone(),
                },
                Workload::Audio {
                    duration_seconds,
                    format,
                } => MockResult::Audio {
                    duration_seconds: *duration_seconds,
                    format: format.clone(),
                },
                Workload::Mesh { format } => MockResult::Mesh {
                    format: format.clone(),
                },
                Workload::Text { .. } => MockResult::Text {
                    text: "Simulated model output.",
                },
                Workload::Inference { .. } => unreachable!("inference is not a simulated workload"),
            });
        let active_model = quote.can_switch_models().then(|| super::catalog::public_model_id(&row.model).to_owned());
        Ok(Self {
            id: row.id,
            project_id: row.project_id,
            client_ref: row.client_ref,
            api_key_ref: row.api_key_ref,
            credential_id: row.credential_id,
            app_ref: row.app_ref,
            provider: row.provider,
            active_model,
            active_estimated_usd_nanos: row.fallback_estimate,
            cost_state: row.cost_state,
            webhook_subscription_id: row.webhook_subscription_id,
            status: row.status,
            can_cancel: row.can_cancel,
            dispatch_paused: row.dispatch_paused.then_some(true),
            client_budget: row.client_budget_revision.zip(row.client_budget_limit_usd_nanos)
                .map(|(revision, limit_usd_nanos)| AppliedClientBudget { revision, limit_usd_nanos }),
            correlation: row.trace_id.zip(row.admission_span_id).map(|(trace_id, admission_span_id)| TraceCorrelation {
                trace_id,
                admission_span_id,
                caller_trace_id: row.caller_trace_id,
                caller_span_id: row.caller_span_id,
            }),
            recheck: match (row.provider_recheck_requested_at, row.provider_recheck_deadline) {
                (Some(requested_at), Some(deadline)) => Some(ProviderRecheck::Pending { requested_at, deadline }),
                (Some(requested_at), None) => Some(ProviderRecheck::Finished { requested_at }),
                (None, _) => row.provider_recheck_available_until.map(|until| ProviderRecheck::Available { until }),
            },
            quote,
            provider_handle: row.provider_handle,
            mock_reported_usd_nanos: row.reported_usd_nanos,
            mock_result,
            content_removed_at: row.content_removed_at,
            upstream: (!mock).then_some(UpstreamView {
                credential_binding: row.provider_credential_binding_slot.filter(|_| row.adapter == "fal_queue"),
                adapter: row.adapter,
                requested_model: row.upstream_model,
                reported_model: row.reported_model,
                reported_provider: provider_label(row.reported_provider.as_deref()).map(str::to_owned),
                finish_reason: row.finish_reason,
                error_code: row.error_code,
                result_expires_at: row.result_expires_at,
                input_tokens: row.input_tokens,
                output_tokens: row.output_tokens,
                image_usage,
                reasoning_tokens: row.reasoning_tokens,
                cached_input_tokens: row.cached_input_tokens,
                cache_write_input_tokens: row.cache_write_input_tokens,
                prompt_cache_cost,
                response_healing: row.response_healing.as_deref().and_then(super::chat::response_healing::Outcome::parse),
                reported_usd_nanos: row.upstream_usd_nanos.map(|cost| cost.to_string()),
                provider_charge: match (row.charge_unit, row.charge_quantity, row.charge_observed_at) {
                    (Some(unit), Some(quantity), Some(observed_at)) => Some(ProviderChargeView { unit, quantity, observed_at }),
                    _ => None,
                },
                accepted_at: row.provider_accepted_at,
                result_observed_at: row.provider_result_observed_at,
                queue_state: row.provider_queue_state,
                callback_received_at: row.provider_callback_at,
                callback_recovered_from: row.provider_callback_recovered_from,
                callback_reconciled_at: row.provider_callback_reconciled_at,
                credential_version: row.provider_credential_version,
                credential_scope: row.organization_credential.map(|shared| {
                    if shared { "organization" } else { "project" }
                }),
                stream_started_at: row.stream_started_at,
                stream_detached_at: row.stream_detached_at,
            }),
            supplier_settlement: match (
                row.settlement_revision,
                row.settlement_amount,
                row.settlement_recorded_at,
            ) {
                (Some(revision), Some(amount), Some(recorded_at)) => Some(SupplierSettlement {
                    revision,
                    amount_usd_nanos: amount.to_string(),
                    recorded_at,
                }),
                _ => None,
            },
            events,
        })
    }
}
