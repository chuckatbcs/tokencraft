use chrono::{DateTime, Utc};
use ids::AccountId;
use sqlx::PgExecutor;

pub struct Policy {
    pub revision: i32,
    pub maximum_days: Option<i32>,
}

pub async fn get<'e>(exec: impl PgExecutor<'e>, account: &AccountId) -> sqlx::Result<Option<Policy>> {
    sqlx::query_as!(
        Policy,
        "SELECT gateway_key_lifetime_revision AS revision, gateway_key_lifetime_days AS maximum_days
         FROM accounts WHERE id = $1 AND status = 'active' AND deleted_at IS NULL",
        account.as_str(),
    ).fetch_optional(exec).await
}

pub async fn update<'e>(
    exec: impl PgExecutor<'e>, account: &AccountId, expected: i32, maximum_days: Option<i32>,
) -> sqlx::Result<Option<Policy>> {
    sqlx::query_as!(
        Policy,
        "UPDATE accounts SET gateway_key_lifetime_days = $3,
            gateway_key_lifetime_revision = gateway_key_lifetime_revision + 1
         WHERE id = $1 AND gateway_key_lifetime_revision = $2 AND status = 'active' AND deleted_at IS NULL
         RETURNING gateway_key_lifetime_revision AS revision, gateway_key_lifetime_days AS maximum_days",
        account.as_str(), expected, maximum_days,
    ).fetch_optional(exec).await
}

pub struct Impact {
    pub account_keys: i64,
    pub project_keys: i64,
    pub management_keys: i64,
}

pub async fn impact<'e>(
    exec: impl PgExecutor<'e>, account: &AccountId, maximum_days: i32, as_of: DateTime<Utc>,
) -> sqlx::Result<Impact> {
    sqlx::query_as!(
        Impact,
        r#"SELECT
            (SELECT count(*) FROM api_keys k WHERE k.account_id = $1 AND k.revoked_at IS NULL
             AND (k.expires_at IS NULL OR k.expires_at > $3)
             AND NOT public.gateway_key_lifetime_permits($2, k.created_at, k.expires_at)) AS "account_keys!",
            (SELECT count(*) FROM gateway_project_keys k JOIN gateway_service_principals p
                 ON (p.account_id, p.project_id, p.id) = (k.account_id, k.project_id, k.principal_id)
             WHERE k.account_id = $1 AND k.revoked_at IS NULL AND p.revoked_at IS NULL AND k.expires_at > $3
             AND NOT public.gateway_key_lifetime_permits($2, k.created_at, k.expires_at)) AS "project_keys!",
            (SELECT count(*) FROM gateway_management_keys k WHERE k.account_id = $1 AND k.revoked_at IS NULL AND k.expires_at > $3
             AND NOT public.gateway_key_lifetime_permits($2, k.created_at, k.expires_at)) AS "management_keys!""#,
        account.as_str(), maximum_days, as_of,
    ).fetch_one(exec).await
}
