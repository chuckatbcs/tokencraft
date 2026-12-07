use axum::{extract::{Path, Query, State}, http::{HeaderMap, StatusCode}, Json};
use chrono::{DateTime, Utc};
use db_queries::{gateway_requests::RequestScope, gateway_usage_reports::{self as reports, SavedReport, WriteReport}};
use ids::{GatewayProjectId, UserId};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use crate::{error::{ApiError, ApiResult, GatewayError}, middleware::{AuthContext, Caller}, state::AppState};

use super::Spec;
use crate::gateway_demo::{
    access::{self, Access, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
    read_capacity::scope_read,
    write_capacity::WriteKind,
};

const PAGE: usize = 32;
const SCOPE: Permission = Permission::ReadUsage;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = AnalyticsReportVisibility)]
enum Visibility {
    Private,
    Project,
}

impl Visibility {
    fn as_str(self) -> &'static str {
        match self {
            Self::Private => "private",
            Self::Project => "project",
        }
    }
}

#[derive(Serialize, ToSchema)]
#[schema(as = SavedAnalyticsReport)]
pub(in crate::gateway_demo) struct View {
    id: String,
    #[schema(value_type = String)]
    project_id: GatewayProjectId,
    visibility: Visibility,
    label: String,
    spec: Spec,
    revision: i32,
    updated_at: DateTime<Utc>,
    can_edit: bool,
}

impl View {
    fn from_row(row: SavedReport, scope: RequestScope<'_>, user: &UserId) -> ApiResult<Self> {
        let invalid = || ApiError::Internal("stored usage report is invalid".into());
        let visibility = match row.visibility.as_str() {
            "private" => Visibility::Private,
            "project" => Visibility::Project,
            _ => return Err(invalid()),
        };
        Ok(Self {
            id: row.id, project_id: scope.project.clone(), visibility, label: row.label,
            spec: serde_json::from_value(row.spec.ok_or_else(invalid)?).map_err(|_| invalid())?,
            revision: row.revision, updated_at: row.updated_at, can_edit: row.owner_user_id == user.as_str(),
        })
    }
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(in crate::gateway_demo) struct ListQuery {
    account_id: Option<String>,
    project_id: Option<String>,
    after: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = SavedAnalyticsReportPage)]
pub(in crate::gateway_demo) struct Page {
    reports: Vec<View>,
    next_after: Option<String>,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = SaveAnalyticsReport)]
pub(in crate::gateway_demo) struct Save {
    /// Zero to create. Use the current revision to edit.
    #[schema(minimum = 0)]
    expected_revision: i32,
    visibility: Visibility,
    #[schema(min_length = 1, max_length = 80)]
    label: String,
    spec: Spec,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = RetireAnalyticsReport)]
pub(in crate::gateway_demo) struct Retire {
    #[schema(minimum = 1)]
    expected_revision: i32,
}

async fn session_access(
    state: &AppState, caller: GatewayCaller, query: ScopeQuery,
) -> ApiResult<(Access, AuthContext)> {
    let GatewayCaller::Account(Caller::Session(auth)) = caller else {
        return Err(ApiError::Forbidden("saved reports require a dashboard session".into()));
    };
    let access = access::resolve(state, GatewayCaller::Account(Caller::Session(auth.clone())), query, SCOPE).await?;
    Ok((access, auth))
}

fn check_id(id: &str) -> ApiResult<()> {
    let valid = id_core::is_crockford_id(id, "report") || id.strip_prefix("report_").is_some_and(|suffix| {
        suffix.len() == 32 && suffix.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    });
    if !valid {
        return Err(ApiError::BadRequest("use report_ followed by 26 lowercase Crockford Base32 characters or a legacy report ID".into()));
    }
    Ok(())
}

fn missing() -> ApiError {
    ApiError::NotFound("saved report not found".into())
}

fn changed() -> ApiError {
    ApiError::Conflict("saved report changed. Reload its current revision.".into())
}

async fn begin(
    state: &AppState, scope: RequestScope<'_>, auth: &AuthContext,
) -> ApiResult<crate::gateway_demo::write_capacity::WriteTransaction> {
    let mut write = WriteKind::ContentMutation.begin(&state.pool, scope.account).await?;
    let tx = write.transaction();
    access::lock_browser_subject(tx, auth, scope.account).await?;
    let project = access::lock_browser_project(tx, auth, scope).await?;
    if !access::role_allows(&project.role, SCOPE) || project.client_ref.as_deref() != scope.client_ref {
        return Err(ApiError::NotFound("saved report scope is unavailable".into()));
    }
    reports::lock_project(&mut **tx, scope).await?;
    Ok(write)
}

#[utoipa::path(
    get, path = "/v1/analytics/reports", operation_id = "listSavedAnalyticsReports", tag = "analytics",
    summary = "List private and project-shared report configurations",
    security(("session_cookie" = [])), params(ListQuery),
    responses((status = 200, description = "Report configurations available in the current project and client scope.", body = Page),
        (status = "default", response = crate::gateway_demo::RequestErrorResponse))
)]
pub(in crate::gateway_demo) async fn list(
    State(state): State<AppState>, caller: GatewayCaller, Query(query): Query<ListQuery>, headers: HeaderMap,
) -> ApiResult<Json<Page>> {
    let (access, auth) = session_access(&state, caller, ScopeQuery { account_id: query.account_id, project_id: query.project_id }).await?;
    if let Some(after) = query.after.as_deref() {
        check_id(after)?;
    }
    let scope = access.scope();
    let rows = scope_read(&state.pool, async |connection| {
        Ok(reports::list(connection, scope, &auth.user.id, query.after.as_deref(), (PAGE + 1) as i64).await?)
    }).await?;
    ReadRecheck { state: &state, headers }.confirm(scope, SCOPE).await?;
    let next_after = (rows.len() > PAGE).then(|| rows[PAGE - 1].id.clone());
    let reports = rows.into_iter().take(PAGE).map(|row| View::from_row(row, scope, &auth.user.id))
        .collect::<ApiResult<Vec<_>>>()?;
    Ok(Json(Page { reports, next_after }))
}

#[utoipa::path(
    get, path = "/v1/analytics/reports/{id}", operation_id = "getSavedAnalyticsReport", tag = "analytics",
    summary = "Read a saved Usage configuration",
    security(("session_cookie" = [])), params(("id" = String, Path, description = "Saved report ID."), ScopeQuery),
    responses((status = 200, description = "Current configuration and revision.", body = View),
        (status = 404, description = "Report not visible in the current scope.", body = GatewayError),
        (status = "default", response = crate::gateway_demo::RequestErrorResponse))
)]
pub(in crate::gateway_demo) async fn get(
    State(state): State<AppState>, caller: GatewayCaller, Query(query): Query<ScopeQuery>,
    Path(id): Path<String>, headers: HeaderMap,
) -> ApiResult<Json<View>> {
    let (access, auth) = session_access(&state, caller, query).await?;
    check_id(&id)?;
    let scope = access.scope();
    let row = scope_read(&state.pool, async |connection| Ok(reports::get(connection, scope, &auth.user.id, &id).await?)).await?;
    ReadRecheck { state: &state, headers }.confirm(scope, SCOPE).await?;
    Ok(Json(View::from_row(row.filter(|row| row.retired_at.is_none()).ok_or_else(missing)?, scope, &auth.user.id)?))
}

#[utoipa::path(
    put, path = "/v1/analytics/reports/{id}", operation_id = "saveAnalyticsReport", tag = "analytics",
    summary = "Create or update a saved Usage configuration",
    description = "Use a client-generated report ID with expected_revision zero. Retry an interrupted save with the same ID and body. The creator can edit a report at its current revision. Sharing requires an unbound project session.",
    security(("session_cookie" = [])), params(("id" = String, Path, description = "report_ followed by 26 lowercase Crockford Base32 characters. Legacy report IDs are also accepted."), ScopeQuery),
    request_body = Save,
    responses((status = 200, description = "Saved revision or recovered write.", body = View),
        (status = 201, description = "Saved report created.", body = View),
        (status = 409, description = "Revision changed or report capacity reached.", body = GatewayError),
        (status = "default", response = crate::gateway_demo::RequestErrorResponse))
)]
pub(in crate::gateway_demo) async fn put(
    State(state): State<AppState>, caller: GatewayCaller, Query(query): Query<ScopeQuery>,
    Path(id): Path<String>, Json(body): Json<Save>,
) -> ApiResult<(StatusCode, Json<View>)> {
    let (access, auth) = session_access(&state, caller, query).await?;
    let scope = access.scope();
    check_id(&id)?;
    let label = body.label.trim();
    if label.is_empty() || label.len() > 80 || label.chars().any(char::is_control)
        || !(0..i32::MAX).contains(&body.expected_revision) {
        return Err(ApiError::BadRequest("supply a report name of up to 80 UTF-8 bytes and a valid revision".into()));
    }
    if body.visibility == Visibility::Project && scope.client_ref.is_some() {
        return Err(ApiError::Forbidden("client-scoped reports are private".into()));
    }
    body.spec.validate(&access)?;
    let spec = serde_json::to_value(&body.spec)
        .map_err(|_| ApiError::Internal("could not encode usage report".into()))?;
    let mut write = begin(&state, scope, &auth).await?;
    let tx = write.transaction();
    let user = &auth.user.id;
    let revision = body.expected_revision;
    let input = WriteReport { id: &id, user, visibility: body.visibility.as_str(), label, spec: &spec, expected_revision: revision };
    let current = reports::get(&mut **tx, scope, user, &id).await?;
    let (row, status) = match current {
        Some(row) => {
            if row.owner_user_id != user.as_str() {
                return Err(ApiError::Forbidden("only the report creator can edit it".into()));
            }
            if row.retired_at.is_some() {
                return Err(changed());
            }
            if row.revision == revision + 1 && row.label == label
                && row.visibility == input.visibility && row.spec.as_ref() == Some(&spec) {
                (row, StatusCode::OK)
            } else if row.revision == revision {
                let saved = reports::update(&mut **tx, scope, &input).await?.ok_or_else(report_limit)?;
                (saved, StatusCode::OK)
            } else {
                return Err(changed());
            }
        }
        None if revision == 0 => {
            let saved = reports::create(&mut **tx, scope, &input).await?.ok_or_else(report_limit)?;
            (saved, StatusCode::CREATED)
        }
        None => return Err(missing()),
    };
    let view = View::from_row(row, scope, user)?;
    write.commit().await?;
    Ok((status, Json(view)))
}

fn report_limit() -> ApiError {
    ApiError::Conflict("saved report limit or ID conflict. A user can save 32 reports and a project can share 96.".into())
}

#[utoipa::path(
    delete, path = "/v1/analytics/reports/{id}", operation_id = "retireAnalyticsReport", tag = "analytics",
    summary = "Remove a saved Usage configuration",
    security(("session_cookie" = [])), params(("id" = String, Path, description = "Saved report ID."), ScopeQuery),
    request_body = Retire,
    responses((status = 204, description = "Report removed or removal recovered."),
        (status = 409, description = "Revision changed.", body = GatewayError),
        (status = "default", response = crate::gateway_demo::RequestErrorResponse))
)]
pub(in crate::gateway_demo) async fn delete(
    State(state): State<AppState>, caller: GatewayCaller, Query(query): Query<ScopeQuery>,
    Path(id): Path<String>, Json(body): Json<Retire>,
) -> ApiResult<StatusCode> {
    let (access, auth) = session_access(&state, caller, query).await?;
    let scope = access.scope();
    check_id(&id)?;
    if body.expected_revision < 1 {
        return Err(ApiError::BadRequest("supply a positive report revision".into()));
    }
    let mut write = begin(&state, scope, &auth).await?;
    let tx = write.transaction();
    let user = &auth.user.id;
    let row = reports::get(&mut **tx, scope, user, &id).await?.ok_or_else(missing)?;
    if row.owner_user_id != user.as_str() {
        return Err(ApiError::Forbidden("only the report creator can remove it".into()));
    }
    if row.revision != body.expected_revision
        || (row.retired_at.is_none() && !reports::retire(&mut **tx, scope, &id, user, row.revision).await?) {
        return Err(changed());
    }
    write.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}
