use axum::{
    Extension, Json,
    extract::{Query, State},
    http::{HeaderMap, HeaderValue, header::CACHE_CONTROL},
};
use chrono::{Days, NaiveDate, NaiveTime, Utc};
use db_queries::gateway_requests::{RequestHistogramDay, request_histogram};
use serde::Serialize;
use utoipa::{IntoParams, ToSchema, openapi::path::{Parameter, ParameterIn}};

use crate::{error::{ApiError, ApiResult}, state::AppState};

use super::{
    access::{self, GatewayCaller, Permission, ReadRecheck},
    handlers::{HistoryQuery, request_history_filter},
    read_capacity::ReadCapacity,
};

const DEFAULT_DAYS: Days = Days::new(7);

struct HistogramParams;

impl IntoParams for HistogramParams {
    fn into_params(location: impl Fn() -> Option<ParameterIn>) -> Vec<Parameter> {
        let mut params = HistoryQuery::into_params(location);
        params.retain(|parameter| parameter.name != "after");
        for parameter in &mut params {
            let description = match parameter.name.as_str() {
                "from" => "Inclusive UTC date. Supply both dates for a window of up to 92 days. Omit both for the most recent seven UTC days.",
                "to" => "Exclusive UTC date. Supply both dates for a window of up to 92 days. Omit both for the most recent seven UTC days.",
                _ => continue,
            };
            parameter.description = Some(description.into());
        }
        params
    }
}

#[derive(Serialize, ToSchema)]
pub(super) struct RequestHistogram {
    project_id: String,
    client_ref: Option<String>,
    /// Inclusive UTC date.
    from: NaiveDate,
    /// Exclusive UTC date.
    to: NaiveDate,
    total: i64,
    buckets: Vec<Day>,
}

#[derive(Serialize, ToSchema)]
struct Day {
    /// The request admission day in UTC. Status is read at query time.
    day: NaiveDate,
    total: i64,
    succeeded: i64,
    failed: i64,
    canceled: i64,
    queued: i64,
    running: i64,
    awaiting_reconciliation: i64,
}

impl Day {
    fn new(day: NaiveDate, row: Option<&RequestHistogramDay>) -> Self {
        let (succeeded, failed, canceled, queued, running, awaiting_reconciliation) =
            row.map(|row| (row.succeeded, row.failed, row.canceled, row.queued, row.running, row.awaiting_reconciliation))
                .unwrap_or_default();
        Self { day, total: succeeded + failed + canceled + queued + running + awaiting_reconciliation,
            succeeded, failed, canceled, queued, running, awaiting_reconciliation }
    }
}

#[utoipa::path(
    get, path = "/v1/requests/histogram", operation_id = "getRequestHistoryHistogram", tag = "native",
    summary = "Count matching requests by UTC admission day and current status",
    description = "Counts all scoped requests matching ordinary history filters in a window of up to 92 days. Omit both dates for the current UTC day and six preceding days. Empty days are included. The page cursor is invalid for this endpoint.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(HistogramParams),
    responses(
        (status = 200, description = "Exact request counts by UTC day and lifecycle status.", body = RequestHistogram),
        (status = 503, description = "History capacity is busy or the query exceeded its deadline.", body = crate::error::GatewayError,
         headers(("Retry-After" = u8, description = "Seconds to wait when the replica's history slots are busy."))),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn get(
    State(state): State<AppState>,
    Extension(capacity): Extension<ReadCapacity>,
    caller: GatewayCaller,
    Query(mut query): Query<HistoryQuery>,
    headers: HeaderMap,
) -> ApiResult<(HeaderMap, Json<RequestHistogram>)> {
    let scope_query = query.take_scope_query();
    let access = access::resolve(&state, caller, scope_query, Permission::ReadRequests).await?;
    let scope = query.client_scope(&access)?;
    if query.after.is_some() {
        return Err(ApiError::BadRequest("request histograms do not accept a page cursor".into()));
    }
    let mut filter = request_history_filter(scope, &query, None)?;
    let today = Utc::now().date_naive();
    let tomorrow = today + Days::new(1);
    let from = filter.from.map(|time| time.date_naive()).unwrap_or(tomorrow - DEFAULT_DAYS);
    let to = filter.to.map(|time| time.date_naive()).unwrap_or(tomorrow);
    filter.from = Some(from.and_time(NaiveTime::MIN).and_utc());
    filter.to = Some(to.and_time(NaiveTime::MIN).and_utc());

    let rows = capacity.history(&state.pool, filter.trace_id.is_some(), async |connection| {
        request_histogram(connection, scope, filter).await
    }).await?;
    ReadRecheck { state: &state, headers }.confirm(scope, Permission::ReadRequests).await?;

    let mut observed = rows.iter().peekable();
    let buckets: Vec<_> = from.iter_days().take((to - from).num_days() as usize).map(|day| {
        let row = observed.next_if(|row| row.day == day);
        Day::new(day, row)
    }).collect();
    let total = buckets.iter().map(|day| day.total).sum();
    let result = RequestHistogram {
        project_id: scope.project.to_string(), client_ref: scope.client_ref.map(str::to_owned),
        from, to, total, buckets,
    };
    let mut headers = HeaderMap::new();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("private, no-store"));
    Ok((headers, Json(result)))
}
