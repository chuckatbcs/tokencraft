use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    response::Response,
};
use chrono::{DateTime, Utc};
use db_queries::gateway_requests::{self, CostState, RequestScope, RequestStatus, RequestTraceRow};
use ids::{AccountId, GatewayProjectId, GatewayRequestId};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    access::{self, GatewayCaller, Permission, ScopeQuery},
    catalog::public_model_id,
    chat::{
        provider_routing::{PerformanceTargets, Sort, project},
        response_healing::Outcome as ResponseHealingOutcome,
        session_affinity::Outcome,
    },
    handlers::{parse_request_id, single_header},
    quote::Quote,
    requests::{request_cost_state_schema, request_status_schema},
    route_performance::PerformanceTargetsOutcome,
    upstream_labels::{model_label, provider_label},
    CLIENT_REF,
};
use crate::{
    error::{ApiError, ApiResult},
    state::AppState,
};

#[derive(Serialize, ToSchema)]
pub(super) struct GenerationMetadata {
    #[schema(value_type = String)]
    id: GatewayRequestId,
    #[schema(value_type = String)]
    account_id: AccountId,
    #[schema(value_type = String)]
    project_id: GatewayProjectId,
    #[schema(schema_with = request_status_schema)]
    status: RequestStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    client_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    app_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    api_key_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    credential_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    trace_id: Option<String>,
    request_url: String,
    trace_url: String,
    route: GenerationRoute,
    timing: GenerationTiming,
    costs: GenerationCosts,
    #[serde(skip_serializing_if = "Option::is_none")]
    tokens: Option<GenerationTokens>,
    /// Disposition of requested buffered structured-output repair.
    #[serde(skip_serializing_if = "Option::is_none")]
    response_healing: Option<ResponseHealingOutcome>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_result_clipping: Option<super::chat::tool_result_limit::Applied>,
}

#[derive(Serialize, ToSchema)]
struct GenerationRoute {
    /// Model named in the admission quote, including `auto` when applicable.
    requested_model: String,
    /// Concrete catalog model selected when the received input was a release alias.
    #[serde(skip_serializing_if = "Option::is_none")]
    resolved_model: Option<String>,
    /// Caller-supplied model chain, in order, when present.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    requested_models: Vec<String>,
    /// Concrete visible models considered by an ordered list containing release aliases.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    resolved_models: Vec<String>,
    /// Catalog model on the current or final route.
    model: String,
    provider: String,
    /// Operator-declared tier fixed for every attempted offer on this request.
    service_tier: super::service_tier::ServiceTier,
    #[serde(skip_serializing_if = "Option::is_none")]
    requested_reasoning_effort: Option<super::reasoning::ReasoningEffort>,
    #[serde(skip_serializing_if = "Option::is_none")]
    requested_reasoning_max_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reported_upstream_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reported_upstream_provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    initial_provider: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    initial_offer_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    offer_id: Option<String>,
    /// Recorded Auto Code priority of the current or final offer.
    #[serde(skip_serializing_if = "Option::is_none")]
    coding_priority: Option<u16>,
    /// Benchmark evidence retained at admission for the current or final offer.
    #[serde(skip_serializing_if = "Option::is_none")]
    coding_benchmark: Option<super::catalog_benchmarks::CodingBenchmarkEvidence>,
    /// Offer switches recorded by the gateway. Same-offer retries are counted separately.
    offer_switches: usize,
    same_offer_retries: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    requested_performance_sort: Option<Sort>,
    #[serde(skip_serializing_if = "Option::is_none")]
    project_chat_sort: Option<project::Decision>,
    #[serde(skip_serializing_if = "Option::is_none")]
    performance_sort_applied: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    effective_cost_fallback: Option<super::route_performance::effective_cost::Fallback>,
    #[serde(skip_serializing_if = "Option::is_none")]
    effective_cost: Option<super::route_performance::effective_cost::Evidence>,
    #[serde(skip_serializing_if = "Option::is_none")]
    requested_performance_targets: Option<PerformanceTargets>,
    #[serde(skip_serializing_if = "Option::is_none")]
    performance_targets_outcome: Option<PerformanceTargetsOutcome>,
    #[serde(skip_serializing_if = "Option::is_none")]
    session_affinity: Option<Outcome>,
    #[serde(skip_serializing_if = "Option::is_none")]
    outcome_code: Option<String>,
}

#[derive(Serialize, ToSchema)]
struct GenerationTiming {
    admitted_at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sent_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    first_stored_output_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    terminal_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    time_to_send_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    send_to_first_stored_output_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    end_to_end_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    routing_decision: Option<super::routing_decision_timing::RoutingDecisionTiming>,
}

#[derive(Serialize, ToSchema)]
struct GenerationCosts {
    currency: &'static str,
    #[schema(schema_with = request_cost_state_schema)]
    state: CostState,
    #[serde(skip_serializing_if = "Option::is_none")]
    estimated_usd_nanos: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider_reported_usd_nanos: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    supplier_settled_usd_nanos: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    fixture_reported_usd_nanos: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    prompt_cache: Option<super::prompt_cache_cost::Effect>,
}

#[derive(Serialize, ToSchema)]
struct GenerationTokens {
    #[serde(skip_serializing_if = "Option::is_none")]
    input: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output: Option<i32>,
    /// Provider-reported reasoning tokens included in output.
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cached_input: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cache_write_input: Option<i32>,
}

#[utoipa::path(
    get, path = "/v1/generations/{id}", operation_id = "getGenerationMetadata", tag = "native",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(("id" = String, Path, description = "Native request ID."),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Limit the lookup to an authorized client."),
        ("If-None-Match" = Option<String>, Header, description = "Validator from a previous metadata read."), ScopeQuery),
    responses(
        (status = 200, body = GenerationMetadata, description = "Scoped route, timing, token and cost evidence.",
         headers(("ETag" = String, description = "Validator for the metadata."),
                 ("Retry-After" = u32, description = "Suggested time before reading active work again."))),
        (status = 304, description = "Authorized generation metadata is unchanged."),
        (status = 404, description = "Request is outside the allowed scope or unavailable.", body = crate::error::GatewayError),
        (status = 503, description = "Request metadata read is busy.", body = crate::error::GatewayError,
         headers(("Retry-After" = u32, description = "Seconds to wait before retrying."))),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn get(
    State(state): State<AppState>,
    caller: GatewayCaller,
    Query(query): Query<ScopeQuery>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let access = access::resolve(&state, caller, query, Permission::ReadRequests).await?;
    let scope = access.for_client(single_header(&headers, CLIENT_REF)?)?;
    let id = parse_request_id(&raw)?;
    let row = super::read_capacity::status_read(&state.pool, async |connection| {
        gateway_requests::get_request_trace(connection, scope, &id)
            .await?
            .ok_or_else(|| ApiError::NotFound("request not found".into()))
    })
    .await?;
    let actual = RequestScope {
        client_ref: row.request.client_ref.as_deref(),
        ..scope
    };
    access::ReadRecheck {
        state: &state,
        headers: headers.clone(),
    }
    .confirm(actual, Permission::ReadRequests)
    .await?;
    let metadata = metadata(scope, row)?;
    super::polling::status_response(&headers, metadata.status, &metadata)
}

fn elapsed(start: Option<DateTime<Utc>>, end: Option<DateTime<Utc>>) -> Option<i64> {
    let (start, end) = (start?, end?);
    (end >= start).then(|| (end - start).num_milliseconds())
}

fn metadata(scope: RequestScope<'_>, trace: RequestTraceRow) -> ApiResult<GenerationMetadata> {
    let routing_decision = super::routing_decision_timing::RoutingDecisionTiming::recorded(&trace);
    let row = trace.request;
    let quote = Quote::deserialize(&row.quote)
        .map_err(|_| ApiError::Internal("invalid stored generation quote".into()))?;
    let initial = quote.selected_candidate();
    let initial_provider = initial.map(|offer| offer.provider.as_str().to_owned());
    let estimated = row
        .fallback_estimate
        .or_else(|| initial.and_then(|offer| offer.estimated_usd_nanos));
    let retries = trace
        .route_retries
        .as_ref()
        .and_then(serde_json::Value::as_array);
    let switches: Vec<_> = retries
        .into_iter()
        .flatten()
        .filter(|retry| retry["kind"] == "offer_fallback")
        .collect();
    let offer_id = switches
        .last()
        .and_then(|retry| retry["decision"]["next_offer_id"].as_str())
        .map(str::to_owned)
        .or_else(|| quote.selected_offer_id.clone());
    let coding_candidate = offer_id.as_ref().and_then(|id| quote.candidates.iter().find(|offer| &offer.offer_id == id));
    let prompt_cache = super::prompt_cache_cost::recorded(&row, &quote);
    let coding_priority = coding_candidate.and_then(|offer| offer.coding_priority);
    let coding_benchmark = coding_candidate.and_then(|offer| offer.coding_benchmark.clone());
    let effective_cost = coding_candidate.and_then(|offer| offer.effective_cost.clone());
    let terminal = row.completed_at.or(row.failed_at).or(row.canceled_at);
    let first_output = row.stream_started_at.filter(|first| {
        row.submitted_at.is_some_and(|sent| *first >= sent)
            && terminal.is_none_or(|end| *first <= end)
    });
    let tokens = [
        row.input_tokens,
        row.output_tokens,
        row.reasoning_tokens,
        row.cached_input_tokens,
        row.cache_write_input_tokens,
    ]
    .iter()
    .any(Option::is_some)
    .then_some(GenerationTokens {
        input: row.input_tokens,
        output: row.output_tokens,
        reasoning: row.reasoning_tokens,
        cached_input: row.cached_input_tokens,
        cache_write_input: row.cache_write_input_tokens,
    });
    let query = format!("account_id={}&project_id={}", scope.account, scope.project);
    let request_url = format!("/v1/requests/{}?{query}", row.id);
    let trace_url = format!("/v1/requests/{}/trace?{query}", row.id);
    let requested_performance_sort = quote
        .provider_routing
        .as_ref()
        .and_then(|provider| provider.performance_sort());
    let project_chat_sort = quote.routing.as_ref().and_then(|routing| routing.chat_provider_sort);
    let performance_sort_applied = quote.performance_sort().map(|_| {
        quote
            .performance_window
            .as_ref()
            .is_some_and(|window| window.applied)
    });
    let requested_performance_targets = quote.provider_routing.as_ref().and_then(|provider| provider.performance_targets());
    let performance_targets_outcome = quote.performance_window.as_ref().and_then(|window| window.targets_outcome);
    let effective_cost_fallback = quote.performance_window.as_ref().and_then(|window| window.effective_cost_fallback);
    Ok(GenerationMetadata {
        id: row.id,
        account_id: scope.account.clone(),
        project_id: row.project_id,
        status: row.status,
        client_ref: row.client_ref,
        app_ref: row.app_ref,
        api_key_ref: row.api_key_ref,
        credential_id: row.credential_id,
        trace_id: row.trace_id,
        request_url,
        trace_url,
        tokens,
        response_healing: row.response_healing.as_deref().and_then(ResponseHealingOutcome::parse),
        tool_result_clipping: quote.tool_result_clipping,
        route: GenerationRoute {
            requested_model: public_model_id(&quote.input.model).to_owned(),
            resolved_model: quote.resolved_model,
            requested_models: quote.model_order.clone(),
            resolved_models: quote.resolved_model_order,
            model: public_model_id(&row.model).to_owned(),
            provider: row.provider,
            service_tier: quote.input.service_tier,
            requested_reasoning_effort: quote.input.reasoning_effort,
            requested_reasoning_max_tokens: quote.input.reasoning_max_tokens,
            reported_upstream_model: model_label(row.reported_model.as_deref()).map(str::to_owned),
            reported_upstream_provider: provider_label(row.reported_provider.as_deref())
                .map(str::to_owned),
            initial_provider,
            initial_offer_id: quote.selected_offer_id,
            offer_id,
            coding_priority,
            coding_benchmark,
            offer_switches: switches.len(),
            same_offer_retries: retries.map_or(0, Vec::len) - switches.len(),
            requested_performance_sort,
            project_chat_sort,
            performance_sort_applied,
            effective_cost_fallback,
            effective_cost,
            requested_performance_targets,
            performance_targets_outcome,
            session_affinity: quote.session_affinity,
            outcome_code: row.error_code,
        },
        timing: GenerationTiming {
            admitted_at: row.created_at,
            sent_at: row.submitted_at,
            first_stored_output_at: first_output,
            terminal_at: terminal,
            time_to_send_ms: elapsed(Some(row.created_at), row.submitted_at),
            send_to_first_stored_output_ms: elapsed(row.submitted_at, first_output),
            end_to_end_ms: elapsed(Some(row.created_at), terminal),
            routing_decision,
        },
        costs: GenerationCosts {
            currency: "USD",
            state: row.cost_state,
            estimated_usd_nanos: estimated.map(|amount| amount.to_string()),
            provider_reported_usd_nanos: row.upstream_usd_nanos.map(|amount| amount.to_string()),
            supplier_settled_usd_nanos: row.settlement_amount.map(|amount| amount.to_string()),
            fixture_reported_usd_nanos: (row.adapter == "mock")
                .then_some(row.reported_usd_nanos)
                .flatten()
                .map(|amount| amount.to_string()),
            prompt_cache,
        },
    })
}
