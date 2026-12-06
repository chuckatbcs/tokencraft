use std::{collections::BTreeMap, fmt, sync::Arc};

use axum::{extract::{Path, Query, State}, http::{header::CACHE_CONTROL, HeaderMap}, Extension, Json};
use chrono::{DateTime, Utc};
use db_queries::gateway_requests::{metadata as storage, RequestScope};
use ids::GatewayRequestId;
use serde::{de::{self, MapAccess, Visitor}, Deserialize, Deserializer, Serialize};
use utoipa::ToSchema;

use crate::{error::{ApiError, ApiResult, GatewayError}, state::AppState};

use super::{
    access::{self, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
    handlers::{parse_request_id, single_header},
    providers::ProviderRuntime,
    read_capacity, requests, CLIENT_REF,
};

const MAX_PAIRS: usize = 16;
const MAX_KEY_CHARS: usize = 64;
const MAX_VALUE_CHARS: usize = 512;
const MAX_ENCODED_BYTES: usize = 16 * 1024;
pub(super) const PAYLOAD_FIELD: &str = "request-metadata-v1";

/// Application labels with up to 16 pairs, 64 characters per key and 512 per value.
#[derive(Clone, Default, Serialize, ToSchema)]
#[serde(transparent)]
pub(super) struct RequestMetadata(BTreeMap<String, String>);

impl RequestMetadata {
    pub(super) fn is_empty(&self) -> bool { self.0.is_empty() }

    pub(super) fn encode(&self) -> ApiResult<Vec<u8>> {
        serde_json::to_vec(self).map_err(|_| ApiError::Internal("could not encode request metadata".into()))
    }
}

impl<'de> Deserialize<'de> for RequestMetadata {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct MetadataVisitor;
        impl<'de> Visitor<'de> for MetadataVisitor {
            type Value = RequestMetadata;

            fn expecting(&self, writer: &mut fmt::Formatter<'_>) -> fmt::Result {
                writer.write_str("a bounded set of unique string metadata labels")
            }

            fn visit_map<M: MapAccess<'de>>(self, mut source: M) -> Result<Self::Value, M::Error> {
                let mut labels = BTreeMap::new();
                let invalid = || de::Error::custom("invalid request metadata");
                while let Some((key, value)) = source.next_entry::<String, String>().map_err(|_| invalid())? {
                    if labels.len() == MAX_PAIRS || key.trim().is_empty()
                        || key.chars().count() > MAX_KEY_CHARS
                        || key.chars().any(|character| character.is_control() || matches!(character, '[' | ']'))
                        || value.chars().count() > MAX_VALUE_CHARS
                        || labels.insert(key, value).is_some()
                    {
                        return Err(invalid());
                    }
                }
                let metadata = RequestMetadata(labels);
                if metadata.encode().map_err(|_| invalid())?.len() > MAX_ENCODED_BYTES {
                    return Err(invalid());
                }
                Ok(metadata)
            }
        }
        deserializer.deserialize_map(MetadataVisitor)
    }
}

#[derive(Default, Serialize, ToSchema)]
pub(super) struct RequestMetadataView {
    pub(super) metadata: RequestMetadata,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) expires_at: Option<DateTime<Utc>>,
}

pub(super) async fn retained(
    pool: &db::PgPool,
    runtime: Option<&ProviderRuntime>,
    scope: RequestScope<'_>,
    id: &GatewayRequestId,
) -> ApiResult<RequestMetadataView> {
    let row = read_capacity::result_read(pool, async |connection| {
        Ok(storage::read(connection, scope, id).await?)
    }).await?;
    let Some(row) = row.filter(|row| row.expires_at > Utc::now()) else {
        return Ok(RequestMetadataView::default());
    };
    let invalid = || ApiError::ServiceUnavailable("stored request metadata is unavailable".into());
    let plaintext = runtime.and_then(|runtime| runtime.payloads.open(id.as_str(), PAYLOAD_FIELD, &row.payload))
        .ok_or_else(invalid)?;
    let metadata = serde_json::from_slice(&plaintext).map_err(|_| invalid())?;
    Ok(RequestMetadataView { metadata, expires_at: Some(row.expires_at) })
}

#[utoipa::path(
    get, path = "/v1/requests/{id}/metadata", operation_id = "getGatewayRequestMetadata", tag = "native",
    summary = "Read private labels attached to one request",
    description = "Returns the original request metadata while its retention window is open. Requires requests:read in the original request scope.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(ScopeQuery, ("id" = String, Path, description = "Durable request ID."),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Authorized client reference.")),
    responses(
        (status = 200, description = "Private metadata and optional expiry. Empty after redaction or expiry.", body = RequestMetadataView),
        (status = 404, description = "No request is visible in scope.", body = GatewayError),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn get(
    State(state): State<AppState>,
    Extension(runtime): Extension<Option<Arc<ProviderRuntime>>>,
    caller: GatewayCaller,
    Query(query): Query<ScopeQuery>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> ApiResult<([(axum::http::HeaderName, &'static str); 1], Json<RequestMetadataView>)> {
    let access = access::resolve(&state, caller, query, Permission::ReadRequests).await?;
    let scope = access.for_client(single_header(&headers, CLIENT_REF)?)?;
    let id = parse_request_id(&raw)?;
    let request = requests::read_status(&state.pool, scope, &id).await?;
    let actual = access.for_client(request.client_ref.as_deref())?;
    ReadRecheck { state: &state, headers }.confirm(actual, Permission::ReadRequests).await?;
    let view = retained(&state.pool, runtime.as_deref(), actual, &id).await?;
    Ok(([(CACHE_CONTROL, "private, no-store")], Json(view)))
}
