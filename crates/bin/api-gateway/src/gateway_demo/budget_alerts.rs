use axum::{extract::{Extension, Query, State}, http::HeaderMap, Json};
use chrono::{DateTime, Utc};
use db_queries::gateway_requests::budget_alerts;
use ids::{ApiKeyId, GatewayProjectKeyId};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use super::{access::{self, ScopeQuery}, credential_budgets::direct_session, read_capacity::ReadCapacity, routing_settings};
use crate::{error::{ApiError, ApiResult}, middleware::AuthContext, state::AppState};

const PAGE_SIZE: usize = 25;

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct AlertQuery {
    account_id: String,
    /// Include alerts for this project alongside organization alerts.
    project_id: Option<String>,
    /// Read only this exact credential's alerts. Project credentials require project_id and a direct administrator session.
    credential_id: Option<String>,
    /// Copy `next_before` from the previous page in the same scope.
    before: Option<String>,
}

#[derive(Serialize, ToSchema)]
pub(super) struct BudgetAlertPage {
    account_id: String,
    project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    credential_id: Option<String>,
    alerts: Vec<BudgetAlert>,
    next_before: Option<String>,
}

#[derive(Serialize, ToSchema)]
struct BudgetAlert {
    id: String,
    project_id: Option<String>,
    /// Organization, project, client, principal, or credential.
    scope: String,
    /// Client, principal, or exact credential reference for an attributed alert.
    subject_ref: Option<String>,
    /// Exact credential cap revision at admission. Absent for shared budgets.
    #[serde(skip_serializing_if = "Option::is_none")]
    budget_revision: Option<i32>,
    /// The exact credential's bound client at admission, if it had one.
    #[serde(skip_serializing_if = "Option::is_none")]
    credential_client_ref: Option<String>,
    /// Daily, weekly, monthly, or lifetime.
    period: String,
    /// UTC end of the reservation window. Lifetime limits have no reset.
    resets_at: Option<DateTime<Utc>>,
    threshold_percent: i16,
    limit_usd_nanos: i64,
    /// Decimal amount of estimated reservations when the threshold was first reached.
    reserved_usd_nanos: String,
    recorded_at: DateTime<Utc>,
}

impl From<budget_alerts::Alert> for BudgetAlert {
    fn from(row: budget_alerts::Alert) -> Self {
        Self {
            id: row.id, project_id: row.project_id, scope: row.scope, subject_ref: row.subject_ref,
            budget_revision: row.budget_revision, credential_client_ref: row.credential_client_ref,
            period: row.period, resets_at: row.resets_at, threshold_percent: row.threshold_percent,
            limit_usd_nanos: row.limit_usd_nanos, reserved_usd_nanos: row.reserved_usd_nanos,
            recorded_at: row.recorded_at,
        }
    }
}

#[utoipa::path(
    get, path = "/v1/usage/budget-alerts", operation_id = "listBudgetAlerts", tag = "native",
    summary = "Read recorded budget alerts",
    description = "Organization owners and administrators can read the 80% and 100% reservation thresholds reached in each budget window.",
    security(("session_cookie" = [])), params(AlertQuery),
    responses((status = 200, description = "Newest recorded alerts in the selected scope.", body = BudgetAlertPage),
              (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn list(
    State(state): State<AppState>,
    Extension(reads): Extension<ReadCapacity>,
    auth: AuthContext,
    headers: HeaderMap,
    Query(query): Query<AlertQuery>,
) -> ApiResult<Json<BudgetAlertPage>> {
    let direct = direct_session(&auth, &headers);
    let include_credentials = direct.is_ok();
    if let Some(raw) = query.credential_id.as_deref() {
        direct?;
        if raw.starts_with("key_") {
            access::parse_id::<ApiKeyId>(raw, "credential_id")?;
        } else {
            access::parse_id::<GatewayProjectKeyId>(raw, "credential_id")?;
            if query.project_id.is_none() {
                return Err(ApiError::BadRequest("project_id is required for project credential alerts".into()));
            }
        }
    }
    let (account, project) = routing_settings::managed_target(&state, &auth, ScopeQuery {
        account_id: Some(query.account_id), project_id: query.project_id,
    }).await?;
    let before = query.before.as_deref().map(cursor).transpose()?;
    let limit = (PAGE_SIZE + 1) as i64;
    let mut rows = reads.usage(&state.pool, async |conn| {
        if let Some(credential) = &query.credential_id {
            budget_alerts::list_credential(conn, &account, project.as_ref(), credential, before, limit).await
        } else {
            budget_alerts::list(conn, &account, project.as_ref(), include_credentials, before, limit).await
        }
    }).await?;
    access::recheck_browser_account_admin(&state.pool, &auth, &account).await?;
    let more = rows.len() > PAGE_SIZE;
    rows.truncate(PAGE_SIZE);
    let next_before = rows.last().filter(|_| more).map(|row| format!("{}~{}", row.recorded_at.to_rfc3339(), row.id));
    Ok(Json(BudgetAlertPage {
        account_id: account.as_str().into(), project_id: project.as_ref().map(|project| project.as_str().into()),
        credential_id: query.credential_id,
        alerts: rows.into_iter().map(BudgetAlert::from).collect(), next_before,
    }))
}

fn cursor(raw: &str) -> ApiResult<(DateTime<Utc>, &str)> {
    let invalid = || ApiError::BadRequest("invalid budget alert cursor".into());
    let (at, id) = raw.split_once('~').ok_or_else(invalid)?;
    let legacy = id.len() == 36 && id.bytes().all(|byte| byte == b'-' || byte.is_ascii_hexdigit());
    if at.len() > 48 || (!legacy && !id_core::is_crockford_id(id, "bal")) {
        return Err(invalid());
    }
    let at = DateTime::parse_from_rfc3339(at).map_err(|_| invalid())?;
    Ok((at.to_utc(), id))
}
