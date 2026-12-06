use chrono::{DateTime, Utc};
use sqlx::PgExecutor;

use super::RequestScope;

pub struct Endpoint<'a> {
    pub offer: &'a str,
    pub provider: &'a str,
    pub model: &'a str,
    pub alternate_model: Option<&'a str>,
    pub adapter: &'a str,
    pub binding_digest: &'a str,
    pub upstream_model: &'a str,
    pub service_tier: &'a str,
}

pub struct Window {
    pub from: DateTime<Utc>,
    pub to: DateTime<Utc>,
    pub buckets: i32,
    pub bucket_seconds: i32,
    pub sample_limit: i64,
}

pub struct Bucket {
    pub start: DateTime<Utc>,
    pub end: DateTime<Utc>,
    pub samples: i64,
    pub succeeded: i64,
    pub failed: i64,
    pub unconfirmed: i64,
    pub truncated: bool,
    pub completion_samples: i64,
    pub completion_p50_ms: Option<i64>,
    pub completion_p90_ms: Option<i64>,
    pub first_output_samples: i64,
    pub first_output_p50_ms: Option<i64>,
    pub first_output_p90_ms: Option<i64>,
    pub throughput_samples: i64,
    pub throughput_p10: Option<f64>,
    pub throughput_p50: Option<f64>,
    pub tool_quality_valid: i64,
    pub tool_quality_malformed_arguments: i64,
    pub tool_quality_unknown_tool: i64,
    pub tool_quality_contract_violation: i64,
    pub tool_quality_truncated: bool,
}

pub async fn history<'e>(
    exec: impl PgExecutor<'e>,
    scope: RequestScope<'_>,
    endpoint: Endpoint<'_>,
    window: &Window,
) -> sqlx::Result<Vec<Bucket>> {
    sqlx::query_file_as!(
        Bucket,
        "src/gateway_requests/endpoint_performance.sql",
        scope.account.as_str(),
        scope.project.as_str(),
        scope.client_ref,
        endpoint.offer,
        endpoint.provider,
        endpoint.model,
        endpoint.alternate_model,
        endpoint.adapter,
        endpoint.binding_digest,
        endpoint.upstream_model,
        endpoint.service_tier,
        window.from,
        window.to,
        window.buckets,
        window.bucket_seconds,
        window.sample_limit,
    )
    .fetch_all(exec)
    .await
}
