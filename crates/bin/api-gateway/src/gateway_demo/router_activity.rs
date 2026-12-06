use axum::{Extension, Json, extract::{Query, State}, http::HeaderMap};
use chrono::{Days, NaiveDate, NaiveTime, Utc};
use db_queries::gateway_requests::router_activity::{self as storage, MAX_BUCKETS, MAX_REQUESTS};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use crate::{error::{ApiError, ApiResult, GatewayError}, state::AppState};

use super::{
    access::{self, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
    catalog::public_model_id,
    read_capacity::ReadCapacity,
};

#[derive(Clone, Copy, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "kebab-case")]
enum Router {
    AutoCode,
    ZeroRated,
}

impl Router {
    fn alias(self) -> &'static str {
        match self {
            Self::AutoCode => super::chat::auto_code::MODEL,
            Self::ZeroRated => super::chat::zero_rated::MODEL,
        }
    }
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct ActivityQuery {
    account_id: Option<String>,
    project_id: Option<String>,
    client_ref: Option<String>,
    router: Router,
    /// Inclusive admission day in UTC. Omit both dates for the most recent seven UTC days.
    from: Option<NaiveDate>,
    /// Exclusive admission day in UTC. Supply both dates for a window of up to 31 days.
    to: Option<NaiveDate>,
}

#[derive(Serialize, ToSchema)]
struct ActivityBucket {
    day: NaiveDate,
    model: String,
    provider: String,
    requests: i64,
    succeeded: i64,
    failed: i64,
    pending: i64,
    unconfirmed: i64,
    canceled: i64,
    fell_back: i64,
    provider_cost_requests: i64,
    estimated_usd_nanos: String,
    provider_reported_usd_nanos: Option<String>,
    latest_request_id: String,
    latest_request_at: chrono::DateTime<Utc>,
}

impl From<storage::RouteBucket> for ActivityBucket {
    fn from(row: storage::RouteBucket) -> Self {
        Self {
            day: row.day, model: public_model_id(&row.model).to_owned(), provider: row.provider,
            requests: row.requests, succeeded: row.succeeded, failed: row.failed, pending: row.pending,
            unconfirmed: row.unconfirmed, canceled: row.canceled, fell_back: row.fell_back,
            provider_cost_requests: row.provider_cost_requests, estimated_usd_nanos: row.estimated_usd_nanos,
            provider_reported_usd_nanos: row.provider_reported_usd_nanos,
            latest_request_id: row.latest_request_id.as_str().to_owned(), latest_request_at: row.latest_request_at,
        }
    }
}

#[derive(Serialize, ToSchema)]
pub(super) struct RouterActivity {
    project_id: String,
    client_ref: Option<String>,
    router: Router,
    from: NaiveDate,
    to: NaiveDate,
    buckets: Vec<ActivityBucket>,
}

#[utoipa::path(
    get, path = "/v1/requests/router-activity", operation_id = "getRouterActivity", tag = "native",
    summary = "Read observed project routing activity for a virtual chat router",
    description = "Groups admitted requests by UTC date and the latest recorded model and provider. Includes fallback, status and cost coverage. Over-wide cohorts return 400 so successful responses are complete.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])), params(ActivityQuery),
    responses(
        (status = 200, description = "Scoped routing activity.", body = RouterActivity),
        (status = 400, description = "Invalid time window or too many requests.", body = GatewayError),
        (status = 503, description = "Request history is busy.", body = GatewayError),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn get(
    State(state): State<AppState>, Extension(capacity): Extension<ReadCapacity>, caller: GatewayCaller,
    Query(query): Query<ActivityQuery>, headers: HeaderMap,
) -> ApiResult<Json<RouterActivity>> {
    let permission = Permission::ReadRequests;
    let access = access::resolve(&state, caller, ScopeQuery { account_id: query.account_id, project_id: query.project_id }, permission).await?;
    let scope = access.for_client(query.client_ref.as_deref())?;
    let (from, to) = match (query.from, query.to) {
        (None, None) => {
            let tomorrow = Utc::now().date_naive() + Days::new(1);
            (tomorrow - Days::new(7), tomorrow)
        }
        (Some(from), Some(to)) if (1..=31).contains(&(to - from).num_days()) => (from, to),
        _ => return Err(ApiError::BadRequest("supply both UTC dates for a window of 1 to 31 days".into())),
    };
    let read = capacity.history(&state.pool, false, async |conn| {
        storage::read(conn, scope, query.router.alias(), from.and_time(NaiveTime::MIN).and_utc(),
            to.and_time(NaiveTime::MIN).and_utc()).await
    }).await?;
    ReadRecheck { state: &state, headers }.confirm(scope, permission).await?;
    if read.scanned > MAX_REQUESTS || read.buckets.len() > MAX_BUCKETS as usize {
        return Err(ApiError::BadRequest("narrow the router activity window to read complete results".into()));
    }
    Ok(Json(RouterActivity {
        project_id: scope.project.as_str().to_owned(), client_ref: scope.client_ref.map(str::to_owned),
        router: query.router, from, to, buckets: read.buckets.0.into_iter().map(ActivityBucket::from).collect(),
    }))
}
