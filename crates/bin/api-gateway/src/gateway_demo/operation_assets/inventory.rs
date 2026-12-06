use axum::{extract::{Path, Query, State}, http::{HeaderMap, StatusCode}, Json};
use chrono::{DateTime, Utc};
use ids::GatewayAssetId;
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use super::{access, input_asset_read, parse_id, single_header, stored_uploads, Access, GatewayCaller,
    Permission, ReadRecheck, ScopeQuery, UploadReceipt, CLIENT_REF};
use crate::{error::{ApiError, ApiResult, GatewayError}, state::AppState};
use crate::gateway_demo::write_capacity::WriteKind;

const DEFAULT_SIZE: u16 = 16;
const MAX_SIZE: u16 = 32;

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(in crate::gateway_demo) struct AssetInventoryQuery {
    account_id: Option<String>,
    project_id: Option<String>,
    /// Continue with the previous page's cursor in the same scope.
    before: Option<String>,
    #[param(minimum = 1, maximum = 32, default = 16)]
    limit: Option<u16>,
    /// Include retired uploads while their retirement metadata is available.
    #[serde(default)]
    include_retired: bool,
    /// List only assets explicitly kept for reuse.
    #[serde(default)]
    retained_only: bool,
}

#[derive(Serialize, ToSchema)]
struct AssetInventoryEntry {
    #[schema(value_type = String)]
    id: GatewayAssetId,
    content_type: String,
    byte_length: i32,
    expires_at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    retained_at: Option<DateTime<Utc>>,
    #[schema(required = true)]
    retired_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image_width: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image_height: Option<i32>,
}

#[derive(Serialize, ToSchema)]
pub(in crate::gateway_demo) struct AssetInventoryPage {
    #[schema(required = true)]
    client_ref: Option<String>,
    items: Vec<AssetInventoryEntry>,
    #[schema(required = true)]
    next_before: Option<String>,
}

#[utoipa::path(
    get, path = "/v1/assets", operation_id = "listGenerationAssets", tag = "media",
    summary = "List private input asset metadata",
    description = "Lists unexpired uploads in the exact account, project, and client scope, newest first. Requires requests:submit and requests:read. The response contains no file bytes or checksums.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(AssetInventoryQuery, ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Authorized client reference. Omit to use the caller's bound client or unattributed assets.")),
    responses(
        (status = 200, description = "Scoped input assets and a cursor for later pages.", body = AssetInventoryPage),
        (status = 503, description = "Input asset reads are busy. Retry the same read.", body = GatewayError,
            headers(("Retry-After" = u32, description = "Seconds to wait before retrying."))),
        (status = "default", response = super::super::RequestErrorResponse),
    ),
)]
pub(in crate::gateway_demo) async fn list(
    State(state): State<AppState>,
    caller: GatewayCaller,
    Query(query): Query<AssetInventoryQuery>,
    headers: HeaderMap,
) -> ApiResult<Json<AssetInventoryPage>> {
    let requested = ScopeQuery { account_id: query.account_id, project_id: query.project_id };
    let access = access::resolve(&state, caller, requested, Permission::SubmitRequests).await?;
    require_history(&access)?;
    let client = single_header(&headers, CLIENT_REF)?.map(str::to_owned);
    let scope = access.for_client(client.as_deref())?;
    let limit = query.limit.unwrap_or(DEFAULT_SIZE);
    if !(1..=MAX_SIZE).contains(&limit) {
        return Err(ApiError::BadRequest("asset inventory limit must be 1 to 32".into()));
    }
    let before = query.before.as_deref().map(|raw| parse_id(raw, "before")).transpose()?;
    let mut rows = input_asset_read(&state.pool, async |conn| {
        Ok(stored_uploads::inventory(conn, scope, before.as_ref(), query.include_retired,
            query.retained_only, i64::from(limit) + 1).await?)
    }).await?;
    let current = ReadRecheck { state: &state, headers }.authorize(scope, Permission::SubmitRequests).await?;
    current.confirm_read_scope(scope)?;
    require_history(&current)?;
    let next_before = if rows.len() > usize::from(limit) {
        rows.pop();
        rows.last().map(|row| row.id.to_string())
    } else {
        None
    };
    let items = rows.into_iter().map(|row| AssetInventoryEntry {
        id: row.id, content_type: row.content_type, byte_length: row.byte_length, expires_at: row.expires_at,
        retained_at: row.retained_at, retired_at: row.retired_at, image_width: row.image_width, image_height: row.image_height,
    }).collect();
    Ok(Json(AssetInventoryPage { client_ref: scope.client_ref.map(str::to_owned), items, next_before }))
}

fn require_history(access: &Access) -> ApiResult<()> {
    if access.can_read_requests {
        Ok(())
    } else {
        Err(ApiError::Forbidden("asset inventory requires requests:read".into()))
    }
}

#[utoipa::path(
    post, path = "/v1/assets/{asset_id}/retain", operation_id = "retainGenerationAsset", tag = "media",
    summary = "Keep a private input asset for 30 days",
    description = "Retains an active upload for 30 days from the first retention. Keeps the same asset ID and exact scope. Repeating the call returns the same retention deadline. Requires requests:submit and requests:read.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(ScopeQuery, ("asset_id" = String, Path, description = "Input asset ID."),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "The exact authorized client reference for this upload.")),
    responses(
        (status = 200, description = "Private asset receipt with its retention time and expiry.", body = UploadReceipt),
        (status = 404, description = "Asset unavailable or expired in this scope.", body = GatewayError),
        (status = 409, description = "The project has reached its retained input storage limit.", body = GatewayError),
        (status = "default", response = super::super::RequestErrorResponse),
    ),
)]
pub(in crate::gateway_demo) async fn retain(
    State(state): State<AppState>,
    caller: GatewayCaller,
    Query(query): Query<ScopeQuery>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Json<UploadReceipt>> {
    let access = access::resolve(&state, caller, query, Permission::SubmitRequests).await?;
    require_history(&access)?;
    let scope = access.for_client(single_header(&headers, CLIENT_REF)?)?;
    let id: GatewayAssetId = parse_id(&raw, "asset_id")?;
    let kind = WriteKind::ContentMutation;
    async {
        let mut write = kind.begin(&state.pool, scope.account).await?;
        let tx = write.transaction();
        access.lock_mutation_subject(tx).await?;
        access.lock_submission_authority(tx).await?;
        access.lock_request_read_authority(tx).await?;
        let asset = match stored_uploads::retain(&mut **tx, scope, &id).await? {
            stored_uploads::RetainAsset::Retained(asset) => asset,
            stored_uploads::RetainAsset::Unavailable => return Err(ApiError::NotFound("asset is unavailable or expired".into())),
            stored_uploads::RetainAsset::StorageFull =>
                return Err(ApiError::Conflict("the project can keep up to 16 input assets totaling 64 MiB".into())),
        };
        write.commit().await?;
        Ok(Json(UploadReceipt::from_asset(id, asset)))
    }.await.map_err(|error| kind.backpressure(error))
}

#[utoipa::path(
    delete, path = "/v1/assets/{asset_id}", operation_id = "retireGenerationAsset", tag = "media",
    summary = "Retire an uploaded input asset",
    description = "Prevents new admissions from using the asset. Accepted requests keep their staged inputs and original receipts. Requires requests:cancel. Repeating a retirement while the upload is unexpired returns 204. Retained uploads expire within an hour after retirement.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(ScopeQuery, ("asset_id" = String, Path, description = "Input asset ID."),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "The exact authorized client reference for this upload.")),
    responses(
        (status = 204, description = "Asset retired for new requests."),
        (status = 404, description = "Asset unavailable or expired in this scope.", body = GatewayError),
        (status = "default", response = super::super::RequestErrorResponse),
    ),
)]
pub(in crate::gateway_demo) async fn retire(
    State(state): State<AppState>,
    caller: GatewayCaller,
    Query(query): Query<ScopeQuery>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> ApiResult<StatusCode> {
    let access = access::resolve(&state, caller, query, Permission::CancelRequests).await?;
    let scope = access.for_client(single_header(&headers, CLIENT_REF)?)?;
    let id: GatewayAssetId = parse_id(&raw, "asset_id")?;
    let kind = WriteKind::ContentMutation;
    async {
        let mut write = kind.begin(&state.pool, scope.account).await?;
        let tx = write.transaction();
        access.lock_cancellation_authority(tx).await?;
        if !stored_uploads::retire(&mut **tx, scope, &id).await? {
            return Err(ApiError::NotFound("asset is unavailable or expired".into()));
        }
        write.commit().await?;
        Ok(StatusCode::NO_CONTENT)
    }.await.map_err(|error| kind.backpressure(error))
}
