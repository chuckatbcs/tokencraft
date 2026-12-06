use ids::{AccountId, GatewayPrincipalId, GatewayProjectId};
use serde::{Deserialize, Serialize};
use sqlx::PgExecutor;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize, sqlx::Type)]
#[serde(rename_all = "snake_case")]
#[sqlx(type_name = "text", rename_all = "snake_case")]
pub enum BudgetPeriod {
    Daily,
    Weekly,
    Monthly,
    Lifetime,
}

impl BudgetPeriod {
    pub(crate) fn calendar_unit(self) -> Option<&'static str> {
        match self {
            Self::Daily => Some("day"),
            Self::Weekly => Some("week"),
            Self::Monthly => Some("month"),
            Self::Lifetime => None,
        }
    }
}

pub struct PrincipalBudget {
    pub revision: i32,
    pub limit_usd_nanos: Option<i64>,
    pub period: BudgetPeriod,
}

pub async fn find<'e>(
    exec: impl PgExecutor<'e>,
    account: &AccountId,
    project: &GatewayProjectId,
    principal: &GatewayPrincipalId,
) -> sqlx::Result<Option<PrincipalBudget>> {
    sqlx::query_as!(
        PrincipalBudget,
        r#"SELECT budget_revision AS revision, monthly_budget_limit_usd_nanos AS limit_usd_nanos,
                budget_period AS "period!: BudgetPeriod"
         FROM gateway_service_principals
         WHERE account_id = $1 AND project_id = $2 AND id = $3 AND revoked_at IS NULL"#,
        account.as_str(),
        project.as_str(),
        principal.as_str(),
    )
    .fetch_optional(exec)
    .await
}

pub async fn update<'e>(
    exec: impl PgExecutor<'e>,
    account: &AccountId,
    project: &GatewayProjectId,
    principal: &GatewayPrincipalId,
    expected_revision: i32,
    limit_usd_nanos: Option<i64>,
    period: BudgetPeriod,
) -> sqlx::Result<Option<PrincipalBudget>> {
    sqlx::query_as!(
        PrincipalBudget,
        r#"UPDATE gateway_service_principals
         SET monthly_budget_limit_usd_nanos = $5,
             budget_period = $6,
             budget_revision = budget_revision + (
                 monthly_budget_limit_usd_nanos IS DISTINCT FROM $5 OR budget_period IS DISTINCT FROM $6
             )::int
         WHERE account_id = $1 AND project_id = $2 AND id = $3 AND revoked_at IS NULL
           AND budget_revision = $4
         RETURNING budget_revision AS revision, monthly_budget_limit_usd_nanos AS limit_usd_nanos,
                   budget_period AS "period!: BudgetPeriod""#,
        account.as_str(),
        project.as_str(),
        principal.as_str(),
        expected_revision,
        limit_usd_nanos,
        period as BudgetPeriod,
    )
    .fetch_optional(exec)
    .await
}
