use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    http::{header::{LOCATION, RETRY_AFTER}, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use chrono::{DateTime, Utc};
use db_queries::gateway_requests::RequestScope;
use ids::{GatewayProjectId, GatewayRequestId};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use crate::{error::{ApiError, ApiResult, GatewayError}, middleware::Caller, state::AppState};

use super::{
    access::{self, Access, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
    artifacts::{self, ArtifactBytes, DownloadCapacity, MediaOutput, MediaResult, ScopedDownload},
    capabilities::{AssetReference, InputKind, OperationInput, OperationKind, OutputFormat, OutputOptions},
    catalog::{public_model_id, valid_identifier, ModelCatalog, ModelQuote, Provider},
    catalog_refresh::CatalogStore,
    data_handling::DataRequirements,
    discovery::{self, MediaOfferFamily, ModelFilters, ModelOffers},
    handlers::{self, idempotency_key, parse_request_id, single_header},
    images::scoped_url,
    media::{self, MediaGateway},
    providers::ProviderRuntime,
    quote::{QuoteInput, Workload},
    quote_seals::QuoteSeals,
    read_capacity::{reserve_result_buffer, ReadCapacity},
    requests::{self, AcceptedRequest, AdmissionInput, CostState, NativeProviderResult, ProviderChargeView,
        QuoteSelection, RequestStatus, RequestView, SupplierSettlement},
    webhooks::WebhookConfig,
    CLIENT_REF, MAX_COST_NANOS,
};

pub(super) mod history;

pub(super) const MAX_BODY: usize = 32 * 1024;

#[derive(Clone, Copy, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum VideoOperation { TextToVideo, ImageToVideo }

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct VideoRequest {
    /// Catalog model, release alias, or "auto".
    model: String,
    #[schema(min_length = 1, max_length = 2048)]
    prompt: String,
    /// When omitted, the presence of inputs selects image-to-video.
    operation: Option<VideoOperation>,
    duration_seconds: u16,
    aspect_ratio: String,
    resolution: String,
    #[schema(maximum = 5000)]
    max_relative_error_bps: Option<u16>,
    /// Ordered private uploads or retained artifacts. Image-to-video requires a first frame.
    #[serde(default)]
    #[schema(max_items = 16)]
    input_references: Vec<AssetReference>,
    output: Option<OutputOptions>,
    /// Optional seed for a reviewed text-to-video offer. Use this field or output.seed.
    seed: Option<u32>,
    provider: Option<Provider>,
    preferred_providers: Option<Vec<Provider>>,
    data_requirements: Option<DataRequirements>,
    #[schema(minimum = 0, maximum = 1000000000000.0)]
    max_total_usd_nanos: Option<i64>,
    client_ref: Option<String>,
    app_ref: Option<String>,
    quote_id: Option<String>,
    #[serde(default)]
    dry_run: bool,
}

impl VideoRequest {
    fn admission(self, client: Option<String>, headers: &HeaderMap) -> ApiResult<AdmissionInput> {
        if !valid_identifier(&self.model) || self.model == "advise" || super::chat::is_chat_router(&self.model) {
            return Err(ApiError::BadRequest("choose a video model, release alias, or auto".into()));
        }
        if self.prompt.contains('\0') {
            return Err(ApiError::BadRequest("video prompt must not contain a NUL character".into()));
        }
        if let Some(quote) = self.quote_id.as_deref() {
            if self.dry_run {
                return Err(ApiError::BadRequest("omit quote_id in a dry run".into()));
            }
            if !super::quote_seals::is_sealed(quote) || !super::quote_seals::valid_id(quote) {
                return Err(ApiError::BadRequest("supply a valid signed video quote".into()));
            }
        }
        let operation = self.operation.unwrap_or_else(|| if self.input_references.is_empty() {
            VideoOperation::TextToVideo
        } else {
            VideoOperation::ImageToVideo
        });
        let kind = match operation {
            VideoOperation::TextToVideo if self.input_references.is_empty() => OperationKind::TextToVideo,
            VideoOperation::TextToVideo => return Err(ApiError::BadRequest("text-to-video requires an empty input_references list".into())),
            VideoOperation::ImageToVideo => {
                let first = self.input_references.iter().filter(|asset| asset.kind == InputKind::FirstFrame).count();
                let last = self.input_references.iter().filter(|asset| asset.kind == InputKind::LastFrame).count();
                if first != 1 || last > 1 || self.input_references.len() > 16 || self.input_references.iter().any(|asset| {
                    !matches!(asset.kind, InputKind::FirstFrame | InputKind::LastFrame | InputKind::ReferenceImage
                        | InputKind::ReferenceAudio | InputKind::ReferenceVideo)
                }) {
                    return Err(ApiError::BadRequest("image-to-video requires one scoped first frame and allowed reference roles".into()));
                }
                OperationKind::ImageToVideo
            }
        };
        let mut input = OperationInput::new(kind);
        input.assets = self.input_references;
        input.output = self.output.unwrap_or_default();
        if self.seed.is_some() && input.output.seed.is_some() {
            return Err(ApiError::BadRequest("supply seed or output.seed once".into()));
        }
        input.output.seed = self.seed.or(input.output.seed);
        if input.output.format.is_some_and(|format| format != OutputFormat::Mp4) {
            return Err(ApiError::BadRequest("video output format must be mp4".into()));
        }
        input.output.format = Some(OutputFormat::Mp4);
        let header_cost = single_header(headers, MAX_COST_NANOS)?;
        if header_cost.is_some() && self.max_total_usd_nanos.is_some() {
            return Err(ApiError::BadRequest("supply only one estimated cost cap".into()));
        }
        let header_cost = header_cost.map(str::parse::<i64>).transpose()
            .map_err(|_| ApiError::BadRequest("invalid nano-USD cost cap".into()))?;
        let app_ref = matched_selector("app_ref", [self.app_ref.as_deref(), single_header(headers, requests::APP_REF)?])?;
        Ok(AdmissionInput {
            selection: self.quote_id.map_or(QuoteSelection::Automatic, QuoteSelection::DeclaredMedia),
            pinned_offer_id: None,
            input: QuoteInput {
                model: public_model_id(&self.model).to_owned(),
                workload: Workload::Video { duration_seconds: self.duration_seconds, aspect_ratio: self.aspect_ratio,
                    resolution: self.resolution, max_relative_error_bps: self.max_relative_error_bps },
                provider: self.provider, preferred_providers: self.preferred_providers,
                max_total_usd_nanos: self.max_total_usd_nanos.or(header_cost),
                offer_thresholds: None, fallback_offer_ids: Vec::new(), min_quality: None, min_usage_accounts: None,
                data_requirements: self.data_requirements, operation: Some(input),
                reasoning_effort: None, reasoning_max_tokens: None, coding_benchmark: None, service_tier: Default::default(),
            },
            client_ref: client, app_ref, webhook_subscription_id: None, messages: None,
            image_prompt: None, video_prompt: Some(self.prompt), audio_prompt: None, mesh_prompt: None,
            chat_options: Default::default(), chat_parameters: Default::default(), inference: None, stream: false,
        })
    }
}

fn matched_selector<const N: usize>(name: &str, values: [Option<&str>; N]) -> ApiResult<Option<String>> {
    let mut provided = values.into_iter().flatten();
    let first = provided.next();
    if provided.any(|value| Some(value) != first) {
        return Err(ApiError::BadRequest(format!("{name} must match across the supplied selectors")));
    }
    Ok(first.map(str::to_owned))
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct VideoScope {
    account_id: Option<String>,
    project_id: Option<String>,
    client_ref: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = VideoGenerationReceipt)]
pub(super) struct VideoReceipt {
    #[serde(flatten)]
    request: AcceptedRequest,
    video_url: String,
}

#[derive(Serialize, ToSchema)]
#[serde(untagged)]
#[allow(dead_code)]
enum VideoPreviewOrReplay { Quote(ModelQuote), Replay(VideoReceipt) }

#[utoipa::path(
    post, path = "/v1/videos", operation_id = "submitVideoGeneration", tag = "media",
    summary = "Preview or admit private asynchronous video generation",
    description = "Create a text or scoped image-to-video request. Set dry_run for a signed estimate. Replay an accepted submission using the original Idempotency-Key and body. Follow Location to poll.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(VideoScope, ("Idempotency-Key" = Option<String>, Header, description = "Required outside dry runs."),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Client scope. Match any query or body client_ref."),
        ("X-TokenCraft-Max-Cost-Nanos" = Option<String>, Header, description = "Optional nano-USD estimate cap, in place of max_total_usd_nanos.")),
    request_body = VideoRequest,
    responses(
        (status = 202, description = "Video request accepted.", body = VideoReceipt,
            headers(("Location" = String, description = "Scoped video status URL."), ("TokenCraft-Request-Id" = String, description = "Durable request ID."))),
        (status = 200, description = "Signed preview or matching receipt.", body = VideoPreviewOrReplay),
        (status = 409, description = "Quote changed or the idempotency key has a different intent.", body = GatewayError),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn submit(
    State(state): State<AppState>,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    Extension(seals): Extension<Arc<QuoteSeals>>,
    Extension(providers): Extension<Option<Arc<ProviderRuntime>>>,
    Extension(webhooks): Extension<Option<Arc<WebhookConfig>>>,
    Extension(reads): Extension<ReadCapacity>,
    caller: GatewayCaller,
    Query(query): Query<VideoScope>,
    headers: HeaderMap,
    Json(body): Json<VideoRequest>,
) -> ApiResult<Response> {
    let client = matched_selector("client_ref", [query.client_ref.as_deref(), body.client_ref.as_deref(), single_header(&headers, CLIENT_REF)?])?;
    let session = matches!(&caller, GatewayCaller::Account(Caller::Session(_)));
    let access = access::resolve(&state, caller, ScopeQuery { account_id: query.account_id, project_id: query.project_id },
        Permission::SubmitRequests).await?;
    let scope = access.for_client(client.as_deref())?;
    let dry_run = body.dry_run;
    let admission = body.admission(client.clone(), &headers)?;
    if dry_run {
        requests::validate_app_ref(admission.app_ref.as_deref())?;
        let gateway = MediaGateway { app: state, catalog, quote_seals: seals, providers, webhooks, read_capacity: reads };
        return Ok(Json(media::preview(&gateway, &access, admission, headers).await?).into_response());
    }
    let (mut accepted, replay) = requests::submit(&state.pool, &catalog, webhooks.as_deref(), providers.as_deref(),
        Some(&seals), &access, idempotency_key(&headers)?, admission).await?;
    let video_url = scoped_url(format!("/v1/videos/{}", accepted.id), scope, session, client.as_deref());
    accepted.status_url = scoped_url(accepted.status_url, scope, session, None);
    let (status, mut headers, Json(request)) = handlers::receipt(accepted, replay)?;
    headers.insert(LOCATION, HeaderValue::from_str(&video_url).map_err(|_| ApiError::Internal("invalid video location".into()))?);
    Ok((status, headers, Json(VideoReceipt { request, video_url })).into_response())
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum VideoContentStatus { Available, Unavailable }

#[derive(Serialize, ToSchema)]
struct VideoJob {
    #[schema(value_type = String)]
    id: GatewayRequestId,
    #[schema(value_type = String)]
    project_id: GatewayProjectId,
    #[schema(schema_with = requests::request_status_schema)]
    status: RequestStatus,
    model: String,
    provider: String,
    created: i64,
    status_url: String,
    client_ref: Option<String>,
    app_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    operation: Option<VideoOperation>,
    duration_seconds: u16,
    resolution: String,
    requested_aspect_ratio: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    applied_aspect_ratio: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    requested_seed: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    estimated_usd_nanos: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider_reported_usd_nanos: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider_charge: Option<ProviderChargeView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    supplier_settlement: Option<SupplierSettlement>,
    #[schema(schema_with = requests::request_cost_state_schema)]
    cost_state: CostState,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<String>,
}

impl VideoJob {
    fn project(request: RequestView, scope: RequestScope<'_>, session: bool) -> ApiResult<Self> {
        let Workload::Video { duration_seconds, aspect_ratio, resolution, .. } = &request.quote.input.workload else {
            return Err(ApiError::Internal("video history contained a different workload".into()));
        };
        let operation = request.quote.input.operation.as_ref().and_then(|operation| match operation.kind {
            OperationKind::TextToVideo => Some(VideoOperation::TextToVideo),
            OperationKind::ImageToVideo => Some(VideoOperation::ImageToVideo),
            _ => None,
        });
        let created = request.accepted_at().timestamp();
        let estimated_usd_nanos = request.estimated_usd_nanos().map(|amount| amount.to_string());
        let status_url = scoped_url(format!("/v1/requests/{}", request.id), scope, session, None);
        let (provider_reported_usd_nanos, provider_charge, error_code) = request.upstream
            .map(|value| (value.reported_usd_nanos, value.provider_charge, value.error_code)).unwrap_or_default();
        Ok(Self {
            id: request.id, project_id: scope.project.clone(), status: request.status,
            model: request.quote.selected_model().to_owned(), provider: request.provider, created, status_url,
            client_ref: request.client_ref, app_ref: request.app_ref, operation, duration_seconds: *duration_seconds,
            resolution: resolution.clone(), requested_aspect_ratio: aspect_ratio.clone(),
            applied_aspect_ratio: request.quote.selected_candidate().and_then(|candidate| candidate.applied_aspect_ratio.clone()),
            requested_seed: request.quote.selected_candidate().and_then(|candidate| candidate.applied_output.seed),
            estimated_usd_nanos, provider_reported_usd_nanos, provider_charge, error_code,
            supplier_settlement: request.supplier_settlement, cost_state: request.cost_state,
        })
    }
}

#[derive(Serialize, ToSchema)]
#[schema(as = VideoGeneration)]
pub(super) struct VideoView {
    #[serde(flatten)]
    job: VideoJob,
    #[serde(skip_serializing_if = "Option::is_none")]
    content_status: Option<VideoContentStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    video: Option<MediaOutput>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_at: Option<DateTime<Utc>>,
}

async fn read_request(
    state: &AppState, caller: GatewayCaller, raw: &str, headers: &HeaderMap, query: VideoScope,
) -> ApiResult<(Access, RequestView, bool)> {
    let session = matches!(&caller, GatewayCaller::Account(Caller::Session(_)));
    let client = matched_selector("client_ref", [query.client_ref.as_deref(), single_header(headers, CLIENT_REF)?])?;
    let access = access::resolve(state, caller, ScopeQuery { account_id: query.account_id, project_id: query.project_id },
        Permission::ReadRequests).await?;
    let scope = access.for_client(client.as_deref())?;
    let id = parse_request_id(raw)?;
    let request = requests::read_status(&state.pool, scope, &id).await?;
    if !matches!(request.quote.input.workload, Workload::Video { .. }) {
        return Err(ApiError::NotFound("video request not found".into()));
    }
    Ok((access, request, session))
}

async fn video_result(
    state: &AppState, scope: RequestScope<'_>, id: &GatewayRequestId, authority: &Access,
    providers: Option<&ProviderRuntime>,
) -> ApiResult<(MediaOutput, DateTime<Utc>)> {
    let value = requests::native_provider_result(&state.pool, providers, scope, id).await?;
    value.confirm_current(&state.pool, authority, id).await?;
    match value {
        NativeProviderResult::Media { result: MediaResult::Video { video }, expires_at } => Ok((video, expires_at)),
        _ => Err(ApiError::Internal("video result has an unexpected type".into())),
    }
}

#[utoipa::path(
    get, path = "/v1/videos/{id}", operation_id = "getVideoGeneration", tag = "media",
    summary = "Poll video status, cost and verified output metadata",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(VideoScope, ("id" = String, Path, description = "Durable video request ID.")),
    responses(
        (status = 200, description = "Durable status. Successful requests include content availability.", body = VideoView,
            headers(("Retry-After" = u8, description = "Seconds to wait before polling a queued or running request."))),
        (status = 304, description = "The authorized video view has not changed."),
        (status = 404, description = "No video request exists in scope.", body = GatewayError),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn get(
    State(state): State<AppState>,
    Extension(providers): Extension<Option<Arc<ProviderRuntime>>>,
    caller: GatewayCaller,
    Path(raw): Path<String>,
    Query(query): Query<VideoScope>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let (access, request, session) = read_request(&state, caller, &raw, &headers, query).await?;
    let id = &request.id;
    let scope = access.for_client(request.client_ref.as_deref())?;
    let current = ReadRecheck { state: &state, headers: headers.clone() }.authorize(scope, Permission::ReadRequests).await?;
    current.confirm_read_scope(scope)?;
    let _permit = (request.status == RequestStatus::Succeeded).then(reserve_result_buffer).transpose()?;
    let (video, expires_at, content_status) = if request.status == RequestStatus::Succeeded {
        match video_result(&state, scope, id, &current, providers.as_deref()).await {
            Ok((video, expires_at)) => {
                let url = scoped_url(format!("/v1/videos/{id}/content"), scope, session, scope.client_ref);
                (Some(video.with_video_url(url)?), Some(expires_at), Some(VideoContentStatus::Available))
            }
            Err(ApiError::NotFound(_)) => (None, None, Some(VideoContentStatus::Unavailable)),
            Err(error) => return Err(error),
        }
    } else {
        (None, None, None)
    };
    let status = request.status;
    let scope = access.for_client(None)?;
    let job = VideoJob::project(request, scope, session)?;
    let view = VideoView { job, content_status, video, expires_at };
    super::polling::status_response(&headers, status, &view)
}

#[utoipa::path(
    get, path = "/v1/videos/{id}/content", operation_id = "downloadVideoGeneration", tag = "media",
    summary = "Download a private verified MP4",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(VideoScope, ("id" = String, Path, description = "Durable video request ID.")),
    responses(
        (status = 200, description = "Verified stored video bytes.", body = ArtifactBytes, content_type = "video/mp4",
            headers(("X-TokenCraft-Content-Sha256" = String, description = "SHA-256 of the verified output bytes."))),
        (status = 404, description = "No video request exists in scope.", body = GatewayError),
        (status = 409, description = "A verified video is not yet available for this request.", body = GatewayError),
        (status = 410, description = "The successful output expired or was removed.", body = GatewayError),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn content(
    State(state): State<AppState>,
    Extension(providers): Extension<Option<Arc<ProviderRuntime>>>,
    Extension(capacity): Extension<DownloadCapacity>,
    caller: GatewayCaller,
    Path(raw): Path<String>,
    Query(query): Query<VideoScope>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let (access, request, _) = read_request(&state, caller, &raw, &headers, query).await?;
    let scope = access.for_client(request.client_ref.as_deref())?;
    let current = ReadRecheck { state: &state, headers }.authorize(scope, Permission::ReadRequests).await?;
    current.confirm_read_scope(scope)?;
    if request.status != RequestStatus::Succeeded {
        let pending = matches!(request.status, RequestStatus::Queued | RequestStatus::Running);
        let code = if pending { "video_result_pending" } else { "video_result_unavailable" };
        let mut response = (StatusCode::CONFLICT, Json(GatewayError::new(code,
            "No video content is available. Follow the video status URL to inspect this request."))).into_response();
        if pending { response.headers_mut().insert(RETRY_AFTER, HeaderValue::from_static("1")); }
        return Ok(response);
    }
    let _permit = reserve_result_buffer()?;
    let result = async {
        let (video, _) = video_result(&state, scope, &request.id, &current, providers.as_deref()).await?;
        artifacts::download_video(ScopedDownload { pool: &state.pool, scope, runtime: providers.as_deref(), request: &request.id, slot: 0 },
            &video, &capacity, &current).await
    }.await;
    match result {
        Err(ApiError::NotFound(_)) => Ok((StatusCode::GONE, Json(GatewayError::new("video_result_unavailable",
            "The verified video output is unavailable or expired."))).into_response()),
        response => response,
    }
}

#[utoipa::path(
    get, path = "/v1/videos/models", operation_id = "listVideoModels", tag = "media",
    summary = "Discover scoped video models and supported operation profiles",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])), params(ScopeQuery),
    responses((status = 200, description = "Video models with offer-scoped operation profiles.", body = ModelCatalog),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn models(
    State(state): State<AppState>, Extension(catalog): Extension<Arc<CatalogStore>>,
    caller: GatewayCaller, Query(scope): Query<ScopeQuery>, headers: HeaderMap,
) -> ApiResult<Json<ModelCatalog>> {
    let filters = ModelFilters::for_video_api();
    let (models, _) = handlers::scoped_model_catalog(&state, &catalog, caller, scope, &filters, headers).await?;
    Ok(Json(models))
}

#[utoipa::path(
    get, path = "/v1/videos/models/{model}/endpoints", operation_id = "listVideoEndpoints", tag = "media",
    summary = "Inspect scoped video offers and configured rates",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(ScopeQuery, ("model" = String, Path, description = "Catalog model or release alias.")),
    responses(
        (status = 200, description = "Scoped video offers and configured constraints. Use a quote to verify current availability.", body = ModelOffers),
        (status = 404, description = "No video offers are visible for this model.", body = GatewayError),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn endpoints(
    State(state): State<AppState>, Extension(catalog): Extension<Arc<CatalogStore>>,
    caller: GatewayCaller, Path(model): Path<String>, Query(scope): Query<ScopeQuery>, headers: HeaderMap,
) -> ApiResult<Json<ModelOffers>> {
    discovery::project_model_offers(&state, &catalog, caller, model, scope, headers, Some(MediaOfferFamily::Video)).await
}
