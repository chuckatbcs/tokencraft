//! `DELETE /v1/auth/sessions/{id}` — terminate one session (auth.md §3).

use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::Json;
use crate::auth::craft_identity as craft;
use crate::handlers::support::set_cookie_header;

use crate::auth::service;
use crate::error::{ApiError, ApiResult};
use crate::handlers::api_types::OkResponse;
use crate::handlers::support::req_meta;
use crate::middleware::AuthContext;
use crate::state::AppState;

#[utoipa::path(
  delete, path = "/v1/auth/sessions/{id}",
  tag = "sessions",
  security(("session_cookie" = [])),
  params(("id" = String, Path, description = "Session id (`sess_…`)")),
  responses(
    (status = 200, description = "Session revoked", body = OkResponse),
    (status = 404, description = "Not your session / unknown id")
  )
)]
pub async fn revoke_session_handler(
  State(state): State<AppState>,
  auth: AuthContext,
  headers: HeaderMap,
  Path(id): Path<String>,
) -> ApiResult<Response> {
  let session_id: ids::SessionId = id.parse().map_err(|_| ApiError::BadRequest("invalid session id".into()))?;
  let meta = req_meta(&headers);
  service::revoke_session(&state.pool, &auth, &session_id, meta.ip.as_deref()).await?;
  let mut response = Json(OkResponse::ok()).into_response();
  // The browser menu revokes the displayed session by ID. Only that browser's
  // own current session can opt out of silent sign-in. Never expire the cookie
  // here, because a newer tab may already have signed in by the time we reply.
  if auth.shared && session_id == auth.session_id {
    set_cookie_header(&mut response, &craft::cookie(craft::SIGNED_OUT_COOKIE, "1", craft::BROWSER_MAX_AGE));
  }
  Ok(response)
}
