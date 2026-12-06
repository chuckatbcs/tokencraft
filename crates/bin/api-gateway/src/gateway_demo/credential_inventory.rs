use axum::{
    extract::{Path, Query, State},
    http::{header::CACHE_CONTROL, HeaderMap},
    Json,
};
use chrono::{DateTime, NaiveDate, SecondsFormat, TimeDelta, Utc};
use db_queries::{
    gateway_credential_inventory::{self as db, CredentialKind, CredentialReview, CredentialStatus, InventoryFilter},
    gateway_projects::principal_budget::BudgetPeriod,
};
use enums::MemberRole;
use ids::{AccountId, ApiKeyId, GatewayManagementKeyId, GatewayProjectKeyId, GatewayProjectId};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use super::{
    access::{parse_id, recheck_browser_account_admin},
    credential_budgets::direct_session,
    principal_budgets::period_schema,
    read_capacity::scope_read,
    RequestErrorResponse,
};
use crate::{authz::require_account_role_on, error::{ApiError, ApiResult}, middleware::AuthContext, state::AppState};

const DEFAULT_LIMIT: u8 = 30;
const MAX_LIMIT: u8 = 50;

#[derive(ToSchema)]
#[serde(rename_all = "snake_case")]
#[allow(dead_code)]
enum InventoryKind {
    Account,
    Project,
    Management,
}

#[derive(ToSchema)]
#[serde(rename_all = "snake_case")]
#[allow(dead_code)]
enum InventoryStatus {
    Active,
    Revoked,
    Expired,
}

#[derive(ToSchema)]
#[serde(rename_all = "snake_case")]
#[allow(dead_code)]
pub(super) enum InventoryReview {
    OlderObservation,
    NoActivityEvidence,
    Expiring,
    NoExpiry,
    NoBudget,
    LifetimeBlocked,
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct CredentialInventoryQuery {
    project_id: Option<String>,
    #[param(value_type = InventoryKind)]
    kind: Option<CredentialKind>,
    #[param(value_type = InventoryStatus)]
    status: Option<CredentialStatus>,
    /// Expiry strictly before midnight UTC on this date.
    #[param(value_type = String, format = Date)]
    expires_before: Option<NaiveDate>,
    /// Match keys with or without an exact inference budget. Both values exclude management keys.
    has_budget: Option<bool>,
    /// Select an evidence category for active credentials.
    #[param(value_type = InventoryReview)]
    review: Option<CredentialReview>,
    /// Age of the observed activity cutoff, in days. Defaults to 90.
    #[param(minimum = 1, maximum = 365)]
    inactivity_days: Option<u16>,
    /// Days ahead for the upcoming expiry check. Defaults to 30.
    #[param(minimum = 1, maximum = 365)]
    expiry_days: Option<u16>,
    /// Continue this filter using the previous page's next_before.
    before: Option<String>,
    #[param(minimum = 1, maximum = 50)]
    limit: Option<u8>,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum ActivitySource {
    /// Best-effort observation for this exact account key.
    AccountKeyStamp,
    /// Most recent retained gateway admission for this exact project key.
    GatewayAdmission,
    /// Best-effort observation of a successful operation for this exact management key.
    ManagementOperationStamp,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum ActivityRecency {
    ObservedRecently,
    OlderObservation,
    NoEvidence,
}

#[derive(Serialize, ToSchema)]
struct ExactBudget {
    revision: i32,
    #[schema(schema_with = period_schema)]
    period: BudgetPeriod,
    /// Null when this exact key cap is unset. An explicit zero is a configured cap.
    #[schema(required = true)]
    limit_usd_nanos: Option<i64>,
}

#[derive(Serialize, ToSchema)]
struct InventoryCredential {
    id: String,
    #[schema(value_type = InventoryKind)]
    kind: CredentialKind,
    #[schema(value_type = InventoryStatus)]
    status: CredentialStatus,
    label: String,
    key_prefix: String,
    #[schema(value_type = Option<String>)]
    project_id: Option<GatewayProjectId>,
    project_name: Option<String>,
    principal_id: Option<String>,
    client_ref: Option<String>,
    management_purpose: Option<String>,
    management_access: Option<String>,
    created_at: DateTime<Utc>,
    expires_at: Option<DateTime<Utc>>,
    revoked_at: Option<DateTime<Utc>>,
    principal_revoked_at: Option<DateTime<Utc>>,
    activity_source: ActivitySource,
    activity_recency: ActivityRecency,
    /// Null when the indicated source has no observation.
    last_activity_at: Option<DateTime<Utc>>,
    /// The configured lifetime fails the current organization policy.
    lifetime_policy_blocked: bool,
    /// Null for management keys. Only the key's own inference cap is shown.
    budget: Option<ExactBudget>,
}

impl InventoryCredential {
    fn from_row(row: db::Credential, inactive_before: DateTime<Utc>) -> Self {
        let activity_source = match row.kind {
            CredentialKind::Account => ActivitySource::AccountKeyStamp,
            CredentialKind::Project => ActivitySource::GatewayAdmission,
            CredentialKind::Management => ActivitySource::ManagementOperationStamp,
        };
        let activity_recency = match row.last_activity_at {
            Some(at) if at < inactive_before => ActivityRecency::OlderObservation,
            Some(_) => ActivityRecency::ObservedRecently,
            None => ActivityRecency::NoEvidence,
        };
        let budget = row.budget_revision.zip(row.budget_period).map(|(revision, period)| ExactBudget {
            revision,
            period,
            limit_usd_nanos: row.budget_limit_usd_nanos,
        });
        Self {
            id: row.id,
            kind: row.kind,
            status: row.status,
            label: row.label,
            key_prefix: row.key_prefix,
            project_id: row.project_id,
            project_name: row.project_name,
            principal_id: row.principal_id,
            client_ref: row.client_ref,
            management_purpose: row.management_purpose,
            management_access: row.management_access,
            created_at: row.created_at,
            expires_at: row.expires_at,
            revoked_at: row.revoked_at,
            principal_revoked_at: row.principal_revoked_at,
            activity_source,
            activity_recency,
            last_activity_at: row.last_activity_at,
            lifetime_policy_blocked: row.lifetime_policy_blocked,
            budget,
        }
    }
}

#[derive(Serialize, ToSchema)]
pub(super) struct CredentialInventoryPage {
    credentials: Vec<InventoryCredential>,
    next_before: Option<String>,
    as_of: DateTime<Utc>,
    inactive_before: DateTime<Utc>,
    expiry_review_through: DateTime<Utc>,
}

#[utoipa::path(
    get, path = "/v1/organizations/{account}/credential-inventory", operation_id = "listOrganizationCredentialInventory",
    tag = "api-keys", summary = "Inspect masked credential evidence for one organization",
    security(("session_cookie" = [])), params(("account" = String, Path), CredentialInventoryQuery),
    responses((status = 200, description = "Credential inventory, newest first.",
        body = CredentialInventoryPage, headers(("Cache-Control" = String, description = "Private, no-store."))),
        (status = "default", response = RequestErrorResponse)),
)]
pub(super) async fn list(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap,
    Path(account): Path<String>, Query(query): Query<CredentialInventoryQuery>,
) -> ApiResult<([(axum::http::header::HeaderName, &'static str); 1], Json<CredentialInventoryPage>)> {
    direct_session(&auth, &headers)?;
    if headers.contains_key(super::CLIENT_REF) {
        return Err(ApiError::BadRequest("inventory scope comes from the organization in the route".into()));
    }
    let account: AccountId = parse_id(&account, "account")?;
    let project = query.project_id.as_deref().map(|id| parse_id(id, "project_id")).transpose()?;
    let before = query.before.as_deref().map(parse_cursor).transpose()?;
    let limit = query.limit.unwrap_or(DEFAULT_LIMIT);
    if !(1..=MAX_LIMIT).contains(&limit) {
        return Err(ApiError::BadRequest("limit must be between 1 and 50".into()));
    }
    let expires_before = query.expires_before.map(|day| day.and_hms_opt(0, 0, 0).unwrap().and_utc());
    let inactivity_days = review_days(query.inactivity_days.unwrap_or(90))?;
    let expiry_days = review_days(query.expiry_days.unwrap_or(30))?;
    let as_of = Utc::now();
    let inactive_before = as_of - inactivity_days;
    let expiry_review_through = as_of + expiry_days;
    let mut credentials = scope_read(&state.pool, async |conn| {
        require_account_role_on(&mut *conn, &auth.user.id, &account, MemberRole::ADMINS).await?;
        let policy = db_queries::gateway_key_lifetime::get(&mut *conn, &account).await?
            .ok_or_else(|| ApiError::NotFound("account not found".into()))?;
        Ok(db::list(conn, InventoryFilter {
            account: &account, project: project.as_ref(), kind: query.kind, status: query.status,
            expires_before, has_budget: query.has_budget, before, limit: i64::from(limit) + 1,
            as_of, review: query.review, inactive_before, expiry_review_through,
            maximum_lifetime_days: policy.maximum_days,
        }).await?)
    }).await?;
    recheck_browser_account_admin(&state.pool, &auth, &account).await?;
    let more = credentials.len() > usize::from(limit);
    credentials.truncate(usize::from(limit));
    let next_before = credentials.last().filter(|_| more).map(|row| {
        format!("{}~{}", row.created_at.to_rfc3339_opts(SecondsFormat::Micros, true), row.id)
    });
    Ok(([(CACHE_CONTROL, "private, no-store")], Json(CredentialInventoryPage {
        credentials: credentials.into_iter().map(|row| InventoryCredential::from_row(row, inactive_before)).collect(),
        next_before, as_of, inactive_before, expiry_review_through,
    })))
}

fn review_days(value: u16) -> ApiResult<TimeDelta> {
    if !(1..=365).contains(&value) {
        return Err(ApiError::BadRequest("credential review windows must be between 1 and 365 days".into()));
    }
    Ok(TimeDelta::days(i64::from(value)))
}

fn parse_cursor(cursor: &str) -> ApiResult<(DateTime<Utc>, &str)> {
    let invalid = || ApiError::BadRequest("invalid credential inventory cursor".into());
    let (time, id) = cursor.split_once('~').filter(|_| cursor.len() <= 96).ok_or_else(invalid)?;
    let time = time.parse::<DateTime<Utc>>().map_err(|_| invalid())?;
    if id.parse::<ApiKeyId>().is_err() && id.parse::<GatewayProjectKeyId>().is_err()
        && id.parse::<GatewayManagementKeyId>().is_err()
    {
        return Err(invalid());
    }
    Ok((time, id))
}
