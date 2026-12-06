use chrono::{DateTime, Utc};
use ids::GatewayRequestId;
use sqlx::{PgExecutor, Postgres, QueryBuilder};

use super::{RequestScope, RequestStatus, list_requests::push_scope};

pub const MAX_WINDOW_REQUESTS: usize = 5_000;

#[derive(sqlx::FromRow)]
pub struct Member {
    pub id: GatewayRequestId,
    pub group_id: String,
    pub created_at: DateTime<Utc>,
    pub status: RequestStatus,
    pub model: String,
    pub provider: String,
    pub reported_provider: Option<String>,
    pub upstream_observed: bool,
    pub estimated_usd_nanos: i64,
    pub provider_reported_usd_nanos: Option<String>,
    pub input_tokens: Option<i64>,
    pub output_tokens: Option<i64>,
    pub reasoning_tokens: Option<i64>,
    pub cached_input_tokens: Option<i64>,
    pub cache_write_input_tokens: Option<i64>,
}

/// Bound the indexed receipt cohort before probing provider observations.
/// The extra row lets the caller reject over-wide windows without reporting partial totals.
pub async fn members<'e>(
    exec: impl PgExecutor<'e>, scope: RequestScope<'_>, group: Option<&str>, from: DateTime<Utc>, to: DateTime<Utc>,
) -> sqlx::Result<Vec<Member>> {
    let mut query = QueryBuilder::<Postgres>::new(r#"WITH bounded AS MATERIALIZED (
        SELECT r.sid, r.id, r.account_id, r.chat_session_group_id AS group_id, r.created_at, r.model, r.provider,
               r.estimated_usd_nanos,
               CASE WHEN r.uncertain_at IS NOT NULL THEN 'awaiting_reconciliation'
                    WHEN r.failed_at IS NOT NULL THEN 'failed'
                    WHEN r.canceled_at IS NOT NULL THEN 'canceled'
                    WHEN r.succeeded_at IS NOT NULL THEN 'succeeded'
                    WHEN r.dispatched_at IS NOT NULL THEN 'running' ELSE 'queued' END::text AS status
        FROM gateway_requests r WHERE "#);
    push_scope(&mut query, scope, false);
    query.push(" AND r.chat_session_group_id IS NOT NULL AND r.created_at >= ").push_bind(from)
        .push(" AND r.created_at < ").push_bind(to);
    if let Some(id) = group {
        query.push(" AND r.chat_session_group_id = ").push_bind(id);
    }
    query.push(" ORDER BY r.created_at DESC, r.sid DESC LIMIT ").push_bind(MAX_WINDOW_REQUESTS as i64 + 1)
        .push(") SELECT r.id, r.group_id, r.created_at, r.status, r.model, r.provider, r.estimated_usd_nanos, ");
    if group.is_some() {
        query.push(r#"p.reported_provider,
            (p.upstream_handle IS NOT NULL OR p.reported_provider IS NOT NULL OR p.reported_model IS NOT NULL
             OR p.stream_started_at IS NOT NULL) AS upstream_observed,
            u.provider_reported_usd_nanos, u.input_tokens, u.output_tokens, u.reasoning_tokens,
            u.cached_input_tokens, u.cache_write_input_tokens
            FROM bounded r LEFT JOIN gateway_provider_runs p ON p.request_id = r.id
            LEFT JOIN LATERAL (
                SELECT sum(amount_usd_nanos)::text AS provider_reported_usd_nanos,
                       sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens,
                       sum(reasoning_tokens) AS reasoning_tokens, sum(cached_input_tokens) AS cached_input_tokens,
                       sum(cache_write_input_tokens) AS cache_write_input_tokens
                FROM gateway_usage_observations u WHERE u.account_id = r.account_id AND u.request_id = r.id
                  AND u.source = 'local_chat_report'
            ) u ON true "#);
    } else {
        query.push(r#"NULL::text AS reported_provider, false AS upstream_observed,
            NULL::text AS provider_reported_usd_nanos, NULL::bigint AS input_tokens, NULL::bigint AS output_tokens,
            NULL::bigint AS reasoning_tokens, NULL::bigint AS cached_input_tokens, NULL::bigint AS cache_write_input_tokens
            FROM bounded r "#);
    }
    query.push("ORDER BY r.created_at DESC, r.sid DESC");
    query.build_query_as().fetch_all(exec).await
}
