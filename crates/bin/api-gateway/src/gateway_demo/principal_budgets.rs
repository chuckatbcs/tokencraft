use axum::{
    extract::{Path, Query, State},
    Json,
};
use chrono::{DateTime, Utc};
use db_queries::{
    account_audit_logs::{self, NewAccountAuditLog},
    gateway_projects::principal_budget::{self, BudgetPeriod, PrincipalBudget},
    gateway_requests::{monthly_budget, RequestScope},
};
use enums::AuditEvent;
use ids::{AccountId, GatewayPrincipalId, GatewayProjectId};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    access::{self, Access},
    client_budgets::required_limit,
    projects::{managed_project, OrganizationQuery},
    routing_policy::MAX_MONTHLY_BUDGET_NANOS,
};
use crate::{error::{ApiError, ApiResult}, middleware::AuthContext, state::AppState};

#[derive(Serialize, ToSchema)]
pub(super) struct PrincipalBudgetView {
    principal_id: String,
    revision: i32,
    #[schema(required = true)]
    limit_usd_nanos: Option<i64>,
    reserved_usd_nanos: String,
    #[schema(schema_with = period_schema)]
    period: BudgetPeriod,
    /// Next reset in UTC. Lifetime budgets have no reset date.
    #[schema(required = true)]
    resets_at: Option<DateTime<Utc>>,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct PrincipalBudgetUpdate {
    expected_revision: i32,
    /// Send null to clear the limit.
    #[serde(deserialize_with = "required_limit")]
    #[schema(required = true)]
    limit_usd_nanos: Option<i64>,
    /// Omit to keep the current budget period.
    #[schema(schema_with = period_schema)]
    period: Option<BudgetPeriod>,
}

pub(super) fn period_schema() -> utoipa::openapi::Object {
    use BudgetPeriod::*;
    super::requests::enum_schema([Daily, Weekly, Monthly, Lifetime])
}

#[utoipa::path(
    get, path = "/v1/projects/{project}/service-principals/{principal}/budget",
    operation_id = "getServicePrincipalBudget", tag = "native",
    security(("session_cookie" = [])),
    params(
        ("project" = String, Path, description = "Project ID."),
        ("principal" = String, Path, description = "Active service principal ID."),
        ("account_id" = String, Query, description = "Organization account ID."),
    ),
    responses((status = 200, body = PrincipalBudgetView, description = "Principal estimate budget and reservations for its current period.")),
)]
pub(super) async fn get(
    State(state): State<AppState>,
    auth: AuthContext,
    Path((project, principal)): Path<(String, String)>,
    Query(query): Query<OrganizationQuery>,
) -> ApiResult<Json<PrincipalBudgetView>> {
    let (account, project) = managed_project(&state, &auth, &query, &project).await?;
    let principal = access::parse_id(&principal, "principal_id")?;
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY").await?;
    let budget = principal_budget::find(&mut *tx, &account, &project.id, &principal)
        .await?
        .ok_or_else(missing)?;
    let report = view(&mut tx, &account, &project.id, &principal, budget).await?;
    tx.commit().await?;
    access::recheck_browser_account_admin(&state.pool, &auth, &account).await?;
    Ok(Json(report))
}

#[utoipa::path(
    put, path = "/v1/projects/{project}/service-principals/{principal}/budget",
    operation_id = "setServicePrincipalBudget", tag = "native",
    security(("session_cookie" = [])),
    params(
        ("project" = String, Path, description = "Project ID."),
        ("principal" = String, Path, description = "Active service principal ID."),
        ("account_id" = String, Query, description = "Organization account ID."),
    ),
    request_body = PrincipalBudgetUpdate,
    responses(
        (status = 200, body = PrincipalBudgetView, description = "Saved principal estimate budget and reservations for its current period."),
        (status = 409, description = "The principal budget revision changed."),
    ),
)]
pub(super) async fn update(
    State(state): State<AppState>,
    auth: AuthContext,
    Path((project, principal)): Path<(String, String)>,
    Query(query): Query<OrganizationQuery>,
    Json(input): Json<PrincipalBudgetUpdate>,
) -> ApiResult<Json<PrincipalBudgetView>> {
    let (account, project) = managed_project(&state, &auth, &query, &project).await?;
    let principal = access::parse_id(&principal, "principal_id")?;
    if !(0..i32::MAX).contains(&input.expected_revision) {
        return Err(ApiError::BadRequest("invalid principal budget revision".into()));
    }
    if input.limit_usd_nanos.is_some_and(|limit| !(0..=MAX_MONTHLY_BUDGET_NANOS).contains(&limit)) {
        return Err(ApiError::BadRequest("estimated budget must be between $0 and $1,000,000".into()));
    }
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    // Admissions hold a shared account lock while deciding which budgets apply.
    access::lock_browser_account_write(&mut tx, &auth, &account).await?;
    let mut budget = principal_budget::find(&mut *tx, &account, &project.id, &principal)
        .await?
        .ok_or_else(missing)?;
    if budget.revision != input.expected_revision {
        return Err(revision_changed());
    }
    let period = input.period.unwrap_or(budget.period);
    if budget.limit_usd_nanos != input.limit_usd_nanos || budget.period != period {
        budget = principal_budget::update(
            &mut *tx, &account, &project.id, &principal, input.expected_revision, input.limit_usd_nanos, period,
        )
        .await?
        .ok_or_else(revision_changed)?;
        account_audit_logs::create_account_audit_log(
            &mut *tx,
            NewAccountAuditLog {
                account_id: &account,
                actor_user_id: Some(&auth.user.id),
                user_id: None,
                event: AuditEvent::GatewayPrincipalBudgetChanged,
                target_type: Some("gateway_service_principal"),
                target_id: Some(principal.as_str()),
                data: Some(serde_json::json!({
                    "project_id": project.id,
                    "revision": budget.revision,
                    "limit_usd_nanos": budget.limit_usd_nanos,
                    "period": budget.period,
                })),
                ip: None,
            },
        )
        .await?;
    }
    let report = view(&mut tx, &account, &project.id, &principal, budget).await?;
    access::lock_browser_account_admin(&mut tx, &auth, &account).await?;
    tx.commit().await?;
    Ok(Json(report))
}

pub(super) async fn admission_limit<'a>(
    conn: &mut sqlx::PgConnection,
    access: &'a Access,
    scope: RequestScope<'_>,
) -> sqlx::Result<Option<(&'a GatewayPrincipalId, i64, BudgetPeriod)>> {
    let Some(principal) = access.service_principal() else {
        return Ok(None);
    };
    Ok(principal_budget::find(conn, scope.account, scope.project, principal)
        .await?
        .and_then(|budget| budget.limit_usd_nanos.map(|limit| (principal, limit, budget.period))))
}

async fn view(
    conn: &mut sqlx::PgConnection,
    account: &AccountId,
    project: &GatewayProjectId,
    principal: &GatewayPrincipalId,
    budget: PrincipalBudget,
) -> ApiResult<PrincipalBudgetView> {
    let usage = monthly_budget::principal_usage(conn, account, project, principal, budget.limit_usd_nanos, budget.period, None).await?;
    Ok(PrincipalBudgetView {
        principal_id: principal.as_str().to_owned(),
        revision: budget.revision,
        limit_usd_nanos: budget.limit_usd_nanos,
        reserved_usd_nanos: usage.reserved_usd_nanos,
        period: budget.period,
        resets_at: usage.resets_at,
    })
}

fn missing() -> ApiError {
    ApiError::NotFound("active service principal not found".into())
}

fn revision_changed() -> ApiError {
    ApiError::Conflict("principal budget changed; reload its current revision".into())
}
