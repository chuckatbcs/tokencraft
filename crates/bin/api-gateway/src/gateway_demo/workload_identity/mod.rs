use std::sync::Arc;

use axum::{extract::{Extension, State}, Json};
use chrono::{DateTime, Utc};
use db_queries::{
    account_audit_logs::{self, NewAccountAuditLog},
    gateway_projects::{NewProjectKey, workload_key::{self, Exchange}},
};
use enums::AuditEvent;
use ids::{AccountId, GatewayPrincipalId, GatewayProjectId, GatewayProjectKeyId};
use serde::{Deserialize, Serialize};
use tokio::sync::Semaphore;
use utoipa::ToSchema;

use super::write_capacity::WriteKind;
use crate::{auth::service::sha256_hex, error::{ApiError, ApiResult}, middleware::api_caller::PROJECT_KEY_PREFIX, state::AppState};

mod trust;
pub(super) use trust::Trust;

pub(super) const MAX_BODY_BYTES: usize = 17 * 1024;
static EXCHANGES: Semaphore = Semaphore::const_new(8);

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct WorkloadExchangeInput {
    /// Operator-configured workload binding ID.
    #[schema(min_length = 1, max_length = 64)]
    binding: String,
    /// Signed OIDC assertion for the binding's dedicated audience.
    #[schema(format = Password, min_length = 1, max_length = 16384)]
    subject_token: String,
}

#[derive(Serialize, ToSchema)]
pub(super) struct WorkloadExchangeToken {
    #[schema(format = Password)]
    access_token: String,
    token_type: &'static str,
    expires_in: i64,
    expires_at: DateTime<Utc>,
    #[schema(value_type = String)]
    account_id: AccountId,
    #[schema(value_type = String)]
    project_id: GatewayProjectId,
    #[schema(value_type = String)]
    principal_id: GatewayPrincipalId,
    #[schema(value_type = String)]
    credential_id: GatewayProjectKeyId,
}

#[utoipa::path(
    post, path = "/v1/auth/workload-exchange", operation_id = "exchangeWorkloadIdentity", tag = "native",
    security(()), request_body = WorkloadExchangeInput,
    summary = "Exchange a signed workload assertion for a scoped project bearer",
    responses(
        (status = 200, body = WorkloadExchangeToken, description = "Short-lived project bearer; an identical assertion recovers the same active credential."),
        (status = 401, body = crate::error::GatewayError, description = "The assertion or its bound service principal is unavailable."),
        (status = 404, body = crate::error::GatewayError, description = "Workload identity exchange is disabled."),
        (status = 429, body = crate::error::GatewayError, description = "The exchange or principal is at capacity.",
         headers(("Retry-After" = i64, description = "Suggested delay in seconds."))),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn exchange(
    State(state): State<AppState>,
    Extension(trust): Extension<Option<Arc<Trust>>>,
    Json(input): Json<WorkloadExchangeInput>,
) -> ApiResult<Json<WorkloadExchangeToken>> {
    let trust = trust.ok_or_else(|| ApiError::NotFound("workload identity exchange is disabled".into()))?;
    let _permit = EXCHANGES.try_acquire().map_err(|_| capacity(1))?;
    let identity = trust.verify(&input.binding, &input.subject_token, Utc::now()).ok_or_else(unavailable)?;
    let kind = WriteKind::Admission;
    let mut write = kind.begin(&state.pool, identity.account).await?;
    let tx = write.transaction();
    if !db_queries::gateway_routing_policies::lock_active_for_admission(&mut **tx, identity.account).await? {
        return Err(unavailable());
    }
    let proposed = GatewayProjectKeyId::generate();
    let outcome = workload_key::exchange(tx, NewProjectKey {
        id: &proposed,
        account: identity.account,
        project: identity.project,
        principal: identity.principal,
        prefix: &identity.token[..PROJECT_KEY_PREFIX.len() + 8],
        hash: &sha256_hex(&identity.token),
        expires_at: identity.expires_at,
    }, &input.binding).await.map_err(|error| kind.backpressure(error.into()))?;
    let credential = match outcome {
        Exchange::Granted(credential) => credential,
        Exchange::Unavailable => return Err(unavailable()),
        Exchange::AtCapacity => return Err(capacity(30)),
    };
    if credential.key_id == proposed {
        account_audit_logs::create_account_audit_log(&mut **tx, NewAccountAuditLog {
            account_id: identity.account,
            actor_user_id: None,
            user_id: None,
            event: AuditEvent::ApiKeyCreated,
            target_type: Some("gateway_project_key"),
            target_id: Some(proposed.as_str()),
            data: Some(serde_json::json!({
                "source": "workload_identity",
                "binding": input.binding,
                "project_id": identity.project,
                "principal_id": identity.principal,
                "expires_at": credential.expires_at,
            })),
            ip: None,
        }).await?;
    }
    write.commit().await?;
    let expires_in = (credential.expires_at - Utc::now()).num_seconds();
    if expires_in <= 0 { return Err(unavailable()) }
    Ok(Json(WorkloadExchangeToken {
        access_token: identity.token,
        token_type: "Bearer",
        expires_in,
        expires_at: credential.expires_at,
        account_id: credential.account_id,
        project_id: credential.project_id,
        principal_id: credential.principal_id,
        credential_id: credential.key_id,
    }))
}

fn unavailable() -> ApiError {
    ApiError::Unauthorized("invalid or unavailable workload identity".into())
}

fn capacity(retry_after_seconds: i64) -> ApiError {
    ApiError::TooManyRequests {
        code: "workload_exchange_capacity",
        message: "workload token exchange is at capacity".into(),
        retry_after_seconds,
    }
}
