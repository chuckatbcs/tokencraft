//! The session-auth extractor (auth.md §1, §5). Any handler that takes an [`AuthContext`]
//! argument is authenticated: the middleware verifies the JWT signature, then ONLINE-CHECKS
//! the `sessions` row and the user's `session_version`, so revocation is immediate.

use axum::async_trait;
use axum::extract::FromRequestParts;
use axum::http::request::Parts;
use axum::http::HeaderMap;
use chrono::Utc;

use db_queries::{craft_identity as craft_queries, sessions, users, User};
use enums::SessionCreationType;
use ids::{SessionId, UserId};

use crate::auth::cookie::{session_cookie, SessionCookie};
use crate::auth::craft_identity as craft;
use crate::auth::token::{SessionClaims, SessionSource};
use crate::error::ApiError;
use crate::gateway_demo::{credential_read, CredentialRead};
use crate::state::AppState;

/// The resolved caller — present only when a valid, live session cookie was supplied.
#[derive(Debug, Clone)]
pub struct AuthContext {
  pub user: User,
  pub session_id: SessionId,
  pub(crate) source: SessionSource,
  impersonating: bool,
  pub(crate) shared: bool,
  pub(crate) craft_user_id: Option<String>,
  pub(crate) preferred_locale: Option<String>,
  pub(crate) appearance: Option<craft::CraftAppearance>,
  pub(crate) craft_profile: Option<craft::CraftProfile>,
}

impl AuthContext {
  /// True when this is a staff impersonation session (auth.md §6).
  pub fn is_impersonation(&self) -> bool {
    self.impersonating
  }

  /// Recheck a session inside a security-sensitive write transaction. Lock the user
  /// before the session, matching the order used by password recovery and global sign-out.
  pub(crate) async fn lock_live_identity(
    &self,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
  ) -> Result<users::LockedUserIdentity, ApiError> {
    let invalid = || ApiError::Unauthorized("invalid session".into());
    let identity = users::lock_user_identity(tx, &self.user.id).await?.ok_or_else(invalid)?;
    if identity.session_version != self.user.session_version
      || !sessions::lock_live_session(tx, &self.user.id, &self.session_id).await?
    {
      return Err(invalid());
    }
    Ok(identity)
  }

  pub(crate) async fn authenticate(headers: &HeaderMap, state: &AppState) -> Result<Self, ApiError> {
    Self::authenticate_with_preferences(headers, state, false).await
  }

  pub(crate) async fn authenticate_with_preferences(
    headers: &HeaderMap, state: &AppState, include_appearance: bool,
  ) -> Result<Self, ApiError> {
    let presented = credential(headers, state, include_appearance).await?;
    let auth = credential_read(&state.pool, CredentialRead::Session, async |connection| {
      Self::load_session(connection, presented, state.craft_identity.is_some()).await
    }).await?;
    auth.check_authority(state).await
  }

  pub(crate) async fn authenticate_on(
    exec: &mut sqlx::PgConnection,
    headers: &HeaderMap,
    state: &AppState,
  ) -> Result<Self, ApiError> {
    let presented = credential(headers, state, false).await?;
    Self::load_session(exec, presented, state.craft_identity.is_some()).await?.check_authority(state).await
  }

  async fn load_session(
    exec: &mut sqlx::PgConnection,
    presented: Credential,
    require_writer: bool,
  ) -> Result<Self, ApiError> {
    if require_writer && !craft_queries::on_writer(&mut *exec).await? { return Err(craft::unavailable()); }
    let (session_id, user_id, version, source, shared, craft_user_id, preferred_locale, craft_profile, appearance) = match presented {
      Credential::Shared { digest, user, craft_user_id, preferred_locale, craft_profile, appearance } => {
        let (id, version) = craft_queries::session_binding(&mut *exec, &digest).await?.ok_or_else(craft::invalid_session)?;
        (SessionId::from_trusted(id), user, version, SessionSource::Local, true, craft_user_id, preferred_locale, craft_profile, appearance)
      }
      Credential::Legacy(claims) => {
        let user = UserId::from_trusted(claims.uid);
        if craft_queries::has_account(&mut *exec, &user).await? { return Err(craft::invalid_session()); }
        (SessionId::from_trusted(claims.sid), user, claims.sv, claims.source, false, None, None, None, None)
      }
    };
    // Read ownership, revocation and the current user version from the same snapshot.
    let session = sessions::find_authenticated_session(&mut *exec, &session_id, &user_id, version, source.connection_id())
      .await?
      .ok_or_else(|| ApiError::Unauthorized("invalid session".into()))?;
    if session.expires_at <= Utc::now() {
      return Err(ApiError::Unauthorized("session expired".into()));
    }

    if matches!(source, SessionSource::Legacy)
      && matches!(session.created_via, SessionCreationType::SsoLogin | SessionCreationType::SsoSignup)
    {
      return Err(ApiError::Unauthorized("sign in again to renew this session".into()));
    }

    Ok(AuthContext {
      user: session.user, session_id, impersonating: session.impersonating, source, shared, craft_user_id, preferred_locale, craft_profile, appearance,
    })
  }

  async fn check_issuer(&self, state: &AppState) -> Result<(), ApiError> {
    let SessionSource::Sso { artcraft: Some(session), .. } = &self.source else {
      return Ok(());
    };
    let issuer = state.artcraft.as_ref()
      .ok_or_else(|| ApiError::ServiceUnavailable("ArtCraft session verification is unavailable".into()))?;
    let active = issuer.session_active(session).await
      .map_err(|_| ApiError::ServiceUnavailable("ArtCraft session verification is unavailable".into()))?;
    if !active {
      return Err(ApiError::Unauthorized("ArtCraft session ended".into()));
    }
    Ok(())
  }

  async fn check_authority(self, state: &AppState) -> Result<Self, ApiError> {
    if !self.shared {
      if let Some(client) = &state.craft_identity {
        if client.linked(&self.user.id).await? { return Err(craft::invalid_session()); }
      }
      self.check_issuer(state).await?;
    }
    Ok(self)
  }
}

enum Credential {
  Legacy(SessionClaims),
  Shared { digest: [u8; 32], user: UserId, craft_user_id: Option<String>, preferred_locale: Option<String>, craft_profile: Option<craft::CraftProfile>, appearance: Option<craft::CraftAppearance> },
}

async fn credential(headers: &HeaderMap, state: &AppState, include_appearance: bool) -> Result<Credential, ApiError> {
  match craft::opaque_cookie(headers, craft::SESSION_COOKIE) {
    SessionCookie::Token(token) => {
      let client = state.craft_identity.as_ref().ok_or_else(craft::unavailable)?;
      let (user, craft_user_id, preferred_locale, craft_profile, appearance) = client.check(token, include_appearance).await?;
      Ok(Credential::Shared { digest: client.handle_digest(token), user, craft_user_id, preferred_locale, craft_profile, appearance })
    }
    SessionCookie::Missing if state.requires_craft_sign_in() => Err(craft::invalid_session()),
    SessionCookie::Missing => Ok(Credential::Legacy(session_claims(headers, state)?)),
    SessionCookie::Invalid => Err(craft::invalid_session()),
  }
}

fn session_claims(headers: &HeaderMap, state: &AppState) -> Result<SessionClaims, ApiError> {
  let token = match session_cookie(headers) {
    SessionCookie::Token(token) => token,
    SessionCookie::Missing => return Err(ApiError::Unauthorized("authentication required".into())),
    SessionCookie::Invalid => return Err(ApiError::Unauthorized("invalid session".into())),
  };
  state.jwt.verify(token).ok_or_else(|| ApiError::Unauthorized("invalid session".into()))
}

#[async_trait]
impl FromRequestParts<AppState> for AuthContext {
  type Rejection = ApiError;

  async fn from_request_parts(parts: &mut Parts, state: &AppState) -> Result<Self, ApiError> {
    Self::authenticate(&parts.headers, state).await
  }
}
