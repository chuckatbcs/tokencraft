use axum::{extract::{Query, State}, http::HeaderMap, Extension, Json};
use chrono::{DateTime, NaiveDate, Utc};
use db_queries::gateway_response_cache_activity::{self as storage, Filter};
use ids::GatewayProjectId;
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use super::{access, valid_identifier, alternate_model_id, Access, GatewayCaller, Permission, Provider, ReadCapacity, ReportWindow, ScopeQuery, validate_app_ref};
use crate::{error::{ApiError, ApiResult, GatewayError}, state::AppState};

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(in crate::gateway_demo) struct ResponseCacheActivityQuery {
    account_id: Option<String>,
    project_id: Option<String>,
    /// Inclusive UTC date of successful response reuse.
    from: Option<NaiveDate>,
    /// Exclusive UTC date of successful response reuse.
    to: Option<NaiveDate>,
    client_ref: Option<String>,
    app_ref: Option<String>,
    /// Stable service principal or account API key ID.
    api_key_ref: Option<String>,
    /// Exact credential ID. Bearer credentials can query only their own evidence.
    credential_id: Option<String>,
    provider: Option<Provider>,
    model: Option<String>,
}

#[derive(Serialize, ToSchema)]
struct ResponseCacheReuse {
    /// Successful gateway replies served from an already available exact response.
    hits: i64,
    /// Successful gateway replies sharing an existing identical admission.
    coalesced: i64,
}

#[derive(Serialize, ToSchema)]
struct ResponseCacheCoverage {
    from: DateTime<Utc>,
    to: DateTime<Utc>,
}

#[derive(Serialize, ToSchema)]
pub(in crate::gateway_demo) struct ResponseCacheActivity {
    #[schema(value_type = String)]
    project_id: GatewayProjectId,
    window: ReportWindow,
    as_of: DateTime<Utc>,
    /// The portion of the requested window for which this instrumentation can provide evidence.
    #[schema(required = true)]
    coverage: Option<ResponseCacheCoverage>,
    /// Recorded successful gateway replies. Null when the requested window has no coverage.
    #[schema(required = true)]
    totals: Option<ResponseCacheReuse>,
}

#[utoipa::path(
    get, path = "/v1/usage/response-cache", operation_id = "getResponseCacheActivity", tag = "native",
    summary = "Report measured exact-response reuse",
    description = "Returns recorded HIT and COALESCED replies at the time of reuse. Counters may omit replies if recording could not complete. A project key requires usage:read and sees only activity attributed to that exact key. No token or billable savings estimates are produced.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])), params(ResponseCacheActivityQuery),
    responses(
        (status = 200, description = "Project-scoped observed response cache activity and time coverage.", body = ResponseCacheActivity),
        (status = 503, description = "Usage report capacity is busy or reached its deadline.", body = GatewayError),
        (status = "default", response = super::super::RequestErrorResponse),
    ),
)]
pub(in crate::gateway_demo) async fn report(
    State(state): State<AppState>,
    Extension(capacity): Extension<ReadCapacity>,
    caller: GatewayCaller,
    Query(query): Query<ResponseCacheActivityQuery>,
    headers: HeaderMap,
) -> ApiResult<Json<ResponseCacheActivity>> {
    let permission = Permission::ReadUsage;
    let requested = ScopeQuery { account_id: query.account_id, project_id: query.project_id };
    let access = access::resolve(&state, caller, requested, permission).await?;
    let scope = access.for_client(query.client_ref.as_deref())?;
    validate_app_ref(query.app_ref.as_deref())?;
    access::validate_key_filters(query.api_key_ref.as_deref(), query.credential_id.as_deref())?;
    let model = query.model.as_deref();
    if model.is_some_and(|model| !valid_identifier(model)) {
        return Err(ApiError::BadRequest("invalid model filter".into()));
    }
    let window = ReportWindow::resolve(query.from, query.to)?;
    let (actor_id, credential_id) = credential_filters(&access, query.api_key_ref.as_deref(), query.credential_id.as_deref())?;
    let filter = Filter {
        from: window.from, to: window.to, app_ref: query.app_ref.as_deref(), actor_id, credential_id,
        model, alternate_model: model.and_then(alternate_model_id), provider: query.provider.as_ref().map(Provider::as_str),
    };
    let totals = capacity.usage(&state.pool, async |conn| storage::totals(conn, scope, filter).await).await?;
    let current = access::ReadRecheck { state: &state, headers }.authorize(scope, permission).await?;
    current.confirm_read_scope(scope)?;
    if current.admitting_key_id != access.admitting_key_id || current.actor_id != access.actor_id {
        return Err(ApiError::NotFound("response cache scope is unavailable".into()));
    }
    let from = window.from.and_time(chrono::NaiveTime::MIN).and_utc().max(totals.available_from);
    let to = window.to.and_time(chrono::NaiveTime::MIN).and_utc().min(totals.observed_at);
    let has_coverage = from < to;
    Ok(Json(ResponseCacheActivity {
        project_id: scope.project.clone(), window, as_of: totals.observed_at,
        coverage: has_coverage.then_some(ResponseCacheCoverage { from, to }),
        totals: has_coverage.then_some(ResponseCacheReuse { hits: totals.hits, coalesced: totals.coalesced }),
    }))
}

fn credential_filters<'a>(access: &'a Access, actor: Option<&'a str>, exact: Option<&'a str>) -> ApiResult<(Option<&'a str>, Option<&'a str>)> {
    if let Some(current) = access.admitting_key_id.as_deref() {
        if exact.is_some_and(|requested| requested != current) || actor.is_some_and(|requested| requested != access.actor_id) {
            return Err(ApiError::NotFound("response cache scope is unavailable".into()));
        }
        return Ok((Some(access.actor_id.as_str()), Some(current)));
    }
    Ok((actor, exact))
}
