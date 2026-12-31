//! `POST /v1/auth/logout` — revoke the current session + clear the cookie (auth.md §3).

use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use db_queries::craft_identity as queries;

use crate::auth::cookie;
use crate::auth::craft_identity as craft;
use crate::auth::service;
use crate::error::ApiResult;
use crate::handlers::api_types::OkResponse;
use crate::handlers::support::set_cookie_header;
use crate::middleware::AuthContext;
use crate::state::AppState;

#[utoipa::path(
  post, path = "/v1/auth/logout",
  tag = "auth",
  security(("session_cookie" = [])),
  responses(
    (status = 200, description = "Session revoked; cookie cleared", body = OkResponse),
    (status = 401, description = "Not logged in")
  )
)]
pub async fn logout_handler(State(state): State<AppState>, headers: HeaderMap) -> ApiResult<Response> {
  let shared = match craft::opaque_cookie(&headers, craft::SESSION_COOKIE) {
    cookie::SessionCookie::Token(token) => {
      let client = state.craft_identity.as_ref().ok_or_else(craft::unavailable)?;
      client.require_origin(&headers)?;
      // Craft Auth handles revocation idempotently. A retry still has the handle even if the live check would now fail.
      client.revoke(token).await?;
      queries::revoke_bound_session(&state.pool, &client.handle_digest(token)).await?;
      true
    }
    cookie::SessionCookie::Invalid => return Err(craft::invalid_session()),
    cookie::SessionCookie::Missing => {
      let auth = AuthContext::authenticate(&headers, &state).await?;
      service::logout(&state.pool, &auth.session_id).await?;
      false
    }
  };
  let clear = cookie::clear_cookie(&state.cookie_domain, state.cookie_secure);
  let mut resp = (StatusCode::OK, Json(OkResponse::ok())).into_response();
  set_cookie_header(&mut resp, &clear);
  if shared {
    set_cookie_header(&mut resp, &craft::cookie(craft::SESSION_COOKIE, "", 0));
    // Cover the remaining lifetime of the issuer's ten-hour browser session.
    set_cookie_header(&mut resp, &craft::cookie(craft::SIGNED_OUT_COOKIE, "1", craft::BROWSER_MAX_AGE));
  }
  Ok(resp)
}
