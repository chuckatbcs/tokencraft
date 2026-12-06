pub(super) mod consent;

use std::sync::Arc;

use anyhow::{Context, ensure};
use axum::{
    extract::{DefaultBodyLimit, Extension, Path, Query, State},
    http::{HeaderMap, StatusCode, header},
    routing::{delete, get, post},
    Json, Router,
};
use chrono::{DateTime, Duration, Utc};
use db_queries::{gateway_inference_apps as db, gateway_projects, gateway_routing_policies, sessions, users};
use enums::{AuditEvent, MemberRole};
use ids::GatewayPrincipalId;
use reqwest::Url;
use ring::hmac;
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use super::{
    access::{lock_browser_account_admin, lock_browser_subject, parse_id, recheck_browser_account_admin},
    management_keys,
    project_keys::issue_until,
    projects::{OrganizationQuery, audit, managed_project, validate_name},
    requests::validate_client_ref,
};
use crate::{auth::service::sha256_hex, authz::lock_account_role, error::{ApiError, ApiResult},
            middleware::AuthContext, state::AppState};

const MAX_BODY: usize = 8_192;
const PAGE_SIZE: usize = 25;

pub(super) struct Settings {
    origin: String,
    ticket_key: hmac::Key,
}

impl Settings {
    pub(super) fn from_env(secret: &str, hosted: bool) -> anyhow::Result<Option<Self>> {
        let Some(origin) = std::env::var_os("TOKENCRAFT_INFERENCE_OAUTH_ORIGIN") else { return Ok(None) };
        let origin = origin.into_string().map_err(|_| anyhow::anyhow!("invalid inference OAuth origin"))?;
        let url = Url::parse(&origin).context("invalid inference OAuth origin")?;
        ensure!(url.origin().ascii_serialization() == origin
            && (url.scheme() == "https" || !hosted && url.scheme() == "http"
                && (loopback(&url) || url.host_str() == Some("localhost"))),
            "TOKENCRAFT_INFERENCE_OAUTH_ORIGIN must be a canonical public HTTPS origin or local loopback HTTP origin");
        let root_key = hmac::Key::new(hmac::HMAC_SHA256, secret.as_bytes());
        Ok(Some(Self { origin, ticket_key: hmac::Key::new(
            hmac::HMAC_SHA256, hmac::sign(&root_key, b"TokenCraft inference OAuth consent v1").as_ref(),
        ) }))
    }
}

fn loopback(url: &Url) -> bool {
    matches!(url.host_str(), Some("127.0.0.1" | "[::1]"))
}

fn callback(raw: &str) -> ApiResult<Url> {
    let invalid = || ApiError::BadRequest("use an exact HTTPS or registered literal loopback HTTP callback without query or fragment".into());
    if raw.len() > 1_024 || raw.bytes().any(|byte| !byte.is_ascii_graphic()) {
        return Err(invalid());
    }
    let url = Url::parse(raw).map_err(|_| invalid())?;
    if url.as_str() != raw || url.host().is_none() || !url.username().is_empty() || url.password().is_some()
        || url.query().is_some() || url.fragment().is_some()
        || !(url.scheme() == "https" || url.scheme() == "http" && loopback(&url) && url.port().is_some())
    {
        return Err(invalid());
    }
    Ok(url)
}

pub(super) fn router(settings: Settings) -> Router<AppState> {
    Router::new()
        .route(consent::PATH, get(consent::show).post(consent::submit))
        .route("/v1/auth/inference/token", post(exchange))
        .route("/v1/projects/:project/inference-apps", get(list).post(register))
        .route("/v1/projects/:project/inference-apps/:client", delete(revoke))
        .layer(DefaultBodyLimit::max(MAX_BODY))
        .layer(Extension(Arc::new(settings)))
}

fn direct_session(auth: &AuthContext, headers: &HeaderMap) -> ApiResult<()> {
    if auth.is_impersonation() || headers.contains_key(header::AUTHORIZATION) {
        return Err(ApiError::Forbidden("a direct browser administrator session is required".into()));
    }
    Ok(())
}

#[derive(Serialize, ToSchema)]
pub(super) struct AppView {
    #[schema(value_type = String)]
    client_id: GatewayPrincipalId,
    name: String,
    redirect_uri: String,
    client_ref: Option<String>,
    #[schema(value_type = Vec<management_keys::DelegatedPermission>)]
    scopes: Vec<String>,
    key_ttl_hours: i16,
    created_at: DateTime<Utc>,
    revoked_at: Option<DateTime<Utc>>,
}

impl From<db::App> for AppView {
    fn from(app: db::App) -> Self {
        Self { client_id: app.principal_id, name: app.name, redirect_uri: app.redirect_uri, client_ref: app.client_ref,
            scopes: app.scopes, key_ttl_hours: app.key_ttl_hours, created_at: app.created_at, revoked_at: app.revoked_at }
    }
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct Registration {
    name: String,
    redirect_uri: String,
    client_ref: Option<String>,
    #[schema(max_items = 4, min_items = 1)]
    scopes: Vec<management_keys::DelegatedPermission>,
    #[schema(minimum = 1, maximum = 720)]
    key_ttl_hours: i16,
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct ListQuery {
    account_id: String,
    after: Option<String>,
}

#[derive(Serialize, ToSchema)]
pub(super) struct AppPage {
    apps: Vec<AppView>,
    #[schema(value_type = Option<String>)]
    next_after: Option<GatewayPrincipalId>,
}

#[utoipa::path(get, path = "/v1/projects/{project}/inference-apps", operation_id = "listInferenceApps", tag = "native",
    security(("session_cookie" = [])), params(("project" = String, Path), ListQuery),
    responses((status = 200, description = "Registered inference applications.", body = AppPage),
              (status = "default", response = super::RequestErrorResponse)))]
pub(super) async fn list(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap, Path(project): Path<String>, Query(query): Query<ListQuery>,
) -> ApiResult<Json<AppPage>> {
    direct_session(&auth, &headers)?;
    let (account, project) = managed_project(&state, &auth, &OrganizationQuery::new(query.account_id), &project).await?;
    let after = query.after.as_deref().map(|id| parse_id(id, "after")).transpose()?;
    let mut apps = super::scope_read(&state.pool, async |conn| {
        Ok(db::list(conn, &account, &project.id, after.as_ref(), (PAGE_SIZE + 1) as i64).await?)
    }).await?;
    recheck_browser_account_admin(&state.pool, &auth, &account).await?;
    let more = apps.len() > PAGE_SIZE;
    apps.truncate(PAGE_SIZE);
    Ok(Json(AppPage { next_after: apps.last().filter(|_| more).map(|app| app.principal_id.clone()),
        apps: apps.into_iter().map(Into::into).collect() }))
}

#[utoipa::path(post, path = "/v1/projects/{project}/inference-apps", operation_id = "registerInferenceApp", tag = "native",
    security(("session_cookie" = [])), params(("project" = String, Path), ("account_id" = String, Query)),
    request_body = Registration, responses((status = 201, description = "Application registered for later consent.", body = AppView),
                                          (status = "default", response = super::RequestErrorResponse)))]
pub(super) async fn register(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap, Path(project): Path<String>,
    Query(query): Query<OrganizationQuery>, Json(input): Json<Registration>,
) -> ApiResult<(StatusCode, Json<AppView>)> {
    direct_session(&auth, &headers)?;
    let (account, project) = managed_project(&state, &auth, &query, &project).await?;
    let name = validate_name(&input.name)?;
    callback(&input.redirect_uri)?;
    validate_client_ref(input.client_ref.as_deref())?;
    if input.scopes.len() > 4 || !(1..=720).contains(&input.key_ttl_hours) {
        return Err(ApiError::BadRequest("choose inference scopes and a key lifetime of 1 to 720 hours".into()));
    }
    let scopes = management_keys::scope_names(input.scopes);
    if !scopes.iter().any(|scope| scope == "requests:submit") {
        return Err(ApiError::BadRequest("inference apps require the requests:submit scope".into()));
    }
    let principal = GatewayPrincipalId::generate();
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    lock_browser_subject(&mut tx, &auth, &account).await?;
    gateway_projects::lock_project_key(&mut tx, &account, &project.id).await?;
    lock_browser_account_admin(&mut tx, &auth, &account).await?;
    if db::active_count(&mut *tx, &account, &project.id).await? >= 32 {
        return Err(ApiError::Conflict("the project already has 32 active inference apps".into()));
    }
    gateway_projects::create_principal(&mut *tx, gateway_projects::NewPrincipal {
        id: &principal, account: &account, project: &project.id, name, scopes: &scopes, client_ref: input.client_ref.as_deref(),
    }).await?;
    db::create(&mut *tx, &account, &project.id, &principal, &input.redirect_uri, input.key_ttl_hours).await?;
    let app = db::active_app(&mut *tx, &principal, &input.redirect_uri).await?.ok_or_else(unknown_app)?;
    audit(&mut tx, &account, &auth.user.id, AuditEvent::GatewayInferenceAppRegistered, "gateway_inference_app", principal.as_str()).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(app.into())))
}

#[utoipa::path(delete, path = "/v1/projects/{project}/inference-apps/{client_id}", operation_id = "revokeInferenceApp", tag = "native",
    security(("session_cookie" = [])), params(("project" = String, Path), ("client_id" = String, Path), ("account_id" = String, Query)),
    responses((status = 204, description = "The registration and its keys are revoked."),
        (status = "default", response = super::RequestErrorResponse)))]
pub(super) async fn revoke(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap, Path((project, client)): Path<(String, String)>,
    Query(query): Query<OrganizationQuery>,
) -> ApiResult<StatusCode> {
    direct_session(&auth, &headers)?;
    let (account, project) = managed_project(&state, &auth, &query, &project).await?;
    let principal = parse_id(&client, "client_id")?;
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    lock_browser_subject(&mut tx, &auth, &account).await?;
    gateway_projects::lock_project_key(&mut tx, &account, &project.id).await?;
    lock_browser_account_admin(&mut tx, &auth, &account).await?;
    if !db::registered(&mut *tx, &account, &project.id, &principal).await? { return Err(unknown_app()); }
    if gateway_projects::revoke_principal(&mut *tx, &account, &project.id, &principal).await? {
        gateway_projects::detach_principal(&mut tx, &account, &project.id, &principal).await?;
        audit(&mut tx, &account, &auth.user.id, AuditEvent::GatewayInferenceAppRevoked, "gateway_inference_app", principal.as_str()).await?;
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

fn unknown_app() -> ApiError {
    ApiError::NotFound("inference application not found".into())
}

fn invalid_grant() -> ApiError {
    ApiError::Unauthorized("invalid or unavailable inference authorization code".into())
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct Exchange {
    grant_type: String,
    client_id: String,
    redirect_uri: String,
    #[schema(format = Password)]
    code: String,
    #[schema(format = Password)]
    code_verifier: String,
}

#[derive(Serialize, ToSchema)]
pub(super) struct Token {
    #[schema(format = Password)]
    access_token: String,
    token_type: &'static str,
    expires_in: i64,
    expires_at: DateTime<Utc>,
    key_id: String,
    client_id: String,
}

#[utoipa::path(post, path = "/v1/auth/inference/token", operation_id = "exchangeInferenceAuthorizationCode", tag = "native",
    security(()), request_body = Exchange,
    responses((status = 200, description = "Project inference key returned once.", body = Token),
        (status = "default", response = super::RequestErrorResponse)))]
pub(super) async fn exchange(
    State(state): State<AppState>, Json(input): Json<Exchange>,
) -> ApiResult<([(header::HeaderName, &'static str); 2], Json<Token>)> {
    if input.grant_type != "authorization_code" || !consent::pkce_verifier(&input.code_verifier)
        || !consent::canonical_challenge(&input.code)
    {
        return Err(invalid_grant());
    }
    let principal = parse_id(&input.client_id, "client_id").map_err(|_| invalid_grant())?;
    callback(&input.redirect_uri).map_err(|_| invalid_grant())?;
    let hash = sha256_hex(&input.code);
    let challenge = consent::challenge(&input.code_verifier);
    let code = super::scope_read(&state.pool, async |conn| {
        Ok(db::active_code(conn, &principal, &hash, &challenge).await?)
    }).await?.ok_or_else(invalid_grant)?;
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    if users::lock_session_version(&mut tx, &code.user_id).await? != Some(code.session_version)
        || !gateway_routing_policies::lock_active_for_admission(&mut *tx, &code.account_id).await?
    {
        return Err(invalid_grant());
    }
    gateway_projects::lock_project_key(&mut tx, &code.account_id, &code.project_id).await?;
    lock_account_role(&mut tx, &code.user_id, &code.account_id, MemberRole::ADMINS).await.map_err(|error| {
        match error { ApiError::Unauthorized(_) | ApiError::NotFound(_) | ApiError::Forbidden(_) => invalid_grant(), _ => error }
    })?;
    if !sessions::lock_live_session(&mut tx, &code.user_id, &code.session_id).await? {
        return Err(invalid_grant());
    }
    let app = db::active_app(&mut *tx, &principal, &input.redirect_uri).await?
        .filter(|app| app.account_id == code.account_id && app.project_id == code.project_id).ok_or_else(invalid_grant)?;
    if !db::consume(&mut tx, &app, &hash, &challenge).await? { return Err(invalid_grant()); }
    let issued_from = Utc::now();
    let expires_at = issued_from + Duration::hours(i64::from(app.key_ttl_hours));
    let key = issue_until(&mut tx, &app.account_id, &app.project_id, principal, expires_at).await?;
    audit(&mut tx, &app.account_id, &code.user_id, AuditEvent::ApiKeyCreated, "gateway_project_key", key.id.as_str()).await?;
    tx.commit().await?;
    Ok(([(header::CACHE_CONTROL, "no-store"), (header::PRAGMA, "no-cache")], Json(Token {
        access_token: key.token, token_type: "Bearer",
        expires_in: ((key.expires_at - issued_from).num_milliseconds().max(0) + 999) / 1000,
        expires_at: key.expires_at, key_id: key.id.to_string(), client_id: input.client_id,
    })))
}
