use std::collections::BTreeMap;

use axum::{Json, extract::{Path, Query, State}, http::HeaderMap};
use chrono::{DateTime, Duration, Utc};
use db_queries::gateway_requests::{RequestStatus, request_sessions::{self, MAX_WINDOW_REQUESTS, Member}};
use ids::GatewayRequestId;
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use crate::{error::{ApiError, ApiResult}, state::AppState};

use super::{
    access::{self, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
    catalog::public_model_id,
    handlers::parse_request_id,
    read_capacity::scope_read,
};

const DEFAULT_PAGE_SIZE: usize = 20;
const MAX_PAGE_SIZE: usize = 50;

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct SessionQuery {
    account_id: Option<String>,
    project_id: Option<String>,
    client_ref: Option<String>,
    /// Inclusive UTC receipt creation bound. Defaults to one hour before to.
    from: Option<DateTime<Utc>>,
    /// Exclusive UTC receipt creation bound. Defaults to the current time.
    to: Option<DateTime<Utc>>,
    /// Keyset cursor returned by this route. Repeat the same from and to values to advance.
    after: Option<String>,
    /// Page size from 1 to 50. Defaults to 20.
    limit: Option<u8>,
}

#[derive(Clone, Copy, Serialize, ToSchema)]
struct SessionWindow {
    from: DateTime<Utc>,
    to: DateTime<Utc>,
}

#[derive(Default, Serialize, ToSchema)]
struct SessionStatuses {
    queued: usize,
    running: usize,
    succeeded: usize,
    failed: usize,
    canceled: usize,
    awaiting_reconciliation: usize,
}

impl SessionStatuses {
    fn record(&mut self, status: RequestStatus) {
        use RequestStatus::*;
        *match status {
            Queued => &mut self.queued,
            Running => &mut self.running,
            Succeeded => &mut self.succeeded,
            Failed => &mut self.failed,
            Canceled => &mut self.canceled,
            AwaitingReconciliation => &mut self.awaiting_reconciliation,
        } += 1;
    }
}

#[derive(Serialize, ToSchema)]
struct SessionSummary {
    id: String,
    first_request_at: DateTime<Utc>,
    last_request_at: DateTime<Utc>,
    requests: usize,
    statuses: SessionStatuses,
}

impl SessionSummary {
    fn new(row: &Member) -> Self {
        Self { id: row.group_id.clone(), first_request_at: row.created_at, last_request_at: row.created_at,
            requests: 0, statuses: SessionStatuses::default() }
    }

    fn record(&mut self, row: &Member) {
        self.first_request_at = self.first_request_at.min(row.created_at);
        self.last_request_at = self.last_request_at.max(row.created_at);
        self.requests += 1;
        self.statuses.record(row.status);
    }
}

#[derive(Serialize, ToSchema)]
pub(super) struct SessionList {
    window: SessionWindow,
    requests: usize,
    total_sessions: usize,
    sessions: Vec<SessionSummary>,
    next_after: Option<String>,
}

#[derive(Default, Serialize, ToSchema)]
struct SessionTokens {
    reported_requests: usize,
    input: Option<i64>,
    output: Option<i64>,
    reasoning: Option<i64>,
    cached_input: Option<i64>,
    cache_write_input: Option<i64>,
}

impl SessionTokens {
    fn record(&mut self, row: &Member) {
        let observations = [
            (&mut self.input, row.input_tokens), (&mut self.output, row.output_tokens),
            (&mut self.reasoning, row.reasoning_tokens), (&mut self.cached_input, row.cached_input_tokens),
            (&mut self.cache_write_input, row.cache_write_input_tokens),
        ];
        self.reported_requests += usize::from(observations.iter().any(|(_, value)| value.is_some()));
        for (sum, value) in observations {
            if let Some(value) = value {
                *sum.get_or_insert(0) += value;
            }
        }
    }
}

#[derive(Default, Serialize, ToSchema)]
struct SessionProvider {
    provider: String,
    requests: usize,
    succeeded: usize,
    upstream_observed: usize,
}

#[derive(Serialize, ToSchema)]
struct SessionReceipt {
    #[schema(value_type = String)]
    id: GatewayRequestId,
    created_at: DateTime<Utc>,
    #[schema(schema_with = super::requests::request_status_schema)]
    status: RequestStatus,
    model: String,
    provider: String,
    reported_provider: Option<String>,
    estimated_usd_nanos: String,
    provider_reported_usd_nanos: Option<String>,
    tokens: SessionTokens,
}

impl From<Member> for SessionReceipt {
    fn from(row: Member) -> Self {
        let mut tokens = SessionTokens::default();
        tokens.record(&row);
        Self { id: row.id, created_at: row.created_at, status: row.status, model: public_model_id(&row.model).into(),
            provider: row.provider, reported_provider: row.reported_provider, estimated_usd_nanos: row.estimated_usd_nanos.to_string(),
            provider_reported_usd_nanos: row.provider_reported_usd_nanos, tokens }
    }
}

#[derive(Serialize, ToSchema)]
pub(super) struct SessionDetail {
    window: SessionWindow,
    session: SessionSummary,
    estimated_usd_nanos: String,
    provider_reported_usd_nanos: Option<String>,
    provider_reported_requests: usize,
    tokens: SessionTokens,
    providers: Vec<SessionProvider>,
    requests: Vec<SessionReceipt>,
    next_after: Option<String>,
}

#[utoipa::path(
    get, path = "/v1/requests/sessions", operation_id = "listRequestSessions", tag = "native",
    summary = "Group scoped chat receipts by conversation session",
    description = "Counts receipts in the selected UTC window. Session IDs are opaque and do not reveal caller labels. For an exact count, choose a window with at most 5,000 session receipts.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])), params(SessionQuery),
    responses((status = 200, description = "Exact groups in the selected window.", body = SessionList),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn list(
    State(state): State<AppState>, caller: GatewayCaller, headers: HeaderMap, Query(query): Query<SessionQuery>,
) -> ApiResult<Json<SessionList>> {
    let read = read(state, caller, headers, query, None).await?;
    let count = read.rows.len();
    let mut sessions = BTreeMap::new();
    for row in &read.rows {
        sessions.entry(row.group_id.as_str()).or_insert_with(|| SessionSummary::new(row)).record(row);
    }
    let total_sessions = sessions.len();
    let mut sessions: Vec<_> = sessions.into_values().collect();
    sessions.sort_by(|left, right| (right.last_request_at, &right.id).cmp(&(left.last_request_at, &left.id)));
    let (sessions, next_after) = page(sessions, read.after.as_deref(), read.limit, |session| session.id.as_str())?;
    Ok(Json(SessionList { window: read.window, requests: count, total_sessions, sessions, next_after }))
}

#[utoipa::path(
    get, path = "/v1/requests/sessions/{session_id}", operation_id = "getRequestSession", tag = "native",
    summary = "Read scoped conversation session totals and receipts",
    description = "Receipt statuses, provider groups, observed token fields, and USD totals are calculated across the full selected window. Only the receipt list is paginated.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(SessionQuery, ("session_id" = String, Path, description = "Opaque conversation ID from the session list.")),
    responses((status = 200, description = "Exact session metrics and paged receipts.", body = SessionDetail),
        (status = 404, description = "The session has no visible receipts in this window.", body = crate::error::GatewayError),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn detail(
    State(state): State<AppState>, caller: GatewayCaller, headers: HeaderMap, Path(session_id): Path<String>,
    Query(query): Query<SessionQuery>,
) -> ApiResult<Json<SessionDetail>> {
    let read = read(state, caller, headers, query, Some(&session_id)).await?;
    let first = read.rows.first().ok_or_else(|| ApiError::NotFound("chat session is not available in this window".into()))?;
    let mut session = SessionSummary::new(first);
    let mut tokens = SessionTokens::default();
    let mut providers = BTreeMap::new();
    let (mut estimated, mut reported, mut provider_reported_requests) = (0_i128, 0_i128, 0);
    for row in &read.rows {
        session.record(row);
        tokens.record(row);
        estimated += i128::from(row.estimated_usd_nanos);
        if let Some(value) = &row.provider_reported_usd_nanos {
            reported += value.parse::<i128>().map_err(|_| ApiError::Internal("invalid stored session cost".into()))?;
            provider_reported_requests += 1;
        }
        let provider = providers.entry(row.provider.as_str()).or_insert_with(|| SessionProvider {
            provider: row.provider.clone(), ..Default::default()
        });
        provider.requests += 1;
        provider.succeeded += usize::from(row.status == RequestStatus::Succeeded);
        provider.upstream_observed += usize::from(row.upstream_observed);
    }
    let providers = providers.into_values().collect();
    let (requests, next_after) = page(read.rows, read.after.as_deref(), read.limit, |row| row.id.as_str())?;
    Ok(Json(SessionDetail { window: read.window, session, estimated_usd_nanos: estimated.to_string(),
        provider_reported_usd_nanos: (provider_reported_requests > 0).then(|| reported.to_string()),
        provider_reported_requests, tokens, providers, requests: requests.into_iter().map(Into::into).collect(), next_after }))
}

struct Read {
    window: SessionWindow,
    rows: Vec<Member>,
    after: Option<String>,
    limit: usize,
}

async fn read(
    state: AppState, caller: GatewayCaller, headers: HeaderMap, query: SessionQuery, group: Option<&str>,
) -> ApiResult<Read> {
    let access = access::resolve(&state, caller, ScopeQuery { account_id: query.account_id, project_id: query.project_id },
        Permission::ReadRequests).await?;
    let scope = access.for_client(query.client_ref.as_deref())?;
    let window_error = || ApiError::BadRequest("choose an ordered session window of up to seven days".into());
    if query.after.is_some() && (query.from.is_none() || query.to.is_none()) { return Err(window_error()); }
    let now = Utc::now();
    let to = query.to.unwrap_or(now);
    let from = query.from.or_else(|| to.checked_sub_signed(Duration::hours(1))).ok_or_else(window_error)?;
    if from >= to || to - from > Duration::days(7) || to > now + Duration::minutes(1) { return Err(window_error()); }
    let limit = query.limit.map_or(DEFAULT_PAGE_SIZE, usize::from);
    if !(1..=MAX_PAGE_SIZE).contains(&limit) { return Err(ApiError::BadRequest("session limit must be between 1 and 50".into())); }
    if let Some(id) = group {
        if !valid_group(id) { return Err(ApiError::NotFound("chat session is not available in this window".into())); }
        if let Some(cursor) = &query.after { parse_request_id(cursor)?; }
    } else if query.after.as_deref().is_some_and(|id| !valid_group(id)) {
        return Err(ApiError::BadRequest("invalid session cursor".into()));
    }
    let rows = scope_read(&state.pool, async |connection| {
        Ok(request_sessions::members(connection, scope, group, from, to).await?)
    }).await?;
    ReadRecheck { state: &state, headers }.confirm(scope, Permission::ReadRequests).await?;
    if rows.len() > MAX_WINDOW_REQUESTS {
        return Err(ApiError::BadRequest("this session window contains more than 5000 receipts. Choose a shorter window.".into()));
    }
    Ok(Read { window: SessionWindow { from, to }, rows, after: query.after, limit })
}

fn valid_group(value: &str) -> bool {
    value.strip_prefix("ses_").is_some_and(|digest| digest.len() == 64
        && digest.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte)))
}

fn page<T>(rows: Vec<T>, after: Option<&str>, limit: usize, key: impl Fn(&T) -> &str) -> ApiResult<(Vec<T>, Option<String>)> {
    let skip = if let Some(after) = after {
        rows.iter().position(|row| key(row) == after).map(|index| index + 1)
            .ok_or_else(|| ApiError::BadRequest("session cursor is outside this window or scope".into()))?
    } else { 0 };
    let more = rows.len() > skip + limit;
    let page: Vec<_> = rows.into_iter().skip(skip).take(limit).collect();
    let next = page.last().filter(|_| more).map(|row| key(row).to_owned());
    Ok((page, next))
}
