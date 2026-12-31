//! `GET /v1/auth/me` — the authenticated user, avatar included.

use axum::extract::State;
use axum::Json;
use serde::Serialize;
use utoipa::ToSchema;

use ids::SessionId;

use crate::avatar_links::avatar_info;
use crate::error::ApiResult;
use crate::handlers::api_types::UserBody;
use crate::middleware::AuthContext;
use crate::state::AppState;

#[derive(Debug, Serialize, ToSchema)]
pub struct MeResponse {
  pub user: UserBody,
  #[schema(value_type = String, example = "sess_01j9…")]
  pub session_id: SessionId,
  /// True when this is a staff impersonation session (auth.md §6).
  pub impersonation: bool,
  pub shared_language: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub appearance: Option<crate::auth::craft_identity::CraftAppearance>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub craft_profile: Option<crate::auth::craft_identity::CraftProfile>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub account_manager_url: Option<String>,
  pub preferred_locale: Option<String>,
  /// Connected SSO providers ("google", "github") — with `user.has_password`, the login-method
  /// factoids the settings profile shows.
  pub sso_providers: Vec<String>,
}

/// The caller's identity, including avatar state + CDN links (the gateway serves no bytes).
#[utoipa::path(
  get, path = "/v1/auth/me",
  tag = "auth",
  security(("session_cookie" = [])),
  responses(
    (status = 200, description = "The authenticated user", body = MeResponse),
    (status = 401, description = "Not logged in")
  )
)]
pub async fn me_handler(State(state): State<AppState>, headers: axum::http::HeaderMap) -> ApiResult<Json<MeResponse>> {
  let auth = AuthContext::authenticate_with_preferences(&headers, &state, true).await?;
  let mut user = UserBody::from_user(&auth.user);
  let impersonation = auth.is_impersonation();
  let shared = auth.shared && !impersonation;
  let craft_profile = auth.craft_profile.filter(|_| shared);
  if let Some(profile) = &craft_profile {
    user.display_name = profile.display_name.clone().or_else(|| profile.handle.clone());
  } else {
    user.avatar = Some(avatar_info(&state, &auth.user.id).await?);
  }
  let sso_providers = db_queries::sso::list_sso_for_user(&state.pool, &auth.user.id)
    .await?
    .into_iter()
    .map(|c| c.provider)
    .collect();
  Ok(Json(MeResponse {
    appearance: auth.appearance.filter(|_| shared),
    craft_profile,
    account_manager_url: state
      .craft_identity
      .as_ref()
      .filter(|_| shared)
      .map(|client| client.sign_in_methods_url()),
    user,
    session_id: auth.session_id,
    impersonation,
    shared_language: shared,
    preferred_locale: auth.preferred_locale,
    sso_providers,
  }))
}
