use axum::{
    extract::{Query, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderName},
    Json,
};
use chrono::{DateTime, SecondsFormat, TimeDelta, Utc};
use db_queries::gateway_provider_dispatch_evidence::{self as database, Dispatch, Filter};
use enums::MemberRole;
use ids::{AccountId, GatewayProjectId, GatewayRequestId};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use super::{
    access::{parse_id, recheck_browser_account_admin},
    catalog::{valid_identifier, Provider},
    credential_budgets::direct_session,
    read_capacity::scope_read,
    requests::validate_client_ref,
    RequestErrorResponse,
};
use crate::{
    authz::require_account_role_on,
    error::{ApiError, ApiResult},
    middleware::AuthContext,
    state::AppState,
};

const MAX_PAGE_SIZE: u8 = 50;

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct ProviderImpactQuery {
    account_id: String,
    project_id: Option<String>,
    client_ref: Option<String>,
    /// Exact gateway provider ID, including an inactive provider.
    provider: Provider,
    /// Exact offer authorized at the time of send.
    offer_id: Option<String>,
    /// Exact concrete model ID at the time of send.
    model: Option<String>,
    /// Inclusive RFC 3339 authorization time.
    from: DateTime<Utc>,
    /// Exclusive RFC 3339 authorization time, at most 31 days after from.
    to: DateTime<Utc>,
    /// Use next_before from the previous page with the same filters.
    before: Option<String>,
    /// Rows per page. Defaults to 50.
    #[param(minimum = 1, maximum = 50)]
    limit: Option<u8>,
}

#[derive(Serialize, ToSchema)]
pub(super) struct ProviderImpactPage {
    /// Time the dispatch evidence schema was installed.
    coverage_started_at: DateTime<Utc>,
    authorizations: Vec<ProviderAuthorization>,
    next_before: Option<String>,
}

#[derive(Serialize, ToSchema)]
struct ProviderAuthorization {
    id: String,
    #[schema(value_type = String)]
    request_id: GatewayRequestId,
    #[schema(value_type = String)]
    project_id: GatewayProjectId,
    client_ref: Option<String>,
    provider: String,
    offer_id: String,
    model: String,
    /// Gateway authorization time. Supplier acceptance is recorded separately on the receipt.
    authorized_at: DateTime<Utc>,
}

impl From<Dispatch> for ProviderAuthorization {
    fn from(row: Dispatch) -> Self {
        Self {
            id: row.id, request_id: row.request_id, project_id: row.project_id,
            client_ref: row.client_ref, provider: row.provider, offer_id: row.offer_id,
            model: row.model, authorized_at: row.authorized_at,
        }
    }
}

#[utoipa::path(
    get, path = "/v1/operations/provider-impact", operation_id = "listProviderDispatchEvidence", tag = "meta",
    summary = "Investigate provider dispatch authorizations in a UTC window",
    description = "Returns the provider, model and offer authorized for each recorded attempt, including retries. Requires an organization owner or administrator session.",
    security(("session_cookie" = [])),
    params(ProviderImpactQuery),
    responses((status = 200, body = ProviderImpactPage, headers(("Cache-Control" = String, description = "Private, no-store."))),
        (status = "default", response = RequestErrorResponse)),
)]
pub(super) async fn list(
    State(state): State<AppState>,
    auth: AuthContext,
    headers: HeaderMap,
    Query(query): Query<ProviderImpactQuery>,
) -> ApiResult<([(HeaderName, &'static str); 1], Json<ProviderImpactPage>)> {
    direct_session(&auth, &headers)?;
    if headers.contains_key(super::CLIENT_REF) {
        return Err(ApiError::BadRequest("specify client_ref in the provider impact query".into()));
    }
    let account: AccountId = parse_id(&query.account_id, "account_id")?;
    let project: Option<GatewayProjectId> = query.project_id.as_deref().map(|id| parse_id(id, "project_id")).transpose()?;
    validate_client_ref(query.client_ref.as_deref())?;
    if query.model.as_deref().is_some_and(|model| !valid_identifier(model))
        || query.offer_id.as_deref().is_some_and(|offer| !valid_identifier(offer))
    {
        return Err(ApiError::BadRequest("invalid provider impact offer or model".into()));
    }
    if query.from >= query.to || query.to.signed_duration_since(query.from) > TimeDelta::days(31) {
        return Err(ApiError::BadRequest("provider impact requires a positive time window up to 31 days".into()));
    }
    let limit = query.limit.unwrap_or(MAX_PAGE_SIZE);
    if !(1..=MAX_PAGE_SIZE).contains(&limit) {
        return Err(ApiError::BadRequest("provider impact limit must be between 1 and 50".into()));
    }
    let before = query.before.as_deref().map(parse_cursor).transpose()?;
    let (coverage_started_at, mut rows) = scope_read(&state.pool, async |connection| {
        require_account_role_on(&mut *connection, &auth.user.id, &account, MemberRole::ADMINS).await?;
        let coverage = database::coverage_started_at(connection).await?;
        let rows = database::list(connection, Filter {
            account: &account, project: project.as_ref(), client_ref: query.client_ref.as_deref(),
            provider: query.provider.as_str(), offer_id: query.offer_id.as_deref(), model: query.model.as_deref(),
            from: query.from, to: query.to, before, limit: i64::from(limit) + 1,
        }).await?;
        Ok((coverage, rows))
    }).await?;
    recheck_browser_account_admin(&state.pool, &auth, &account).await?;
    let more = rows.len() > usize::from(limit);
    rows.truncate(usize::from(limit));
    let next_before = rows.last().filter(|_| more).map(|row| {
        format!("{}~{}", row.authorized_at.to_rfc3339_opts(SecondsFormat::Micros, true), row.id)
    });
    Ok(([(CACHE_CONTROL, "private, no-store")], Json(ProviderImpactPage {
        coverage_started_at, authorizations: rows.into_iter().map(Into::into).collect(), next_before,
    })))
}

fn parse_cursor(cursor: &str) -> ApiResult<(DateTime<Utc>, &str)> {
    let invalid = || ApiError::BadRequest("invalid provider impact cursor".into());
    let (timestamp, id) = cursor.split_once('~').filter(|_| cursor.len() <= 80).ok_or_else(invalid)?;
    let legacy = id.len() == 32
        && id.bytes().all(|byte| byte.is_ascii_hexdigit() && !byte.is_ascii_uppercase());
    if !legacy && !id_core::is_crockford_id(id, "dsp") {
        return Err(invalid());
    }
    Ok((timestamp.parse().map_err(|_| invalid())?, id))
}
