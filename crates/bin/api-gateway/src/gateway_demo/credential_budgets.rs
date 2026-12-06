use axum::{extract::{Path, Query, State}, http::{HeaderMap, header::AUTHORIZATION}, Json};
use chrono::{DateTime, Utc};
use db_queries::{
    account_audit_logs::{self, NewAccountAuditLog},
    gateway_projects::{self, ProjectFilter, credential_budget::{self as config, Credential, CredentialBudget},
                       principal_budget::BudgetPeriod},
    gateway_requests::credential_budget::{self as reservations, CredentialUsage},
};
use enums::{AuditEvent, MemberRole};
use ids::{AccountId, ApiKeyId, GatewayProjectId, GatewayProjectKeyId};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    access::{self, Access},
    client_budgets::required_limit,
    principal_budgets::period_schema,
    projects::{OrganizationQuery, managed_project},
    read_capacity::{scope_read, ReadCapacity},
    routing_policy::MAX_MONTHLY_BUDGET_NANOS,
};
use crate::{authz::require_account_role, error::{ApiError, ApiResult}, middleware::AuthContext, state::AppState};

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct InitialBudget {
    limit_usd_nanos: i64,
    #[schema(schema_with = period_schema)]
    period: BudgetPeriod,
}

impl InitialBudget {
    pub(super) fn validate(&self) -> ApiResult<()> {
        validate_limit(Some(self.limit_usd_nanos))
    }
}

pub(super) async fn configure_new(
    conn: &mut sqlx::PgConnection, account: &AccountId, project: &GatewayProjectId,
    key: &GatewayProjectKeyId, initial: InitialBudget,
) -> ApiResult<()> {
    if !config::update(conn, account, Credential::Project(project, key), 0, Some(initial.limit_usd_nanos), initial.period).await? {
        return Err(ApiError::Conflict("new credential budget could not be set".into()));
    }
    Ok(())
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct CredentialBudgetUpdate {
    expected_revision: i32,
    /// Send null to clear the cap.
    #[serde(deserialize_with = "required_limit")]
    #[schema(required = true)]
    limit_usd_nanos: Option<i64>,
    /// Omit to preserve the current period.
    #[schema(schema_with = period_schema)]
    period: Option<BudgetPeriod>,
}

#[derive(Serialize, ToSchema)]
pub(super) struct BudgetDetails {
    #[schema(required = true)]
    limit_usd_nanos: Option<i64>,
    #[schema(schema_with = period_schema)]
    period: BudgetPeriod,
    /// Next UTC reset. Lifetime budgets have no reset.
    #[schema(required = true)]
    resets_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reserved_usd_nanos: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    remaining_usd_nanos: Option<String>,
}

#[derive(Serialize, ToSchema)]
pub(super) struct CredentialBudgetView {
    credential_id: String,
    revision: i32,
    #[serde(flatten)]
    details: BudgetDetails,
}

fn details(config: &CredentialBudget, usage: CredentialUsage, include_usage: bool) -> BudgetDetails {
    BudgetDetails {
        limit_usd_nanos: config.limit_usd_nanos, period: config.period, resets_at: usage.resets_at,
        reserved_usd_nanos: include_usage.then_some(usage.reserved_usd_nanos),
        remaining_usd_nanos: usage.remaining_usd_nanos.filter(|_| include_usage),
    }
}

fn validate_limit(limit: Option<i64>) -> ApiResult<()> {
    if limit.is_some_and(|limit| !(0..=MAX_MONTHLY_BUDGET_NANOS).contains(&limit)) {
        return Err(ApiError::BadRequest("estimated budget must be between $0 and $1,000,000".into()));
    }
    Ok(())
}

fn missing() -> ApiError {
    ApiError::NotFound("active inference credential not found".into())
}

pub(super) fn direct_session(auth: &AuthContext, headers: &HeaderMap) -> ApiResult<()> {
    if auth.is_impersonation() || headers.contains_key(AUTHORIZATION) || headers.contains_key("x-api-key") {
        return Err(ApiError::Forbidden("a direct organization administrator session is required".into()));
    }
    Ok(())
}

async fn default_project(pool: &sqlx::PgPool, account: &AccountId) -> ApiResult<Option<GatewayProjectId>> {
    scope_read(pool, async |conn| {
        Ok(gateway_projects::list_projects(conn, account, ProjectFilter { default_only: true, ..Default::default() })
            .await?.pop().map(|project| project.id))
    }).await
}

#[utoipa::path(get, path = "/v1/projects/{project}/keys/{key}/budget", operation_id = "getProjectCredentialBudget",
    tag = "api-keys", security(("session_cookie" = [])),
    params(("project" = String, Path), ("key" = String, Path), ("account_id" = String, Query)),
    responses((status = 200, description = "Current budget for this inference credential.", body = CredentialBudgetView),
              (status = "default", response = super::RequestErrorResponse)))]
pub(super) async fn get_project(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap,
    Path((project, key)): Path<(String, String)>, Query(query): Query<OrganizationQuery>,
) -> ApiResult<Json<CredentialBudgetView>> {
    direct_session(&auth, &headers)?;
    let (account, project) = managed_project(&state, &auth, &query, &project).await?;
    let key = access::parse_id(&key, "key_id")?;
    read_admin(&state, &auth, &account, Some(&project.id), Credential::Project(&project.id, &key)).await
}

#[utoipa::path(put, path = "/v1/projects/{project}/keys/{key}/budget", operation_id = "setProjectCredentialBudget",
    tag = "api-keys", security(("session_cookie" = [])), request_body = CredentialBudgetUpdate,
    params(("project" = String, Path), ("key" = String, Path), ("account_id" = String, Query)),
    responses((status = 200, description = "Saved budget for this inference credential.", body = CredentialBudgetView),
              (status = 409, description = "The credential budget revision changed."),
              (status = "default", response = super::RequestErrorResponse)))]
pub(super) async fn update_project(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap,
    Path((project, key)): Path<(String, String)>, Query(query): Query<OrganizationQuery>, Json(input): Json<CredentialBudgetUpdate>,
) -> ApiResult<Json<CredentialBudgetView>> {
    direct_session(&auth, &headers)?;
    let (account, project) = managed_project(&state, &auth, &query, &project).await?;
    let key = access::parse_id(&key, "key_id")?;
    write_admin(&state, &auth, &account, Some(&project.id), Credential::Project(&project.id, &key), input).await
}

#[utoipa::path(get, path = "/v1/accounts/{account_id}/api_keys/{key_id}/budget", operation_id = "getAccountCredentialBudget",
    tag = "api-keys", security(("session_cookie" = [])), params(("account_id" = String, Path), ("key_id" = String, Path)),
    responses((status = 200, description = "Current gateway inference budget for this account key.", body = CredentialBudgetView),
              (status = "default", response = super::RequestErrorResponse)))]
pub(super) async fn get_account(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap, Path((account, key)): Path<(String, String)>,
) -> ApiResult<Json<CredentialBudgetView>> {
    direct_session(&auth, &headers)?;
    let account = access::parse_id(&account, "account_id")?;
    let key = access::parse_id::<ApiKeyId>(&key, "key_id")?;
    require_account_role(&state.pool, &auth.user.id, &account, MemberRole::ADMINS).await?;
    let project = default_project(&state.pool, &account).await?;
    read_admin(&state, &auth, &account, project.as_ref(), Credential::Account(&key)).await
}

#[utoipa::path(put, path = "/v1/accounts/{account_id}/api_keys/{key_id}/budget", operation_id = "setAccountCredentialBudget",
    tag = "api-keys", security(("session_cookie" = [])), request_body = CredentialBudgetUpdate,
    params(("account_id" = String, Path), ("key_id" = String, Path)),
    responses((status = 200, description = "Saved gateway inference budget for this account key.", body = CredentialBudgetView),
              (status = 409, description = "The credential budget revision changed."),
              (status = "default", response = super::RequestErrorResponse)))]
pub(super) async fn update_account(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap,
    Path((account, key)): Path<(String, String)>, Json(input): Json<CredentialBudgetUpdate>,
) -> ApiResult<Json<CredentialBudgetView>> {
    direct_session(&auth, &headers)?;
    let account = access::parse_id(&account, "account_id")?;
    let key = access::parse_id::<ApiKeyId>(&key, "key_id")?;
    require_account_role(&state.pool, &auth.user.id, &account, MemberRole::ADMINS).await?;
    let project = default_project(&state.pool, &account).await?;
    write_admin(&state, &auth, &account, project.as_ref(), Credential::Account(&key), input).await
}

async fn read_admin(
    state: &AppState, auth: &AuthContext, account: &AccountId, project: Option<&GatewayProjectId>, key: Credential<'_>,
) -> ApiResult<Json<CredentialBudgetView>> {
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY").await?;
    let report = admin_view(&mut tx, account, project, key).await?;
    tx.commit().await?;
    access::recheck_browser_account_admin(&state.pool, auth, account).await?;
    Ok(Json(report))
}

async fn write_admin(
    state: &AppState, auth: &AuthContext, account: &AccountId, project: Option<&GatewayProjectId>, key: Credential<'_>,
    input: CredentialBudgetUpdate,
) -> ApiResult<Json<CredentialBudgetView>> {
    if !(0..i32::MAX).contains(&input.expected_revision) {
        return Err(ApiError::BadRequest("invalid credential budget revision".into()));
    }
    validate_limit(input.limit_usd_nanos)?;
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    access::lock_browser_account_write(&mut tx, auth, account).await?;
    access::lock_browser_account_admin(&mut tx, auth, account).await?;
    let before = config::find(&mut *tx, account, key).await?.ok_or_else(missing)?;
    let period = input.period.unwrap_or(before.period);
    if before.revision != input.expected_revision {
        return Err(ApiError::Conflict("credential budget changed; reload its current revision".into()));
    }
    if before.limit_usd_nanos != input.limit_usd_nanos || before.period != period {
        if !config::update(&mut *tx, account, key, before.revision, input.limit_usd_nanos, period).await? {
            return Err(missing());
        }
        let target = match key { Credential::Project(..) => "gateway_project_key", Credential::Account(_) => "api_key" };
        account_audit_logs::create_account_audit_log(&mut *tx, NewAccountAuditLog {
            account_id: account, actor_user_id: Some(&auth.user.id), user_id: None, event: AuditEvent::GatewayCredentialBudgetChanged,
            target_type: Some(target), target_id: Some(key.id()),
            data: Some(serde_json::json!({
                "revision": before.revision + 1, "period": period, "limit_usd_nanos": input.limit_usd_nanos,
            })),
            ip: None,
        }).await?;
    }
    let report = admin_view(&mut tx, account, project, key).await?;
    tx.commit().await?;
    Ok(Json(report))
}

async fn admin_view(
    conn: &mut sqlx::PgConnection, account: &AccountId, project: Option<&GatewayProjectId>, key: Credential<'_>,
) -> ApiResult<CredentialBudgetView> {
    let config = config::find(&mut *conn, account, key).await?.ok_or_else(missing)?;
    let usage = reservations::usage(conn, account, project, key, &config, true).await?;
    Ok(CredentialBudgetView { credential_id: key.id().to_owned(), revision: config.revision, details: details(&config, usage, true) })
}

pub(super) async fn current(
    pool: &sqlx::PgPool, reads: &ReadCapacity, account: &AccountId, project: Option<&GatewayProjectId>,
    key: Credential<'_>, include_usage: bool,
) -> ApiResult<Option<BudgetDetails>> {
    let config = scope_read(pool, async |conn| Ok(config::find(conn, account, key).await?)).await?
        .ok_or_else(|| ApiError::Unauthorized("an active API key is required".into()))?;
    if config.limit_usd_nanos.is_none() {
        return Ok(None);
    }
    let usage = reads.usage(pool, async |conn| {
        reservations::usage(conn, account, project, key, &config, include_usage).await
    }).await?;
    Ok(Some(details(&config, usage, include_usage)))
}

/// The request has inserted its approved reservation in the current transaction.
/// Replay and browser/delegated submissions carry no new bearer reservation here.
pub(super) async fn enforce(conn: &mut sqlx::PgConnection, access: &Access, added_reservation: bool) -> ApiResult<()> {
    let Some(key) = access.budget_credential() else { return Ok(()) };
    let scope = access.scope();
    let config = config::find(&mut *conn, scope.account, key).await?
        .ok_or_else(|| ApiError::Unauthorized("an active API key is required".into()))?;
    let Some(limit) = config.limit_usd_nanos else { return Ok(()) };
    reservations::lock(conn, key).await?;
    let usage = reservations::usage(&mut *conn, scope.account, Some(scope.project), key, &config, true).await?;
    if !usage.within_limit {
        return Err(ApiError::CredentialBudgetExceeded);
    }
    if added_reservation {
        reservations::record_alerts(conn, scope.account, scope.project, key, &config, limit, &usage).await?;
    }
    Ok(())
}
