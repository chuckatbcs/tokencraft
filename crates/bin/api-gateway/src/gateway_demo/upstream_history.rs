use axum::{
    Extension, Json,
    extract::{Query, State},
    http::HeaderMap,
};
use chrono::{DateTime, NaiveDate, NaiveTime, Utc};
use db_queries::gateway_requests::{
    RequestStatus,
    upstream_history::{self as database, Filter, Row},
};
use ids::{GatewayProjectId, GatewayRequestId};
use serde::{Deserialize, Serialize};

use super::{
    access::{self, GatewayCaller, Permission, ScopeQuery},
    catalog::{Provider, valid_identifier},
    compute_evidence::{ComputeAttempt, ComputeOutcome},
    handlers::parse_request_id,
    read_capacity::ReadCapacity,
    requests::request_status_schema,
    upstream_labels::provider_label,
};
use crate::{
    error::{ApiError, ApiResult},
    state::AppState,
};

const PAGE_SIZE: usize = 25;

#[derive(Deserialize, utoipa::IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct HistoryQuery {
    account_id: Option<String>,
    project_id: Option<String>,
    client_ref: Option<String>,
    /// Inclusive UTC request acceptance date.
    from: NaiveDate,
    /// Exclusive UTC request acceptance date. The window can span at most 92 days.
    to: NaiveDate,
    /// Use next_after from the previous page with the same scope and filters.
    after: Option<String>,
    request_id: Option<String>,
    /// Exact stored model ID.
    model: Option<String>,
    /// Latest routing provider. Matches the displayed gateway provider.
    provider: Option<Provider>,
    #[param(schema_with = request_status_schema)]
    status: Option<RequestStatus>,
    api_key_ref: Option<String>,
    credential_id: Option<String>,
}

#[derive(Serialize, utoipa::ToSchema)]
pub(super) struct UpstreamRequestPage {
    requests: Vec<UpstreamRequest>,
    #[schema(value_type = Option<String>)]
    next_after: Option<GatewayRequestId>,
}

#[derive(Serialize, utoipa::ToSchema)]
struct UpstreamRequest {
    #[schema(value_type = String)]
    id: GatewayRequestId,
    #[schema(value_type = String)]
    project_id: GatewayProjectId,
    model: String,
    provider: String,
    #[schema(schema_with = request_status_schema)]
    status: RequestStatus,
    created_at: DateTime<Utc>,
    client_ref: Option<String>,
    api_key_ref: Option<String>,
    credential_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reported_provider: Option<String>,
    /// Gateway request acceptance to recorded outcome. Includes time outside the provider.
    #[serde(skip_serializing_if = "Option::is_none")]
    request_elapsed_ms: Option<i64>,
    /// Evidence for explicitly recorded retries, transport outcomes, and the current submission.
    /// Compute records may describe the same submission as the current gateway record.
    evidence: Vec<Evidence>,
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[schema(as = UpstreamRequestEvidence)]
enum Evidence {
    RouteRetry {
        provider: Option<Provider>,
        offer_id: String,
        recorded_at: DateTime<Utc>,
        outcome: RetryOutcome,
    },
    ComputeTransport {
        outcome: ComputeTransportOutcome,
        http_status: Option<u16>,
        recorded_at: DateTime<Utc>,
        /// Compute target selection to transport observation. This does not measure inference completion.
        transport_observation_ms: Option<i64>,
    },
    CurrentSubmission {
        /// Gateway send authorization. The actual network send can occur later.
        authorized_at: Option<DateTime<Utc>>,
        acknowledged_at: Option<DateTime<Utc>>,
        first_saved_output_at: Option<DateTime<Utc>>,
        result_observed_at: Option<DateTime<Utc>>,
        provider_response_observed: bool,
        authorization_to_acknowledgement_ms: Option<i64>,
        authorization_to_first_saved_output_ms: Option<i64>,
        authorization_to_result_observation_ms: Option<i64>,
    },
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
enum RetryOutcome {
    RateLimited,
    RejectedBeforeAcceptance,
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
enum ComputeTransportOutcome {
    ConnectionFailed,
    CapacityRejected,
    ResponseStarted,
    UpstreamError,
    TransportUnconfirmed,
}

#[derive(Deserialize)]
struct RouteRetry {
    at: DateTime<Utc>,
    kind: Option<String>,
    decision: RouteDecision,
}

#[derive(Deserialize)]
struct RouteDecision {
    offer_id: String,
    previous_provider: Option<Provider>,
}

#[derive(Deserialize)]
struct Candidate {
    offer_id: String,
    provider: Provider,
}

fn ms(start: Option<DateTime<Utc>>, end: Option<DateTime<Utc>>) -> Option<i64> {
    let (start, end) = (start?, end?);
    (end >= start).then(|| (end - start).num_milliseconds())
}

fn read_rows<T: serde::de::DeserializeOwned>(value: serde_json::Value) -> Vec<T> {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|value| T::deserialize(value).ok())
        .collect()
}

impl From<Row> for UpstreamRequest {
    fn from(row: Row) -> Self {
        let candidates: Vec<Candidate> = row.candidates.map(read_rows).unwrap_or_default();
        let retries: Vec<RouteRetry> = read_rows(row.route_retries);
        let mut evidence: Vec<_> = retries
            .into_iter()
            .filter_map(|retry| {
                let outcome = match retry.kind.as_deref() {
                    None => RetryOutcome::RateLimited,
                    Some("offer_fallback") => RetryOutcome::RejectedBeforeAcceptance,
                    _ => return None,
                };
                let decision = retry.decision;
                if !valid_identifier(&decision.offer_id) {
                    return None;
                }
                let provider = decision.previous_provider.or_else(|| {
                    candidates
                        .iter()
                        .find(|candidate| candidate.offer_id == decision.offer_id)
                        .map(|candidate| candidate.provider.clone())
                });
                Some(Evidence::RouteRetry {
                    provider,
                    offer_id: decision.offer_id,
                    recorded_at: retry.at,
                    outcome,
                })
            })
            .collect();
        let compute: Vec<ComputeAttempt> = read_rows(row.compute_attempts);
        evidence.extend(compute.into_iter().filter_map(|attempt| {
            let result = attempt.result?;
            let outcome = match result.response.status {
                ComputeOutcome::ConnectionFailed => ComputeTransportOutcome::ConnectionFailed,
                ComputeOutcome::CapacityRejected => ComputeTransportOutcome::CapacityRejected,
                ComputeOutcome::ResponseStarted => ComputeTransportOutcome::ResponseStarted,
                ComputeOutcome::UpstreamError => ComputeTransportOutcome::UpstreamError,
                ComputeOutcome::TransportUnconfirmed => {
                    ComputeTransportOutcome::TransportUnconfirmed
                }
                ComputeOutcome::DeadlineBeforeSend => return None,
            };
            Some(Evidence::ComputeTransport {
                outcome,
                http_status: result
                    .response
                    .http_status
                    .filter(|status| (100..=599).contains(status)),
                recorded_at: attempt.started_at,
                transport_observation_ms: ms(Some(attempt.started_at), Some(result.observed_at)),
            })
        }));
        if row.authorized_at.is_some()
            || row.acknowledged_at.is_some()
            || row.first_saved_output_at.is_some()
            || row.result_observed_at.is_some()
            || row.provider_response_observed
        {
            evidence.push(Evidence::CurrentSubmission {
                authorized_at: row.authorized_at,
                acknowledged_at: row.acknowledged_at,
                first_saved_output_at: row.first_saved_output_at,
                result_observed_at: row.result_observed_at,
                provider_response_observed: row.provider_response_observed,
                authorization_to_acknowledgement_ms: ms(row.authorized_at, row.acknowledged_at),
                authorization_to_first_saved_output_ms: ms(
                    row.authorized_at,
                    row.first_saved_output_at,
                ),
                authorization_to_result_observation_ms: ms(
                    row.authorized_at,
                    row.result_observed_at,
                ),
            });
        }
        Self {
            id: row.id,
            project_id: row.project_id,
            model: row.model,
            provider: row.provider,
            status: row.status,
            created_at: row.created_at,
            client_ref: row.client_ref,
            api_key_ref: row.api_key_ref,
            credential_id: row.credential_id,
            reported_provider: provider_label(row.reported_provider.as_deref()).map(str::to_owned),
            request_elapsed_ms: ms(Some(row.created_at), row.finished_at),
            evidence,
        }
    }
}

#[utoipa::path(
    get, path = "/v1/upstream-requests", operation_id = "listUpstreamRequests", tag = "native",
    summary = "List scoped upstream request evidence",
    description = "Returns up to 25 parent receipts with recorded upstream evidence in newest-first admission order. The date window uses request acceptance. Send authorization and transport outcomes do not establish provider acceptance. Compute and submission records can refer to the same network request. A project key requires requests:read.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(HistoryQuery),
    responses(
        (status = 200, description = "Page of upstream evidence grouped by parent receipt.", body = UpstreamRequestPage),
        (status = 503, description = "History capacity is busy. Retry the same filters.", body = crate::error::GatewayError,
            headers(("Retry-After" = u8, description = "Seconds to wait."))),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn list(
    State(state): State<AppState>,
    Extension(capacity): Extension<ReadCapacity>,
    caller: GatewayCaller,
    Query(query): Query<HistoryQuery>,
    headers: HeaderMap,
) -> ApiResult<Json<UpstreamRequestPage>> {
    let access = access::resolve(
        &state,
        caller,
        ScopeQuery {
            account_id: query.account_id,
            project_id: query.project_id,
        },
        Permission::ReadRequests,
    )
    .await?;
    let scope = access.for_client(query.client_ref.as_deref())?;
    if !(1..=92).contains(&(query.to - query.from).num_days()) {
        return Err(ApiError::BadRequest(
            "use a positive UTC date range of up to 92 days".into(),
        ));
    }
    let model = query.model.as_deref();
    if model.is_some_and(|model| !valid_identifier(model)) {
        return Err(ApiError::BadRequest("invalid model".into()));
    }
    access::validate_key_filters(query.api_key_ref.as_deref(), query.credential_id.as_deref())?;
    let after = query.after.as_deref().map(parse_request_id).transpose()?;
    let request = query
        .request_id
        .as_deref()
        .map(parse_request_id)
        .transpose()?;
    let filter = Filter {
        after: after.as_ref(),
        request: request.as_ref(),
        model,
        provider: query.provider.as_ref().map(Provider::as_str),
        status: query.status,
        api_key_ref: query.api_key_ref.as_deref(),
        credential_id: query.credential_id.as_deref(),
        from: query.from.and_time(NaiveTime::MIN).and_utc(),
        to: query.to.and_time(NaiveTime::MIN).and_utc(),
    };
    let rows = capacity
        .history(&state.pool, request.is_some(), async |connection| {
            database::list(connection, scope, filter, (PAGE_SIZE + 1) as i64).await
        })
        .await?;
    access::ReadRecheck {
        state: &state,
        headers,
    }
    .confirm(scope, Permission::ReadRequests)
    .await?;
    let next_after = (rows.len() > PAGE_SIZE).then(|| rows[PAGE_SIZE - 1].id.clone());
    Ok(Json(UpstreamRequestPage {
        requests: rows
            .into_iter()
            .take(PAGE_SIZE)
            .map(UpstreamRequest::from)
            .collect(),
        next_after,
    }))
}
