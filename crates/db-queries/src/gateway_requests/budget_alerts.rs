use chrono::{DateTime, Utc};
use ids::{AccountId, GatewayProjectId};
use sqlx::{PgConnection, PgExecutor};

use crate::gateway_projects::principal_budget::BudgetPeriod;
use crate::gateway_webhooks::budget_delivery;

pub(super) struct Subject<'a> {
    pub account: &'a AccountId,
    pub project: Option<&'a GatewayProjectId>,
    pub scope: &'static str,
    pub reference: Option<&'a str>,
    pub period: BudgetPeriod,
}

pub(super) struct CredentialAttribution<'a> {
    pub revision: i32,
    pub client_ref: Option<&'a str>,
}

/// Record thresholds reached by a successful reservation in its admission transaction.
pub(super) async fn record(
    conn: &mut PgConnection,
    subject: Subject<'_>,
    resets_at: Option<DateTime<Utc>>,
    limit: i64,
    reserved: &str,
) -> sqlx::Result<()> {
    record_snapshot(conn, subject, resets_at, limit, reserved, None).await
}

pub(super) async fn record_snapshot(
    conn: &mut PgConnection,
    subject: Subject<'_>,
    resets_at: Option<DateTime<Utc>>,
    limit: i64,
    reserved: &str,
    credential: Option<CredentialAttribution<'_>>,
) -> sqlx::Result<()> {
    let reserved: i64 = reserved.parse().map_err(|error| sqlx::Error::Decode(Box::new(error)))?;
    if limit <= 0 || i128::from(reserved) * 100 < i128::from(limit) * 80 {
        return Ok(());
    }
    let created = sqlx::query_scalar!(
        r#"INSERT INTO gateway_budget_alerts
           (account_id, project_id, scope, subject_ref, period, resets_at, limit_usd_nanos,
            reserved_usd_nanos, threshold_percent, budget_revision, credential_client_ref)
           SELECT $1, $2, $3, $4, $5, $6, $7, $8, threshold, $9, $10
           FROM unnest(ARRAY[80, 100]::smallint[]) AS thresholds(threshold)
           WHERE $8::bigint::numeric * 100 >= $7::bigint::numeric * threshold
           ON CONFLICT ON CONSTRAINT gateway_budget_alert_once DO NOTHING RETURNING id"#,
        subject.account.as_str(), subject.project.map(GatewayProjectId::as_str), subject.scope,
        subject.reference, subject.period as BudgetPeriod, resets_at, limit, reserved,
        credential.as_ref().map(|scope| scope.revision), credential.as_ref().and_then(|scope| scope.client_ref),
    )
    .fetch_all(&mut *conn)
    .await?;
    // Credential IDs and bound client details are private administrator history.
    if subject.project.is_some() && credential.is_none() {
        for alert in created {
            budget_delivery::enqueue(conn, &alert).await?;
        }
    }
    Ok(())
}

pub struct Alert {
    pub id: String,
    pub project_id: Option<String>,
    pub scope: String,
    pub subject_ref: Option<String>,
    pub budget_revision: Option<i32>,
    pub credential_client_ref: Option<String>,
    pub period: String,
    pub resets_at: Option<DateTime<Utc>>,
    pub threshold_percent: i16,
    pub limit_usd_nanos: i64,
    pub reserved_usd_nanos: String,
    pub recorded_at: DateTime<Utc>,
}

pub async fn list<'e>(
    exec: impl PgExecutor<'e>,
    account: &AccountId,
    project: Option<&GatewayProjectId>,
    include_credentials: bool,
    before: Option<(DateTime<Utc>, &str)>,
    limit: i64,
) -> sqlx::Result<Vec<Alert>> {
    sqlx::query_as!(
        Alert,
        r#"SELECT id, project_id, scope, subject_ref, budget_revision, credential_client_ref,
                  period, resets_at, threshold_percent, limit_usd_nanos,
                  reserved_usd_nanos::text AS "reserved_usd_nanos!", recorded_at
           FROM gateway_budget_alerts
           WHERE account_id = $1 AND (project_id IS NULL OR project_id = $2)
             AND ($6::boolean OR scope <> 'credential')
             AND ($3::timestamptz IS NULL OR (recorded_at, id) < ($3, $4::text))
           ORDER BY recorded_at DESC, id DESC LIMIT $5"#,
        account.as_str(), project.map(GatewayProjectId::as_str), before.map(|(at, _)| at),
        before.map(|(_, id)| id), limit, include_credentials,
    )
    .fetch_all(exec)
    .await
}

pub async fn list_credential<'e>(
    exec: impl PgExecutor<'e>,
    account: &AccountId,
    project: Option<&GatewayProjectId>,
    credential: &str,
    before: Option<(DateTime<Utc>, &str)>,
    limit: i64,
) -> sqlx::Result<Vec<Alert>> {
    sqlx::query_as!(
        Alert,
        r#"SELECT id, project_id, scope, subject_ref, budget_revision, credential_client_ref,
                  period, resets_at, threshold_percent, limit_usd_nanos,
                  reserved_usd_nanos::text AS "reserved_usd_nanos!", recorded_at
           FROM gateway_budget_alerts
           WHERE account_id = $1 AND ($2::text IS NULL OR project_id = $2)
             AND scope = 'credential' AND subject_ref = $3
             AND ($4::timestamptz IS NULL OR (recorded_at, id) < ($4, $5::text))
           ORDER BY recorded_at DESC, id DESC LIMIT $6"#,
        account.as_str(), project.map(GatewayProjectId::as_str), credential, before.map(|(at, _)| at),
        before.map(|(_, id)| id), limit,
    ).fetch_all(exec).await
}
