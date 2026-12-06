pub(super) mod automation;

use axum::{extract::{Path, Query, State}, http::{HeaderMap, StatusCode, header::AUTHORIZATION}, Json};
use chrono::{DateTime, Utc};
use db_queries::{gateway_management_keys as db, gateway_projects};
use enums::AuditEvent;
use ids::GatewayManagementKeyId;
use rand::{RngCore, rngs::OsRng};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use crate::{auth::service::sha256_hex, error::{ApiError, ApiResult}, middleware::AuthContext, state::AppState};

use super::{
    access::{lock_browser_account_admin, lock_browser_subject, parse_id, recheck_browser_account_admin},
    handlers::idempotency_key,
    project_keys::key_lifetime_days,
    projects::{OrganizationQuery, audit, managed_project, validate_name},
    requests::{valid_idempotency_key, validate_client_ref},
};

pub(super) const TOKEN_PREFIX: &str = "tc_mgmt_";
pub(super) const MAX_BODY: usize = 4096;

#[derive(Clone, Copy, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum ManagementKeyAccess {
    ReadOnly,
    ReadWrite,
}

impl ManagementKeyAccess {
    fn as_str(self) -> &'static str {
        match self { Self::ReadOnly => "read_only", Self::ReadWrite => "read_write" }
    }
}

#[derive(Clone, Copy, Default, Deserialize, Eq, PartialEq, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum ManagementKeyPurpose {
    #[default]
    InferenceCredentials,
    ChatPresets,
}

impl ManagementKeyPurpose {
    fn as_str(self) -> &'static str {
        match self { Self::InferenceCredentials => "inference_credentials", Self::ChatPresets => "chat_presets" }
    }

    fn hash(self, token: &str) -> String {
        match self {
            Self::InferenceCredentials => sha256_hex(token),
            Self::ChatPresets => sha256_hex(&format!("tokencraft-management-chat-presets-v1\0{token}")),
        }
    }
}

#[derive(Clone, Copy, Deserialize, ToSchema)]
pub(super) enum DelegatedPermission {
    #[serde(rename = "requests:submit")]
    Submit,
    #[serde(rename = "requests:read")]
    Read,
    #[serde(rename = "requests:cancel")]
    Cancel,
    #[serde(rename = "usage:read")]
    Usage,
}

pub(super) fn scope_names(scopes: Vec<DelegatedPermission>) -> Vec<String> {
    let mut names: Vec<_> = scopes.into_iter().map(|permission| match permission {
        DelegatedPermission::Submit => "requests:submit",
        DelegatedPermission::Read => "requests:read",
        DelegatedPermission::Cancel => "requests:cancel",
        DelegatedPermission::Usage => "usage:read",
    }.to_owned()).collect();
    names.sort_unstable();
    names.dedup();
    names
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct ManagementKeyInput {
    name: String,
    access: ManagementKeyAccess,
    /// Defaults to inference credential management. Chat preset keys are project-wide.
    #[serde(default)]
    purpose: ManagementKeyPurpose,
    /// Exact client scope. Omit for unattributed credentials in the project.
    client_ref: Option<String>,
    /// Maximum inference credential privileges. Supply only for read/write keys.
    #[serde(default)]
    #[schema(max_items = 4)]
    allowed_scopes: Vec<DelegatedPermission>,
    #[schema(minimum = 1, maximum = 365)]
    expires_in_days: Option<u16>,
}

#[derive(Serialize, ToSchema)]
struct ManagementKeyView {
    #[schema(value_type = String)]
    id: GatewayManagementKeyId,
    name: String,
    #[schema(value_type = ManagementKeyAccess)]
    access: String,
    #[schema(value_type = ManagementKeyPurpose)]
    purpose: String,
    client_ref: Option<String>,
    #[schema(value_type = Vec<DelegatedPermission>)]
    allowed_scopes: Vec<String>,
    key_prefix: String,
    created_at: DateTime<Utc>,
    expires_at: DateTime<Utc>,
    revoked_at: Option<DateTime<Utc>>,
}

impl From<db::ManagementKey> for ManagementKeyView {
    fn from(row: db::ManagementKey) -> Self {
        Self { id: row.id, name: row.name, access: row.access, purpose: row.purpose, client_ref: row.client_ref,
            allowed_scopes: row.allowed_scopes, key_prefix: row.key_prefix, created_at: row.created_at,
            expires_at: row.expires_at, revoked_at: row.revoked_at }
    }
}

#[derive(Serialize, ToSchema)]
pub(super) struct ManagementKeyPage {
    keys: Vec<ManagementKeyView>,
    next_before: Option<String>,
}

#[derive(Serialize, ToSchema)]
pub(super) struct ManagementKeyReceipt {
    #[serde(flatten)]
    key: ManagementKeyView,
    /// Only returned on first creation.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(format = Password)]
    token: Option<String>,
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct BrowserQuery {
    account_id: String,
    before: Option<String>,
    /// Inspect one exact management credential in this project.
    credential_id: Option<String>,
    #[param(minimum = 1, maximum = 100)]
    limit: Option<u8>,
}

#[utoipa::path(
    get, path = "/v1/projects/{project}/management-keys", operation_id = "listProjectManagementKeys", tag = "native",
    security(("session_cookie" = [])), params(("project" = String, Path), BrowserQuery),
    responses((status = 200, description = "Masked management credential metadata.", body = ManagementKeyPage),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn list(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap, Path(project): Path<String>, Query(query): Query<BrowserQuery>,
) -> ApiResult<Json<ManagementKeyPage>> {
    require_admin_session(&auth, &headers)?;
    let (account, project) = managed_project(&state, &auth, &OrganizationQuery::new(query.account_id), &project).await?;
    let before = query.before.as_deref().map(|id| parse_id(id, "before")).transpose()?;
    let exact = query.credential_id.as_deref().map(|id| parse_id(id, "credential_id")).transpose()?;
    if exact.is_some() && before.is_some() {
        return Err(ApiError::BadRequest("omit before when reading an exact management credential".into()));
    }
    let limit = page_limit(query.limit)?;
    let mut keys = super::scope_read(&state.pool, async |connection| {
        Ok(db::list(connection, &account, &project.id, before.as_ref(), exact.as_ref(), i64::from(limit) + 1).await?)
    }).await?;
    recheck_browser_account_admin(&state.pool, &auth, &account).await?;
    let more = keys.len() > usize::from(limit);
    keys.truncate(usize::from(limit));
    let next_before = keys.last().filter(|_| more).map(|key| key.id.to_string());
    Ok(Json(ManagementKeyPage { keys: keys.into_iter().map(Into::into).collect(), next_before }))
}

#[utoipa::path(
    post, path = "/v1/projects/{project}/management-keys", operation_id = "createProjectManagementKey", tag = "native",
    security(("session_cookie" = [])), request_body = ManagementKeyInput,
    params(("project" = String, Path), ("account_id" = String, Query), ("Idempotency-Key" = String, Header)),
    responses((status = 201, description = "Issued management credential. Keep its bearer secret now.", body = ManagementKeyReceipt),
        (status = 200, description = "Original issuance metadata. The bearer secret is omitted.", body = ManagementKeyReceipt),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn create(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap,
    Path(project): Path<String>, Query(query): Query<OrganizationQuery>, Json(input): Json<ManagementKeyInput>,
) -> ApiResult<(StatusCode, Json<ManagementKeyReceipt>)> {
    require_admin_session(&auth, &headers)?;
    let (account, project) = managed_project(&state, &auth, &query, &project).await?;
    let name = validate_name(&input.name)?;
    validate_client_ref(input.client_ref.as_deref())?;
    let scopes = scope_names(input.allowed_scopes);
    match input.purpose {
        ManagementKeyPurpose::InferenceCredentials if matches!(input.access, ManagementKeyAccess::ReadOnly) != scopes.is_empty() =>
            return Err(ApiError::BadRequest("read-only keys omit delegated scopes and read/write keys require them".into())),
        ManagementKeyPurpose::ChatPresets if input.client_ref.is_some() || !scopes.is_empty() =>
            return Err(ApiError::BadRequest("chat preset keys require project scope without delegated inference permissions".into())),
        _ => {}
    }
    let days = key_lifetime_days(input.expires_in_days)?;
    let key_digest = receipt_digest(&headers)?;
    let namespace = match input.purpose {
        ManagementKeyPurpose::InferenceCredentials => "management_key_v1",
        ManagementKeyPurpose::ChatPresets => "management_key_chat_presets_v1",
    };
    let intent = fingerprint(&(namespace, name, input.access, &input.client_ref, &scopes, days))?;
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    lock_browser_subject(&mut tx, &auth, &account).await?;
    gateway_projects::lock_project_key(&mut *tx, &account, &project.id).await?;
    lock_browser_account_admin(&mut tx, &auth, &account).await?;
    if let Some(receipt) = db::browser_receipt(&mut *tx, &account, &project.id, &auth.user.id, &key_digest).await? {
        check_replay(&intent, &receipt.intent_digest)?;
        tx.commit().await?;
        return Ok((StatusCode::OK, Json(ManagementKeyReceipt { key: receipt.key.into(), token: None })));
    }
    let mut random = [0; 32];
    OsRng.fill_bytes(&mut random);
    let token = format!("{TOKEN_PREFIX}{}", hex::encode(random));
    let id = GatewayManagementKeyId::generate();
    let key = db::issue(&mut tx, db::NewManagementKey {
        id: &id, account: &account, project: &project.id, user: &auth.user.id, name,
        access: input.access.as_str(), purpose: input.purpose.as_str(), client_ref: input.client_ref.as_deref(), scopes: &scopes,
        prefix: &token[..TOKEN_PREFIX.len() + 8], hash: &input.purpose.hash(&token), maximum_days: i32::from(days),
        idempotency: &key_digest, intent: &intent,
    }).await?;
    audit(&mut tx, &account, &auth.user.id, AuditEvent::ApiKeyCreated, "gateway_management_key", id.as_str()).await?;
    tx.commit().await?;
    Ok((StatusCode::CREATED, Json(ManagementKeyReceipt { key: key.into(), token: Some(token) })))
}

#[utoipa::path(
    delete, path = "/v1/projects/{project}/management-keys/{id}", operation_id = "revokeProjectManagementKey", tag = "native",
    security(("session_cookie" = [])),
    params(("project" = String, Path), ("id" = String, Path), ("account_id" = String, Query)),
    responses((status = 204, description = "Management credential revoked."),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn revoke(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap,
    Path((project, id)): Path<(String, String)>, Query(query): Query<OrganizationQuery>,
) -> ApiResult<StatusCode> {
    require_admin_session(&auth, &headers)?;
    let (account, project) = managed_project(&state, &auth, &query, &project).await?;
    let id: GatewayManagementKeyId = parse_id(&id, "management_key_id")?;
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    lock_browser_subject(&mut tx, &auth, &account).await?;
    gateway_projects::lock_project_key(&mut *tx, &account, &project.id).await?;
    lock_browser_account_admin(&mut tx, &auth, &account).await?;
    let changed = db::revoke(&mut tx, &account, &project.id, &id).await?
        .ok_or_else(|| ApiError::NotFound("management credential not found".into()))?;
    if changed {
        audit(&mut tx, &account, &auth.user.id, AuditEvent::ApiKeyRevoked, "gateway_management_key", id.as_str()).await?;
    }
    tx.commit().await?;
    Ok(StatusCode::NO_CONTENT)
}

fn require_admin_session(auth: &AuthContext, headers: &HeaderMap) -> ApiResult<()> {
    if auth.is_impersonation() || headers.contains_key(AUTHORIZATION) || headers.contains_key("x-api-key") {
        return Err(ApiError::Forbidden("management key administration requires a direct administrator session".into()));
    }
    Ok(())
}

fn page_limit(limit: Option<u8>) -> ApiResult<u8> {
    let limit = limit.unwrap_or(50);
    if !(1..=100).contains(&limit) { return Err(ApiError::BadRequest("limit must be between 1 and 100".into())); }
    Ok(limit)
}

fn receipt_digest(headers: &HeaderMap) -> ApiResult<String> {
    let value = idempotency_key(headers)?;
    if !valid_idempotency_key(value) { return Err(ApiError::BadRequest("invalid Idempotency-Key".into())); }
    Ok(sha256_hex(value))
}

fn fingerprint(input: &impl Serialize) -> ApiResult<String> {
    let bytes = serde_json::to_vec(input).map_err(|_| ApiError::Internal("could not encode issuance intent".into()))?;
    Ok(super::catalog::digest(bytes))
}

fn check_replay(expected: &str, actual: &str) -> ApiResult<()> {
    if expected != actual { return Err(ApiError::Conflict("Idempotency-Key already belongs to a different issuance".into())); }
    Ok(())
}
