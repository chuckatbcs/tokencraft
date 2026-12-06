use axum::{extract::{Path, Query, State}, http::HeaderMap, Json};
use chrono::{DateTime, Utc};
use db_queries::{account_audit_logs::{self, NewAccountAuditLog}, gateway_key_lifetime as db};
use enums::MemberRole;
use ids::AccountId;
use serde::{Deserialize, Deserializer, Serialize};
use utoipa::{IntoParams, ToSchema};

use super::{
    access::{lock_browser_account_admin, lock_browser_account_write, parse_id, recheck_browser_account_admin},
    credential_budgets::direct_session,
    read_capacity::scope_read,
    write_capacity::WriteKind,
    RequestErrorResponse,
};
use crate::{
    authz::{require_account_role, require_account_role_on}, error::{ApiError, ApiResult},
    middleware::AuthContext, state::AppState,
};

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct LifetimeQuery {
    /// Estimate which otherwise-active credentials would fail this proposed maximum.
    #[param(minimum = 1, maximum = 365)]
    preview_days: Option<i32>,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = OrganizationKeyLifetimeUpdate)]
pub(super) struct Update {
    expected_revision: i32,
    /// The maximum configured lifetime in 24-hour days. Send null to clear it.
    #[serde(deserialize_with = "explicit_maximum")]
    #[schema(required = true)]
    maximum_days: Option<i32>,
}

fn explicit_maximum<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<i32>, D::Error> {
    Option::deserialize(deserializer)
}

#[derive(Serialize, ToSchema)]
#[schema(as = OrganizationKeyLifetimeImpact)]
struct Impact {
    maximum_days: i32,
    as_of: DateTime<Utc>,
    account_keys: i64,
    project_keys: i64,
    management_keys: i64,
}

#[derive(Serialize, ToSchema)]
#[schema(as = OrganizationKeyLifetimePolicy)]
pub(super) struct PolicyView {
    #[schema(value_type = String)]
    account_id: AccountId,
    revision: i32,
    /// Null when the organization uses each key's existing lifetime rules.
    #[schema(required = true)]
    maximum_days: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preview: Option<Impact>,
}

impl PolicyView {
    fn new(account_id: AccountId, policy: db::Policy, preview: Option<Impact>) -> Self {
        Self { account_id, revision: policy.revision, maximum_days: policy.maximum_days, preview }
    }
}

#[utoipa::path(
    get, path = "/v1/organizations/{account}/key-lifetime", operation_id = "getOrganizationKeyLifetime", tag = "api-keys",
    security(("session_cookie" = [])), params(("account" = String, Path), LifetimeQuery),
    responses((status = 200, description = "Current maximum credential lifetime and optional impact preview.", body = PolicyView),
        (status = "default", response = RequestErrorResponse)),
)]
pub(super) async fn get(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap,
    Path(account): Path<String>, Query(query): Query<LifetimeQuery>,
) -> ApiResult<Json<PolicyView>> {
    direct_session(&auth, &headers)?;
    let account = parse_id(&account, "account")?;
    validate_days(query.preview_days)?;
    let (policy, preview) = scope_read(&state.pool, async |conn| {
        require_account_role_on(&mut *conn, &auth.user.id, &account, MemberRole::ADMINS).await?;
        let policy = db::get(&mut *conn, &account).await?.ok_or_else(missing)?;
        let preview = if let Some(maximum_days) = query.preview_days {
            let as_of = Utc::now();
            let counts = db::impact(conn, &account, maximum_days, as_of).await?;
            Some(Impact { maximum_days, as_of, account_keys: counts.account_keys, project_keys: counts.project_keys,
                management_keys: counts.management_keys })
        } else {
            None
        };
        Ok((policy, preview))
    }).await?;
    recheck_browser_account_admin(&state.pool, &auth, &account).await?;
    Ok(Json(PolicyView::new(account, policy, preview)))
}

#[utoipa::path(
    put, path = "/v1/organizations/{account}/key-lifetime", operation_id = "updateOrganizationKeyLifetime", tag = "api-keys",
    security(("session_cookie" = [])), params(("account" = String, Path)), request_body = Update,
    responses((status = 200, description = "Saved lifetime policy revision.", body = PolicyView),
        (status = 409, description = "The lifetime policy revision changed."),
        (status = "default", response = RequestErrorResponse)),
)]
pub(super) async fn update(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap,
    Path(account): Path<String>, Json(input): Json<Update>,
) -> ApiResult<Json<PolicyView>> {
    direct_session(&auth, &headers)?;
    let account = parse_id(&account, "account")?;
    validate_days(input.maximum_days)?;
    if !(0..i32::MAX).contains(&input.expected_revision) {
        return Err(ApiError::BadRequest("invalid key lifetime revision".into()));
    }
    require_account_role(&state.pool, &auth.user.id, &account, MemberRole::ADMINS).await?;
    let kind = WriteKind::ContentMutation;
    let mut write = kind.begin(&state.pool, &account).await?;
    let tx = write.transaction();
    let saved = async {
        lock_browser_account_write(tx, &auth, &account).await?;
        lock_browser_account_admin(tx, &auth, &account).await?;
        let current = db::get(&mut **tx, &account).await?.ok_or_else(missing)?;
        if current.maximum_days == input.maximum_days {
            return Ok(current);
        }
        if current.revision != input.expected_revision {
            return Err(changed());
        }
        let saved = db::update(&mut **tx, &account, input.expected_revision, input.maximum_days).await?.ok_or_else(changed)?;
        account_audit_logs::create_account_audit_log(&mut **tx, NewAccountAuditLog {
            account_id: &account, event: enums::AuditEvent::GatewayKeyLifetimeChanged,
            actor_user_id: Some(&auth.user.id), user_id: None, target_type: Some("gateway_key_lifetime"),
            target_id: Some(account.as_str()), data: Some(serde_json::json!({
                "revision": saved.revision, "old_maximum_days": current.maximum_days, "maximum_days": saved.maximum_days,
            })), ip: None,
        }).await?;
        Ok(saved)
    }.await.map_err(|error| kind.backpressure(error))?;
    write.commit().await?;
    Ok(Json(PolicyView::new(account, saved, None)))
}

fn validate_days(days: Option<i32>) -> ApiResult<()> {
    if days.is_some_and(|value| !(1..=365).contains(&value)) {
        return Err(ApiError::BadRequest("maximum key lifetime must be 1 to 365 days".into()));
    }
    Ok(())
}

fn missing() -> ApiError {
    ApiError::NotFound("account not found".into())
}

fn changed() -> ApiError {
    ApiError::Conflict("the key lifetime revision changed; reload before saving".into())
}
