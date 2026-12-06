use std::sync::Arc;

use axum::{
    extract::{rejection::QueryRejection, Path, Query, State},
    http::{header::{LOCATION, RETRY_AFTER}, HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
    Extension, Json,
};
use db_queries::gateway_requests::{
    chat_streams::{self, ContentAvailability},
    RequestScope,
};
use ids::{GatewayProjectId, GatewayRequestId};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use crate::{error::ApiError, state::AppState};
use crate::gateway_demo::{
    access::{self, Access, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
    catalog::public_model_id,
    handlers::parse_request_id,
    images::scoped_url,
    providers::ProviderRuntime,
    read_capacity,
    request_metadata::{self, RequestMetadata},
    requests::{self, AcceptedRequest, EventKind, RequestStatus, RequestView},
    service_tier::ServiceTier,
    CLIENT_REF, REQUEST_ID_HEADER,
};
use super::{
    incomplete_details, response_id, ChatError, ChatErrorResponse, CompletionOutput, Envelope,
    IncompleteDetails, OutputItem, TokenUsage, Usage,
};
use super::super::{header, request_headers, routing_metadata, supported_finish_reason, RESOLVED_PRESET, SERVICE_TIER_HEADER};

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(crate) struct ResponseScope {
    /// Required for a signed-in session.
    account_id: Option<String>,
    /// Match the selected project. Bearer keys use their bound project.
    project_id: Option<String>,
    /// Exact authorized client. Match the header when both are supplied.
    client_ref: Option<String>,
}

pub(super) fn scope_error(_: QueryRejection) -> ChatError {
    ChatError::new(StatusCode::BAD_REQUEST, "invalid_scope", "Supply a valid response scope.")
}

pub(super) struct BackgroundAccess {
    access: Access,
    client: Option<String>,
}

impl BackgroundAccess {
    async fn resolve(state: &AppState, query: ResponseScope, headers: &HeaderMap, permission: Permission) -> Result<Self, ChatError> {
        let header_client = header(headers, CLIENT_REF)?;
        if query.client_ref.as_deref().zip(header_client).is_some_and(|(query, header)| query != header) {
            return Err(ChatError::parameter(
                "conflicting_parameters", "client_ref must match the client header.", "client_ref",
            ));
        }
        let caller = GatewayCaller::authenticate(headers, state).await?;
        let access = access::resolve(state, caller, ScopeQuery { account_id: query.account_id, project_id: query.project_id }, permission).await?;
        let client = query.client_ref.or_else(|| header_client.map(str::to_owned));
        access.for_client(client.as_deref())?;
        Ok(Self { access, client })
    }

    pub(super) async fn submit(state: &AppState, query: ResponseScope, headers: &mut HeaderMap) -> Result<Access, ChatError> {
        let Self { access, client } = Self::resolve(state, query, headers, Permission::SubmitRequests).await?;
        if let Some(client) = client {
            headers.insert(CLIENT_REF, HeaderValue::from_str(&client)
                .map_err(|_| ApiError::BadRequest("invalid client reference".into()))?);
        }
        Ok(access)
    }

    fn scope(&self) -> Result<RequestScope<'_>, ChatError> {
        Ok(self.access.for_client(self.client.as_deref())?)
    }
}

#[derive(Serialize, ToSchema)]
struct ResponseIdentity {
    id: String,
    object: &'static str,
    background: bool,
    #[schema(value_type = String)]
    request_id: GatewayRequestId,
    #[schema(value_type = String)]
    project_id: GatewayProjectId,
    response_url: String,
    status_url: String,
}

impl ResponseIdentity {
    fn new(request_id: GatewayRequestId, scope: RequestScope<'_>, session: bool) -> Self {
        let id = response_id(request_id.as_str(), "resp");
        let response_url = scoped_url(format!("/v1/responses/{id}"), scope, session, scope.client_ref);
        let status_url = scoped_url(format!("/v1/requests/{request_id}"), scope, session, None);
        Self { id, object: "response", background: true, request_id, project_id: scope.project.clone(), response_url, status_url }
    }
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum ResponseStatus { Queued, InProgress, Completed, Incomplete, Failed, Cancelled }

#[derive(Serialize, ToSchema)]
pub(in crate::gateway_demo) struct BackgroundReceipt {
    #[serde(flatten)]
    identity: ResponseIdentity,
    status: ResponseStatus,
    #[serde(skip_serializing_if = "RequestMetadata::is_empty")]
    metadata: RequestMetadata,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    store: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    previous_response_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tokencraft_metadata: Option<routing_metadata::InlineRoutingMetadata>,
}

#[derive(Serialize, ToSchema)]
#[serde(untagged)]
#[allow(dead_code)]
pub(super) enum ResponsesReply { Buffered(Envelope), Background(BackgroundReceipt) }

pub(in crate::gateway_demo::chat) fn admitted(
    accepted: AcceptedRequest,
    replayed: bool,
    scope: RequestScope<'_>,
    session: bool,
    tier: ServiceTier,
    preset: Option<HeaderValue>,
    metadata: RequestMetadata,
    context: &super::context::Context,
    routing: Option<routing_metadata::InlineRoutingMetadata>,
) -> Response {
    let mut headers = request_headers(&accepted);
    let identity = ResponseIdentity::new(accepted.id, scope, session);
    headers.insert(LOCATION, HeaderValue::from_str(&identity.response_url).expect("typed response URL is header safe"));
    headers.insert(SERVICE_TIER_HEADER, HeaderValue::from_static(tier.as_str()));
    if let Some(preset) = preset { headers.insert(RESOLVED_PRESET, preset); }
    let status = if replayed { StatusCode::OK } else { StatusCode::ACCEPTED };
    (status, headers, Json(BackgroundReceipt { identity, status: ResponseStatus::Queued, metadata,
        store: context.store, previous_response_id: context.previous_id(), tokencraft_metadata: routing })).into_response()
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum ResultStatus { Available, Removed, Expired }

#[derive(Serialize, ToSchema)]
struct BackgroundResponseError {
    code: &'static str,
    message: &'static str,
}

#[derive(Serialize, ToSchema)]
pub(in crate::gateway_demo) struct BackgroundResponse {
    #[serde(flatten)]
    identity: ResponseIdentity,
    status: ResponseStatus,
    #[schema(schema_with = requests::request_status_schema)]
    request_status: RequestStatus,
    created_at: i64,
    completed_at: Option<i64>,
    model: String,
    service_tier: ServiceTier,
    can_cancel: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    result_status: Option<ResultStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    result_expires_at: Option<chrono::DateTime<chrono::Utc>>,
    output: Vec<OutputItem>,
    usage: Option<TokenUsage>,
    error: Option<BackgroundResponseError>,
    incomplete_details: Option<IncompleteDetails>,
    #[serde(skip_serializing_if = "RequestMetadata::is_empty")]
    metadata: RequestMetadata,
    #[serde(skip_serializing_if = "Option::is_none")]
    tokencraft_metadata: Option<routing_metadata::InlineRoutingMetadata>,
}

impl BackgroundResponse {
    fn pending(request: &RequestView, scope: RequestScope<'_>, session: bool) -> Self {
        let mut error = None;
        let mut incomplete = None;
        let status = match request.status {
            RequestStatus::Queued => ResponseStatus::Queued,
            RequestStatus::Running => ResponseStatus::InProgress,
            RequestStatus::AwaitingReconciliation => {
                error = Some(BackgroundResponseError { code: "provider_outcome_unconfirmed", message: "The provider outcome is unconfirmed." });
                ResponseStatus::InProgress
            }
            RequestStatus::Failed => {
                error = Some(BackgroundResponseError { code: "provider_failed", message: "The provider request failed." });
                ResponseStatus::Failed
            }
            RequestStatus::Canceled => ResponseStatus::Cancelled,
            RequestStatus::Succeeded => {
                if let Some(reason) = request.upstream.as_ref().and_then(|value| value.finish_reason.as_deref()) {
                    incomplete = incomplete_details(reason);
                }
                if incomplete.is_some() { ResponseStatus::Incomplete } else { ResponseStatus::Completed }
            }
        };
        let completed_at = request.events.iter().find(|event| matches!(event.kind, EventKind::ProviderCompleted))
            .map(|event| event.at.timestamp());
        Self {
            identity: ResponseIdentity::new(request.id.clone(), scope, session),
            status, request_status: request.status,
            created_at: request.accepted_at().timestamp(), completed_at,
            model: public_model_id(request.quote.selected_model()).to_owned(), service_tier: request.quote.input.service_tier,
            can_cancel: request.can_cancel, result_status: None,
            result_expires_at: request.upstream.as_ref().and_then(|view| view.result_expires_at),
            output: Vec::new(), usage: None, error,
            incomplete_details: incomplete,
            metadata: RequestMetadata::default(),
            tokencraft_metadata: None,
        }
    }

    fn respond(&self, headers: &HeaderMap) -> Result<Response, ChatError> {
        let mut response = crate::gateway_demo::polling::status_response(headers, self.request_status, self)?;
        if self.request_status == RequestStatus::AwaitingReconciliation {
            response.headers_mut().insert(RETRY_AFTER, HeaderValue::from_static("5"));
        }
        response.headers_mut().insert(REQUEST_ID_HEADER, HeaderValue::from_str(self.identity.request_id.as_str())
            .expect("durable request ID is header safe"));
        Ok(response)
    }
}

async fn locate(state: &AppState, scope: RequestScope<'_>, raw: &str) -> Result<RequestView, ChatError> {
    let missing = || ApiError::NotFound("background response not found".into());
    let suffix = raw.strip_prefix("resp_").ok_or_else(missing)?;
    let id = parse_request_id(&format!("req_{suffix}")).map_err(|_| missing())?;
    let request = requests::read_status(&state.pool, scope, &id).await?;
    if !request.quote.responses_background {
        return Err(missing().into());
    }
    Ok(request)
}

#[utoipa::path(
    get, path = "/v1/responses/{id}", operation_id = "getBackgroundResponse", tag = "chat",
    summary = "Read a background response and retained output",
    security(("api_key" = []), ("project_api_key" = []), ("session_cookie" = [])),
    params(ResponseScope, ("id" = String, Path, description = "Background resp_ ID returned on admission."),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Authorized client reference."),
        ("X-TokenCraft-Routing-Metadata" = Option<routing_metadata::RoutingMetadataOptIn>, Header, description = "Opt in to bounded routing evidence."),
        ("If-None-Match" = Option<String>, Header, description = "Validator from a previous scoped response.")),
    responses(
        (status = 200, description = "Durable response status and available retained output.", body = BackgroundResponse,
            headers(("Retry-After" = u32, description = "Suggested interval in seconds before polling again."),
                ("ETag" = String, description = "Validator for the authorized response."))),
        (status = 304, description = "The scoped response has not changed."),
        (status = 404, description = "No background response in the requested scope.", body = ChatErrorResponse),
        (status = "default", description = "Request error.", body = ChatErrorResponse),
    ),
)]
pub(crate) async fn get(
    State(state): State<AppState>,
    Extension(runtime): Extension<Option<Arc<ProviderRuntime>>>,
    Path(id): Path<String>,
    query: Result<Query<ResponseScope>, QueryRejection>,
    headers: HeaderMap,
) -> Result<Response, ChatError> {
    let Query(query) = query.map_err(scope_error)?;
    let access = BackgroundAccess::resolve(&state, query, &headers, Permission::ReadRequests).await?;
    let request = locate(&state, access.scope()?, &id).await?;
    let scope = access.access.for_client(request.client_ref.as_deref())?;
    let include_routing = routing_metadata::enabled(&headers)?;
    let mut response = BackgroundResponse::pending(&request, scope, access.access.is_session());
    let _buffer = (request.status == RequestStatus::Succeeded && request.content_removed_at.is_none())
        .then(read_capacity::reserve_result_buffer).transpose()?;
    if request.status == RequestStatus::Succeeded {
        if request.content_removed_at.is_some() {
            response.result_status = Some(ResultStatus::Removed);
        } else {
            let runtime = runtime.as_deref().ok_or_else(|| ApiError::ServiceUnavailable("stored response keys are unavailable".into()))?;
            let completion = read_capacity::chat_read(&state.pool, &runtime.buffered_chat_reads, async |connection| {
                chat_streams::completed(connection, scope, &request.id, true).await
            }).await.map_err(ApiError::from)?.ok_or(ApiError::ResultReadBusy)?;
            if let Some(completion) = completion {
                let result: super::ChatResult = requests::decode_provider_result(runtime, &request.id, &completion.payload)?;
                let reason = supported_finish_reason(result.finish_reason.as_deref())?;
                let output = CompletionOutput::new(request.id.as_str(), result, reason, Usage::from_completion(&completion));
                response.completed_at = Some(completion.succeeded_at.timestamp());
                response.model = public_model_id(&completion.model).to_owned();
                response.status = if output.incomplete_details.is_some() { ResponseStatus::Incomplete } else { ResponseStatus::Completed };
                response.incomplete_details = output.incomplete_details;
                response.output = output.output;
                response.usage = output.usage;
                response.result_status = Some(ResultStatus::Available);
            }
        }
    }
    let stage = if matches!(request.status, RequestStatus::Succeeded | RequestStatus::Failed | RequestStatus::Canceled) {
        routing_metadata::Stage::Terminal
    } else {
        routing_metadata::Stage::Current
    };
    response.tokencraft_metadata = routing_metadata::load(include_routing, &state, scope, &request.id, stage).await;
    ReadRecheck { state: &state, headers: headers.clone() }.confirm(scope, Permission::ReadRequests).await?;
    if request.status == RequestStatus::Succeeded && request.content_removed_at.is_none() {
        match chat_streams::content_availability(&state.pool, scope, &request.id).await.map_err(ApiError::from)? {
            Some(ContentAvailability::Available) if response.result_status.is_some() => {}
            Some(ContentAvailability::Available) => return Err(ApiError::ResultReadBusy.into()),
            observed => {
                response.result_status = Some(match observed {
                    Some(ContentAvailability::Removed) => ResultStatus::Removed,
                    _ => ResultStatus::Expired,
                });
                response.output.clear();
                response.usage = None;
            }
        }
    }
    response.metadata = request_metadata::retained(&state.pool, runtime.as_deref(), scope, &request.id).await?.metadata;
    response.respond(&headers)
}

#[utoipa::path(
    post, path = "/v1/responses/{id}/cancel", operation_id = "cancelBackgroundResponse", tag = "chat",
    summary = "Cancel a background response before paid submission",
    security(("api_key" = []), ("project_api_key" = []), ("session_cookie" = [])),
    params(ResponseScope, ("id" = String, Path, description = "Background resp_ ID returned on admission."),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Authorized client reference.")),
    responses(
        (status = 200, description = "Canceled response status.", body = BackgroundResponse),
        (status = 404, description = "No background response in the requested scope.", body = ChatErrorResponse),
        (status = 409, description = "Current request state does not allow cancellation.", body = ChatErrorResponse),
        (status = "default", description = "Request error.", body = ChatErrorResponse),
    ),
)]
pub(crate) async fn cancel(
    State(state): State<AppState>,
    Path(id): Path<String>,
    query: Result<Query<ResponseScope>, QueryRejection>,
    headers: HeaderMap,
) -> Result<Response, ChatError> {
    let Query(query) = query.map_err(scope_error)?;
    let access = BackgroundAccess::resolve(&state, query, &headers, Permission::CancelRequests).await?;
    let request = locate(&state, access.scope()?, &id).await?;
    let client = request.client_ref.as_deref();
    let request = requests::cancel_scoped(&state.pool, &access.access, client, &request.id).await?;
    let scope = access.access.for_client(request.client_ref.as_deref())?;
    let view = BackgroundResponse::pending(&request, scope, access.access.is_session());
    view.respond(&HeaderMap::new())
}
