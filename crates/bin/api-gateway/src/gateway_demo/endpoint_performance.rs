use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue},
    Extension, Json,
};
use chrono::{DateTime, Duration, Timelike, Utc};
use db_queries::gateway_requests::{endpoint_performance, RequestScope};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use super::{
    access::{self, Access, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
    catalog::{alternate_model_id, public_model_id, valid_identifier, Adapter, Catalog, Offer, Provider},
    catalog_refresh::CatalogStore,
    providers::ProviderRuntime,
    read_capacity::{scope_read, ReadCapacity},
    routing_policy::Policies,
    service_tier::ServiceTier,
};
use crate::{error::{ApiError, ApiResult}, state::AppState};

const SAMPLE_LIMIT: i64 = 500;
const MINIMUM_TAIL_SAMPLES: i64 = 20;

#[derive(Clone, Copy, Default, Deserialize, Serialize, ToSchema)]
enum EndpointRange {
    #[serde(rename = "24h")]
    Hours24,
    #[default]
    #[serde(rename = "7d")]
    Days7,
    #[serde(rename = "30d")]
    Days30,
}

impl EndpointRange {
    fn window(self, to: DateTime<Utc>) -> (EndpointInterval, endpoint_performance::Window) {
        // PostgreSQL stores the cutoff and bucket edges at microsecond precision.
        let to = to.with_nanosecond(to.nanosecond() / 1_000 * 1_000)
            .expect("truncating to microseconds preserves a valid UTC timestamp");
        let (interval, buckets, seconds, start_hour) = match self {
            Self::Hours24 => (EndpointInterval::Hour, 24, 3600, to.hour()),
            Self::Days7 => (EndpointInterval::Day, 7, 86400, 0),
            Self::Days30 => (EndpointInterval::Day, 30, 86400, 0),
        };
        let current = to.date_naive().and_hms_opt(start_hour, 0, 0)
            .expect("UTC hour is valid").and_utc();
        let from = current - Duration::seconds(i64::from((buckets - 1) * seconds));
        (interval, endpoint_performance::Window { from, to, buckets, bucket_seconds: seconds, sample_limit: SAMPLE_LIMIT })
    }
}

#[derive(Clone, Copy, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum EndpointInterval { Hour, Day }

#[derive(Clone, Copy, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum EndpointLatencyBasis { ProviderSendToCompletion, ProviderAcceptanceToCompletion }

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct QueryParams {
    account_id: Option<String>,
    project_id: Option<String>,
    /// Limits history to one authorized client. Client-bound credentials are always limited.
    client_ref: Option<String>,
    /// Recent UTC hours or days, including the current partial bucket. Defaults to 7d.
    #[serde(default)]
    range: EndpointRange,
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct InventoryParams {
    account_id: Option<String>,
    project_id: Option<String>,
    client_ref: Option<String>,
}

#[derive(Serialize, ToSchema)]
pub(super) struct EndpointInventory {
    endpoints: Vec<EndpointSummary>,
}

#[derive(Serialize, ToSchema)]
struct EndpointSummary {
    model: String,
    offer_id: String,
    provider: Provider,
    service_tier: ServiceTier,
    latency_basis: EndpointLatencyBasis,
}

#[derive(Serialize, ToSchema)]
pub(super) struct EndpointPerformance {
    model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    resolved_model: Option<String>,
    offer_id: String,
    provider: Provider,
    service_tier: ServiceTier,
    range: EndpointRange,
    interval: EndpointInterval,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
    observed_at: DateTime<Utc>,
    latency_basis: EndpointLatencyBasis,
    sample_limit_per_bucket: i64,
    minimum_tail_samples: i64,
    buckets: Vec<EndpointBucket>,
}

#[derive(Serialize, ToSchema)]
struct EndpointBucket {
    /// UTC bucket for request admission.
    start: DateTime<Utc>,
    end: DateTime<Utc>,
    samples: i64,
    succeeded: i64,
    failed: i64,
    unconfirmed: i64,
    /// The newest sample limit was reached and older observations are omitted.
    truncated: bool,
    completion: EndpointLatency,
    /// Successful chat runs with a recorded first stored output.
    first_output: EndpointLatency,
    /// Provider-reported output tokens divided by send-to-completion wall time.
    throughput: EndpointThroughput,
    /// Terminal tool-bearing replies whose contract could be evaluated for this offer.
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_quality: Option<EndpointToolQuality>,
}

#[derive(Serialize, ToSchema)]
struct EndpointToolQuality {
    #[serde(flatten)]
    counts: super::chat::tool_quality::Evidence,
    /// More observed tool replies existed than fit in the bucket sample limit.
    truncated: bool,
}

#[derive(Serialize, ToSchema)]
struct EndpointLatency {
    samples: i64,
    p50_ms: Option<i64>,
    p90_ms: Option<i64>,
}

#[derive(Serialize, ToSchema)]
struct EndpointThroughput {
    samples: i64,
    p10_tokens_per_second: Option<f64>,
    p50_tokens_per_second: Option<f64>,
}

impl From<endpoint_performance::Bucket> for EndpointBucket {
    fn from(row: endpoint_performance::Bucket) -> Self {
        let latency = |samples, p50_ms, p90_ms: Option<i64>| EndpointLatency {
            samples,
            p50_ms,
            p90_ms: p90_ms.filter(|_| samples >= MINIMUM_TAIL_SAMPLES),
        };
        Self {
            start: row.start, end: row.end, samples: row.samples, succeeded: row.succeeded,
            failed: row.failed, unconfirmed: row.unconfirmed, truncated: row.truncated,
            completion: latency(row.completion_samples, row.completion_p50_ms, row.completion_p90_ms),
            first_output: latency(row.first_output_samples, row.first_output_p50_ms, row.first_output_p90_ms),
            throughput: EndpointThroughput {
                samples: row.throughput_samples,
                p10_tokens_per_second: row.throughput_p10.filter(|_| row.throughput_samples >= MINIMUM_TAIL_SAMPLES),
                p50_tokens_per_second: row.throughput_p50,
            },
            tool_quality: super::chat::tool_quality::Evidence::from_counts(
                row.tool_quality_valid, row.tool_quality_malformed_arguments,
                row.tool_quality_unknown_tool, row.tool_quality_contract_violation,
            ).map(|counts| EndpointToolQuality { counts, truncated: row.tool_quality_truncated }),
        }
    }
}

#[derive(PartialEq, Eq)]
struct Target<'a> {
    model: &'a str,
    offer_id: &'a str,
    provider: &'a Provider,
    adapter: Adapter,
    service_tier: ServiceTier,
    binding: &'a str,
    upstream: &'a str,
}

impl Target<'_> {
    fn latency_basis(&self) -> EndpointLatencyBasis {
        if self.adapter.supports_chat() {
            EndpointLatencyBasis::ProviderSendToCompletion
        } else {
            EndpointLatencyBasis::ProviderAcceptanceToCompletion
        }
    }

    fn summary(&self) -> EndpointSummary {
        EndpointSummary {
            model: self.model.to_owned(), offer_id: self.offer_id.to_owned(),
            provider: self.provider.clone(), service_tier: self.service_tier, latency_basis: self.latency_basis(),
        }
    }
}

fn visible_target<'a>(
    catalog: &Catalog,
    runtime: &'a ProviderRuntime,
    policies: &Policies,
    scope: RequestScope<'_>,
    offer: &'a Offer,
) -> Option<Target<'a>> {
    if !policies.discoverable_offer(catalog, offer, scope)
        || policies.data_requirements(None).mismatch(offer.data_handling.as_ref()).is_some()
        || !runtime.has_compute_route(offer, scope.account, policies)
        || super::consumer_funding::is_reserved_offer(catalog, offer)
    {
        return None;
    }
    let binding = match offer.adapter {
        Adapter::OpenAiCompatibleChat => runtime.chat_offer(offer).map(|(_, binding)| binding),
        Adapter::ConnectorQueue => runtime.queue_offer_binding(offer),
        Adapter::Mock => None,
    }?;
    Some(Target {
        model: public_model_id(&offer.model), offer_id: &offer.id, provider: &offer.provider,
        adapter: offer.adapter, service_tier: offer.service_tier, binding,
        upstream: offer.upstream_model.as_deref()?,
    })
}

async fn resolve_target<'a>(
    state: &AppState,
    catalog: &'a Catalog,
    runtime: &'a ProviderRuntime,
    access: &Access,
    scope: RequestScope<'_>,
    model: &str,
    offer_id: &str,
) -> ApiResult<Target<'a>> {
    let concrete = catalog.resolve_model(model);
    let policies = scope_read(&state.pool, async |connection| {
        Policies::load_for(connection, scope, access).await
    }).await?;
    catalog.offers.iter().find(|offer| offer.id == offer_id && public_model_id(&offer.model) == concrete)
        .and_then(|offer| visible_target(catalog, runtime, &policies, scope, offer))
        .ok_or_else(|| ApiError::NotFound("model offer history is unavailable".into()))
}

fn private_json<T>(value: T) -> (HeaderMap, Json<T>) {
    let mut headers = HeaderMap::new();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    (headers, Json(value))
}

#[utoipa::path(
    get, path = "/v1/catalog/performance/endpoints", operation_id = "listProjectPerformanceEndpoints", tag = "catalog",
    summary = "List current provider offers eligible for project history",
    description = "Lists concrete model offers visible under current policy. Requires requests:read. An offer can appear before it has any samples.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(InventoryParams),
    responses(
        (status = 200, description = "Currently visible compatible provider bindings.", body = EndpointInventory),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn list(
    State(state): State<AppState>,
    Extension(store): Extension<Arc<CatalogStore>>,
    Extension(runtime): Extension<Option<Arc<ProviderRuntime>>>,
    caller: GatewayCaller,
    Query(query): Query<InventoryParams>,
    headers: HeaderMap,
) -> ApiResult<(HeaderMap, Json<EndpointInventory>)> {
    let access = access::resolve(&state, caller, ScopeQuery {
        account_id: query.account_id, project_id: query.project_id,
    }, Permission::ReadRequests).await?;
    let scope = access.for_client(query.client_ref.as_deref())?;
    let catalog = store.current();
    let endpoints = if let Some(runtime) = runtime.as_deref() {
        let policies = scope_read(&state.pool, async |connection| {
            Policies::load_for(connection, scope, &access).await
        }).await?;
        catalog.offers.iter()
            .filter_map(|offer| visible_target(&catalog, runtime, &policies, scope, offer))
            .map(|target| target.summary())
            .collect()
    } else {
        Vec::new()
    };
    ReadRecheck { state: &state, headers }.confirm(scope, Permission::ReadRequests).await?;
    Ok(private_json(EndpointInventory { endpoints }))
}

#[utoipa::path(
    get, path = "/v1/catalog/models/{model}/offers/{offer_id}/performance",
    operation_id = "getProjectProviderPerformance", tag = "catalog",
    summary = "Read recent observed history for a project-visible provider offer",
    description = "Aggregates terminal acknowledged attempts from the caller's project and client scope. History follows the current concrete model, binding, upstream target, and service tier. Requests rejected before acceptance are outside the sample. Requires requests:read.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(("model" = String, Path, description = "Concrete catalog model or its current release alias."),
           ("offer_id" = String, Path, description = "Offer identifier from scoped model discovery."), QueryParams),
    responses(
        (status = 200, description = "Observed provider outcomes and metric coverage in UTC buckets.", body = EndpointPerformance),
        (status = 404, description = "No currently eligible offer history in this scope.", body = crate::error::GatewayError),
        (status = 503, description = "History read is busy or timed out. Retry the same read.", body = crate::error::GatewayError),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn get(
    State(state): State<AppState>,
    Extension(store): Extension<Arc<CatalogStore>>,
    Extension(runtime): Extension<Option<Arc<ProviderRuntime>>>,
    Extension(reads): Extension<ReadCapacity>,
    caller: GatewayCaller,
    Path((model, offer_id)): Path<(String, String)>,
    Query(query): Query<QueryParams>,
    headers: HeaderMap,
) -> ApiResult<(HeaderMap, Json<EndpointPerformance>)> {
    let access = access::resolve(&state, caller, ScopeQuery {
        account_id: query.account_id, project_id: query.project_id,
    }, Permission::ReadRequests).await?;
    let scope = access.for_client(query.client_ref.as_deref())?;
    if !valid_identifier(&model) || !valid_identifier(&offer_id) {
        return Err(ApiError::BadRequest("invalid model or offer identifier".into()));
    }
    let model = public_model_id(&model);
    let runtime = runtime.as_deref().ok_or_else(|| ApiError::NotFound("model offer history is unavailable".into()))?;
    let catalog = store.current();
    let target = resolve_target(&state, &catalog, runtime, &access, scope, model, &offer_id).await?;
    let (interval, window) = query.range.window(Utc::now());
    let rows = reads.history(&state.pool, false, async |connection| {
        endpoint_performance::history(connection, scope, endpoint_performance::Endpoint {
            offer: target.offer_id, provider: target.provider.as_str(), model: target.model,
            alternate_model: alternate_model_id(target.model), adapter: target.adapter.as_str(),
            binding_digest: target.binding, upstream_model: target.upstream, service_tier: target.service_tier.as_str(),
        }, &window).await
    }).await?;
    let current_access = ReadRecheck { state: &state, headers }.authorize(scope, Permission::ReadRequests).await?;
    current_access.confirm_read_scope(scope)?;
    let current_catalog = store.current();
    if resolve_target(&state, &current_catalog, runtime, &current_access, scope, model, &offer_id).await? != target {
        return Err(ApiError::Conflict("model offer changed while reading provider history".into()));
    }
    Ok(private_json(EndpointPerformance {
        model: model.to_owned(), resolved_model: (target.model != model).then(|| target.model.to_owned()),
        offer_id, provider: target.provider.clone(), service_tier: target.service_tier,
        range: query.range, interval, from: window.from, to: window.to, observed_at: window.to,
        latency_basis: target.latency_basis(), sample_limit_per_bucket: SAMPLE_LIMIT, minimum_tail_samples: MINIMUM_TAIL_SAMPLES,
        buckets: rows.into_iter().map(EndpointBucket::from).collect(),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn history_cutoffs_use_database_timestamp_precision() {
        let observed_at = DateTime::parse_from_rfc3339("2026-12-07T13:24:56.123456789Z")
            .unwrap()
            .to_utc();

        for range in [EndpointRange::Hours24, EndpointRange::Days7, EndpointRange::Days30] {
            let (_, window) = range.window(observed_at);
            assert_eq!(window.to.nanosecond(), 123_456_000);
            assert_eq!(window.to.timestamp_micros(), observed_at.timestamp_micros());
        }
    }
}
