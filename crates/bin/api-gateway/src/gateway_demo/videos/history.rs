use axum::{
    extract::{Query, State},
    http::HeaderMap,
    Extension, Json,
};
use ids::GatewayRequestId;
use serde::Serialize;
use utoipa::ToSchema;

use crate::{error::ApiResult, middleware::Caller, state::AppState};

use super::{
    access::{self, GatewayCaller, Permission, ReadRecheck},
    handlers::{self, HistoryQuery},
    matched_selector, single_header, ReadCapacity, VideoJob, CLIENT_REF,
};

#[derive(Serialize, ToSchema)]
pub(in crate::gateway_demo) struct VideoHistoryPage {
    videos: Vec<VideoJob>,
    #[schema(value_type = Option<String>)]
    next_after: Option<GatewayRequestId>,
}

#[utoipa::path(
    get, path = "/v1/videos", operation_id = "listVideoGenerations", tag = "media",
    summary = "List video requests in a project",
    description = "Reads up to 25 video receipts from all admission routes, newest first. Use next_after with the original filters. Video output is available from the authorized detail URL.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(HistoryQuery,
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Authorized client reference. Match the query if both are sent.")),
    responses(
        (status = 200, description = "Video receipt status, settings, and cost evidence.", body = VideoHistoryPage),
        (status = 503, description = "History capacity is busy or the read exceeded its deadline.", body = crate::error::GatewayError,
            headers(("Retry-After" = u8, description = "Seconds to wait before retrying the read."))),
        (status = "default", response = crate::gateway_demo::RequestErrorResponse),
    ),
)]
pub(in crate::gateway_demo) async fn list(
    State(state): State<AppState>,
    Extension(capacity): Extension<ReadCapacity>,
    caller: GatewayCaller,
    Query(mut query): Query<HistoryQuery>,
    headers: HeaderMap,
) -> ApiResult<Json<VideoHistoryPage>> {
    query.client_ref = matched_selector("client_ref", [query.client_ref.as_deref(), single_header(&headers, CLIENT_REF)?])?;
    let session = matches!(&caller, GatewayCaller::Account(Caller::Session(_)));
    let selected = query.take_scope_query();
    let access = access::resolve(&state, caller, selected, Permission::ReadRequests).await?;
    let scope = query.client_scope(&access)?;
    let page = handlers::history_page(&state.pool, &capacity, scope, &query, true).await?;
    ReadRecheck { state: &state, headers }.confirm(scope, Permission::ReadRequests).await?;
    let videos = page.requests.into_iter().map(|request| VideoJob::project(request, scope, session))
        .collect::<ApiResult<_>>()?;
    Ok(Json(VideoHistoryPage { videos, next_after: page.next_after }))
}
