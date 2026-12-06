use std::collections::BTreeSet;

use axum::{
    extract::{Query, State},
    http::HeaderMap,
    Json,
};
use chrono::{DateTime, TimeDelta, Utc};
use db_queries::{
    account_audit_logs::{self, NewAccountAuditLog},
    gateway_dispatch_controls,
};
use enums::{AuditEvent, MemberRole};
use ids::GatewayProjectId;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{access::{lock_browser_account_admin, lock_browser_subject, recheck_browser_account_admin},
    catalog::{valid_identifier, Provider}, credential_budgets::direct_session, projects::OrganizationQuery};
use crate::{
    authz::require_account_role,
    error::{ApiError, ApiResult},
    middleware::AuthContext,
    state::AppState,
};

#[derive(Serialize, ToSchema)]
pub(super) struct DispatchControl {
    revision: i32,
    pause_all: bool,
    paused_providers: Vec<Provider>,
}

impl TryFrom<gateway_dispatch_controls::DispatchControl> for DispatchControl {
    type Error = ApiError;

    fn try_from(row: gateway_dispatch_controls::DispatchControl) -> ApiResult<Self> {
        let paused_providers = row
            .paused_providers
            .iter()
            .map(|provider| {
                provider
                    .parse()
                    .map_err(|_| ApiError::Internal("invalid stored dispatch control".into()))
            })
            .collect::<ApiResult<_>>()?;
        Ok(Self {
            revision: row.revision,
            pause_all: row.pause_all,
            paused_providers,
        })
    }
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct UpdateDispatchControl {
    expected_revision: i32,
    pause_all: bool,
    paused_providers: Vec<Provider>,
}

#[utoipa::path(
    get, path = "/v1/operations/dispatch", tag = "meta", security(("session_cookie" = [])),
    params(("account_id" = String, Query, description = "Organization to inspect.")),
    responses((status = 200, description = "Current dispatch controls.", body = DispatchControl)),
)]
pub(super) async fn get(
    State(state): State<AppState>,
    auth: AuthContext,
    Query(query): Query<OrganizationQuery>,
) -> ApiResult<Json<DispatchControl>> {
    let account = query.account()?;
    require_account_role(&state.pool, &auth.user.id, &account, MemberRole::ADMINS).await?;
    Ok(Json(
        gateway_dispatch_controls::read(&state.pool, &account)
            .await?
            .try_into()?,
    ))
}

#[utoipa::path(
    put, path = "/v1/operations/dispatch", tag = "meta", security(("session_cookie" = [])),
    params(("account_id" = String, Query, description = "Organization to update.")),
    request_body = UpdateDispatchControl,
    responses(
        (status = 200, description = "Saved dispatch controls.", body = DispatchControl),
        (status = 409, description = "The dispatch control revision changed."),
    ),
)]
pub(super) async fn set(
    State(state): State<AppState>,
    auth: AuthContext,
    Query(query): Query<OrganizationQuery>,
    Json(mut input): Json<UpdateDispatchControl>,
) -> ApiResult<Json<DispatchControl>> {
    let account = query.account()?;
    require_account_role(&state.pool, &auth.user.id, &account, MemberRole::ADMINS).await?;
    if !(0..i32::MAX).contains(&input.expected_revision) {
        return Err(ApiError::BadRequest(
            "invalid dispatch control revision".into(),
        ));
    }
    if input.paused_providers.len() > 64 {
        return Err(ApiError::BadRequest(
            "select each provider at most once".into(),
        ));
    }
    input.paused_providers.sort_unstable();
    if input
        .paused_providers
        .windows(2)
        .any(|pair| pair[0] == pair[1])
    {
        return Err(ApiError::BadRequest(
            "select each provider at most once".into(),
        ));
    }
    let providers: Vec<_> = input
        .paused_providers
        .iter()
        .map(|provider| provider.as_str().to_owned())
        .collect();
    let mut tx = state
        .pool
        .begin_with("BEGIN ISOLATION LEVEL READ COMMITTED")
        .await?;
    let control: DispatchControl = gateway_dispatch_controls::save(
        &mut tx,
        &account,
        input.expected_revision,
        input.pause_all,
        &providers,
    )
    .await?
    .ok_or_else(|| ApiError::Conflict("dispatch controls changed; reload and try again".into()))?
    .try_into()?;
    account_audit_logs::create_account_audit_log(
        &mut *tx,
        NewAccountAuditLog {
            account_id: &account,
            actor_user_id: Some(&auth.user.id),
            user_id: None,
            event: AuditEvent::GatewayDispatchControlChanged,
            target_type: Some("gateway_dispatch_control"),
            target_id: Some(account.as_str()),
            data: Some(serde_json::json!(&control)),
            ip: None,
        },
    )
    .await?;
    tx.commit().await?;
    Ok(Json(control))
}

const MAX_HOLDS: usize = 64;
const MAX_HOLD_AGE: TimeDelta = TimeDelta::days(7);

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct OfferHold {
    /// Omit to hold this offer throughout the organization.
    #[schema(value_type = Option<String>)]
    #[serde(skip_serializing_if = "Option::is_none")]
    project_id: Option<GatewayProjectId>,
    offer_id: String,
    /// First instant at which the hold stops blocking new work.
    resume_at: DateTime<Utc>,
}

#[derive(Serialize, ToSchema)]
pub(super) struct OfferHolds {
    revision: i32,
    holds: Vec<OfferHold>,
}

impl From<gateway_dispatch_controls::OfferHoldSnapshot> for OfferHolds {
    fn from(snapshot: gateway_dispatch_controls::OfferHoldSnapshot) -> Self {
        Self { revision: snapshot.revision, holds: snapshot.holds.into_iter().map(|hold| OfferHold {
            project_id: hold.project_id, offer_id: hold.offer_id, resume_at: hold.resume_at,
        }).collect() }
    }
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct UpdateOfferHolds {
    expected_revision: i32,
    #[schema(max_items = 64)]
    holds: Vec<OfferHold>,
}

#[utoipa::path(
    get, path = "/v1/operations/offer-holds", operation_id = "listDispatchOfferHolds", tag = "meta",
    security(("session_cookie" = [])),
    params(("account_id" = String, Query, description = "Organization to inspect.")),
    responses((status = 200, description = "Active holds and the current dispatch control revision.", body = OfferHolds),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn list_holds(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap, Query(query): Query<OrganizationQuery>,
) -> ApiResult<Json<OfferHolds>> {
    direct_session(&auth, &headers)?;
    let account = query.account()?;
    require_account_role(&state.pool, &auth.user.id, &account, MemberRole::ADMINS).await?;
    let snapshot = super::scope_read(&state.pool, async |conn| {
        Ok(gateway_dispatch_controls::offer_hold_snapshot(conn, &account).await?)
    }).await?;
    recheck_browser_account_admin(&state.pool, &auth, &account).await?;
    Ok(Json(snapshot.into()))
}

#[utoipa::path(
    put, path = "/v1/operations/offer-holds", operation_id = "setDispatchOfferHolds", tag = "meta",
    security(("session_cookie" = [])), request_body = UpdateOfferHolds,
    params(("account_id" = String, Query, description = "Organization to update.")),
    responses((status = 200, description = "Saved holds and the new dispatch control revision.", body = OfferHolds),
        (status = 409, description = "The dispatch control revision changed."),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn set_holds(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap, Query(query): Query<OrganizationQuery>,
    Json(input): Json<UpdateOfferHolds>,
) -> ApiResult<Json<OfferHolds>> {
    direct_session(&auth, &headers)?;
    let account = query.account()?;
    require_account_role(&state.pool, &auth.user.id, &account, MemberRole::ADMINS).await?;
    let now = Utc::now();
    let mut seen = BTreeSet::new();
    if !(0..i32::MAX).contains(&input.expected_revision) || input.holds.len() > MAX_HOLDS
        || input.holds.iter().any(|hold| !valid_identifier(&hold.offer_id)
            || hold.resume_at <= now || hold.resume_at > now + MAX_HOLD_AGE
            || !seen.insert((hold.project_id.as_ref(), hold.offer_id.as_str())))
    {
        return Err(ApiError::BadRequest("supply distinct offer and project pairs with resume times within the next seven days".into()));
    }
    let projects: Vec<_> = input.holds.iter().filter_map(|hold| hold.project_id.as_ref().map(ToString::to_string))
        .collect::<BTreeSet<_>>().into_iter().collect();
    let holds: Vec<_> = input.holds.into_iter().map(|hold| gateway_dispatch_controls::OfferHold {
        project_id: hold.project_id, offer_id: hold.offer_id, resume_at: hold.resume_at,
    }).collect();
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    // Provider sends take the dispatch boundary before taking the routing/account lock.
    gateway_dispatch_controls::lock_boundary(&mut tx, &account, false).await?;
    lock_browser_subject(&mut tx, &auth, &account).await?;
    if !projects.is_empty() && !gateway_dispatch_controls::owns_hold_projects(&mut tx, &account, &projects).await? {
        return Err(ApiError::NotFound("offer hold project not found".into()));
    }
    let snapshot: OfferHolds = gateway_dispatch_controls::save_offer_holds(&mut tx, &account, input.expected_revision, &holds)
        .await?.ok_or_else(|| ApiError::Conflict("dispatch controls changed; reload and try again".into()))?.into();
    lock_browser_account_admin(&mut tx, &auth, &account).await?;
    account_audit_logs::create_account_audit_log(&mut *tx, NewAccountAuditLog {
        account_id: &account, actor_user_id: Some(&auth.user.id), user_id: None,
        event: AuditEvent::GatewayDispatchControlChanged, target_type: Some("gateway_dispatch_offer_holds"),
        target_id: Some(account.as_str()), data: Some(serde_json::json!(&snapshot)), ip: None,
    }).await?;
    tx.commit().await?;
    Ok(Json(snapshot))
}
