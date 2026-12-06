use chrono::{DateTime, Utc};
use ids::{AccountId, GatewayProjectId};
use sqlx::{PgConnection, PgExecutor};

use crate::gateway_projects::{credential_budget::{Credential, CredentialBudget}, principal_budget::BudgetPeriod};

use super::budget_alerts::{self, CredentialAttribution, Subject};

pub struct CredentialUsage {
    pub reserved_usd_nanos: String,
    pub remaining_usd_nanos: Option<String>,
    pub resets_at: Option<DateTime<Utc>>,
    pub within_limit: bool,
}

/// The admission transaction holds the organization policy lock before reading the
/// cap. Serialize reservations for one credential while leaving sibling limits independent.
pub async fn lock(conn: &mut PgConnection, key: Credential<'_>) -> sqlx::Result<()> {
    sqlx::query!(
        "SELECT pg_advisory_xact_lock(hashtextextended('gateway_credential_budget:' || $1, 0))",
        key.id(),
    ).execute(conn).await.map(|_| ())
}

pub async fn record_alerts(
    conn: &mut PgConnection, account: &AccountId, project: &GatewayProjectId,
    key: Credential<'_>, budget: &CredentialBudget, limit: i64, usage: &CredentialUsage,
) -> sqlx::Result<()> {
    budget_alerts::record_snapshot(conn, Subject {
        account, project: Some(project), scope: "credential", reference: Some(key.id()), period: budget.period,
    }, usage.resets_at, limit, &usage.reserved_usd_nanos, Some(CredentialAttribution {
        revision: budget.revision, client_ref: budget.client_ref.as_deref(),
    })).await
}

pub async fn usage<'e>(
    exec: impl PgExecutor<'e>, account: &AccountId, project: Option<&GatewayProjectId>,
    key: Credential<'_>, budget: &CredentialBudget, include_usage: bool,
) -> sqlx::Result<CredentialUsage> {
    // Match shared reservation semantics including authorized dispatch before cancellation.
    // A workflow uses app/parent attribution instead of an inference credential.
    sqlx::query_as!(
        CredentialUsage,
        r#"WITH calendar AS (
             SELECT date_trunc($5::text, now(), 'UTC') AS starts_at
           ), period AS NOT MATERIALIZED (
             SELECT starts_at, ((starts_at AT TIME ZONE 'UTC') + CASE $5
                WHEN 'day' THEN interval '1 day' WHEN 'week' THEN interval '1 week' ELSE interval '1 month'
             END) AT TIME ZONE 'UTC' AS resets_at FROM calendar
           ), usage AS (
             SELECT coalesce(sum(greatest(r.budget_reserved_usd_nanos, r.estimated_usd_nanos)), 0) AS total
             FROM gateway_requests r CROSS JOIN period p
             WHERE $7::boolean AND r.account_id = $1 AND r.project_id = $2 AND r.admitting_key_id = $3
               AND ($6::text IS NULL OR r.client_ref = $6)
               AND r.created_at >= coalesce(p.starts_at, '-infinity'::timestamptz)
               AND r.created_at < coalesce(p.resets_at, 'infinity'::timestamptz)
               AND (r.canceled_at IS NULL OR r.billable_dispatch_at IS NOT NULL
                   OR r.connector_submit_started_at IS NOT NULL
                   OR (r.dispatched_at IS NOT NULL AND (r.adapter = 'mock'
                       OR r.guarded_dispatch_at IS DISTINCT FROM r.dispatched_at)))
           )
           SELECT total::text AS "reserved_usd_nanos!",
                  CASE WHEN $4::bigint IS NOT NULL THEN greatest(0, $4::bigint - total)::text END AS "remaining_usd_nanos?",
                  resets_at AS "resets_at?", ($4::bigint IS NULL OR total <= $4::bigint) AS "within_limit!"
           FROM usage CROSS JOIN period"#,
        account.as_str(), project.map(GatewayProjectId::as_str), key.id(), budget.limit_usd_nanos,
        BudgetPeriod::calendar_unit(budget.period), budget.client_ref.as_deref(), include_usage,
    ).fetch_one(exec).await
}
