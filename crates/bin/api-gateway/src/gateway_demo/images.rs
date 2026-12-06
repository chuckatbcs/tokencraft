use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    http::{header::LOCATION, HeaderMap, HeaderValue, StatusCode},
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
    access::{self, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
    artifacts::{MediaOutput, MediaResult},
    capabilities::{AssetReference, Feature, ImageBackground, InputKind, OperationInput, OperationKind, OutputOptions},
    catalog::{public_model_id, valid_identifier, ModelCatalog, ModelQuote, Provider},
    catalog_refresh::CatalogStore,
    data_handling::DataRequirements,
    discovery::{self, ModelFilters, ModelOffers},
    handlers::{self, idempotency_key, parse_request_id},
    media::{self, MediaGateway},
    providers::ProviderRuntime,
    quote::{QuoteInput, Workload},
    quote_seals::QuoteSeals,
    read_capacity::ReadCapacity,
    requests::{self, AcceptedRequest, AdmissionInput, CostState, NativeProviderResult, ProviderChargeView, QuoteSelection, RequestStatus, SupplierSettlement},
    webhooks::WebhookConfig,
};

pub(super) const MAX_BODY: usize = 32 * 1024;

#[derive(Clone, Copy, Default, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum ImageOperation {
    #[default]
    TextToImage,
    ImageEdit,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct ImageRequest {
    /// Catalog model or release alias. Use "auto" to use project model selection.
    model: String,
    /// Image brief, up to 4000 UTF-8 bytes.
    #[schema(min_length = 1, max_length = 4000)]
    prompt: String,
    /// Defaults to text_to_image. Use image_edit with a scoped source image.
    operation: Option<ImageOperation>,
    /// Number of images, subject to offer limits. Defaults to one.
    #[schema(minimum = 1, maximum = 8)]
    n: Option<u16>,
    /// Requested ratio, such as "4:3". Defaults to "1:1".
    aspect_ratio: Option<String>,
    /// Allowed relative ratio error in basis points. Defaults to the project setting.
    #[schema(maximum = 5000)]
    max_relative_error_bps: Option<u16>,
    /// Scoped uploads or retained artifacts. Remote URLs are not accepted.
    #[serde(default)]
    #[schema(max_items = 16)]
    input_references: Vec<AssetReference>,
    /// Output format, quality, dimensions, style, and background declared by the selected offer.
    output: Option<OutputOptions>,
    /// Request live partial PNGs on an eligible single-image text-to-image offer.
    #[serde(default)]
    preview: bool,
    preferred_providers: Option<Vec<Provider>>,
    data_requirements: Option<DataRequirements>,
    #[schema(minimum = 0, maximum = 1000000000000.0)]
    max_total_usd_nanos: Option<i64>,
    client_ref: Option<String>,
    app_ref: Option<String>,
    /// Signed quote from a dry run with the same operation and workload.
    quote_id: Option<String>,
    #[serde(default)]
    dry_run: bool,
}

impl ImageRequest {
    fn admission(self, client_ref: Option<String>) -> ApiResult<AdmissionInput> {
        if !valid_identifier(&self.model) || self.model == "advise" || super::chat::is_chat_router(&self.model) {
            return Err(ApiError::BadRequest("choose an image model, release alias, or auto".into()));
        }
        if self.prompt.contains('\0') {
            return Err(ApiError::BadRequest("image prompt must not contain a NUL character".into()));
        }
        match self.quote_id.as_deref() {
            Some(_) if self.dry_run => return Err(ApiError::BadRequest("omit quote_id in a dry run".into())),
            Some(id) if !super::quote_seals::is_sealed(id) || !super::quote_seals::valid_id(id) => {
                return Err(ApiError::BadRequest("supply a valid signed image quote".into()));
            }
            _ => ()
        }
        let operation = match self.operation.unwrap_or_default() {
            ImageOperation::TextToImage => OperationKind::TextToImage,
            ImageOperation::ImageEdit => OperationKind::ImageEdit,
        };
        let editing = operation == OperationKind::ImageEdit;
        if self.input_references.len() > 16 || self.input_references.iter().any(|asset| {
            asset.kind != InputKind::ReferenceImage
                && !(editing && matches!(asset.kind, InputKind::SourceImage | InputKind::Mask))
        }) || (editing && !self.input_references.iter().any(|asset| asset.kind == InputKind::SourceImage)) {
            return Err(ApiError::BadRequest("supply only image references and include a scoped source image for an edit".into()));
        }
        let mut input = OperationInput::new(operation);
        input.assets = self.input_references;
        input.output = self.output.unwrap_or_default();
        if self.preview {
            input.features.insert(Feature::ImagePreviews);
        }
        Ok(AdmissionInput {
            selection: self.quote_id.map_or(QuoteSelection::Automatic, QuoteSelection::DeclaredMedia),
            pinned_offer_id: None,
            input: QuoteInput {
                model: public_model_id(&self.model).to_owned(),
                workload: Workload::Image {
                    count: self.n.unwrap_or(1), aspect_ratio: self.aspect_ratio.unwrap_or_else(|| "1:1".into()),
                    max_relative_error_bps: self.max_relative_error_bps,
                },
                provider: None, preferred_providers: self.preferred_providers, max_total_usd_nanos: self.max_total_usd_nanos,
                offer_thresholds: None, fallback_offer_ids: Vec::new(), min_quality: None, min_usage_accounts: None,
                data_requirements: self.data_requirements, operation: Some(input),
                reasoning_effort: None, reasoning_max_tokens: None, coding_benchmark: None, service_tier: Default::default(),
            },
            client_ref, app_ref: self.app_ref, webhook_subscription_id: None, messages: None,
            image_prompt: Some(self.prompt), video_prompt: None, audio_prompt: None, mesh_prompt: None,
            chat_options: Default::default(), chat_parameters: Default::default(), inference: None, stream: false,
        })
    }
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct ImageScope {
    account_id: Option<String>,
    project_id: Option<String>,
    client_ref: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = ImageGenerationReceipt)]
pub(super) struct ImageReceipt {
    #[serde(flatten)]
    request: AcceptedRequest,
    image_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview_url: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[serde(untagged)]
#[allow(dead_code)]
enum ImagePreviewOrReplay {
    Quote(ModelQuote),
    Replay(ImageReceipt),
}

#[utoipa::path(
    post, path = "/v1/images", operation_id = "submitImageGeneration", tag = "media",
    summary = "Preview or admit an image generation or edit",
    description = "Preview a signed estimate with dry_run. On submission, retain the same Idempotency-Key and body for retries. Accepted requests continue asynchronously. Follow Location to poll private image results.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(ImageScope, ("Idempotency-Key" = Option<String>, Header, description = "Required outside dry runs.")),
    request_body = ImageRequest,
    responses(
        (status = 200, description = "Signed preview or original admission receipt.", body = ImagePreviewOrReplay),
        (status = 202, description = "Image operation admitted.", body = ImageReceipt,
            headers(("Location" = String, description = "Scoped image status and result URL."),
                    ("TokenCraft-Request-Id" = String, description = "Durable request identifier."))),
        (status = 409, description = "Quote changed or the idempotency key has another intent.", body = GatewayError),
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
    Query(query): Query<ImageScope>,
    headers: HeaderMap,
    Json(body): Json<ImageRequest>,
) -> ApiResult<Response> {
    if let (Some(query), Some(body)) = (&query.client_ref, &body.client_ref) {
        if query != body {
            return Err(ApiError::BadRequest("client_ref must match across the query and request".into()));
        }
    }
    let session = matches!(&caller, GatewayCaller::Account(Caller::Session(_)));
    let access = access::resolve(&state, caller, ScopeQuery { account_id: query.account_id, project_id: query.project_id },
                                 Permission::SubmitRequests).await?;
    let client = query.client_ref.or_else(|| body.client_ref.clone());
    let dry_run = body.dry_run;
    let previews = body.preview;
    let admission = body.admission(client.clone())?;
    if dry_run {
        let gateway = MediaGateway { app: state, catalog, quote_seals: seals, providers, webhooks, read_capacity: reads };
        return Ok(Json(media::preview(&gateway, &access, admission, headers).await?).into_response());
    }
    let (mut accepted, replay) = requests::submit(&state.pool, &catalog, webhooks.as_deref(), providers.as_deref(),
                                                  Some(&seals), &access, idempotency_key(&headers)?, admission).await?;
    let scope = access.scope();
    let image_url = scoped_url(format!("/v1/images/{}", accepted.id), scope, session, client.as_deref());
    let preview_url = previews
        .then(|| scoped_url(format!("/v1/images/{}/preview", accepted.id), scope, session, client.as_deref()));
    accepted.status_url = scoped_url(accepted.status_url, scope, session, None);
    let (status, mut response_headers, Json(request)) = handlers::receipt(accepted, replay)?;
    response_headers.insert(LOCATION, HeaderValue::from_str(&image_url)
        .map_err(|_| ApiError::Internal("invalid image location".into()))?);
    Ok((status, response_headers, Json(ImageReceipt { request, image_url, preview_url })).into_response())
}

pub(super) fn scoped_url(mut url: String, scope: RequestScope<'_>, session: bool, client: Option<&str>) -> String {
    if session {
        url.push_str(&format!("?account_id={}&project_id={}", scope.account, scope.project));
    }
    if let Some(client) = client {
        url.push_str(&format!("{}client_ref={client}", if session { '&' } else { '?' }));
    }
    url
}

#[derive(Serialize, ToSchema)]
#[schema(as = ImageGeneration)]
pub(super) struct ImageView {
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
    #[serde(skip_serializing_if = "Option::is_none")]
    data: Option<Vec<MediaOutput>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_at: Option<DateTime<Utc>>,
    /// Verified background when the completed image used a declared mode.
    #[serde(skip_serializing_if = "Option::is_none")]
    background: Option<ImageBackground>,
    #[serde(skip_serializing_if = "Option::is_none")]
    estimated_usd_nanos: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider_reported_usd_nanos: Option<String>,
    /// Token counts from the verified supplier completion, when reported.
    #[serde(skip_serializing_if = "Option::is_none")]
    usage: Option<super::image_usage::ImageTokenUsage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider_charge: Option<ProviderChargeView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    supplier_settlement: Option<SupplierSettlement>,
    #[schema(schema_with = requests::request_cost_state_schema)]
    cost_state: CostState,
    #[serde(skip_serializing_if = "Option::is_none")]
    error_code: Option<String>,
}

#[utoipa::path(
    get, path = "/v1/images/{id}", operation_id = "getImageGeneration", tag = "media",
    summary = "Read image status, verified output references, and cost evidence",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(("id" = String, Path, description = "Durable image request ID."), ImageScope),
    responses(
        (status = 200, description = "Image lifecycle and retained reference metadata.", body = ImageView),
        (status = 304, description = "The authorized result view has not changed."),
        (status = 404, description = "Image operation does not exist in this scope.", body = GatewayError),
        (status = 410, description = "Image output was removed or expired.", body = GatewayError),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn get(
    State(state): State<AppState>,
    Extension(providers): Extension<Option<Arc<ProviderRuntime>>>,
    caller: GatewayCaller,
    Path(raw): Path<String>,
    Query(query): Query<ImageScope>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let session = matches!(&caller, GatewayCaller::Account(Caller::Session(_)));
    let access = access::resolve(&state, caller, ScopeQuery { account_id: query.account_id, project_id: query.project_id },
                                 Permission::ReadRequests).await?;
    let scope = access.for_client(query.client_ref.as_deref())?;
    let id = parse_request_id(&raw)?;
    let request = requests::read_status(&state.pool, scope, &id).await?;
    if !matches!(request.quote.input.workload, Workload::Image { .. }) {
        return Err(ApiError::NotFound("image request not found".into()));
    }
    let actual = RequestScope { client_ref: request.client_ref.as_deref(), ..scope };
    let recheck = ReadRecheck { state: &state, headers: headers.clone() };
    let _permit = (request.status == RequestStatus::Succeeded).then(super::read_capacity::reserve_result_buffer).transpose()?;
    let (data, expires_at) = if request.status == RequestStatus::Succeeded {
        let stored = requests::native_provider_result(&state.pool, providers.as_deref(), actual, &id).await;
        let current = recheck.authorize(actual, Permission::ReadRequests).await?;
        current.confirm_read_scope(actual)?;
        let loaded = async {
            let stored = stored?;
            stored.confirm_current(&state.pool, &current, &id).await?;
            Ok(stored)
        }.await;
        match loaded {
            Ok(NativeProviderResult::Media { result: MediaResult::Images { images }, expires_at }) => {
                let query = scoped_url(String::new(), scope, session, None);
                let images = images.into_iter().map(|image| image.with_request_artifact_url(&id, &query))
                    .collect::<ApiResult<Vec<_>>>()?;
                (Some(images), Some(expires_at))
            }
            Ok(_) => return Err(ApiError::Internal("image result has an unexpected type".into())),
            Err(ApiError::NotFound(_)) => return Ok((StatusCode::GONE,
                Json(GatewayError::new("image_result_unavailable", "The verified image result is unavailable or expired."))).into_response()),
            Err(error) => return Err(error),
        }
    } else {
        recheck.confirm(actual, Permission::ReadRequests).await?;
        (None, None)
    };
    let created = request.accepted_at().timestamp();
    let background = request.quote.selected_candidate()
        .filter(|_| data.is_some()).and_then(|candidate| candidate.applied_output.background);
    let estimated_usd_nanos = request.estimated_usd_nanos().map(|amount| amount.to_string());
    let (provider_reported_usd_nanos, provider_charge, error_code, usage) = request.upstream
        .map(|value| (value.reported_usd_nanos, value.provider_charge, value.error_code, value.image_usage)).unwrap_or_default();
    let response = ImageView {
        status_url: scoped_url(format!("/v1/requests/{id}"), scope, session, None),
        id, project_id: scope.project.clone(), status: request.status, model: request.quote.selected_model().to_owned(),
        provider: request.provider, created, data, expires_at, background, estimated_usd_nanos,
        provider_reported_usd_nanos, provider_charge, supplier_settlement: request.supplier_settlement,
        cost_state: request.cost_state, error_code, usage,
    };
    super::polling::status_response(&headers, response.status, &response)
}

#[utoipa::path(
    get, path = "/v1/images/models", operation_id = "listImageModels", tag = "media",
    summary = "Discover project image models and their operation profiles",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(ScopeQuery),
    responses(
        (status = 200, description = "Image models and allowed input, output, count and ratio combinations.", body = ModelCatalog),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn models(
    State(state): State<AppState>,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    caller: GatewayCaller,
    Query(scope): Query<ScopeQuery>,
    headers: HeaderMap,
) -> ApiResult<Json<ModelCatalog>> {
    let filters = ModelFilters::for_image_api();
    let (models, _) = handlers::scoped_model_catalog(&state, &catalog, caller, scope, &filters, headers).await?;
    Ok(Json(models))
}

#[utoipa::path(
    get, path = "/v1/images/models/{model}/endpoints", operation_id = "listImageEndpoints", tag = "media",
    summary = "Read per-offer image capabilities and configured prices",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(("model" = String, Path, description = "Catalog image model or release alias."), ScopeQuery),
    responses(
        (status = 200, description = "Project-visible image endpoints and offer rates. Use a quote for current availability.", body = ModelOffers),
        (status = 404, description = "No image endpoints are visible for the model.", body = GatewayError),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn endpoints(
    State(state): State<AppState>,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    caller: GatewayCaller,
    Path(model): Path<String>,
    Query(scope): Query<ScopeQuery>,
    headers: HeaderMap,
) -> ApiResult<Json<ModelOffers>> {
    discovery::project_model_offers(&state, &catalog, caller, model, scope, headers, Some(discovery::MediaOfferFamily::Image)).await
}
