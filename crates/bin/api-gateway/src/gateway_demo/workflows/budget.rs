use db_queries::gateway_requests::{monthly_budget, RequestScope};

use super::super::{client_budgets, routing_policy::Policies};
use crate::error::{ApiError, ApiResult};

pub(super) async fn verify_reservation(
    conn: &mut sqlx::PgConnection,
    scope: RequestScope<'_>,
    policies: &Policies,
    application: Option<&str>,
) -> ApiResult<()> {
    let limits = client_budgets::admission_limits(conn, scope, application).await?;
    let result = monthly_budget::within_limits(
        conn,
        scope,
        policies.organization.policy.scope_budgets(),
        policies.project.policy.scope_budgets(),
        &limits.clients,
        None,
        None,
    ).await?;
    match result {
        monthly_budget::BudgetCheck::WithinLimit => Ok(()),
        monthly_budget::BudgetCheck::ClientExceeded => Err(ApiError::ClientBudgetExceeded),
        monthly_budget::BudgetCheck::ScopeExceeded => Err(ApiError::ScopeBudgetExceeded),
        monthly_budget::BudgetCheck::MonthlyExceeded | monthly_budget::BudgetCheck::PrincipalExceeded => Err(ApiError::BudgetExceeded),
    }
}
