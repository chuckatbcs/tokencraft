use chrono::{DateTime, Utc};
use sqlx::PgExecutor;

use super::RequestScope;

pub struct ModelRetirementActivity {
    pub requests: i64,
    pub last_admitted_at: Option<DateTime<Utc>>,
    pub send_authorized_requests: i64,
    pub last_send_authorized_at: Option<DateTime<Utc>>,
}

/// The request row records the active/final concrete model, including fallback.
/// Only the current route's send fence is counted, independently of its outcome.
pub async fn recent<'e>(
    executor: impl PgExecutor<'e>, scope: RequestScope<'_>, model: &str, legacy_model: Option<&str>,
    from: DateTime<Utc>, as_of: DateTime<Utc>, limit: i64,
) -> sqlx::Result<ModelRetirementActivity> {
    sqlx::query_as!(
        ModelRetirementActivity,
        r#"WITH recent AS MATERIALIZED (
            SELECT r.created_at, r.provider_submit_started_at
            FROM gateway_requests r
            WHERE r.account_id = $1 AND r.project_id = $2
              AND ($3::text IS NULL OR r.client_ref = $3)
              AND r.created_at >= $4 AND r.created_at < $5
              AND r.model IN ($6, $7)
            ORDER BY r.created_at DESC
            LIMIT $8
        )
        SELECT count(*) AS "requests!",
            max(created_at) AS last_admitted_at,
            count(*) FILTER (WHERE provider_submit_started_at >= $4 AND provider_submit_started_at < $5)
                AS "send_authorized_requests!",
            max(provider_submit_started_at) FILTER (WHERE provider_submit_started_at >= $4 AND provider_submit_started_at < $5)
                AS last_send_authorized_at
        FROM recent"#,
        scope.account.as_str(), scope.project.as_str(), scope.client_ref, from, as_of, model, legacy_model, limit,
    )
    .fetch_one(executor)
    .await
}
