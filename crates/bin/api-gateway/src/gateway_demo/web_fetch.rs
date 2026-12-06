use std::sync::Arc;

use axum::{extract::{Query, State}, http::{header, HeaderMap, HeaderValue}, response::{IntoResponse, Response}, Extension, Json};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    access::{self, GatewayCaller, Permission, ScopeQuery}, catalog_refresh::CatalogStore,
    data_handling::DataRequirements, handlers::{idempotency_key, receipt},
    plugin_inference::{Gateway, InferenceAdmission, PluginInput}, providers::ProviderRuntime,
    quote_seals::QuoteSeals, requests::AcceptedRequest, webhooks::WebhookConfig,
};
use crate::{error::{ApiError, ApiResult}, state::AppState};

pub(super) const MAX_BODY: usize = 8 * 1024;
const MAX_URL: usize = 2048;
const MAX_TEXT: usize = 12 * 1024;

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct WebFetchInput {
    /// Exact public HTTPS page URL, up to 2048 UTF-8 bytes.
    #[schema(max_length = 2048)]
    pub url: String,
}

impl WebFetchInput {
    pub(super) fn normalize(&mut self) -> ApiResult<()> {
        let url = canonical_url(self.url.trim()).ok_or_else(|| {
            ApiError::BadRequest("supply a public HTTPS page URL without credentials, a port, query, or fragment".into())
        })?;
        self.url = url.into();
        Ok(())
    }
}

fn canonical_url(raw: &str) -> Option<reqwest::Url> {
    let authority = raw.strip_prefix("https://")?.split('/').next()?;
    if raw.len() > MAX_URL || raw.chars().any(|c| c.is_control() || c.is_whitespace() || c == '\\') {
        return None;
    }
    let url = reqwest::Url::parse(raw).ok()?;
    let domain = url.domain()?;
    (domain.eq_ignore_ascii_case(authority) && super::web_search::public_domain(domain)
        && url.username().is_empty() && url.password().is_none() && url.port().is_none()
        && url.query().is_none() && url.fragment().is_none() && url.as_str().len() <= MAX_URL).then_some(url)
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum WebFetchSource { Cached }

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct WebFetchPage {
    #[schema(max_length = 2048)]
    pub(super) url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(max_length = 256)]
    pub(super) title: Option<String>,
    #[schema(max_length = 12288)]
    pub(super) text: String,
    truncated: bool,
    source: WebFetchSource,
}

impl WebFetchPage {
    pub(super) fn valid(&self) -> bool {
        canonical_url(&self.url).is_some_and(|url| url.as_str() == self.url)
            && self.title.as_deref().is_none_or(|title| !title.trim().is_empty()
                && title.len() <= 256 && !title.chars().any(char::is_control))
            && !self.text.trim().is_empty() && self.text.len() <= MAX_TEXT
            && !self.text.chars().any(|c| c.is_control() && !matches!(c, '\n' | '\t'))
    }
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct WebFetchRequest {
    model: String,
    offer_id: String,
    #[schema(max_length = 2048)]
    url: String,
    quote_id: Option<String>,
    max_total_usd_nanos: Option<i64>,
    data_requirements: Option<DataRequirements>,
}

#[utoipa::path(
    post, path = "/v1/web/fetch", operation_id = "submitWebFetch", tag = "inference",
    summary = "Retrieve cached text for one reviewed public page",
    description = "Enqueues one fetch on the pinned offer. Poll the native receipt and read its web_fetch result with requests:read. A successful result can contain no page when an exact cached copy is unavailable.",
    security(("api_key" = []), ("project_api_key" = []), ("session_cookie" = [])),
    params(ScopeQuery, ("Idempotency-Key" = String, Header, description = "Stable key for the exact fetch intent.")),
    request_body = WebFetchRequest,
    responses(
        (status = 202, description = "Fetch admitted.", body = AcceptedRequest),
        (status = 200, description = "Original admitted fetch receipt.", body = AcceptedRequest),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn submit(
    State(state): State<AppState>, Extension(catalog): Extension<Arc<CatalogStore>>,
    Extension(providers): Extension<Option<Arc<ProviderRuntime>>>, Extension(webhooks): Extension<Option<Arc<WebhookConfig>>>,
    Extension(seals): Extension<Arc<QuoteSeals>>, caller: GatewayCaller, Query(scope): Query<ScopeQuery>,
    headers: HeaderMap, Json(body): Json<WebFetchRequest>,
) -> ApiResult<Response> {
    let access = access::resolve(&state, caller, scope, Permission::SubmitRequests).await?;
    let key = idempotency_key(&headers)?;
    let input = PluginInput::WebFetch(WebFetchInput { url: body.url });
    let admission = InferenceAdmission::pinned_web(body.model, body.offer_id, input, body.quote_id,
        body.max_total_usd_nanos, body.data_requirements);
    let gateway = Gateway { state: &state, catalog: &catalog, providers: providers.as_deref(), webhooks: webhooks.as_deref(), seals: &seals };
    let (accepted, replayed) = gateway.enqueue(admission, &access, &headers, key).await?;
    let mut response = receipt(accepted, replayed)?.into_response();
    response.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    Ok(response)
}
