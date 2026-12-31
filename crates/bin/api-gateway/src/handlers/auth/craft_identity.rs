use axum::extract::{Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::Utc;
use db_queries::{craft_identity as queries, invitations, sessions, users};
use ids::UserId;
use serde::{Deserialize, Serialize};
use sqlx::Acquire;
use utoipa::{IntoParams, ToSchema};

use crate::auth::cookie::{clear_cookie, read_cookie, SessionCookie};
use crate::auth::craft_identity::{
  self as craft, BrowserAction, CraftIdentity, Provisioning, CONFIRM_COOKIE, FLOW_SECONDS, GITHUB_PROOF_COOKIE,
  GOOGLE_PROOF_COOKIE, PROVISION_COOKIE, SESSION_COOKIE,
};
use crate::auth::email::{canonicalize, canonicalize_clean};
use crate::auth::google::GoogleProofError;
use crate::auth::password::verify_password;
use crate::auth::service::{provision_signup_membership, resolve_invitation_code, resolve_invitation_for_sign_in, unique_constraint, ReqMeta};
use crate::error::{ApiError, ApiResult};
use crate::handlers::support::{req_meta, set_cookie_header};
use crate::state::AppState;
use super::artcraft::{ArtcraftIntent, ArtcraftStart};

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct LanguageChange {
  pub preferred_locale: serde_json::Value,
}

#[utoipa::path(post, path = "/v1/auth/craft/language", tag = "auth", request_body = LanguageChange,
  security(("session_cookie" = [])), responses((status = 204, description = "Saved to Craft ID"),
    (status = 400, description = "Unsupported language"), (status = 401, description = "Invalid session"),
    (status = 403, description = "Invalid origin or session type")))]
pub async fn craft_language(
  State(state): State<AppState>, auth: crate::middleware::AuthContext, headers: HeaderMap,
  Json(change): Json<LanguageChange>,
) -> ApiResult<StatusCode> {
  let client = client(&state)?;
  client.require_origin(&headers)?;
  if !auth.shared || auth.is_impersonation() {
    return Err(ApiError::Forbidden("A personal Craft ID session is required.".into()));
  }
  let locale = &change.preferred_locale;
  if !locale.is_null() && !matches!(locale.as_str(), Some("en" | "es" | "fr" | "de" | "pt-BR")) {
    return Err(ApiError::BadRequest("Unsupported language".into()));
  }
  client.set_language(required_cookie(&headers, SESSION_COOKIE)?, &auth.user.id, locale).await?;
  Ok(StatusCode::NO_CONTENT)
}

const WORKSPACE_DESTINATION: &str = "/dashboard/organization";

#[derive(Serialize, ToSchema)]
pub struct CraftAvailability {
  pub enabled: bool,
  pub legacy_sign_in: bool,
  pub enterprise_sso: bool,
  pub legacy_github_proof: bool,
  pub legacy_google_proof: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub legacy_artcraft_portal: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub sign_in_methods_url: Option<String>,
}

#[derive(ToSchema)]
#[serde(untagged)]
pub enum CraftAvailabilityResponse {
  Shared(CraftAvailability),
  Direct(super::artcraft::ArtcraftAvailability),
}

#[utoipa::path(get, path = "/v1/auth/craft", tag = "auth", responses(
  (status = 200, body = CraftAvailabilityResponse),
  (status = 503, description = "Craft ID is temporarily unavailable")
))]
pub async fn craft_available(State(state): State<AppState>) -> ApiResult<Response> {
  let enterprise_sso = match state.craft_identity.as_ref() {
    Some(client) => client.supports_enterprise_sso().await?,
    None => false,
  };
  Ok(private_response(
    Json(CraftAvailability {
      enabled: state.craft_identity.is_some(),
      legacy_sign_in: !state.requires_craft_sign_in(),
      enterprise_sso,
      legacy_github_proof: state.craft_identity.is_some() && state.github.is_some(),
      legacy_google_proof: state.craft_identity.as_ref().is_some_and(|client| client.legacy_google.is_some()),
      legacy_artcraft_portal: state.craft_identity.as_ref()
        .and_then(|identity| identity.legacy_artcraft_portal.as_ref()).map(ToString::to_string),
      sign_in_methods_url: state.craft_identity.as_ref().map(|client| client.sign_in_methods_url()),
    })
    .into_response(),
  ))
}

#[derive(Deserialize, ToSchema)]
#[serde(tag = "action", rename_all = "snake_case", deny_unknown_fields)]
pub enum CraftStart {
  Resume {},
  SignIn {
    invitation: Option<String>,
    organization: Option<String>,
    return_to: Option<String>,
    intent: Option<ArtcraftIntent>,
    #[serde(default)]
    reauthenticate: bool,
  },
  Connect { email: String, password: String, organization: Option<String>, return_to: Option<String> },
  ConnectGithub { organization: Option<String>, return_to: Option<String> },
  ConnectGoogle { organization: Option<String>, return_to: Option<String> },
}

#[derive(Deserialize, ToSchema)]
#[serde(untagged)]
pub enum CraftStartRequest {
  Shared(CraftStart),
  Direct(ArtcraftStart),
}

impl CraftStart {
  fn return_to(&self) -> Option<&str> {
    match self {
      Self::Resume {} => None,
      Self::SignIn { return_to, .. } | Self::Connect { return_to, .. } |
        Self::ConnectGithub { return_to, .. } | Self::ConnectGoogle { return_to, .. } => return_to.as_deref(),
    }
  }
}

#[derive(Clone, Copy)]
enum LegacyProvider { Github, Google }

impl LegacyProvider {
  fn name(self) -> &'static str {
    match self { Self::Github => "github", Self::Google => "google" }
  }

  fn callback(self) -> &'static str {
    match self { Self::Github => craft::GITHUB_CALLBACK, Self::Google => craft::GOOGLE_CALLBACK }
  }

  fn cookie(self) -> &'static str {
    match self { Self::Github => GITHUB_PROOF_COOKIE, Self::Google => GOOGLE_PROOF_COOKIE }
  }
}

#[derive(Serialize, ToSchema)]
pub struct CraftAuthorization {
  pub authorization_url: String,
}

// A server-only destination. Caller-supplied return paths always start with '/'.
// Store the choice on the single-use, browser-bound flow, never in the callback URL.
const RESUME_FLOW: &str = "craft-resume";
const GUEST_PATH: &str = "/?craft=checked";

fn may_resume(headers: &HeaderMap, current: Option<&str>) -> bool {
  let protected = [
    crate::auth::cookie::COOKIE_NAME, SESSION_COOKIE, craft::SIGNED_OUT_COOKIE,
    GITHUB_PROOF_COOKIE, GOOGLE_PROOF_COOKIE,
  ];
  headers.get_all(header::COOKIE).iter().all(|field| {
    field.to_str().is_ok_and(|cookies| cookies.split(';').all(|pair| {
      let name = pair.trim().split('=').next().unwrap_or_default();
      // Exclude every pending shared flow (browser, provisioning and confirmation).
      !protected.contains(&name) && (!name.starts_with("__Host-tokencraft-shared-") || Some(name) == current)
    }))
  })
}

#[utoipa::path(post, path = "/v1/auth/craft/start", tag = "auth", request_body = CraftStartRequest,
  responses((status = 200, body = CraftAuthorization), (status = 400, description = "Invalid invitation or return path"),
    (status = 401, description = "Invalid legacy proof"),
    (status = 403, description = "Invalid browser origin"), (status = 503, description = "Identity unavailable")))]
pub async fn craft_start(
  State(state): State<AppState>,
  headers: HeaderMap,
  Json(input): Json<CraftStartRequest>,
) -> ApiResult<Response> {
  let client = client(&state)?;
  client.require_origin(&headers)?;
  let input = match input {
    CraftStartRequest::Shared(input) => input,
    CraftStartRequest::Direct(input) if !input.link && !input.verify_email => CraftStart::SignIn {
      invitation: None, organization: None, return_to: input.return_to,
      intent: input.intent, reauthenticate: input.reauthenticate,
    },
    CraftStartRequest::Direct(_) => return Err(ApiError::BadRequest("Manage sign-in methods in Craft ID.".into())),
  };
  let return_to = input.return_to().map(|path| return_path(client, path)).transpose()?;
  let return_to = return_to.as_deref();
  if !queries::on_writer(&state.pool).await? {
    return Err(craft::unavailable());
  }
  let (proof, invitation_code, organization, action) = match input {
    CraftStart::Resume {} => {
      if !state.requires_craft_sign_in() || !may_resume(&headers, None) {
        return Err(ApiError::Forbidden("Continue with the current sign-in choice.".into()));
      }
      let (authorization_url, cookie) = start_shared_flow(
        &state, client, None, None, None, Some(RESUME_FLOW), BrowserAction::SignIn { fresh: false },
      ).await?;
      let mut response = private_response(Json(CraftAuthorization { authorization_url }).into_response());
      set_cookie_header(&mut response, &cookie);
      return Ok(response);
    }
    CraftStart::ConnectGithub { organization, .. } =>
      return start_provider_proof(&state, client, LegacyProvider::Github, organization.as_deref(), return_to).await,
    CraftStart::ConnectGoogle { organization, .. } =>
      return start_provider_proof(&state, client, LegacyProvider::Google, organization.as_deref(), return_to).await,
    CraftStart::SignIn { invitation, organization, reauthenticate, intent, .. } => {
      let register = intent == Some(ArtcraftIntent::Register);
      if register && (organization.is_some() || reauthenticate) {
        return Err(ApiError::BadRequest("Choose either registration or a sign-in action".into()));
      }
      let code = match invitation {
        Some(credential) if !credential.is_empty() && credential.len() <= 255 => {
          Some(resolve_invitation_for_sign_in(&state.pool, &credential).await?.code)
        }
        Some(_) => return Err(ApiError::BadRequest("invalid invitation".into())),
        None => None,
      };
      let action = if register {
        BrowserAction::Register
      } else {
        // Reuse the issuer session unless this browser explicitly signed out
        // of TokenCraft or the caller needs a fresh proof.
        let signed_out = !matches!(read_cookie(&headers, craft::SIGNED_OUT_COOKIE), SessionCookie::Missing);
        let fresh = signed_out || reauthenticate || (organization.is_some() && state.requires_craft_sign_in());
        BrowserAction::SignIn { fresh }
      };
      (None, code, organization, action)
    }
    CraftStart::Connect { email, password, organization, .. } => {
      let observed = users::find_user_by_email(&state.pool, &canonicalize(&email)).await?;
      let hash = observed
        .as_ref()
        .and_then(|user| user.password_hash.as_deref());
      let verified = verify_password(&password, hash).await?;
      let (Some(user), Some(hash), true) = (observed.as_ref(), hash, verified) else {
        return Err(invalid_proof());
      };
      (Some(
        queries::password_proof(&state.pool, &user.id, hash)
          .await?
          .ok_or_else(invalid_proof)?,
      ), None, organization, BrowserAction::Link)
    }
  };
  let (authorization_url, browser_cookie) = start_shared_flow(&state, client, proof.as_ref(),
    invitation_code.as_deref(), organization.as_deref(), return_to, action).await?;
  let mut response =
    private_response(Json(CraftAuthorization { authorization_url }).into_response());
  set_cookie_header(&mut response, &browser_cookie);
  set_cookie_header(&mut response, &craft::cookie(CONFIRM_COOKIE, "", 0));
  set_cookie_header(&mut response, &craft::cookie(GITHUB_PROOF_COOKIE, "", 0));
  set_cookie_header(&mut response, &craft::cookie(GOOGLE_PROOF_COOKIE, "", 0));
  set_cookie_header(&mut response, &craft::cookie(PROVISION_COOKIE, "", 0));
  Ok(response)
}

async fn start_shared_flow(
  state: &AppState,
  client: &CraftIdentity,
  proof: Option<&queries::LocalProof>,
  invitation_code: Option<&str>,
  organization: Option<&str>,
  return_to: Option<&str>,
  action: BrowserAction,
) -> ApiResult<(String, String)> {
  let mut flow = client.start(action, organization).await?;
  if return_to == Some(RESUME_FLOW) {
    // The ordinary start has already verified the issuer, callback, state and PKCE.
    let mut url = reqwest::Url::parse(&flow.authorization_url).map_err(|_| craft::unavailable())?;
    if url.query_pairs().any(|(key, _)| matches!(key.as_ref(), "prompt" | "max_age")) {
      return Err(craft::unavailable());
    }
    url.query_pairs_mut().append_pair("prompt", "none");
    flow.authorization_url = url.to_string();
    flow.lifetime = flow.lifetime.min(FLOW_SECONDS);
  }
  queries::save_browser_flow(
    &state.pool,
    &client.handle_digest(&flow.state),
    &client.handle_digest(&flow.binding),
    proof,
    invitation_code,
    return_to,
    flow.lifetime,
  )
  .await?;
  Ok((flow.authorization_url, craft::cookie(&client.browser_cookie_name(&flow.state), &flow.binding, flow.lifetime)))
}

async fn start_provider_proof(
  state: &AppState,
  client: &CraftIdentity,
  provider: LegacyProvider,
  organization: Option<&str>,
  return_to: Option<&str>,
) -> ApiResult<Response> {
  if organization.is_some_and(|value| value.is_empty() || value.len() > 255) {
    return Err(ApiError::BadRequest("Use the domain your organization provided.".into()));
  }
  let oauth_state = craft::new_handle();
  let binding = craft::new_handle();
  let (verifier, challenge) = craft::new_pkce_pair();
  let callback = client.callback_uri(provider.callback());
  let (url, nonce, other_cookie) = match provider {
    LegacyProvider::Github => {
      let github = state.github.as_ref().ok_or_else(craft::unavailable)?;
      (github.proof_url(&callback, &oauth_state, &challenge), None, GOOGLE_PROOF_COOKIE)
    }
    LegacyProvider::Google => {
      let google = client.legacy_google.as_ref().ok_or_else(craft::unavailable)?;
      let nonce = craft::new_handle();
      (google.proof_url(&callback, &oauth_state, &challenge, &nonce), Some(nonce), GITHUB_PROOF_COOKIE)
    }
  };
  queries::save_provider_flow(&state.pool, provider.name(), &client.handle_digest(&oauth_state), &client.handle_digest(&binding),
    &verifier, nonce.as_deref(), organization, return_to).await?;
  let mut response = private_response(Json(CraftAuthorization { authorization_url: url.to_string() }).into_response());
  set_cookie_header(&mut response, &craft::cookie(provider.cookie(), &binding, FLOW_SECONDS));
  set_cookie_header(&mut response, &craft::cookie(other_cookie, "", 0));
  set_cookie_header(&mut response, &craft::cookie(CONFIRM_COOKIE, "", 0));
  set_cookie_header(&mut response, &craft::cookie(PROVISION_COOKIE, "", 0));
  Ok(response)
}

#[derive(Deserialize, IntoParams)]
pub struct CraftCallback {
  pub state: Option<String>,
  pub code: Option<String>,
  pub error: Option<String>,
}

#[utoipa::path(get, path = "/v1/auth/craft/github/callback", tag = "auth", params(CraftCallback),
  responses((status = 303, description = "Continue to fresh Craft ID sign-in after proving existing GitHub ownership")))]
pub async fn craft_github_callback(
  State(state): State<AppState>,
  headers: HeaderMap,
  Query(input): Query<CraftCallback>,
) -> Response {
  provider_callback(state, headers, input, LegacyProvider::Github).await
}

#[utoipa::path(get, path = "/v1/auth/craft/google/callback", tag = "auth", params(CraftCallback),
  responses((status = 303, description = "Continue to fresh Craft ID sign-in after proving existing Google ownership")))]
pub async fn craft_google_callback(
  State(state): State<AppState>,
  headers: HeaderMap,
  Query(input): Query<CraftCallback>,
) -> Response {
  provider_callback(state, headers, input, LegacyProvider::Google).await
}

async fn provider_callback(state: AppState, headers: HeaderMap, input: CraftCallback, provider: LegacyProvider) -> Response {
  let mut response = match finish_provider_proof(&state, &headers, input, provider).await {
    Ok(response) => response,
    Err(_) => redirect("/login?craft=failed"),
  };
  set_cookie_header(&mut response, &craft::cookie(provider.cookie(), "", 0));
  response
}

async fn finish_provider_proof(state: &AppState, headers: &HeaderMap, input: CraftCallback, provider: LegacyProvider) -> ApiResult<Response> {
  let client = client(state)?;
  let binding = required_cookie(headers, provider.cookie())?;
  let oauth_state = input.state.filter(|value| craft::is_handle(value)).ok_or_else(invalid_proof)?;
  let flow = queries::consume_provider_flow(&state.pool, provider.name(), &client.handle_digest(&oauth_state), &client.handle_digest(binding))
    .await?.ok_or_else(invalid_proof)?;
  let code = input.code.filter(|value| !value.is_empty() && value.len() <= 2048).ok_or_else(invalid_proof)?;
  if input.error.is_some() {
    return Err(invalid_proof());
  }
  let callback = client.callback_uri(provider.callback());
  let (subject, authenticated_at) = match provider {
    LegacyProvider::Github => {
      let github = state.github.as_ref().ok_or_else(craft::unavailable)?;
      let subject = github.prove_subject(&code, &flow.verifier, &callback).await.map_err(|_| invalid_proof())?;
      (subject, None)
    }
    LegacyProvider::Google => {
      let google = client.legacy_google.as_ref().ok_or_else(craft::unavailable)?;
      let nonce = flow.nonce.as_deref().ok_or_else(invalid_proof)?;
      match google.prove_subject(&code, &flow.verifier, &callback, nonce).await {
        Ok((subject, time)) => (subject, Some(time)),
        Err(GoogleProofError::RecentSigninRequired) =>
          return login_redirect(client, "google-reauthenticate", flow.return_to.as_deref(), None),
        Err(GoogleProofError::Invalid) => return Err(invalid_proof()),
      }
    }
  };
  let proof = queries::provider_proof(&state.pool, provider.name(), &subject, authenticated_at).await?.ok_or_else(invalid_proof)?;
  let (authorization_url, browser_cookie) = start_shared_flow(
    state, client, Some(&proof), None, flow.organization.as_deref(), flow.return_to.as_deref(), BrowserAction::Link,
  ).await?;
  let location = HeaderValue::try_from(authorization_url).map_err(|_| craft::unavailable())?;
  let mut response = private_response((StatusCode::SEE_OTHER, [(header::LOCATION, location)]).into_response());
  set_cookie_header(&mut response, &browser_cookie);
  Ok(response)
}

#[utoipa::path(get, path = "/v1/auth/craft/callback", tag = "auth", params(CraftCallback),
  responses((status = 303, description = "Redirect to the TokenCraft console")))]
pub async fn craft_callback(
  State(state): State<AppState>,
  headers: HeaderMap,
  Query(input): Query<CraftCallback>,
) -> Response {
  let Ok((client, oauth_state, binding, flow, cookie_name)) = callback_flow(&state, &headers, &input).await else {
    return redirect("/login?craft=failed");
  };
  let resume = flow.return_to.as_deref() == Some(RESUME_FLOW);
  let mut response = if resume && (!state.requires_craft_sign_in() || !may_resume(&headers, Some(&cookie_name))) {
    redirect(GUEST_PATH)
  } else {
    match finish_callback(&state, client, &headers, input, &oauth_state, binding, flow).await {
      Ok(response) => response,
      Err(_) if resume => redirect(GUEST_PATH),
      Err(_) => redirect("/login?craft=failed"),
    }
  };
  set_cookie_header(&mut response, &craft::cookie(&cookie_name, "", 0));
  response
}

// During a rolling upgrade, a browser can still hold an old, unversioned
// cookie for up to 15 minutes. Accept only one unambiguous legacy candidate.
// The database must still match its binding to this exact single-use state.
fn legacy_browser_cookie(headers: &HeaderMap) -> Option<String> {
  let mut candidate = None;
  for field in headers.get_all(header::COOKIE) {
    for pair in field.to_str().ok()?.split(';') {
      let Some((name, _)) = pair.trim().split_once('=') else { continue };
      let Some(suffix) = name.strip_prefix("__Host-tokencraft-shared-browser-") else { continue };
      if suffix.len() == 24 && suffix.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        if candidate.is_some() {
          return None;
        }
        candidate = Some(name.to_owned());
      }
    }
  }
  candidate
}

async fn callback_flow<'a>(
  state: &'a AppState,
  headers: &'a HeaderMap,
  input: &CraftCallback,
) -> ApiResult<(&'a CraftIdentity, String, &'a str, queries::BrowserFlow, String)> {
  let client = client(state)?;
  let oauth_state = input.state.as_ref().filter(|value| craft::is_handle(value))
    .ok_or_else(craft::invalid_session)?;
  let mut cookie_name = client.browser_cookie_name(oauth_state);
  if matches!(read_cookie(headers, &cookie_name), SessionCookie::Missing) {
    cookie_name = legacy_browser_cookie(headers).ok_or_else(craft::invalid_session)?;
  }
  let binding = required_cookie(headers, &cookie_name)?;
  let flow = queries::consume_browser_flow(
    &state.pool,
    &client.handle_digest(oauth_state),
    &client.handle_digest(binding),
  )
  .await?
  .ok_or_else(craft::invalid_session)?;
  Ok((client, oauth_state.clone(), binding, flow, cookie_name))
}

async fn finish_callback(
  state: &AppState,
  client: &CraftIdentity,
  headers: &HeaderMap,
  input: CraftCallback,
  oauth_state: &str,
  binding: &str,
  flow: queries::BrowserFlow,
) -> ApiResult<Response> {
  let code = input.code.as_deref()
    .filter(|value| !value.is_empty() && value.len() <= 2048 && input.error.is_none());
  if flow.return_to.as_deref() == Some(RESUME_FLOW) {
    let Some(code) = code else { return Ok(redirect(GUEST_PATH)) };
    let result = client.finish(oauth_state, code, binding).await?;
    if !result.linked {
      return Ok(redirect(GUEST_PATH));
    }
    let (_, cookie) = finish_session(state, headers, client, &result.sign_in, None).await?;
    return Ok(signed_in(state, redirect("/dashboard"), &cookie));
  }
  let Some(code) = code else {
    let status = match input.error.as_deref() {
      Some("access_denied") => "cancelled",
      Some("login_required" | "interaction_required" | "account_selection_required" | "consent_required") => "reauthenticate",
      _ => "failed",
    };
    return login_redirect(client, status, flow.return_to.as_deref(), None);
  };
  let result = client.finish(oauth_state, code, binding).await?;
  if let Some(proof) = flow.proof {
    return link_confirmation(state, client, &result.sign_in, &proof, flow.return_to.as_deref()).await;
  }
  let accepted_invitation = match flow.invitation_code.as_deref() {
    Some(code) => invitations::find_invitation_by_code(&state.pool, code).await?
      .filter(|invitation| invitation.revoked_at.is_none())
      .and_then(|invitation| invitation.accepted_by_user_id),
    None => None,
  };
  if !result.linked {
    let Some(identity) = result.provisioning else {
      return login_redirect(client, "needs-link", flow.return_to.as_deref(), None);
    };
    if let (Some(code), Some(recipient)) = (flow.invitation_code.as_deref(), accepted_invitation.as_ref()) {
      let receipt = queries::provision_receipt(&state.pool, &identity.principal_id).await?;
      if !receipt.is_some_and(|(_, user_id, redeemed_code)| user_id == recipient.as_str() && redeemed_code.as_deref() == Some(code)) {
        return Ok(redirect(&join_location(client, code)?));
      }
    }
    // Match the original issuer and subject verified by Craft Auth before offering a new profile.
    let subject = client.legacy_artcraft_subject(&identity.keycloak_subject)?;
    let proof = queries::provider_proof(&state.pool, "artcraft", &subject, identity.authenticated_at).await?;
    if let Some(proof) = proof {
      let destination = flow.invitation_code.as_deref().map(|code| join_location(client, code)).transpose()?;
      let return_to = destination.as_deref().or(flow.return_to.as_deref());
      let now = Utc::now();
      if !identity.authenticated_at.is_some_and(|time| {
        time > now - chrono::Duration::minutes(5) && time <= now + chrono::Duration::seconds(5)
      }) {
        return login_redirect(client, "reauthenticate", return_to, None);
      }
      return link_confirmation(state, client, &result.sign_in, &proof, return_to).await;
    }

    queries::save_provision_attempt(&state.pool, &client.handle_digest(&result.sign_in), &identity.principal_id,
      identity.verified_email.as_deref(), flow.invitation_code.as_deref(), flow.return_to.as_deref()).await?;
    let action = if flow.invitation_code.is_some() { "join" } else { "create" };
    let attempt = client.provision_attempt(&result.sign_in);
    let mut response = login_redirect(client, action, flow.return_to.as_deref(), Some(&attempt))?;
    set_cookie_header(&mut response, &craft::cookie(PROVISION_COOKIE, &result.sign_in, FLOW_SECONDS));
    return Ok(response);
  }
  let (user_id, cookie) = finish_session(state, headers, client, &result.sign_in, None).await?;
  let response = if let Some(code) = flow.invitation_code {
    if accepted_invitation.as_ref() == Some(&user_id) {
      redirect(WORKSPACE_DESTINATION)
    } else {
      redirect(&join_location(client, &code)?)
    }
  } else {
    redirect(flow.return_to.as_deref().unwrap_or("/dashboard"))
  };
  Ok(signed_in(state, response, &cookie))
}

async fn link_confirmation(
  state: &AppState,
  client: &CraftIdentity,
  sign_in: &str,
  proof: &queries::LocalProof,
  destination: Option<&str>,
) -> ApiResult<Response> {
  queries::save_confirmation(&state.pool, &client.handle_digest(sign_in), proof).await?;
  let mut response = login_redirect(client, "confirm", destination, None)?;
  set_cookie_header(&mut response, &craft::cookie(CONFIRM_COOKIE, sign_in, FLOW_SECONDS));
  Ok(response)
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ConfirmCraftLink {
  pub confirmed: bool,
}

#[derive(Serialize, ToSchema)]
pub struct CraftProvisioned {
  pub redirect_to: String,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ConfirmCraftProvision {
  pub confirmed: bool,
  pub attempt: String,
}

#[utoipa::path(post, path = "/v1/auth/craft/provision", tag = "auth", request_body = ConfirmCraftProvision,
  responses((status = 200, body = CraftProvisioned), (status = 401, description = "Sign-in expired"),
    (status = 403, description = "Invalid origin or unverified email"),
    (status = 409, description = "An existing profile requires ownership proof")))]
pub async fn craft_provision(
  State(state): State<AppState>,
  headers: HeaderMap,
  Json(input): Json<ConfirmCraftProvision>,
) -> ApiResult<Response> {
  let client = client(&state)?;
  client.require_origin(&headers)?;
  if !input.confirmed {
    return Err(ApiError::BadRequest("confirm creating a TokenCraft profile to continue".into()));
  }
  let sign_in = required_cookie(&headers, PROVISION_COOKIE)?;
  if !client.verify_provision_attempt(sign_in, &input.attempt) {
    return Err(craft::invalid_session());
  }
  let mut tx = state.pool.begin().await?;
  if !queries::on_writer(&mut *tx).await? {
    return Err(craft::unavailable());
  }
  let attempt = queries::provision_attempt(&mut *tx, &client.handle_digest(sign_in))
    .await?.ok_or_else(craft::invalid_session)?;
  queries::lock_provisioning(&mut *tx, &attempt.principal_id).await?;
  if let Some(operation) = queries::pending_provision_cancellation(&mut *tx, &attempt.principal_id).await? {
    client.cancel_provisioning(sign_in, &operation).await?;
    queries::finish_provision_cancellation(&mut *tx, &attempt.principal_id, &operation).await?;
  }
  let receipt = queries::provision_receipt(&mut *tx, &attempt.principal_id).await?;
  let (user, operation, redeemed_code) = match client.begin_provisioning(sign_in).await? {
    Provisioning::Linked { local_account_id } => {
      if receipt.as_ref().is_some_and(|(_, user, _)| user != &local_account_id) {
        return Err(craft::unavailable());
      }
      (local_account_id.parse().map_err(|_| craft::unavailable())?, None,
        receipt.and_then(|(_, _, code)| code))
    }
    Provisioning::Reserved { operation_id } => {
      let (user, redeemed_code) = if let Some((saved_operation, user, code)) = receipt {
        if saved_operation != operation_id {
          return Err(craft::unavailable());
        }
        (user.parse().map_err(|_| craft::unavailable())?, code)
      } else {
        let mut writes = tx.begin().await?;
        match create_shared_profile(&mut writes, &attempt, &req_meta(&headers)).await {
          Ok(user) => {
            queries::save_provision_receipt(&mut *writes, &attempt.principal_id, &operation_id, &user,
              attempt.invitation_code.as_deref()).await?;
            writes.commit().await?;
            (user, attempt.invitation_code.clone())
          }
          Err(error @ (ApiError::BadRequest(_) | ApiError::Conflict(_) | ApiError::Forbidden(_) | ApiError::NotFound(_))) => {
            writes.rollback().await?;
            // A durable intent prevents a concurrent retry from writing while a timed-out cancel may still run.
            queries::record_provision_cancellation(&mut *tx, &attempt.principal_id, &operation_id).await?;
            tx.commit().await?;
            client.cancel_provisioning(sign_in, &operation_id).await?;
            queries::finish_provision_cancellation(&state.pool, &attempt.principal_id, &operation_id).await?;
            return Err(error);
          }
          Err(error) => return Err(error),
        }
      };
      (user, Some(operation_id), redeemed_code)
    }
  };
  // A lost response after commit can be retried with the same receipt, even on a new sign-in.
  tx.commit().await?;
  if let Some(operation) = operation {
    client.complete_provisioning(sign_in, &operation, &user).await?;
  }
  let (_, cookie) = finish_session(&state, &headers, client, sign_in, Some(&user)).await?;
  let redirect_to = match (attempt.invitation_code.as_deref(), redeemed_code.as_deref()) {
    (Some(requested), redeemed) if Some(requested) != redeemed => join_location(client, requested)?,
    (_, Some(_)) => WORKSPACE_DESTINATION.into(),
    _ => attempt.return_to.unwrap_or_else(|| "/dashboard".into()),
  };
  Ok(signed_in(
    &state,
    private_response(Json(CraftProvisioned { redirect_to }).into_response()),
    &cookie,
  ))
}

fn join_location(client: &CraftIdentity, code: &str) -> ApiResult<String> {
  let mut join = reqwest::Url::parse(&client.callback_uri("/join")).map_err(|_| craft::unavailable())?;
  join.query_pairs_mut().append_pair("code", code);
  let query = join.query().ok_or_else(craft::unavailable)?;
  Ok(format!("/join?{query}"))
}

async fn create_shared_profile(
  tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
  attempt: &queries::ProvisionAttempt,
  meta: &ReqMeta,
) -> ApiResult<UserId> {
  let email = attempt.verified_email.as_deref()
    .ok_or_else(|| ApiError::Forbidden("verify your email in Craft ID, then sign in again".into()))?;
  let canonical = canonicalize(email);
  let invitation = match attempt.invitation_code.as_deref() {
    Some(code) => {
      let invitation = resolve_invitation_code(tx, code).await?;
      if invitation.email != canonical {
        return Err(ApiError::BadRequest("this invitation was issued to a different email address".into()));
      }
      Some(invitation)
    }
    None => None,
  };
  let user = users::create_user(&mut **tx, users::NewUser {
    email: canonical,
    email_clean: canonicalize_clean(email),
    email_original: email.to_string(),
    password_hash: None,
    display_name: None,
    email_verified_at: Some(Utc::now()),
  }).await.map_err(|error| {
    if unique_constraint(&error, "users_email_key") {
      ApiError::Conflict("a TokenCraft profile already uses this email. Connect your existing profile to continue.".into())
    } else {
      error.into()
    }
  })?;
  provision_signup_membership(tx, &user, invitation.as_ref(), meta).await?;
  queries::record_account(&mut **tx, &user.id).await?;
  Ok(user.id)
}

#[utoipa::path(post, path = "/v1/auth/craft/confirm", tag = "auth", request_body = ConfirmCraftLink,
  responses((status = 204, description = "Existing profile linked"), (status = 401, description = "Proof expired"),
    (status = 403, description = "Invalid origin or stale proof"), (status = 409, description = "Profile needs review")))]
pub async fn craft_confirm(
  State(state): State<AppState>,
  headers: HeaderMap,
  Json(input): Json<ConfirmCraftLink>,
) -> ApiResult<Response> {
  let client = client(&state)?;
  client.require_origin(&headers)?;
  if !input.confirmed {
    return Err(ApiError::BadRequest(
      "confirm the account connection to continue".into(),
    ));
  }
  let sign_in = required_cookie(&headers, CONFIRM_COOKIE)?;
  let digest = client.handle_digest(sign_in);
  let proof = queries::confirmation(&state.pool, &digest)
    .await?
    .ok_or_else(craft::invalid_session)?;
  let user: UserId = proof
    .local_user_id
    .parse()
    .map_err(|_| craft::unavailable())?;
  let mut tx = state.pool.begin().await?;
  if !queries::lock_current_proof(&mut tx, &proof).await? {
    return Err(invalid_proof());
  }
  // Hold the current native proof through the bounded, idempotent remote link.
  client
    .link(sign_in, &user, proof.local_authenticated_at)
    .await?;
  if queries::record_account(&mut *tx, &user).await? {
    sessions::revoke_all_sessions(&mut *tx, &user).await?;
  }
  tx.commit().await?;
  let (_, cookie) = finish_session(&state, &headers, client, sign_in, Some(&user)).await?;
  queries::consume_confirmation(&state.pool, &digest).await?;
  Ok(signed_in(
    &state,
    private_response(StatusCode::NO_CONTENT.into_response()),
    &cookie,
  ))
}

async fn finish_session(
  state: &AppState,
  headers: &HeaderMap,
  client: &CraftIdentity,
  sign_in: &str,
  expected: Option<&UserId>,
) -> ApiResult<(UserId, String)> {
  let issued = client.issue(sign_in).await?;
  let result = async {
    let id: UserId = issued
      .local_account_id
      .parse()
      .map_err(|_| craft::unavailable())?;
    if expected.is_some_and(|expected| expected != &id) {
      return Err(craft::invalid_session());
    }
    let meta = req_meta(headers);
    let mut tx = state.pool.begin().await?;
    let user = users::lock_user_for_sign_in(&mut tx, &id)
      .await?
      .ok_or_else(craft::invalid_session)?;
    if queries::record_account(&mut *tx, &id).await? {
      sessions::revoke_all_sessions(&mut *tx, &id).await?;
    }
    let session = sessions::create_session(
      &mut *tx,
      sessions::NewSession {
        user_id: &id,
        expires_at: issued.expires_at,
        ip: meta.ip.as_deref(),
        user_agent: meta.user_agent.as_deref(),
        device: None,
        impersonator_user_id: None,
        created_via: enums::SessionCreationType::SsoLogin,
      },
    )
    .await?;
    queries::attach_session(
      &mut *tx,
      &client.handle_digest(&issued.session),
      &session.id,
      user.session_version,
      issued.expires_at,
    )
    .await?;
    tx.commit().await?;
    if let SessionCookie::Token(prior) = craft::opaque_cookie(headers, SESSION_COOKIE) {
      if prior != issued.session {
        client.revoke(prior).await?;
      }
    }
    let age = (issued.expires_at - Utc::now()).num_seconds().min(craft::BROWSER_MAX_AGE);
    if age <= 0 {
      return Err(craft::invalid_session());
    }
    Ok((id, craft::cookie(SESSION_COOKIE, &issued.session, age)))
  }
  .await;
  if result.is_err() {
    let _ = client.revoke(&issued.session).await;
  }
  result
}

fn client(state: &AppState) -> ApiResult<&CraftIdentity> {
  state
    .craft_identity
    .as_deref()
    .ok_or_else(craft::unavailable)
}

fn required_cookie<'a>(headers: &'a HeaderMap, name: &str) -> ApiResult<&'a str> {
  match craft::opaque_cookie(headers, name) {
    SessionCookie::Token(value) => Ok(value),
    _ => Err(craft::invalid_session()),
  }
}

fn signed_in(state: &AppState, mut response: Response, cookie: &str) -> Response {
  set_cookie_header(&mut response, cookie);
  set_cookie_header(&mut response, &craft::cookie(craft::SIGNED_OUT_COOKIE, "", 0));
  set_cookie_header(&mut response, &craft::cookie(CONFIRM_COOKIE, "", 0));
  set_cookie_header(&mut response, &craft::cookie(PROVISION_COOKIE, "", 0));
  set_cookie_header(
    &mut response,
    &clear_cookie(&state.cookie_domain, state.cookie_secure),
  );
  response
}

fn return_path(client: &CraftIdentity, path: &str) -> ApiResult<String> {
  let invalid = || ApiError::BadRequest("Choose a TokenCraft page to return to.".into());
  if path.len() > 2048 || !path.starts_with('/') || path.starts_with("//")
    || path.contains('\\') || path.chars().any(char::is_control)
  {
    return Err(invalid());
  }
  let origin = reqwest::Url::parse(&client.callback_uri("/")).map_err(|_| craft::unavailable())?;
  let url = origin.join(path).map_err(|_| invalid())?;
  if url.origin() != origin.origin() || url.path().starts_with("//") {
    return Err(invalid());
  }
  let mut normalized = url.path().to_owned();
  if let Some(query) = url.query() {
    normalized.push('?');
    normalized.push_str(query);
  }
  if let Some(fragment) = url.fragment() {
    normalized.push('#');
    normalized.push_str(fragment);
  }
  if normalized.len() > 2048 {
    return Err(invalid());
  }
  Ok(normalized)
}

fn login_redirect(
  client: &CraftIdentity, action: &str, return_to: Option<&str>, attempt: Option<&str>,
) -> ApiResult<Response> {
  let mut url = reqwest::Url::parse(&client.callback_uri("/login")).map_err(|_| craft::unavailable())?;
  {
    let mut query = url.query_pairs_mut();
    query.append_pair("craft", action);
    if let Some(attempt) = attempt {
      query.append_pair("attempt", attempt);
    }
    if let Some(path) = return_to {
      query.append_pair("redirect_to", path);
    }
  }
  Ok(redirect(&format!("/login?{}", url.query().ok_or_else(craft::unavailable)?)))
}

fn redirect(path: &str) -> Response {
  private_response(
    (
      StatusCode::SEE_OTHER,
      [(header::LOCATION, HeaderValue::from_str(path)
        .unwrap_or_else(|_| HeaderValue::from_static("/login?craft=failed")))],
    )
      .into_response(),
  )
}

fn private_response(mut response: Response) -> Response {
  response
    .headers_mut()
    .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
  response.headers_mut().insert(
    header::REFERRER_POLICY,
    HeaderValue::from_static("no-referrer"),
  );
  response
}

fn invalid_proof() -> ApiError {
  ApiError::Unauthorized("sign in to your TokenCraft account again".into())
}
