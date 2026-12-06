use std::{collections::BTreeSet, sync::Arc};

use axum::{
    extract::{Query, State}, http::HeaderMap, response::{IntoResponse, Response}, Extension, Json,
};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    access::{self, GatewayCaller, Permission, ScopeQuery},
    catalog_refresh::CatalogStore,
    data_handling::DataRequirements,
    handlers::{idempotency_key, receipt},
    plugin_inference::{Gateway, InferenceAdmission, PluginInput},
    providers::ProviderRuntime,
    quote_seals::QuoteSeals,
    requests::AcceptedRequest,
    webhooks::WebhookConfig,
};
use crate::{error::{ApiError, ApiResult}, state::AppState};

pub(super) const MAX_BODY: usize = 16 * 1024;
const MAX_DOMAINS: usize = 16;
pub(super) const MAX_RESULTS: u16 = 10;

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct WebSearchQuery {
    /// Plain language query, up to 800 UTF-8 bytes.
    #[schema(max_length = 800)]
    query: String,
    #[schema(minimum = 1, maximum = 10)]
    max_results: Option<u16>,
    /// Exact DNS names from the selected connector's reviewed domain allowlist.
    #[schema(min_items = 1, max_items = 16)]
    include_domains: Option<Vec<String>>,
    /// Exact DNS names to remove from the selected connector's reviewed domain allowlist.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[schema(max_items = 16)]
    exclude_domains: Vec<String>,
}

impl WebSearchQuery {
    pub(super) fn workflow(query: String, max_results: Option<u16>) -> ApiResult<Self> {
        let mut input = Self { query, max_results, include_domains: None, exclude_domains: Vec::new() };
        input.normalize()?;
        Ok(input)
    }

    pub(super) fn normalize(&mut self) -> ApiResult<u16> {
        self.query = self.query.trim().to_owned();
        if self.query.is_empty() || self.query.len() > 800 || self.query.contains("://")
            || self.query.chars().any(char::is_control) || !self.query.chars().any(char::is_alphabetic)
        {
            return Err(ApiError::BadRequest("supply a plain-language search query of at most 800 UTF-8 bytes".into()));
        }
        let max_results = self.max_results.unwrap_or(5);
        if !(1..=MAX_RESULTS).contains(&max_results) {
            return Err(ApiError::BadRequest("max_results must be between 1 and 10".into()));
        }
        self.max_results = Some(max_results);
        normalize_domains(&mut self.exclude_domains)?;
        if let Some(include) = &mut self.include_domains {
            normalize_domains(include)?;
            if include.is_empty() || include.iter().any(|domain| self.exclude_domains.contains(domain)) {
                return Err(ApiError::BadRequest("domain inclusion must be nonempty and disjoint from exclusions".into()));
            }
        }
        Ok(max_results)
    }
}

fn normalize_domains(domains: &mut [String]) -> ApiResult<()> {
    let rejected = || ApiError::BadRequest("domain filters accept up to 16 unique exact public DNS names".into());
    if domains.len() > MAX_DOMAINS { return Err(rejected()); }
    for domain in &mut *domains {
        if !domain.is_ascii() { return Err(rejected()); }
        domain.make_ascii_lowercase();
        if !public_domain(domain) { return Err(rejected()); }
    }
    domains.sort_unstable();
    if domains.windows(2).any(|pair| pair[0] == pair[1]) { return Err(rejected()); }
    Ok(())
}

pub(super) fn public_domain(domain: &str) -> bool {
    let Some((_, suffix)) = domain.rsplit_once('.') else { return false; };
    domain.len() <= 253 && (2..=63).contains(&suffix.len()) && suffix.bytes().all(|byte| byte.is_ascii_lowercase())
        && !matches!(suffix, "local" | "localhost" | "internal" | "test" | "invalid" | "example" | "onion" | "arpa" | "lan" | "home" | "corp")
        && domain.split('.').all(|label| {
            (1..=63).contains(&label.len()) && label.as_bytes()[0].is_ascii_alphanumeric()
                && label.as_bytes()[label.len() - 1].is_ascii_alphanumeric()
                && label.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
        })
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct WebSearchHit {
    /// HTTPS citation within the connector's reviewed public domains.
    #[schema(max_length = 2048)]
    pub(super) url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(max_length = 256)]
    pub(super) title: Option<String>,
    #[schema(max_items = 3)]
    pub(super) highlights: Vec<String>,
}

pub(super) fn valid_hits(hits: &[WebSearchHit], count: u16) -> bool {
    let mut urls = BTreeSet::new();
    (1..=MAX_RESULTS).contains(&count) && hits.len() <= usize::from(count) && hits.iter().all(|hit| {
        valid_citation(&hit.url) && urls.insert(hit.url.as_str())
            && hit.title.as_deref().is_none_or(|text| bounded_text(text, 256))
            && hit.highlights.len() <= 3 && hit.highlights.iter().all(|text| bounded_text(text, 512))
    })
}

fn bounded_text(text: &str, bytes: usize) -> bool {
    !text.trim().is_empty() && text.len() <= bytes && !text.chars().any(char::is_control)
}

fn valid_citation(raw: &str) -> bool {
    let Some(authority) = raw.strip_prefix("https://").and_then(|tail| tail.split('/').next()) else { return false; };
    if raw.len() > 2048 || raw.chars().any(|c| c.is_control() || c.is_whitespace() || c == '\\') {
        return false;
    }
    let Ok(url) = reqwest::Url::parse(raw) else { return false; };
    url.domain().is_some_and(|host| host == authority && public_domain(host))
        && url.username().is_empty() && url.password().is_none() && url.port().is_none()
        && url.query().is_none() && url.fragment().is_none()
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct WebSearchRequest {
    model: String,
    /// Exact reviewed web search offer in the selected project.
    offer_id: String,
    /// Plain language query, up to 800 UTF-8 bytes.
    #[schema(max_length = 800)]
    query: String,
    #[schema(minimum = 1, maximum = 10)]
    max_results: Option<u16>,
    #[schema(min_items = 1, max_items = 16)]
    include_domains: Option<Vec<String>>,
    #[serde(default)]
    #[schema(max_items = 16)]
    exclude_domains: Vec<String>,
    max_total_usd_nanos: Option<i64>,
    data_requirements: Option<DataRequirements>,
}

#[utoipa::path(
    post, path = "/v1/search", operation_id = "submitWebSearch", tag = "inference",
    summary = "Enqueue a public-source search on one exact reviewed offer",
    description = "Returns a durable request receipt. Poll its native status URL and read the retained structured web_search result with requests:read.",
    security(("api_key" = []), ("project_api_key" = []), ("session_cookie" = [])),
    params(ScopeQuery, ("Idempotency-Key" = String, Header, description = "Stable key for the exact search intent.")),
    request_body = WebSearchRequest,
    responses(
        (status = 202, description = "Search admitted.", body = AcceptedRequest),
        (status = 200, description = "Original admitted search receipt.", body = AcceptedRequest),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn submit(
    State(state): State<AppState>,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    Extension(providers): Extension<Option<Arc<ProviderRuntime>>>,
    Extension(webhooks): Extension<Option<Arc<WebhookConfig>>>,
    Extension(seals): Extension<Arc<QuoteSeals>>,
    caller: GatewayCaller,
    Query(scope): Query<ScopeQuery>,
    headers: HeaderMap,
    Json(body): Json<WebSearchRequest>,
) -> ApiResult<Response> {
    let access = access::resolve(&state, caller, scope, Permission::SubmitRequests).await?;
    let key = idempotency_key(&headers)?;
    let input = WebSearchQuery {
        query: body.query, max_results: body.max_results, include_domains: body.include_domains, exclude_domains: body.exclude_domains,
    };
    let admission = InferenceAdmission::pinned_web(body.model, body.offer_id, PluginInput::WebSearch(input), None,
        body.max_total_usd_nanos, body.data_requirements);
    let gateway = Gateway { state: &state, catalog: &catalog, providers: providers.as_deref(), webhooks: webhooks.as_deref(), seals: &seals };
    let (accepted, replayed) = gateway.enqueue(admission, &access, &headers, key).await?;
    let mut reply = receipt(accepted, replayed)?.into_response();
    reply.headers_mut().insert(axum::http::header::CACHE_CONTROL, axum::http::HeaderValue::from_static("private, no-store"));
    Ok(reply)
}
