use std::{sync::Arc, time::Duration as StdDuration};

use axum::{
    extract::{FromRequestParts, Path, Query, State},
    http::{HeaderMap, StatusCode, header::AUTHORIZATION, request::Parts},
    Extension, Json,
};
use chrono::{DateTime, Duration, Utc};
use db_queries::{account_audit_logs::{self, NewAccountAuditLog}, gateway_management_keys as db, gateway_projects::{self, NewPrincipal}};
use enums::AuditEvent;
use db_queries::gateway_requests::RequestScope;
use ids::{GatewayManagementKeyId, GatewayPrincipalId, GatewayProjectKeyId};
use serde::{Deserialize, Serialize};
use tokio::sync::Semaphore;
use utoipa::{IntoParams, ToSchema};

use crate::{error::{ApiError, ApiResult}, middleware::{api_caller::ensure_single_key_header, key_network}, state::AppState};

use super::{DelegatedPermission, ManagementKeyPurpose, TOKEN_PREFIX, check_replay, fingerprint, page_limit, receipt_digest, scope_names};
use crate::gateway_demo::{
    CredentialRead, access::parse_id, credential_budgets::{self, InitialBudget}, credential_read,
    project_keys::{issue_until, key_lifetime_days},
    projects::validate_name, scope_read, workload_identity::Trust, write_capacity::WriteKind,
};

pub(in crate::gateway_demo) struct ManagementAccess {
    authority: db::Authority,
    hashes: [String; 2],
}

static ACTIVITY_WRITES: Semaphore = Semaphore::const_new(1);

#[axum::async_trait]
impl FromRequestParts<AppState> for ManagementAccess {
    type Rejection = ApiError;

    async fn from_request_parts(parts: &mut Parts, state: &AppState) -> ApiResult<Self> {
        ensure_single_key_header(&parts.headers)?;
        let header = parts.headers.get(AUTHORIZATION).and_then(|value| value.to_str().ok()).ok_or_else(unavailable)?;
        let (scheme, token) = header.trim().split_once(' ').ok_or_else(unavailable)?;
        let token = token.trim_start();
        if !scheme.eq_ignore_ascii_case("bearer") || !token.strip_prefix(TOKEN_PREFIX).is_some_and(|suffix| {
            suffix.len() == 64 && suffix.bytes().all(|value| matches!(value, b'0'..=b'9' | b'a'..=b'f'))
        }) {
            return Err(unavailable());
        }
        if parts.headers.contains_key(crate::gateway_demo::CLIENT_REF) {
            return Err(ApiError::BadRequest("management scope comes from the bearer credential".into()));
        }
        let hashes = [ManagementKeyPurpose::InferenceCredentials.hash(token), ManagementKeyPurpose::ChatPresets.hash(token)];
        let authority = authenticate(state, &hashes).await?;
        Ok(Self { authority, hashes })
    }
}

async fn authenticate(state: &AppState, hashes: &[String; 2]) -> ApiResult<db::Authority> {
    credential_read(&state.pool, CredentialRead::ManagementKey, async |connection| {
        let authority = db::authenticate(&mut *connection, &hashes[0], &hashes[1]).await?.ok_or_else(unavailable)?;
        key_network::require(connection, &authority.account_id).await?;
        Ok(authority)
    }).await
}

fn unavailable() -> ApiError {
    ApiError::Unauthorized("invalid or unavailable management credential".into())
}

fn missing_key() -> ApiError {
    ApiError::NotFound("inference credential unavailable in this management scope".into())
}

impl ManagementAccess {
    pub(in crate::gateway_demo) fn require_purpose(&self, purpose: ManagementKeyPurpose) -> ApiResult<()> {
        if self.authority.key.purpose != purpose.as_str() {
            return Err(ApiError::Forbidden("management credential is not authorized for this operation".into()));
        }
        Ok(())
    }

    pub(in crate::gateway_demo) fn scope(&self) -> RequestScope<'_> {
        RequestScope { account: &self.authority.account_id, project: &self.authority.project_id,
            client_ref: self.authority.key.client_ref.as_deref() }
    }

    pub(in crate::gateway_demo) fn id(&self) -> &GatewayManagementKeyId { &self.authority.key.id }

    pub(in crate::gateway_demo) async fn recheck(&self, state: &AppState) -> ApiResult<()> {
        authenticate(state, &self.hashes).await.map(|_| ())
    }

    /// Best-effort metadata after a successful authorized operation. The
    /// observation never participates in authentication or the write receipt.
    pub(in crate::gateway_demo) fn observe_success(&self, state: &AppState) {
        if self.authority.last_used_at.is_some_and(|at| Utc::now() - at < Duration::minutes(10)) {
            return;
        }
        let Ok(permit) = ACTIVITY_WRITES.try_acquire() else { return };
        let Some(mut connection) = state.pool.try_acquire() else { return };
        let account = self.authority.account_id.clone();
        let project = self.authority.project_id.clone();
        let id = self.authority.key.id.clone();
        tokio::spawn(async move {
            let _permit = permit;
            if let Ok(Err(error)) = tokio::time::timeout(StdDuration::from_millis(300),
                db::observe_use(&mut connection, &account, &project, &id)).await
            {
                tracing::debug!(sqlstate = ?error.as_database_error().and_then(|error| error.code()),
                    "could not record management credential activity");
            }
        });
    }

    pub(in crate::gateway_demo) fn require_write(&self) -> ApiResult<()> {
        if self.authority.key.access != "read_write" {
            return Err(ApiError::Forbidden("management credential is read-only".into()));
        }
        Ok(())
    }

    pub(in crate::gateway_demo) async fn lock(&self, tx: &mut sqlx::Transaction<'_, sqlx::Postgres>) -> ApiResult<()> {
        let db::Authority { account_id, project_id, .. } = &self.authority;
        // Match attachment and browser revocation lock order before locking the bearer.
        gateway_projects::lock_project_key(&mut **tx, account_id, project_id).await?;
        self.confirm(tx).await
    }

    pub(in crate::gateway_demo) async fn confirm(&self, tx: &mut sqlx::Transaction<'_, sqlx::Postgres>) -> ApiResult<()> {
        if !db::lock_authority(tx, &self.authority).await? { return Err(unavailable()); }
        key_network::require(&mut **tx, &self.authority.account_id).await
    }
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(in crate::gateway_demo) struct InventoryQuery {
    before: Option<String>,
    #[param(minimum = 1, maximum = 100)]
    limit: Option<u8>,
}

#[derive(Serialize, ToSchema)]
struct ManagedCredential {
    #[schema(value_type = String)]
    id: GatewayProjectKeyId,
    #[schema(value_type = String)]
    principal_id: GatewayPrincipalId,
    name: String,
    scopes: Vec<String>,
    client_ref: Option<String>,
    key_prefix: String,
    created_at: DateTime<Utc>,
    expires_at: DateTime<Utc>,
    revoked_at: Option<DateTime<Utc>>,
}

impl From<db::ManagedCredential> for ManagedCredential {
    fn from(row: db::ManagedCredential) -> Self {
        Self { id: row.id, principal_id: row.principal_id, name: row.name, scopes: row.scopes,
            client_ref: row.client_ref, key_prefix: row.key_prefix, created_at: row.created_at,
            expires_at: row.expires_at, revoked_at: row.revoked_at }
    }
}

#[derive(Serialize, ToSchema)]
pub(in crate::gateway_demo) struct ManagedCredentialsPage {
    keys: Vec<ManagedCredential>,
    next_before: Option<String>,
}

#[derive(Serialize, ToSchema)]
pub(in crate::gateway_demo) struct ManagedCredentialReceipt {
    #[serde(flatten)]
    key: ManagedCredential,
    /// Only returned with 201 on first issuance.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(format = Password)]
    token: Option<String>,
}

#[utoipa::path(
    get, path = "/v1/management/inference-keys", operation_id = "listManagedInferenceKeys", tag = "native",
    security(("management_api_key" = [])), params(InventoryQuery),
    responses((status = 200, description = "Scoped inference key metadata.", body = ManagedCredentialsPage),
        (status = "default", response = crate::gateway_demo::RequestErrorResponse)),
)]
pub(in crate::gateway_demo) async fn list(
    State(state): State<AppState>, access: ManagementAccess, Query(query): Query<InventoryQuery>,
) -> ApiResult<Json<ManagedCredentialsPage>> {
    access.require_purpose(ManagementKeyPurpose::InferenceCredentials)?;
    let before = query.before.as_deref().map(|id| parse_id(id, "before")).transpose()?;
    let limit = page_limit(query.limit)?;
    let mut keys = scope_read(&state.pool, async |connection| {
        Ok(db::inventory(connection, &access.authority, before.as_ref(), i64::from(limit) + 1).await?)
    }).await?;
    access.recheck(&state).await?;
    access.observe_success(&state);
    let more = keys.len() > usize::from(limit);
    keys.truncate(usize::from(limit));
    let next_before = keys.last().filter(|_| more).map(|key| key.id.to_string());
    Ok(Json(ManagedCredentialsPage { keys: keys.into_iter().map(Into::into).collect(), next_before }))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::gateway_demo) struct NoQuery {}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(in crate::gateway_demo) struct ManagedIssueInput {
    name: String,
    #[schema(min_items = 1, max_items = 4)]
    scopes: Vec<DelegatedPermission>,
    /// Defaults to 90 days and cannot exceed the management credential's expiry.
    #[schema(minimum = 1, maximum = 365)]
    expires_in_days: Option<u16>,
    /// Optional cap on the exact issued credential.
    budget: Option<InitialBudget>,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(in crate::gateway_demo) struct ManagedRotationInput {
    #[schema(minimum = 1, maximum = 365)]
    expires_in_days: Option<u16>,
}

#[utoipa::path(
    post, path = "/v1/management/inference-keys", operation_id = "createManagedInferenceKey", tag = "native",
    security(("management_api_key" = [])), request_body = ManagedIssueInput, params(("Idempotency-Key" = String, Header)),
    responses((status = 201, description = "Unattached inference credential and its one-time bearer secret.", body = ManagedCredentialReceipt),
        (status = 200, description = "Original issuance metadata.", body = ManagedCredentialReceipt),
        (status = "default", response = crate::gateway_demo::RequestErrorResponse)),
)]
pub(in crate::gateway_demo) async fn issue(
    State(state): State<AppState>, access: ManagementAccess, headers: HeaderMap,
    Query(_query): Query<NoQuery>, Json(input): Json<ManagedIssueInput>,
) -> ApiResult<(StatusCode, Json<ManagedCredentialReceipt>)> {
    access.require_purpose(ManagementKeyPurpose::InferenceCredentials)?;
    access.require_write()?;
    let name = validate_name(&input.name)?;
    let scopes = scope_names(input.scopes);
    if scopes.is_empty() || scopes.iter().any(|scope| !access.authority.key.allowed_scopes.contains(scope)) {
        return Err(ApiError::Forbidden("requested inference scopes exceed this management credential".into()));
    }
    let days = key_lifetime_days(input.expires_in_days)?;
    let key = receipt_digest(&headers)?;
    let intent = match &input.budget {
        Some(budget) => {
            budget.validate()?;
            fingerprint(&("management_issue_v2", name, &scopes, days, budget))?
        }
        None => fingerprint(&("management_issue_v1", name, &scopes, days))?,
    };
    let authority = &access.authority;
    let mut write = WriteKind::Admission.begin(&state.pool, &authority.account_id).await?;
    let tx = write.transaction();
    access.lock(tx).await?;
    if let Some(receipt) = replay(tx, authority, &key, &intent).await? {
        write.commit().await?;
        access.observe_success(&state);
        return Ok((StatusCode::OK, Json(receipt)));
    }
    let principal = GatewayPrincipalId::generate();
    gateway_projects::create_principal(&mut **tx, NewPrincipal {
        id: &principal, account: &authority.account_id, project: &authority.project_id, name,
        scopes: &scopes, client_ref: authority.key.client_ref.as_deref(),
    }).await?;
    let issued = issue_until(tx, &authority.account_id, &authority.project_id, principal, expiry(authority, days)?).await?;
    if let Some(budget) = input.budget {
        credential_budgets::configure_new(&mut **tx, &authority.account_id, &authority.project_id, &issued.id, budget).await?;
    }
    let row = db::save_credential_receipt(tx, authority, &key, &intent, &issued.id).await?;
    audit(tx, authority, AuditEvent::ApiKeyCreated, &issued.id, "issue", None).await?;
    access.confirm(tx).await?;
    write.commit().await?;
    access.observe_success(&state);
    Ok((StatusCode::CREATED, Json(ManagedCredentialReceipt { key: row.into(), token: Some(issued.token) })))
}

#[utoipa::path(
    post, path = "/v1/management/inference-keys/{key}/rotate", operation_id = "rotateManagedInferenceKey", tag = "native",
    security(("management_api_key" = [])), request_body = ManagedRotationInput,
    params(("key" = String, Path), ("Idempotency-Key" = String, Header)),
    responses((status = 201, description = "New credential for the same service principal.", body = ManagedCredentialReceipt),
        (status = 200, description = "Original rotation metadata.", body = ManagedCredentialReceipt),
        (status = "default", response = crate::gateway_demo::RequestErrorResponse)),
)]
pub(in crate::gateway_demo) async fn rotate(
    State(state): State<AppState>, Extension(trust): Extension<Option<Arc<Trust>>>, access: ManagementAccess,
    headers: HeaderMap, Path(target): Path<String>, Query(_query): Query<NoQuery>, Json(input): Json<ManagedRotationInput>,
) -> ApiResult<(StatusCode, Json<ManagedCredentialReceipt>)> {
    access.require_purpose(ManagementKeyPurpose::InferenceCredentials)?;
    access.require_write()?;
    let target: GatewayProjectKeyId = parse_id(&target, "key_id")?;
    let days = key_lifetime_days(input.expires_in_days)?;
    let key = receipt_digest(&headers)?;
    let intent = fingerprint(&("management_rotate_v1", &target, days))?;
    let authority = &access.authority;
    let mut write = WriteKind::Admission.begin(&state.pool, &authority.account_id).await?;
    let tx = write.transaction();
    access.lock(tx).await?;
    if let Some(receipt) = replay(tx, authority, &key, &intent).await? {
        write.commit().await?;
        access.observe_success(&state);
        return Ok((StatusCode::OK, Json(receipt)));
    }
    let prior = writable_target(tx, authority, &target, trust.as_deref()).await?;
    if prior.revoked_at.is_some() {
        return Err(missing_key());
    }
    let issued = issue_until(tx, &authority.account_id, &authority.project_id, prior.principal_id, expiry(authority, days)?).await?;
    if !gateway_projects::credential_budget::inherit_project(
        &mut **tx, &authority.account_id, &authority.project_id, &target, &issued.id,
    ).await? {
        return Err(missing_key());
    }
    let row = db::save_credential_receipt(tx, authority, &key, &intent, &issued.id).await?;
    audit(tx, authority, AuditEvent::ApiKeyCreated, &issued.id, "rotate", Some(&target)).await?;
    access.confirm(tx).await?;
    write.commit().await?;
    access.observe_success(&state);
    Ok((StatusCode::CREATED, Json(ManagedCredentialReceipt { key: row.into(), token: Some(issued.token) })))
}

#[utoipa::path(
    delete, path = "/v1/management/inference-keys/{key}", operation_id = "revokeManagedInferenceKey", tag = "native",
    security(("management_api_key" = [])), params(("key" = String, Path)),
    responses((status = 204, description = "Inference credential revoked."),
        (status = "default", response = crate::gateway_demo::RequestErrorResponse)),
)]
pub(in crate::gateway_demo) async fn revoke(
    State(state): State<AppState>, Extension(trust): Extension<Option<Arc<Trust>>>, access: ManagementAccess,
    Path(target): Path<String>, Query(_query): Query<NoQuery>,
) -> ApiResult<StatusCode> {
    access.require_purpose(ManagementKeyPurpose::InferenceCredentials)?;
    access.require_write()?;
    let target: GatewayProjectKeyId = parse_id(&target, "key_id")?;
    let authority = &access.authority;
    let mut write = WriteKind::Admission.begin(&state.pool, &authority.account_id).await?;
    let tx = write.transaction();
    access.lock(tx).await?;
    let prior = writable_target(tx, authority, &target, trust.as_deref()).await?;
    if prior.revoked_at.is_none() && gateway_projects::revoke_key(&mut **tx, &authority.account_id, &authority.project_id, &target).await? {
        audit(tx, authority, AuditEvent::ApiKeyRevoked, &target, "revoke", None).await?;
    }
    access.confirm(tx).await?;
    write.commit().await?;
    access.observe_success(&state);
    Ok(StatusCode::NO_CONTENT)
}

async fn writable_target(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, authority: &db::Authority,
    target: &GatewayProjectKeyId, trust: Option<&Trust>,
) -> ApiResult<db::ManagedCredential> {
    db::writable_target(tx, authority, target).await?.filter(|row| {
        !trust.is_some_and(|trust| trust.binds_principal(&authority.account_id, &authority.project_id, &row.principal_id))
    }).ok_or_else(missing_key)
}

fn expiry(authority: &db::Authority, days: u16) -> ApiResult<DateTime<Utc>> {
    let now = Utc::now();
    let expires = authority.key.expires_at.min(now + Duration::days(i64::from(days)));
    if expires <= now + Duration::seconds(1) { return Err(unavailable()); }
    Ok(expires)
}

async fn replay(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, authority: &db::Authority, key: &str, intent: &str,
) -> ApiResult<Option<ManagedCredentialReceipt>> {
    let Some(receipt) = db::credential_receipt(tx, authority, key).await? else { return Ok(None) };
    check_replay(intent, &receipt.intent_digest)?;
    Ok(Some(ManagedCredentialReceipt { key: receipt.key.into(), token: None }))
}

async fn audit(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, authority: &db::Authority, event: AuditEvent,
    id: &GatewayProjectKeyId, operation: &str, previous_key: Option<&GatewayProjectKeyId>,
) -> ApiResult<()> {
    account_audit_logs::create_account_audit_log(&mut **tx, NewAccountAuditLog {
        account_id: &authority.account_id, actor_user_id: None, user_id: None, event,
        target_type: Some("gateway_project_key"), target_id: Some(id.as_str()),
        data: Some(serde_json::json!({"source": "management_key", "management_key_id": authority.key.id,
            "project_id": authority.project_id, "action": operation, "previous_key_id": previous_key})),
        ip: None,
    }).await?;
    Ok(())
}
