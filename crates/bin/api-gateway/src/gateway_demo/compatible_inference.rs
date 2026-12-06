use std::{sync::Arc, time::Duration};

use axum::{
    extract::{FromRequestParts, rejection::JsonRejection},
    http::{HeaderMap, StatusCode, header::{CACHE_CONTROL, CONTENT_TYPE}, request::Parts},
    response::{IntoResponse, Response},
    Extension, Json,
};
use db_queries::gateway_requests::{connector_progress, RequestScope};
use ids::GatewayRequestId;
use serde::{Deserialize, Serialize};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};
use utoipa::ToSchema;

use crate::{error::ApiError, state::AppState};

use super::{
    CLIENT_REF, access::{self, Access, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
    artifacts::MediaResult,
    catalog::Provider,
    catalog_refresh::CatalogStore,
    chat::{self, MAX_COST_NANOS, PROVIDER_HEADER, error::request_headers},
    handlers::single_header,
    plugin_inference::{AdmissionInference, Gateway, InferenceAdmission, PluginInput, StructuredResult},
    providers::ProviderRuntime,
    quote_seals::QuoteSeals,
    read_capacity, requests::{self, AcceptedRequest, NativeProviderResult, RequestStatus},
    response_bytes, routing_policy::{PROVIDER_PREFERENCE_HEADER, parse_provider_order},
    webhooks::WebhookConfig,
};

pub(super) use super::chat::error::{ChatError, ChatErrorResponse};

pub(super) const MAX_BODY: usize = 256 * 1024;
const WAIT: Duration = Duration::from_secs(8);
static BUFFERED_WAITS: Semaphore = Semaphore::const_new(16);

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct ProviderSelection {
    /// Always use this one configured provider when it is eligible.
    #[schema(min_items = 1, max_items = 1)]
    only: Option<Vec<Provider>>,
    /// Prefer providers in this order within the permitted routing scope.
    #[schema(max_items = 32)]
    order: Option<Vec<Provider>>,
}

impl ProviderSelection {
    fn from_headers(headers: &HeaderMap, body: Option<Self>) -> Result<(Option<Provider>, Option<Vec<Provider>>), ChatError> {
        let provider = single_header(headers, PROVIDER_HEADER)?;
        let order = single_header(headers, PROVIDER_PREFERENCE_HEADER)?;
        if let Some(body) = body {
            if provider.is_some() || order.is_some() {
                return Err(ChatError::parameter(
                    "conflicting_parameters",
                    "Supply provider controls in the body or in headers.",
                    "provider",
                ));
            }
            if body.order.as_ref().is_some_and(|order| order.len() > 32) {
                return Err(ChatError::parameter("invalid_provider", "Use at most 32 preferred providers.", "provider"));
            }
            let pinned = match body.only {
                Some(only) if only.len() == 1 => only.into_iter().next(),
                None => None,
                _ => return Err(ChatError::parameter(
                    "invalid_provider", "provider.only accepts exactly one provider.", "provider",
                )),
            };
            return Ok((pinned, body.order));
        }
        let provider = provider.map(str::parse).transpose()
            .map_err(|message: &'static str| ChatError::parameter("invalid_provider", message, "provider"))?;
        let order = order.map(parse_provider_order).transpose()?;
        Ok((provider, order))
    }
}

pub(super) struct Request {
    pub(super) model: String,
    pub(super) input: PluginInput,
    pub(super) provider: Option<ProviderSelection>,
}

pub(super) struct Context {
    state: AppState,
    headers: HeaderMap,
    access: Access,
    catalog: Arc<CatalogStore>,
    providers: Option<Arc<ProviderRuntime>>,
    webhooks: Option<Arc<WebhookConfig>>,
    seals: Arc<QuoteSeals>,
}

pub(super) struct Completed<'a> {
    pub(super) pool: &'a db::PgPool,
    pub(super) scope: RequestScope<'a>,
    pub(super) access: &'a Access,
    pub(super) providers: Option<&'a ProviderRuntime>,
    pub(super) id: &'a GatewayRequestId,
    pub(super) stored: NativeProviderResult,
    model: String,
    permit: OwnedSemaphorePermit,
}

#[axum::async_trait]
impl FromRequestParts<AppState> for Context {
    type Rejection = ChatError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ChatError> {
        let caller = chat::bearer(&parts.headers, state).await?;
        if let GatewayCaller::Project(key) = &caller {
            if !key.scopes.iter().any(|scope| scope == Permission::ReadRequests.as_str()) {
                return Err(ApiError::Forbidden("compatible inference requires requests:read".into()).into());
            }
        }
        let access = access::resolve(state, caller, ScopeQuery::default(), Permission::SubmitRequests).await?;
        Ok(Self {
            state: state.clone(),
            access,
            headers: parts.headers.clone(),
            catalog: extension(parts, state).await?,
            providers: extension(parts, state).await?,
            webhooks: extension(parts, state).await?,
            seals: extension(parts, state).await?,
        })
    }
}

async fn extension<T: Clone + Send + Sync + 'static>(parts: &mut Parts, state: &AppState) -> Result<T, ChatError> {
    let Extension(value) = Extension::<T>::from_request_parts(parts, state).await
        .map_err(|_| ApiError::Internal("compatible inference context is unavailable".into()))?;
    Ok(value)
}

pub(super) fn json_body<T>(body: Result<Json<T>, JsonRejection>) -> Result<T, ChatError> {
    body.map(|Json(body)| body).map_err(|error| {
        if error.status() == StatusCode::PAYLOAD_TOO_LARGE {
            ChatError::new(StatusCode::PAYLOAD_TOO_LARGE, "request_too_large", "The inference request is too large.")
        } else {
            ChatError::new(StatusCode::BAD_REQUEST, "invalid_request", "Supply a valid supported inference JSON body.")
        }
    })
}

impl Context {
    pub(super) async fn execute<T: Serialize>(
        self,
        request: Request,
        project_result: impl FnOnce(&str, String, StructuredResult) -> Result<T, ChatError>,
    ) -> Result<Response, ChatError> {
        self.execute_structured(request.model, request.input.into(), request.provider, project_result).await
    }

    pub(super) async fn execute_structured<T: Serialize>(
        self, model: String, input: AdmissionInference, provider: Option<ProviderSelection>,
        project_result: impl FnOnce(&str, String, StructuredResult) -> Result<T, ChatError>,
    ) -> Result<Response, ChatError> {
        self.execute_response(model, input, provider, async move |completed| {
            let NativeProviderResult::Media { result: MediaResult::Structured { inference }, .. } = completed.stored else {
                return Err(ApiError::Internal("stored inference has an unexpected result type".into()).into());
            };
            let document = project_result(completed.id.as_str(), completed.model, inference)?;
            let body = serde_json::to_vec(&document)
                .map_err(|_| ApiError::Internal("could not encode inference result".into()))?;
            Ok((
                [(CONTENT_TYPE, "application/json"), (CACHE_CONTROL, "private, no-store")],
                response_bytes::from_vec(body, completed.permit),
            ).into_response())
        }).await
    }

    pub(super) async fn execute_response(
        self, model: String, input: AdmissionInference, selection: Option<ProviderSelection>,
        project_result: impl AsyncFnOnce(Completed<'_>) -> Result<Response, ChatError>,
    ) -> Result<Response, ChatError> {
        let client = single_header(&self.headers, CLIENT_REF)?;
        let scope = self.access.for_client(client)?;
        let (provider, order) = ProviderSelection::from_headers(&self.headers, selection)?;
        let cost = single_header(&self.headers, MAX_COST_NANOS)?.map(str::parse::<i64>).transpose()
            .ok().filter(|value| value.is_none_or(|cost| cost >= 0))
            .ok_or_else(|| ChatError::parameter(
                "invalid_cost", "The cost cap must be a nonnegative integer in nano-USD.", MAX_COST_NANOS,
            ))?;
        let generated;
        let key = match single_header(&self.headers, "idempotency-key")? {
            Some(key) => key,
            None => {
                generated = GatewayRequestId::generate();
                generated.as_str()
            }
        };
        let _wait_slot = BUFFERED_WAITS.try_acquire().map_err(|_| ApiError::StatusReadBusy)?;
        let gateway = Gateway {
            state: &self.state, catalog: &self.catalog, providers: self.providers.as_deref(),
            webhooks: self.webhooks.as_deref(), seals: &self.seals,
        };
        let body = InferenceAdmission::compatible(model, input, provider, order, cost);
        let (accepted, _) = gateway.enqueue(body, &self.access, &self.headers, key).await?;
        self.complete(scope, &accepted, project_result).await.map_err(|error| error.traced(&accepted))
    }

    async fn complete(
        &self,
        scope: RequestScope<'_>,
        accepted: &AcceptedRequest,
        project_result: impl AsyncFnOnce(Completed<'_>) -> Result<Response, ChatError>,
    ) -> Result<Response, ChatError> {
        let pool = &self.state.pool;
        let id = &accepted.id;
        let (status, client_ref, model) = tokio::time::timeout(WAIT, wait_for_terminal(pool, scope, id)).await
            .map_err(|_| ChatError::new(StatusCode::GATEWAY_TIMEOUT, "inference_pending",
                "The inference request is pending. Inspect Location, or replay the original input if you supplied an Idempotency-Key."))??;
        let scope = RequestScope { client_ref: client_ref.as_deref(), ..scope };
        let reader = ReadRecheck { state: &self.state, headers: self.headers.clone() };
        let current = reader.authorize(scope, Permission::ReadRequests).await?;
        current.confirm_read_scope(scope)?;
        match status {
            RequestStatus::Succeeded => (),
            RequestStatus::Failed => return Err(ChatError::new(StatusCode::BAD_GATEWAY, "provider_failed",
                "The provider could not complete inference. Inspect Location for the request status.")),
            RequestStatus::AwaitingReconciliation => return Err(ChatError::new(StatusCode::BAD_GATEWAY, "provider_outcome_unconfirmed",
                "The provider outcome is unconfirmed. Inspect Location for the request status.")),
            RequestStatus::Canceled => return Err(ChatError::new(StatusCode::CONFLICT, "request_canceled",
                "The inference request was canceled.")),
            RequestStatus::Queued | RequestStatus::Running => unreachable!("wait only returns terminal requests"),
        }
        let permit = read_capacity::reserve_result_buffer()?;
        let providers = self.providers.as_deref();
        let stored = requests::native_provider_result(pool, providers, scope, id).await.map_err(expired_result)?;
        stored.confirm_current(pool, &current, id).await.map_err(expired_result)?;
        let mut response = project_result(Completed {
            pool, scope, access: &current, providers, id, stored,
            model: super::catalog::public_model_id(&model).to_owned(), permit,
        }).await?;
        response.headers_mut().extend(request_headers(accepted));
        Ok(response)
    }
}

pub(super) fn expired_result(error: ApiError) -> ChatError {
    match error {
        ApiError::NotFound(_) => ChatError::new(StatusCode::GONE, "result_unavailable",
            "The inference result has expired or was removed."),
        error => ChatError::from(error),
    }
}

async fn wait_for_terminal(
    pool: &db::PgPool, scope: RequestScope<'_>, id: &GatewayRequestId,
) -> Result<(RequestStatus, Option<String>, String), ApiError> {
    let mut delay = Duration::from_millis(150);
    loop {
        let request = read_capacity::status_read(pool, async |connection| {
            connector_progress(connection, scope, id).await?
                .ok_or_else(|| ApiError::NotFound("request not found".into()))
        }).await?;
        if !matches!(request.0, RequestStatus::Queued | RequestStatus::Running) {
            return Ok(request);
        }
        tokio::time::sleep(delay).await;
        delay = (delay * 2).min(Duration::from_millis(750));
    }
}
