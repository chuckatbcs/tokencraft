use chrono::{DateTime, Utc};
use ids::{AccountId, GatewayProjectId};
use serde::{Deserialize, Serialize};
use sqlx::{AssertSqlSafe, PgExecutor};

use crate::gateway_projects::principal_budget::BudgetPeriod;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "text", rename_all = "snake_case")]
pub enum CredentialKind {
    Account,
    Project,
    Management,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "text", rename_all = "snake_case")]
pub enum CredentialStatus {
    Active,
    Revoked,
    Expired,
}

#[derive(sqlx::FromRow)]
pub struct Credential {
    pub id: String,
    pub kind: CredentialKind,
    pub status: CredentialStatus,
    pub label: String,
    pub key_prefix: String,
    pub project_id: Option<GatewayProjectId>,
    pub project_name: Option<String>,
    pub principal_id: Option<String>,
    pub client_ref: Option<String>,
    pub management_purpose: Option<String>,
    pub management_access: Option<String>,
    pub created_at: DateTime<Utc>,
    pub expires_at: Option<DateTime<Utc>>,
    pub revoked_at: Option<DateTime<Utc>>,
    pub principal_revoked_at: Option<DateTime<Utc>>,
    pub last_activity_at: Option<DateTime<Utc>>,
    pub lifetime_policy_blocked: bool,
    pub budget_revision: Option<i32>,
    pub budget_limit_usd_nanos: Option<i64>,
    pub budget_period: Option<BudgetPeriod>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "text", rename_all = "snake_case")]
pub enum CredentialReview {
    OlderObservation,
    NoActivityEvidence,
    Expiring,
    NoExpiry,
    NoBudget,
    LifetimeBlocked,
}

pub struct InventoryFilter<'a> {
    pub account: &'a AccountId,
    pub project: Option<&'a GatewayProjectId>,
    pub kind: Option<CredentialKind>,
    pub status: Option<CredentialStatus>,
    pub expires_before: Option<DateTime<Utc>>,
    pub has_budget: Option<bool>,
    pub before: Option<(DateTime<Utc>, &'a str)>,
    pub limit: i64,
    pub as_of: DateTime<Utc>,
    pub review: Option<CredentialReview>,
    pub inactive_before: DateTime<Utc>,
    pub expiry_review_through: DateTime<Utc>,
    pub maximum_lifetime_days: Option<i32>,
}

const NARROW: &str = r#"WITH credentials AS (
    SELECT k.id COLLATE "C" AS id, 'account'::text AS kind, k.title AS label, k.key_prefix,
           NULL::text AS project_id, NULL::text AS project_name, NULL::text AS principal_id,
           NULL::text AS client_ref, NULL::text AS management_purpose, NULL::text AS management_access,
           k.created_at, k.expires_at, k.revoked_at, NULL::timestamptz AS principal_revoked_at,
           k.last_used_at, k.budget_revision, k.budget_limit_usd_nanos, k.budget_period
    FROM api_keys k
    WHERE k.account_id = $1 AND $2::text IS NULL AND ($3::text IS NULL OR $3 = 'account')
    UNION ALL
    SELECT k.id COLLATE "C", 'project'::text, principal.name, k.key_prefix,
           k.project_id, project.name, k.principal_id, principal.client_ref, NULL, NULL,
           k.created_at, k.expires_at, k.revoked_at, principal.revoked_at, NULL,
           k.budget_revision, k.budget_limit_usd_nanos, k.budget_period
    FROM gateway_project_keys k
    JOIN gateway_projects project ON (project.account_id, project.id) = (k.account_id, k.project_id)
    JOIN gateway_service_principals principal ON (principal.account_id, principal.project_id, principal.id) =
        (k.account_id, k.project_id, k.principal_id)
    WHERE k.account_id = $1 AND ($2 IS NULL OR k.project_id = $2) AND ($3 IS NULL OR $3 = 'project')
    UNION ALL
    SELECT k.id COLLATE "C", 'management'::text, k.name, k.key_prefix, k.project_id, project.name,
           NULL, k.client_ref, k.purpose, k.access, k.created_at, k.expires_at, k.revoked_at, NULL, k.last_used_at,
           NULL, NULL, NULL
    FROM gateway_management_keys k
    JOIN gateway_projects project ON (project.account_id, project.id) = (k.account_id, k.project_id)
    WHERE k.account_id = $1 AND ($2 IS NULL OR k.project_id = $2) AND ($3 IS NULL OR $3 = 'management')
), evaluated AS (
    SELECT credentials.*, NOT public.gateway_key_lifetime_permits($13, created_at, expires_at) AS lifetime_policy_blocked,
           CASE WHEN revoked_at IS NOT NULL OR principal_revoked_at IS NOT NULL THEN 'revoked'
                WHEN expires_at <= $10::timestamptz THEN 'expired' ELSE 'active' END AS status
    FROM credentials
), narrowed AS (
    SELECT * FROM evaluated
    WHERE ($4::text IS NULL OR status = $4)
      AND ($5::timestamptz IS NULL OR expires_at < $5)
      AND ($6::boolean IS NULL OR (budget_revision IS NOT NULL AND (budget_limit_usd_nanos IS NOT NULL) = $6))
      AND ($7::timestamptz IS NULL OR (created_at, id) < ($7, $8))
      AND ($11::text IS NULL OR status = 'active')
      AND ($11 IS DISTINCT FROM 'expiring' OR expires_at <= $12::timestamptz)
      AND ($11 IS DISTINCT FROM 'no_expiry' OR expires_at IS NULL)
      AND ($11 IS DISTINCT FROM 'no_budget' OR (budget_revision IS NOT NULL AND budget_limit_usd_nanos IS NULL))
      AND ($11 IS DISTINCT FROM 'lifetime_blocked' OR lifetime_policy_blocked)
)"#;

const ATTACH_ACTIVITY: &str = r#"LEFT JOIN LATERAL (
    SELECT r.created_at
    FROM gateway_requests r
    WHERE candidate.kind = 'project' AND r.account_id = $1 AND r.project_id = candidate.project_id
      AND r.admitting_key_id = candidate.id COLLATE "default"
    ORDER BY r.created_at DESC LIMIT 1
) admission ON true"#;

pub async fn list<'e>(exec: impl PgExecutor<'e>, filter: InventoryFilter<'_>) -> sqlx::Result<Vec<Credential>> {
    let filter_activity = matches!(filter.review, Some(CredentialReview::OlderObservation | CredentialReview::NoActivityEvidence));
    let query = if filter_activity {
        format!(
            r#"{NARROW}
            SELECT candidate.*, COALESCE(candidate.last_used_at, admission.created_at) AS last_activity_at
            FROM narrowed candidate
            {ATTACH_ACTIVITY}
            WHERE ($11 = 'older_observation' AND COALESCE(candidate.last_used_at, admission.created_at) < $14::timestamptz)
               OR ($11 = 'no_activity_evidence' AND COALESCE(candidate.last_used_at, admission.created_at) IS NULL)
            ORDER BY candidate.created_at DESC, candidate.id DESC LIMIT $9"#
        )
    } else {
        // Ordinary inventory reads attach request evidence only to a page.
        format!(
            r#"{NARROW}, page AS MATERIALIZED (
                SELECT * FROM narrowed ORDER BY created_at DESC, id DESC LIMIT $9
            )
            SELECT candidate.*, COALESCE(candidate.last_used_at, admission.created_at) AS last_activity_at
            FROM page candidate
            {ATTACH_ACTIVITY}
            ORDER BY candidate.created_at DESC, candidate.id DESC"#
        )
    };
    // The two query shapes contain only fixed SQL fragments. Bind every scope, cursor, and filter below.
    let read = sqlx::query_as(AssertSqlSafe(query))
        .bind(filter.account.as_str())
        .bind(filter.project.map(GatewayProjectId::as_str))
        .bind(filter.kind)
        .bind(filter.status)
        .bind(filter.expires_before)
        .bind(filter.has_budget)
        .bind(filter.before.map(|(time, _)| time))
        .bind(filter.before.map(|(_, id)| id))
        .bind(filter.limit)
        .bind(filter.as_of)
        .bind(filter.review)
        .bind(filter.expiry_review_through)
        .bind(filter.maximum_lifetime_days);
    if filter_activity {
        read.bind(filter.inactive_before).fetch_all(exec).await
    } else {
        read.fetch_all(exec).await
    }
}
