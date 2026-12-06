use ids::{AccountId, ApiKeyId, GatewayProjectId, GatewayProjectKeyId};
use sqlx::PgExecutor;

use super::principal_budget::BudgetPeriod;

#[derive(Clone, Copy)]
pub enum Credential<'a> {
    Project(&'a GatewayProjectId, &'a GatewayProjectKeyId),
    Account(&'a ApiKeyId),
}

impl<'a> Credential<'a> {
    pub fn id(self) -> &'a str {
        match self {
            Self::Project(_, id) => id.as_str(),
            Self::Account(id) => id.as_str(),
        }
    }
}

pub struct CredentialBudget {
    pub revision: i32,
    pub limit_usd_nanos: Option<i64>,
    pub period: BudgetPeriod,
    pub client_ref: Option<String>,
}

pub async fn find<'e>(
    exec: impl PgExecutor<'e>, account: &AccountId, target: Credential<'_>,
) -> sqlx::Result<Option<CredentialBudget>> {
    match target {
        Credential::Project(project, key) => sqlx::query_as!(
            CredentialBudget,
            r#"SELECT k.budget_revision AS revision, k.budget_limit_usd_nanos AS limit_usd_nanos,
                      k.budget_period AS "period!: BudgetPeriod", p.client_ref
               FROM gateway_project_keys k
               JOIN gateway_service_principals p
                 ON (p.account_id, p.project_id, p.id) = (k.account_id, k.project_id, k.principal_id)
               WHERE k.account_id = $1 AND k.project_id = $2 AND k.id = $3
                 AND k.revoked_at IS NULL AND k.expires_at > clock_timestamp() AND p.revoked_at IS NULL"#,
            account.as_str(), project.as_str(), key.as_str(),
        ).fetch_optional(exec).await,
        Credential::Account(key) => sqlx::query_as!(
            CredentialBudget,
            r#"SELECT budget_revision AS revision, budget_limit_usd_nanos AS limit_usd_nanos,
                      budget_period AS "period!: BudgetPeriod", NULL::text AS "client_ref?"
               FROM api_keys WHERE account_id = $1 AND id = $2 AND revoked_at IS NULL
                 AND (expires_at IS NULL OR expires_at > clock_timestamp())"#,
            account.as_str(), key.as_str(),
        ).fetch_optional(exec).await,
    }
}

/// Browser policy edits hold the account policy write lock. Initial issuance
/// can set the budget under the lock that already protects the new credential.
pub async fn update<'e>(
    exec: impl PgExecutor<'e>, account: &AccountId, target: Credential<'_>, expected_revision: i32,
    limit: Option<i64>, period: BudgetPeriod,
) -> sqlx::Result<bool> {
    let result = match target {
        Credential::Project(project, key) => sqlx::query!(
            r#"UPDATE gateway_project_keys k SET budget_limit_usd_nanos = $5, budget_period = $6,
                      budget_revision = k.budget_revision
                        + (k.budget_limit_usd_nanos IS DISTINCT FROM $5 OR k.budget_period IS DISTINCT FROM $6)::int
               FROM gateway_service_principals p
               WHERE (k.account_id, k.project_id, k.id) = ($1, $2, $3) AND k.budget_revision = $4
                 AND (p.account_id, p.project_id, p.id) = (k.account_id, k.project_id, k.principal_id)
                 AND k.revoked_at IS NULL AND k.expires_at > clock_timestamp() AND p.revoked_at IS NULL"#,
            account.as_str(), project.as_str(), key.as_str(), expected_revision, limit, period as BudgetPeriod,
        ).execute(exec).await?,
        Credential::Account(key) => sqlx::query!(
            r#"UPDATE api_keys SET budget_limit_usd_nanos = $4, budget_period = $5,
                      budget_revision = budget_revision
                        + (budget_limit_usd_nanos IS DISTINCT FROM $4 OR budget_period IS DISTINCT FROM $5)::int
               WHERE (account_id, id, budget_revision) = ($1, $2, $3) AND revoked_at IS NULL
                 AND (expires_at IS NULL OR expires_at > clock_timestamp())"#,
            account.as_str(), key.as_str(), expected_revision, limit, period as BudgetPeriod,
        ).execute(exec).await?,
    };
    Ok(result.rows_affected() == 1)
}

/// Copy the exact source credential's policy to a newly issued key for the same principal.
/// Reservation accounting continues to use each credential's distinct ID.
pub async fn inherit_project<'e>(
    exec: impl PgExecutor<'e>, account: &AccountId, project: &GatewayProjectId,
    source: &GatewayProjectKeyId, issued: &GatewayProjectKeyId,
) -> sqlx::Result<bool> {
    let result = sqlx::query!(
        r#"UPDATE gateway_project_keys k SET budget_limit_usd_nanos = source.budget_limit_usd_nanos,
                  budget_period = source.budget_period, budget_revision = (source.budget_limit_usd_nanos IS NOT NULL)::int
           FROM gateway_project_keys source
           WHERE (k.account_id, k.project_id, k.id) = ($1, $2, $3)
             AND (source.account_id, source.project_id, source.principal_id) = (k.account_id, k.project_id, k.principal_id)
             AND source.id = $4 AND source.id <> k.id AND source.revoked_at IS NULL"#,
        account.as_str(), project.as_str(), issued.as_str(), source.as_str(),
    ).execute(exec).await?;
    Ok(result.rows_affected() == 1)
}
