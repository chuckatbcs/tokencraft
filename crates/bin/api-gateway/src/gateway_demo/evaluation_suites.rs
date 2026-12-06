mod cases;

use std::sync::Arc;

use axum::{
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode},
    routing::get as route_get,
    Extension, Json, Router,
};
use chrono::{DateTime, Utc};
use db_queries::{
    account_audit_logs::{self, NewAccountAuditLog},
    gateway_evaluation_suites::{self as suites, AppendSuite, SuiteSummary},
    gateway_requests::RequestScope,
};
use enums::AuditEvent;
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use super::{
    access::{self, Access, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
    chat::CLIENT_REF,
    chat_presets::valid_slug,
    handlers::single_header,
    projects::{managed_project, OrganizationQuery},
    providers::ProviderRuntime,
    read_capacity::scope_read,
    requests::validate_client_ref,
    write_capacity::WriteKind,
};
use crate::{error::{ApiError, ApiResult}, middleware::AuthContext, state::AppState};
use cases::{Case, checked_bytes};

const PAGE_SIZE: usize = 25;
const MAX_BODY_BYTES: usize = 128 * 1024;
const MAX_REVISION: i64 = 9_007_199_254_740_991;
const PAYLOAD_FIELD: &str = "cases";

pub(super) fn router() -> Router<AppState> {
    Router::new()
        .route("/v1/projects/:project/evaluation-suites", route_get(list).post(create)
            .layer(DefaultBodyLimit::max(MAX_BODY_BYTES)))
        .route("/v1/projects/:project/evaluation-suites/:slug", route_get(get).put(update)
            .layer(DefaultBodyLimit::max(MAX_BODY_BYTES)))
        .route("/v1/projects/:project/evaluation-suites/:slug/versions", route_get(list_versions))
        .route("/v1/projects/:project/evaluation-suites/:slug/versions/:revision", route_get(get_version))
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct SuiteListQuery {
    account_id: Option<String>,
    /// Continue after the previous page's last slug.
    after: Option<String>,
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct SuiteVersionQuery {
    account_id: Option<String>,
    /// Read revisions older than this number.
    before: Option<i64>,
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct SuiteReadQuery {
    account_id: Option<String>,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = EvaluationSuiteCreate)]
pub(super) struct Create {
    slug: String,
    cases: Vec<Case>,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = EvaluationSuiteUpdate)]
pub(super) struct Update {
    expected_revision: i64,
    cases: Vec<Case>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = EvaluationSuiteSummary)]
pub(super) struct Summary {
    slug: String,
    revision: i64,
    case_count: i16,
    created_at: DateTime<Utc>,
}

impl From<SuiteSummary> for Summary {
    fn from(row: SuiteSummary) -> Self {
        Self { slug: row.slug, revision: row.revision, case_count: row.case_count, created_at: row.created_at }
    }
}

#[derive(Serialize, ToSchema)]
#[schema(as = EvaluationSuiteVersion)]
pub(super) struct Version {
    #[serde(flatten)]
    summary: Summary,
    #[serde(skip_serializing_if = "Option::is_none")]
    client_ref: Option<String>,
    cases: Vec<Case>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = EvaluationSuitePage)]
pub(super) struct SuitePage {
    suites: Vec<Summary>,
    next_after: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = EvaluationSuiteVersionPage)]
pub(super) struct VersionPage {
    versions: Vec<Summary>,
    next_before: Option<i64>,
}

#[utoipa::path(
    get, path = "/v1/projects/{project}/evaluation-suites", operation_id = "listProjectEvaluationSuites", tag = "native",
    security(("session_cookie" = []), ("project_api_key" = []), ("api_key" = [])),
    params(("project" = String, Path), ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Exact client namespace."), SuiteListQuery),
    responses((status = 200, description = "Latest suite metadata by slug, scoped to one project and client namespace.", body = SuitePage),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn list(
    State(state): State<AppState>, caller: GatewayCaller, headers: HeaderMap,
    Path(project): Path<String>, Query(query): Query<SuiteListQuery>,
) -> ApiResult<Json<SuitePage>> {
    if let Some(after) = query.after.as_deref() {
        check_slug(after)?;
    }
    let access = reader(&state, caller, project, query.account_id).await?;
    let scope = read_scope(&access, &headers)?;
    let mut rows = scope_read(&state.pool, async |connection| {
        Ok(suites::list(connection, scope, query.after.as_deref(), (PAGE_SIZE + 1) as i64).await?)
    }).await?;
    ReadRecheck { state: &state, headers: headers.clone() }.confirm(scope, Permission::ReadRequests).await?;
    let has_more = rows.len() > PAGE_SIZE;
    rows.truncate(PAGE_SIZE);
    let next_after = has_more.then(|| rows[PAGE_SIZE - 1].slug.clone());
    Ok(Json(SuitePage { suites: rows.into_iter().map(Summary::from).collect(), next_after }))
}

#[utoipa::path(
    get, path = "/v1/projects/{project}/evaluation-suites/{slug}/versions", operation_id = "listProjectEvaluationSuiteVersions", tag = "native",
    security(("session_cookie" = []), ("project_api_key" = []), ("api_key" = [])),
    params(("project" = String, Path), ("slug" = String, Path),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Exact client namespace."), SuiteVersionQuery),
    responses((status = 200, description = "Immutable revision metadata ordered newest first.", body = VersionPage),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn list_versions(
    State(state): State<AppState>, caller: GatewayCaller, headers: HeaderMap,
    Path((project, slug)): Path<(String, String)>, Query(query): Query<SuiteVersionQuery>,
) -> ApiResult<Json<VersionPage>> {
    check_slug(&slug)?;
    check_revision(query.before)?;
    let access = reader(&state, caller, project, query.account_id).await?;
    let scope = read_scope(&access, &headers)?;
    let mut rows = scope_read(&state.pool, async |connection| {
        let rows = suites::versions(&mut *connection, scope, &slug, query.before, (PAGE_SIZE + 1) as i64).await?;
        if rows.is_empty() && (query.before.is_none()
            || suites::versions(connection, scope, &slug, None, 1).await?.is_empty())
        {
            return Err(missing());
        }
        Ok(rows)
    }).await?;
    ReadRecheck { state: &state, headers: headers.clone() }.confirm(scope, Permission::ReadRequests).await?;
    let has_more = rows.len() > PAGE_SIZE;
    rows.truncate(PAGE_SIZE);
    let next_before = has_more.then(|| rows[PAGE_SIZE - 1].revision);
    Ok(Json(VersionPage { versions: rows.into_iter().map(Summary::from).collect(), next_before }))
}

#[utoipa::path(
    get, path = "/v1/projects/{project}/evaluation-suites/{slug}", operation_id = "getProjectEvaluationSuite", tag = "native",
    security(("session_cookie" = []), ("project_api_key" = []), ("api_key" = [])),
    params(("project" = String, Path), ("slug" = String, Path),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Exact client namespace."), SuiteReadQuery),
    responses((status = 200, description = "Latest suite revision with its private cases.", body = Version),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn get(
    State(state): State<AppState>, caller: GatewayCaller, headers: HeaderMap,
    Extension(runtime): Extension<Option<Arc<ProviderRuntime>>>,
    Path((project, slug)): Path<(String, String)>, Query(query): Query<SuiteReadQuery>,
) -> ApiResult<Json<Version>> {
    let access = reader(&state, caller, project, query.account_id).await?;
    read(&state, runtime.as_deref(), &access, headers, &slug, None).await
}

#[utoipa::path(
    get, path = "/v1/projects/{project}/evaluation-suites/{slug}/versions/{revision}", operation_id = "getProjectEvaluationSuiteVersion", tag = "native",
    security(("session_cookie" = []), ("project_api_key" = []), ("api_key" = [])),
    params(("project" = String, Path), ("slug" = String, Path), ("revision" = i64, Path),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Exact client namespace."), SuiteReadQuery),
    responses((status = 200, description = "Exact immutable suite revision with its private cases.", body = Version),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn get_version(
    State(state): State<AppState>, caller: GatewayCaller, headers: HeaderMap,
    Extension(runtime): Extension<Option<Arc<ProviderRuntime>>>,
    Path((project, slug, revision)): Path<(String, String, i64)>, Query(query): Query<SuiteReadQuery>,
) -> ApiResult<Json<Version>> {
    let access = reader(&state, caller, project, query.account_id).await?;
    read(&state, runtime.as_deref(), &access, headers, &slug, Some(revision)).await
}

async fn reader(state: &AppState, caller: GatewayCaller, project: String, account_id: Option<String>) -> ApiResult<Access> {
    access::resolve(state, caller, ScopeQuery { account_id, project_id: Some(project) }, Permission::ReadRequests).await
}

fn read_scope<'a>(access: &'a Access, headers: &'a HeaderMap) -> ApiResult<RequestScope<'a>> {
    access.for_client(single_header(headers, CLIENT_REF)?)
}

async fn read(
    state: &AppState, runtime: Option<&ProviderRuntime>, access: &Access,
    headers: HeaderMap, slug: &str, revision: Option<i64>,
) -> ApiResult<Json<Version>> {
    check_slug(slug)?;
    check_revision(revision)?;
    let scope = read_scope(access, &headers)?;
    let row = scope_read(&state.pool, async |connection| {
        Ok(suites::get(connection, scope, slug, revision).await?)
    }).await?.ok_or_else(missing)?;
    ReadRecheck { state, headers: headers.clone() }.confirm(scope, Permission::ReadRequests).await?;
    let cases = unseal_cases(runtime.ok_or_else(unavailable)?, scope, &row)?;
    Ok(Json(Version {
        summary: Summary { slug: row.slug, revision: row.revision, case_count: row.case_count, created_at: row.created_at },
        client_ref: scope.client_ref.map(str::to_owned),
        cases,
    }))
}

pub(super) async fn prompts_for_batch(
    connection: &mut sqlx::PgConnection, runtime: &ProviderRuntime, scope: RequestScope<'_>,
    slug: &str, revision: i64,
) -> ApiResult<Vec<String>> {
    check_slug(slug)?;
    check_revision(Some(revision))?;
    let row = suites::get(connection, scope, slug, Some(revision)).await?.ok_or_else(missing)?;
    Ok(unseal_cases(runtime, scope, &row)?.into_iter().map(Case::into_prompt).collect())
}

fn unseal_cases(runtime: &ProviderRuntime, scope: RequestScope<'_>, row: &suites::SuiteVersion) -> ApiResult<Vec<Case>> {
    let content = runtime.payloads
        .open(&binding(scope, &row.slug, row.revision), PAYLOAD_FIELD, &row.sealed_cases)
        .ok_or_else(unavailable)?;
    let cases = serde_json::from_slice::<Vec<Case>>(&content).map_err(|_| unavailable())?;
    if cases.len() != row.case_count as usize {
        return Err(unavailable());
    }
    Ok(cases)
}

#[utoipa::path(
    post, path = "/v1/projects/{project}/evaluation-suites", operation_id = "createProjectEvaluationSuite", tag = "native",
    security(("session_cookie" = [])),
    params(("project" = String, Path), ("account_id" = String, Query),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Exact client namespace.")),
    request_body = Create,
    responses((status = 201, description = "Suite revision one saved.", body = Version),
        (status = 409, description = "The suite slug already exists in this namespace."),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn create(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap,
    Extension(runtime): Extension<Option<Arc<ProviderRuntime>>>,
    Path(project): Path<String>, Query(query): Query<OrganizationQuery>, Json(input): Json<Create>,
) -> ApiResult<(StatusCode, Json<Version>)> {
    let saved = save(Save { state: &state, runtime: runtime.as_deref(), auth: &auth, headers: &headers, query: &query,
        project: &project, slug: &input.slug, expected: 0, cases: input.cases }).await?;
    Ok((StatusCode::CREATED, Json(saved)))
}

#[utoipa::path(
    put, path = "/v1/projects/{project}/evaluation-suites/{slug}", operation_id = "updateProjectEvaluationSuite", tag = "native",
    security(("session_cookie" = [])),
    params(("project" = String, Path), ("slug" = String, Path), ("account_id" = String, Query),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Exact client namespace.")),
    request_body = Update,
    responses((status = 200, description = "New immutable successor revision.", body = Version),
        (status = 409, description = "The latest revision changed."),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn update(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap,
    Extension(runtime): Extension<Option<Arc<ProviderRuntime>>>,
    Path((project, slug)): Path<(String, String)>, Query(query): Query<OrganizationQuery>, Json(input): Json<Update>,
) -> ApiResult<Json<Version>> {
    if !(1..MAX_REVISION).contains(&input.expected_revision) {
        return Err(ApiError::BadRequest("invalid expected evaluation suite revision".into()));
    }
    Ok(Json(save(Save { state: &state, runtime: runtime.as_deref(), auth: &auth, headers: &headers,
        query: &query, project: &project, slug: &slug, expected: input.expected_revision, cases: input.cases,
    }).await?))
}

struct Save<'a> {
    state: &'a AppState,
    runtime: Option<&'a ProviderRuntime>,
    auth: &'a AuthContext,
    headers: &'a HeaderMap,
    query: &'a OrganizationQuery,
    project: &'a str,
    slug: &'a str,
    expected: i64,
    cases: Vec<Case>,
}

async fn save(args: Save<'_>) -> ApiResult<Version> {
    let Save { state, runtime, auth, headers, query, project, slug, expected, mut cases } = args;
    if auth.is_impersonation() {
        return Err(ApiError::Forbidden("saving evaluation suites requires a direct administrator session".into()));
    }
    let (account, project) = managed_project(state, auth, query, project).await?;
    let client_ref = single_header(headers, CLIENT_REF)?;
    validate_client_ref(client_ref)?;
    let scope = RequestScope { account: &account, project: &project.id, client_ref };
    check_slug(slug)?;
    let bytes = checked_bytes(&mut cases)?;
    let sealed = runtime.ok_or_else(unavailable)?.payloads
        .seal(&binding(scope, slug, expected + 1), PAYLOAD_FIELD, bytes).ok_or_else(unavailable)?;

    let kind = WriteKind::Admission;
    let mut write = kind.begin(&state.pool, scope.account).await?;
    let tx = write.transaction();
    let saved = async {
        access::lock_browser_subject(tx, auth, &account).await?;
        if access::lock_browser_project(tx, auth, scope).await?.role != "admin" {
            return Err(ApiError::Forbidden("organization administrator required to save evaluation suites".into()));
        }
        let saved = suites::append(&mut **tx, scope, AppendSuite {
            slug, expected_revision: expected, case_count: cases.len() as i16,
            sealed_cases: &sealed, created_by: auth.user.id.as_str(),
        }).await?;
        let Some(saved) = saved else {
            if expected != 0 && suites::versions(&mut **tx, scope, slug, None, 1).await?.is_empty() {
                return Err(missing());
            }
            return Err(ApiError::Conflict("evaluation suite changed; reload its current revision".into()));
        };
        account_audit_logs::create_account_audit_log(&mut **tx, NewAccountAuditLog {
            account_id: &account, event: AuditEvent::GatewayEvaluationSuiteSaved,
            actor_user_id: Some(&auth.user.id), user_id: None, target_type: Some("gateway_evaluation_suite"),
            target_id: Some(slug), data: Some(serde_json::json!({
                "project_id": project.id, "client_ref": client_ref, "revision": saved.revision, "case_count": saved.case_count,
            })),
            ip: None,
        }).await?;
        Ok(saved)
    }.await.map_err(|error| kind.backpressure(error))?;
    write.commit().await?;
    Ok(Version { summary: saved.into(), client_ref: client_ref.map(str::to_owned), cases })
}

fn binding(scope: RequestScope<'_>, slug: &str, revision: i64) -> String {
    format!("evaluation-suite:v1/{}/{}/{}/{slug}/{revision}", scope.account, scope.project, scope.client_ref.unwrap_or(""))
}

fn check_slug(slug: &str) -> ApiResult<()> {
    if valid_slug(slug) {
        Ok(())
    } else {
        Err(ApiError::BadRequest("evaluation suite slug must use 1–48 lowercase letters or digits separated by single hyphens".into()))
    }
}

fn check_revision(revision: Option<i64>) -> ApiResult<()> {
    if revision.is_some_and(|value| !(1..=MAX_REVISION).contains(&value)) {
        return Err(ApiError::BadRequest("invalid evaluation suite revision".into()));
    }
    Ok(())
}

fn missing() -> ApiError {
    ApiError::NotFound("evaluation suite not found".into())
}

fn unavailable() -> ApiError {
    ApiError::ServiceUnavailable("evaluation suite content encryption is unavailable".into())
}
