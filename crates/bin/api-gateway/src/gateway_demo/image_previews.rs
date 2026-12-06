use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    http::{header, HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    Extension,
};
use db_queries::gateway_requests::{image_previews, RequestScope};
use ids::GatewayRequestId;
use serde::Deserialize;
use utoipa::IntoParams;

use crate::{error::{ApiError, ApiResult, GatewayError}, state::AppState};
use super::{
    access::{self, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
    catalog::digest,
    handlers::parse_request_id,
    providers::ProviderRuntime,
    read_capacity,
    response_bytes,
};

pub(super) const PREVIEW_SEQUENCE: &str = "x-tokencraft-preview-sequence";
pub(super) const MAX_PREVIEW_BYTES: usize = 2 * 1024 * 1024;

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct PreviewQuery {
    account_id: Option<String>,
    project_id: Option<String>,
    client_ref: Option<String>,
    /// Return a frame only if its sequence is greater than this cursor.
    #[param(maximum = 2)]
    after: Option<u8>,
}

#[utoipa::path(
    get, path = "/v1/images/{id}/preview", operation_id = "getImagePreview", tag = "media",
    summary = "Read the latest verified partial PNG of an active image generation",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(("id" = String, Path, description = "Durable image request ID."), PreviewQuery),
    responses(
        (status = 200, description = "Current partial image. Advance the cursor to its sequence.",
            content_type = "image/png", body = String, headers(
                ("X-TokenCraft-Preview-Sequence" = u8, description = "One-based partial PNG sequence."),
                ("X-TokenCraft-Content-Sha256" = String, description = "Digest of the delivered PNG bytes.")
            )),
        (status = 204, description = "The authorized active receipt has no fresh preview.", headers(
            ("Retry-After" = u8, description = "Delay in seconds before polling again.")
        )),
        (status = 404, description = "No preview-enabled image request exists in this scope.", body = GatewayError),
        (status = 410, description = "The image request stopped processing or its content was removed.", body = GatewayError),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn get(
    State(state): State<AppState>,
    Extension(providers): Extension<Option<Arc<ProviderRuntime>>>,
    caller: GatewayCaller,
    Path(raw): Path<String>,
    Query(query): Query<PreviewQuery>,
    headers: HeaderMap,
) -> ApiResult<Response> {
    let access = access::resolve(&state, caller, ScopeQuery { account_id: query.account_id, project_id: query.project_id },
        Permission::ReadRequests).await?;
    let scope = access.for_client(query.client_ref.as_deref())?;
    let id = parse_request_id(&raw)?;
    let after = query.after.unwrap_or_default();
    if after > 2 {
        return Err(ApiError::BadRequest("image preview cursor must be from 0 to 2".into()));
    }
    let route = read(&state, scope, &id).await?;
    let actual = RequestScope { client_ref: route.client_ref.as_deref(), ..scope };
    let recheck = ReadRecheck { state: &state, headers };
    if !route.active {
        recheck.confirm(actual, Permission::ReadRequests).await?;
        return Ok(finished());
    }
    let connector = providers.as_ref().and_then(|runtime| runtime.image_preview_connector(&route.binding_digest));
    let fetched = match (connector, route.handle.as_deref(), route.aspect_ratio.as_deref()) {
        (Some(connector), Some(handle), Some(aspect)) if after < 2 => {
            let permit = read_capacity::reserve_result_buffer()?;
            connector.image_preview(handle, aspect, after).await.map(|(sequence, bytes)| (sequence, bytes, permit))
        }
        _ => None,
    };
    recheck.confirm(actual, Permission::ReadRequests).await?;
    let current = read(&state, actual, &id).await?;
    if !current.active {
        return Ok(finished());
    }
    if current != route {
        return Ok(pending());
    }
    let Some((sequence, bytes, permit)) = fetched else {
        return Ok(pending());
    };
    let hash = digest(&bytes);
    Ok(([
        (header::CONTENT_TYPE.as_str(), super::artifacts::PNG),
        (header::CACHE_CONTROL.as_str(), "private, no-store"),
        (header::X_CONTENT_TYPE_OPTIONS.as_str(), "nosniff"),
        (PREVIEW_SEQUENCE, if sequence == 1 { "1" } else { "2" }),
        (super::SHA256_HEADER, hash.as_str()),
    ], response_bytes::from_vec(bytes, permit)).into_response())
}

async fn read(state: &AppState, scope: RequestScope<'_>, id: &GatewayRequestId) -> ApiResult<image_previews::PreviewRoute> {
    read_capacity::status_read(&state.pool, async |connection| {
        image_previews::read(connection, scope, id).await?
            .ok_or_else(|| ApiError::NotFound("image preview not found".into()))
    }).await
}

fn pending() -> Response {
    (StatusCode::NO_CONTENT, [(header::RETRY_AFTER, "1"), (header::CACHE_CONTROL, "private, no-store")]).into_response()
}

fn finished() -> Response {
    (StatusCode::GONE, [(header::CACHE_CONTROL, "private, no-store")],
        axum::Json(GatewayError::new("image_preview_unavailable", "The image preview is no longer available."))).into_response()
}
