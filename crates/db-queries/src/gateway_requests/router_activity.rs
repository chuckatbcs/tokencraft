use chrono::{DateTime, NaiveDate, Utc};
use ids::GatewayRequestId;
use serde::Deserialize;
use sqlx::{PgExecutor, Postgres, QueryBuilder, types::Json};

use super::{RequestScope, list_requests::push_scope};

pub const MAX_REQUESTS: i64 = 10_000;
pub const MAX_BUCKETS: i64 = 2_000;

#[derive(Deserialize)]
pub struct RouteBucket {
    pub day: NaiveDate,
    pub model: String,
    pub provider: String,
    pub requests: i64,
    pub succeeded: i64,
    pub failed: i64,
    pub pending: i64,
    pub unconfirmed: i64,
    pub canceled: i64,
    pub fell_back: i64,
    pub provider_cost_requests: i64,
    pub estimated_usd_nanos: String,
    pub provider_reported_usd_nanos: Option<String>,
    pub latest_request_id: GatewayRequestId,
    pub latest_request_at: DateTime<Utc>,
}

#[derive(sqlx::FromRow)]
pub struct Activity {
    pub scanned: i64,
    pub buckets: Json<Vec<RouteBucket>>,
}

pub async fn read<'e>(
    exec: impl PgExecutor<'e>, scope: RequestScope<'_>, router: &str,
    from: DateTime<Utc>, to: DateTime<Utc>,
) -> sqlx::Result<Activity> {
    // Bound matching admissions before joining provider evidence.
    let mut query = QueryBuilder::<Postgres>::new(r#"
        WITH cohort AS MATERIALIZED (
          SELECT r.account_id, r.id, r.created_at, r.model, r.provider, r.estimated_usd_nanos,
                 CASE WHEN r.uncertain_at IS NOT NULL THEN 'unconfirmed'
                      WHEN r.failed_at IS NOT NULL THEN 'failed'
                      WHEN r.canceled_at IS NOT NULL THEN 'canceled'
                      WHEN r.succeeded_at IS NOT NULL THEN 'succeeded' ELSE 'pending' END AS state
          FROM gateway_requests r WHERE "#);
    push_scope(&mut query, scope, false);
    query.push(" AND r.created_at >= ").push_bind(from).push(" AND r.created_at < ").push_bind(to)
        .push(" AND r.adapter IN ('openai_compatible_chat', 'openrouter_chat') AND r.quote #>> '{input,model}' = ").push_bind(router)
        .push(" ORDER BY r.created_at DESC LIMIT ").push_bind(MAX_REQUESTS + 1)
        .push(r#"
        ), bounds AS (SELECT count(*) AS scanned FROM cohort),
        routed AS MATERIALIZED (
          SELECT r.* FROM cohort r, bounds
          WHERE bounds.scanned <= "#).push_bind(MAX_REQUESTS)
        .push(r#"
        ), buckets AS (
          SELECT (r.created_at AT TIME ZONE 'UTC')::date AS day, r.model, r.provider,
                 count(*) AS requests,
                 count(*) FILTER (WHERE r.state = 'succeeded') AS succeeded,
                 count(*) FILTER (WHERE r.state = 'failed') AS failed,
                 count(*) FILTER (WHERE r.state = 'pending') AS pending,
                 count(*) FILTER (WHERE r.state = 'unconfirmed') AS unconfirmed,
                 count(*) FILTER (WHERE r.state = 'canceled') AS canceled,
                 count(*) FILTER (WHERE p.route_retries @> '[{"kind":"offer_fallback"}]'::jsonb) AS fell_back,
                 count(u.reported_cost) AS provider_cost_requests,
                 sum(r.estimated_usd_nanos)::text AS estimated_usd_nanos,
                 sum(u.reported_cost)::text AS provider_reported_usd_nanos,
                 (array_agg(r.id ORDER BY r.created_at DESC, r.id DESC))[1] AS latest_request_id,
                 max(r.created_at) AS latest_request_at
          FROM routed r
          LEFT JOIN gateway_provider_runs p ON p.request_id = r.id
          LEFT JOIN LATERAL (
            SELECT sum(amount_usd_nanos) AS reported_cost
            FROM gateway_usage_observations
            WHERE account_id = r.account_id AND request_id = r.id
              AND source IN ('local_chat_report', 'openrouter_report',
                             'local_chat_stream_partial', 'openrouter_stream_partial')
          ) u ON true
          GROUP BY 1, r.model, r.provider
          ORDER BY 1, r.model, r.provider
          LIMIT "#).push_bind(MAX_BUCKETS + 1)
        .push(r#"
        )
        SELECT scanned, coalesce((SELECT jsonb_agg(to_jsonb(buckets) ORDER BY day, model, provider) FROM buckets), '[]') AS buckets
        FROM bounds"#);
    query.build_query_as().fetch_one(exec).await
}
