use std::collections::BTreeMap;

use axum::{
    extract::{Path, Query, State},
    Json,
};
use chrono::{DateTime, Utc};
use db_queries::{
    account_audit_logs::{self, NewAccountAuditLog},
    gateway_projects::principal_budget::BudgetPeriod,
    gateway_requests::{
        client_budgets::{self, ClientBudget},
        monthly_budget, RequestScope,
    },
};
use enums::AuditEvent;
use ids::{AccountId, GatewayProjectId};
use serde::{Deserialize, Deserializer, Serialize};
use utoipa::ToSchema;

use super::{
    access,
    projects::{managed_project, OrganizationQuery},
    requests::validate_client_ref,
    routing_policy::MAX_MONTHLY_BUDGET_NANOS,
};
use crate::{
    error::{ApiError, ApiResult},
    middleware::AuthContext,
    state::AppState,
};

const PAGE_SIZE: usize = 25;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ListQuery {
    account_id: String,
    after: Option<String>,
}

#[derive(Serialize, ToSchema)]
pub(super) struct BudgetPage {
    budgets: Vec<BudgetSetting>,
    next_after: Option<String>,
}

#[derive(Serialize, ToSchema)]
struct BudgetSetting {
    client_ref: String,
    revision: i32,
    limit_usd_nanos: Option<i64>,
    daily_limit_usd_nanos: Option<i64>,
    weekly_limit_usd_nanos: Option<i64>,
    lifetime_limit_usd_nanos: Option<i64>,
}

impl From<ClientBudget> for BudgetSetting {
    fn from(row: ClientBudget) -> Self {
        Self {
            client_ref: row.client_ref,
            revision: row.revision,
            limit_usd_nanos: row.limit_usd_nanos,
            daily_limit_usd_nanos: row.daily_limit_usd_nanos,
            weekly_limit_usd_nanos: row.weekly_limit_usd_nanos,
            lifetime_limit_usd_nanos: row.lifetime_limit_usd_nanos,
        }
    }
}

#[derive(Serialize, ToSchema)]
pub(super) struct BudgetView {
    #[serde(flatten)]
    setting: BudgetSetting,
    reserved_usd_nanos: String,
    resets_at: DateTime<Utc>,
    /// Configured nonmonthly windows. The original top-level fields describe the UTC month.
    periods: Vec<ClientBudgetWindow>,
}

#[derive(Serialize, ToSchema)]
struct ClientBudgetWindow {
    #[schema(schema_with = period_schema)]
    period: BudgetPeriod,
    limit_usd_nanos: i64,
    reserved_usd_nanos: String,
    /// Lifetime windows do not reset.
    #[schema(required = true)]
    resets_at: Option<DateTime<Utc>>,
}

fn period_schema() -> utoipa::openapi::Object {
    super::requests::enum_schema([BudgetPeriod::Daily, BudgetPeriod::Weekly, BudgetPeriod::Lifetime])
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct BudgetUpdate {
    pub(super) expected_revision: i32,
    /// Monthly cap. Send null to clear it.
    #[serde(deserialize_with = "required_limit")]
    #[schema(required = true)]
    pub(super) limit_usd_nanos: Option<i64>,
    /// Omit to preserve the daily cap. Send null to clear it.
    #[serde(default, deserialize_with = "optional_limit")]
    daily_limit_usd_nanos: Option<Option<i64>>,
    /// Omit to preserve the weekly cap. Send null to clear it.
    #[serde(default, deserialize_with = "optional_limit")]
    weekly_limit_usd_nanos: Option<Option<i64>>,
    /// Omit to preserve the lifetime cap. Send null to clear it.
    #[serde(default, deserialize_with = "optional_limit")]
    lifetime_limit_usd_nanos: Option<Option<i64>>,
}

pub(super) fn required_limit<'de, D: Deserializer<'de>>(value: D) -> Result<Option<i64>, D::Error> {
    Option::deserialize(value)
}

fn optional_limit<'de, D: Deserializer<'de>>(value: D) -> Result<Option<Option<i64>>, D::Error> {
    required_limit(value).map(Some)
}

#[utoipa::path(
    get, path = "/v1/projects/{project}/client-budgets", operation_id = "listProjectClientBudgets", tag = "native",
    security(("session_cookie" = [])),
    params(
        ("project" = String, Path, description = "Project ID."),
        ("account_id" = String, Query, description = "Organization account ID."),
        ("after" = Option<String>, Query, description = "Use the previous page's next_after value."),
    ),
    responses((status = 200, description = "Configured client estimate budgets.", body = BudgetPage)),
)]
pub(super) async fn list(
    State(state): State<AppState>,
    auth: AuthContext,
    Path(project): Path<String>,
    Query(query): Query<ListQuery>,
) -> ApiResult<Json<BudgetPage>> {
    let organization = OrganizationQuery::new(query.account_id);
    let (account, project) = managed_project(&state, &auth, &organization, &project).await?;
    validate_client_ref(query.after.as_deref())?;
    let rows = client_budgets::list(
        &state.pool, &account, &project.id, query.after.as_deref(), (PAGE_SIZE + 1) as i64,
    )
    .await?;
    let next_after = (rows.len() > PAGE_SIZE).then(|| rows[PAGE_SIZE - 1].client_ref.clone());
    access::recheck_browser_account_admin(&state.pool, &auth, &account).await?;
    Ok(Json(BudgetPage {
        budgets: rows.into_iter().take(PAGE_SIZE).map(Into::into).collect(),
        next_after,
    }))
}

#[utoipa::path(
    get, path = "/v1/projects/{project}/client-budgets/{client_ref}", operation_id = "getProjectClientBudget", tag = "native",
    security(("session_cookie" = [])),
    params(
        ("project" = String, Path, description = "Project ID."),
        ("client_ref" = String, Path, description = "Exact client reference."),
        ("account_id" = String, Query, description = "Organization account ID."),
    ),
    responses((status = 200, description = "Client estimate caps and reservations for their UTC windows.", body = BudgetView)),
)]
pub(super) async fn get(
    State(state): State<AppState>,
    auth: AuthContext,
    Path((project, client_ref)): Path<(String, String)>,
    Query(query): Query<OrganizationQuery>,
) -> ApiResult<Json<BudgetView>> {
    let (account, project) = managed_project(&state, &auth, &query, &project).await?;
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY").await?;
    let budget = current(&mut tx, &account, &project.id, client_ref).await?;
    let report = view(&mut tx, &account, &project.id, budget).await?;
    tx.commit().await?;
    access::recheck_browser_account_admin(&state.pool, &auth, &account).await?;
    Ok(Json(report))
}

#[utoipa::path(
    put, path = "/v1/projects/{project}/client-budgets/{client_ref}", operation_id = "setProjectClientBudget", tag = "native",
    security(("session_cookie" = [])),
    params(
        ("project" = String, Path, description = "Project ID."),
        ("client_ref" = String, Path, description = "Exact client reference."),
        ("account_id" = String, Query, description = "Organization account ID."),
    ),
    request_body = BudgetUpdate,
    responses(
        (status = 200, description = "Saved client estimate caps and reservations for their UTC windows.", body = BudgetView),
        (status = 409, description = "The client budget revision changed."),
    ),
)]
pub(super) async fn update(
    State(state): State<AppState>,
    auth: AuthContext,
    Path((project, client_ref)): Path<(String, String)>,
    Query(query): Query<OrganizationQuery>,
    Json(input): Json<BudgetUpdate>,
) -> ApiResult<Json<BudgetView>> {
    let (account, project) = managed_project(&state, &auth, &query, &project).await?;
    if !(0..i32::MAX).contains(&input.expected_revision) {
        return Err(ApiError::BadRequest("invalid client budget revision".into()));
    }
    if [input.limit_usd_nanos, input.daily_limit_usd_nanos.flatten(), input.weekly_limit_usd_nanos.flatten(),
        input.lifetime_limit_usd_nanos.flatten()]
        .into_iter().flatten().any(|limit| !(0..=MAX_MONTHLY_BUDGET_NANOS).contains(&limit))
    {
        return Err(ApiError::BadRequest("estimated budget must be between $0 and $1,000,000".into()));
    }
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    access::lock_browser_account_write(&mut tx, &auth, &account).await?;
    let previous = current(&mut tx, &account, &project.id, client_ref).await?;
    if previous.revision != input.expected_revision {
        return Err(ApiError::Conflict("client budget changed; reload its current revision".into()));
    }
    let mut budget = ClientBudget {
        client_ref: previous.client_ref.clone(),
        revision: previous.revision,
        limit_usd_nanos: input.limit_usd_nanos,
        daily_limit_usd_nanos: input.daily_limit_usd_nanos.unwrap_or(previous.daily_limit_usd_nanos),
        weekly_limit_usd_nanos: input.weekly_limit_usd_nanos.unwrap_or(previous.weekly_limit_usd_nanos),
        lifetime_limit_usd_nanos: input.lifetime_limit_usd_nanos.unwrap_or(previous.lifetime_limit_usd_nanos),
    };
    if budget != previous {
        budget.revision += 1;
        budget.limit_usd_nanos = input.limit_usd_nanos;
        client_budgets::save(&mut *tx, &account, &project.id, &budget).await?;
        account_audit_logs::create_account_audit_log(
            &mut *tx,
            NewAccountAuditLog {
                account_id: &account,
                actor_user_id: Some(&auth.user.id),
                user_id: None,
                event: AuditEvent::GatewayClientBudgetChanged,
                target_type: Some("gateway_project"),
                target_id: Some(project.id.as_str()),
                data: Some(serde_json::json!({
                    "client_ref": budget.client_ref,
                    "revision": budget.revision,
                    "limit_usd_nanos": budget.limit_usd_nanos,
                    "daily_limit_usd_nanos": budget.daily_limit_usd_nanos,
                    "weekly_limit_usd_nanos": budget.weekly_limit_usd_nanos,
                    "lifetime_limit_usd_nanos": budget.lifetime_limit_usd_nanos,
                })),
                ip: None,
            },
        )
        .await?;
    }
    let report = view(&mut tx, &account, &project.id, budget).await?;
    access::lock_browser_account_admin(&mut tx, &auth, &account).await?;
    tx.commit().await?;
    Ok(Json(report))
}

pub(super) struct AdmissionLimits<'a> {
    pub evidence: Option<(i32, i64)>,
    pub clients: BTreeMap<&'a str, ClientBudget>,
}

pub(super) async fn admission_limits<'a>(
    conn: &mut sqlx::PgConnection,
    scope: RequestScope<'a>,
    application: Option<&'a str>,
) -> sqlx::Result<AdmissionLimits<'a>> {
    let mut limits = AdmissionLimits { evidence: None, clients: BTreeMap::new() };
    let application = application.filter(|reference| Some(*reference) != scope.client_ref);
    for reference in scope.client_ref.into_iter().chain(application) {
        let Some(budget) = client_budgets::find(&mut *conn, scope.account, scope.project, reference).await? else { continue };
        if Some(reference) == scope.client_ref {
            limits.evidence = budget.limit_usd_nanos.map(|limit| (budget.revision, limit));
        }
        if budget.limit_usd_nanos.is_some() || budget.periodic_limits().next().is_some() {
            limits.clients.insert(reference, budget);
        }
    }
    Ok(limits)
}

async fn current(
    conn: &mut sqlx::PgConnection,
    account: &AccountId,
    project: &GatewayProjectId,
    client_ref: String,
) -> ApiResult<ClientBudget> {
    validate_client_ref(Some(&client_ref))?;
    Ok(client_budgets::find(conn, account, project, &client_ref)
        .await?
        .unwrap_or(ClientBudget {
            client_ref, revision: 0, limit_usd_nanos: None, daily_limit_usd_nanos: None,
            weekly_limit_usd_nanos: None, lifetime_limit_usd_nanos: None,
        }))
}

async fn view(
    conn: &mut sqlx::PgConnection,
    account: &AccountId,
    project: &GatewayProjectId,
    budget: ClientBudget,
) -> ApiResult<BudgetView> {
    let usage = monthly_budget::usage(&mut *conn, account, Some(project), Some(&budget.client_ref), budget.limit_usd_nanos).await?;
    let mut periods = Vec::new();
    for (period, limit_usd_nanos) in budget.periodic_limits() {
        let usage = monthly_budget::client_usage(&mut *conn, account, project, &budget.client_ref, limit_usd_nanos, period).await?;
        periods.push(ClientBudgetWindow { period, limit_usd_nanos, reserved_usd_nanos: usage.reserved_usd_nanos, resets_at: usage.resets_at });
    }
    Ok(BudgetView {
        setting: budget.into(),
        reserved_usd_nanos: usage.reserved_usd_nanos,
        resets_at: usage.resets_at,
        periods,
    })
}
