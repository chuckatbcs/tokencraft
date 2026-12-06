use ids::{AccountId, GatewayProjectId};
use sqlx::PgExecutor;

use crate::gateway_projects::principal_budget::BudgetPeriod;

#[derive(PartialEq, Eq)]
pub struct ClientBudget {
    pub client_ref: String,
    pub revision: i32,
    pub limit_usd_nanos: Option<i64>,
    pub daily_limit_usd_nanos: Option<i64>,
    pub weekly_limit_usd_nanos: Option<i64>,
    pub lifetime_limit_usd_nanos: Option<i64>,
}

impl ClientBudget {
    pub fn periodic_limits(&self) -> impl Iterator<Item = (BudgetPeriod, i64)> {
        [
            (BudgetPeriod::Daily, self.daily_limit_usd_nanos),
            (BudgetPeriod::Weekly, self.weekly_limit_usd_nanos),
            (BudgetPeriod::Lifetime, self.lifetime_limit_usd_nanos),
        ].into_iter().filter_map(|(period, limit)| limit.map(|limit| (period, limit)))
    }
}

pub async fn find<'e>(
    exec: impl PgExecutor<'e>,
    account: &AccountId,
    project: &GatewayProjectId,
    client_ref: &str,
) -> sqlx::Result<Option<ClientBudget>> {
    sqlx::query_as!(
        ClientBudget,
        "SELECT client_ref, revision, limit_usd_nanos, daily_limit_usd_nanos, weekly_limit_usd_nanos, lifetime_limit_usd_nanos
         FROM gateway_client_budgets
         WHERE account_id = $1 AND project_id = $2 AND client_ref = $3",
        account.as_str(), project.as_str(), client_ref,
    )
    .fetch_optional(exec)
    .await
}

pub async fn list<'e>(
    exec: impl PgExecutor<'e>,
    account: &AccountId,
    project: &GatewayProjectId,
    after: Option<&str>,
    limit: i64,
) -> sqlx::Result<Vec<ClientBudget>> {
    sqlx::query_as!(
        ClientBudget,
        "SELECT client_ref, revision, limit_usd_nanos, daily_limit_usd_nanos, weekly_limit_usd_nanos, lifetime_limit_usd_nanos
         FROM gateway_client_budgets
         WHERE account_id = $1 AND project_id = $2
           AND num_nonnulls(limit_usd_nanos, daily_limit_usd_nanos, weekly_limit_usd_nanos, lifetime_limit_usd_nanos) > 0
           AND ($3::text IS NULL OR client_ref > $3)
         ORDER BY client_ref LIMIT $4",
        account.as_str(), project.as_str(), after, limit,
    )
    .fetch_all(exec)
    .await
}

/// The caller holds the organization policy write lock when changing a revision.
pub async fn save<'e>(
    exec: impl PgExecutor<'e>,
    account: &AccountId,
    project: &GatewayProjectId,
    budget: &ClientBudget,
) -> sqlx::Result<()> {
    sqlx::query!(
        "INSERT INTO gateway_client_budgets (
             account_id, project_id, client_ref, revision, limit_usd_nanos,
             daily_limit_usd_nanos, weekly_limit_usd_nanos, lifetime_limit_usd_nanos
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (account_id, project_id, client_ref) DO UPDATE
         SET revision = excluded.revision, limit_usd_nanos = excluded.limit_usd_nanos,
             daily_limit_usd_nanos = excluded.daily_limit_usd_nanos,
             weekly_limit_usd_nanos = excluded.weekly_limit_usd_nanos,
             lifetime_limit_usd_nanos = excluded.lifetime_limit_usd_nanos",
        account.as_str(), project.as_str(), budget.client_ref, budget.revision, budget.limit_usd_nanos,
        budget.daily_limit_usd_nanos, budget.weekly_limit_usd_nanos, budget.lifetime_limit_usd_nanos,
    )
    .execute(exec)
    .await?;
    Ok(())
}
