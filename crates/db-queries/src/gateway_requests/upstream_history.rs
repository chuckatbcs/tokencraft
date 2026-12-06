use chrono::{DateTime, Utc};
use ids::{GatewayProjectId, GatewayRequestId};
use sqlx::{PgExecutor, Postgres, QueryBuilder};

use super::{
    RequestScope, RequestStatus,
    list_requests::{push_cursor, push_key_filters, push_scope},
};

pub struct Filter<'a> {
    pub after: Option<&'a GatewayRequestId>,
    pub request: Option<&'a GatewayRequestId>,
    pub from: DateTime<Utc>,
    pub to: DateTime<Utc>,
    pub model: Option<&'a str>,
    pub provider: Option<&'a str>,
    pub status: Option<RequestStatus>,
    pub api_key_ref: Option<&'a str>,
    pub credential_id: Option<&'a str>,
}

#[derive(sqlx::FromRow)]
pub struct Row {
    pub id: GatewayRequestId,
    pub project_id: GatewayProjectId,
    pub created_at: DateTime<Utc>,
    pub status: RequestStatus,
    pub provider: String,
    pub model: String,
    pub client_ref: Option<String>,
    pub api_key_ref: Option<String>,
    pub credential_id: Option<String>,
    pub finished_at: Option<DateTime<Utc>>,
    pub authorized_at: Option<DateTime<Utc>>,
    pub acknowledged_at: Option<DateTime<Utc>>,
    pub first_saved_output_at: Option<DateTime<Utc>>,
    pub result_observed_at: Option<DateTime<Utc>>,
    pub provider_response_observed: bool,
    pub reported_provider: Option<String>,
    pub route_retries: serde_json::Value,
    pub candidates: Option<serde_json::Value>,
    pub compute_attempts: serde_json::Value,
}

pub async fn list<'e>(
    exec: impl PgExecutor<'e>,
    scope: RequestScope<'_>,
    filter: Filter<'_>,
    limit: i64,
) -> sqlx::Result<Vec<Row>> {
    let mut query = QueryBuilder::<Postgres>::new(
        r#"SELECT r.id, r.project_id, r.created_at, lifecycle.status, r.provider, r.model, r.client_ref,
              CASE WHEN left(r.actor_id, 4) IN ('svc_', 'key_') THEN r.actor_id END AS api_key_ref,
              coalesce(r.admitting_key_id, CASE WHEN left(r.actor_id, 4) = 'key_' THEN r.actor_id END) AS credential_id,
              coalesce(r.succeeded_at, r.failed_at, r.canceled_at, r.uncertain_at) AS finished_at,
              evidence.authorized_at, p.accepted_at AS acknowledged_at, p.stream_started_at AS first_saved_output_at,
              p.result_observed_at, p.reported_provider, p.route_retries,
              (p.upstream_handle IS NOT NULL OR p.reported_model IS NOT NULL OR p.reported_provider IS NOT NULL) AS provider_response_observed,
              CASE WHEN p.route_retries <> '[]'::jsonb THEN r.quote->'candidates' END AS candidates,
              CASE WHEN r.adapter = 'openai_compatible_chat' THEN p.compute_attempts ELSE '[]'::jsonb END AS compute_attempts
         FROM gateway_requests r JOIN gateway_provider_runs p ON p.request_id = r.id
         CROSS JOIN LATERAL (SELECT CASE
           WHEN r.uncertain_at IS NOT NULL THEN 'awaiting_reconciliation'
           WHEN r.failed_at IS NOT NULL THEN 'failed'
           WHEN r.canceled_at IS NOT NULL THEN 'canceled'
           WHEN r.succeeded_at IS NOT NULL THEN 'succeeded'
           WHEN r.dispatched_at IS NOT NULL THEN 'running' ELSE 'queued' END AS status) lifecycle
         CROSS JOIN LATERAL (SELECT CASE
           WHEN r.provider_submit_started_at >= r.dispatched_at THEN r.provider_submit_started_at
           WHEN r.connector_submit_started_at >= r.dispatched_at THEN r.connector_submit_started_at END AS authorized_at) evidence
         WHERE "#,
    );
    push_scope(&mut query, scope, false);
    push_cursor(&mut query, scope, filter.after);
    let key_column = push_key_filters(&mut query, filter.api_key_ref, filter.credential_id);
    query
        .push(" AND r.created_at >= ")
        .push_bind(filter.from)
        .push(" AND r.created_at < ")
        .push_bind(filter.to);
    if let Some(request) = filter.request {
        query.push(" AND r.id = ").push_bind(request.as_str());
    }
    if let Some(model) = filter.model {
        query.push(" AND r.model = ").push_bind(model);
    }
    if let Some(provider) = filter.provider {
        query.push(" AND r.provider = ").push_bind(provider);
    }
    if let Some(status) = filter.status {
        query.push(" AND lifecycle.status = ").push_bind(status);
    }
    // An active offer or a claimed worker lease alone provides no upstream evidence.
    // Compute records without observable transport outcomes also cannot attest to a send.
    query.push(r#" AND r.adapter <> 'mock' AND (
        p.route_retries <> '[]'::jsonb OR p.accepted_at IS NOT NULL OR p.result_observed_at IS NOT NULL
        OR p.stream_started_at IS NOT NULL OR p.upstream_handle IS NOT NULL OR p.reported_model IS NOT NULL OR p.reported_provider IS NOT NULL
        OR (evidence.authorized_at IS NOT NULL AND p.compute_attempts = '[]'::jsonb)
        OR (r.adapter = 'openai_compatible_chat' AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(p.compute_attempts) AS attempt
            WHERE attempt #>> '{result,status}' IN (
                'connection_failed', 'capacity_rejected', 'response_started', 'upstream_error', 'transport_unconfirmed'
            )
        ))
    ) ORDER BY "#);
    if let Some(column) = key_column {
        query.push(column).push(", ");
    }
    query.push("r.sid DESC LIMIT ").push_bind(limit);
    query.build_query_as().fetch_all(exec).await
}
