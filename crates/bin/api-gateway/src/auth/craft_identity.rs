use std::io::Read;
use std::time::Duration;

use anyhow::Context;

use axum::http::HeaderMap;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{DateTime, SecondsFormat, Utc};
use ids::UserId;
use reqwest::{Certificate, Client, StatusCode, Url};
use ring::hmac;
use serde::{de::DeserializeOwned, Deserialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

use super::cookie::{read_cookie, SessionCookie};
use super::google::GoogleProofAuth;
use crate::error::{ApiError, ApiResult};

pub(crate) const SESSION_COOKIE: &str = "__Host-tokencraft-shared";
// Craft Auth still checks idle expiry and revocation on use.
pub(crate) const BROWSER_MAX_AGE: i64 = 30 * 24 * 60 * 60;
pub(crate) const SIGNED_OUT_COOKIE: &str = "__Host-tokencraft-signed-out";
pub(crate) const CONFIRM_COOKIE: &str = "__Host-tokencraft-shared-confirm";
pub(crate) const PROVISION_COOKIE: &str = "__Host-tokencraft-shared-provision";
pub(crate) const GITHUB_PROOF_COOKIE: &str = "__Host-tokencraft-github-proof";
pub(crate) const GOOGLE_PROOF_COOKIE: &str = "__Host-tokencraft-google-proof";
pub(crate) const CALLBACK: &str = "/v1/auth/craft/callback";
pub(crate) const GITHUB_CALLBACK: &str = "/v1/auth/craft/github/callback";
pub(crate) const GOOGLE_CALLBACK: &str = "/v1/auth/craft/google/callback";
pub(crate) const FLOW_SECONDS: i64 = 300;
const MAX_SIGN_IN_SECONDS: i64 = 900;
const WORKER_RELAY_ORIGIN: &str = "http://tokencraft-craft-auth.invalid";

pub struct CraftIdentity {
  http: Client,
  api: Url,
  issuer: Url,
  secret: Option<String>,
  origin: String,
  lookup_key: hmac::Key,
  provision_key: hmac::Key,
  browser_cookie_key: hmac::Key,
  pub(crate) legacy_artcraft_portal: Option<Url>,
  pub(crate) legacy_google: Option<GoogleProofAuth>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrowserStart {
  authorization_url: String,
  browser_binding: String,
  expires_in: i64,
}

pub(crate) enum BrowserAction {
  SignIn { fresh: bool },
  Register,
  Link,
}

pub(crate) struct BrowserFlow {
  pub authorization_url: String,
  pub state: String,
  pub binding: String,
  pub lifetime: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct BrowserFinish {
  pub sign_in: String,
  pub linked: bool,
  pub provisioning: Option<ProvisioningIdentity>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ProvisioningIdentity {
  pub principal_id: String,
  pub verified_email: Option<String>,
  pub keycloak_subject: String,
  pub authenticated_at: Option<DateTime<Utc>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", untagged)]
pub(crate) enum Provisioning {
  Linked {
    #[serde(rename = "localAccountId")]
    local_account_id: String,
  },
  Reserved {
    #[serde(rename = "operationId")]
    operation_id: String,
  },
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct IssuedSession {
  pub session: String,
  pub local_account_id: String,
  pub expires_at: DateTime<Utc>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LocalAccount {
  local_account_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionAccount {
  #[serde(default)]
  appearance: serde_json::Value,
  #[serde(default)]
  appearance_mode: serde_json::Value,
  handle: Option<String>,
  profile: Option<SessionProfile>,
  local_account_id: String,
  craft_user_id: Option<String>,
  preferred_locale: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SessionProfile {
  display_name: Option<String>,
  picture: Option<String>,
}

#[derive(Clone, Debug, serde::Serialize, utoipa::ToSchema)]
pub struct CraftProfile {
  pub handle: Option<String>,
  pub picture: Option<String>,
  pub display_name: Option<String>,
}

#[derive(Clone, Debug, serde::Serialize, utoipa::ToSchema)]
pub struct CraftAppearance {
  pub artwork_style: String,
  pub primary_color: Option<String>,
  pub secondary_color: Option<String>,
  pub mode: Option<String>,
}

impl SessionAccount {
  fn appearance(&self) -> Option<CraftAppearance> {
    let field = |key: &str| self.appearance[key].as_str();
    let color = |key: &str| field(key).filter(|hex| hex.len() == 7 && hex.starts_with('#')
      && hex.bytes().skip(1).all(|b| b.is_ascii_hexdigit())).map(str::to_owned);
    Some(CraftAppearance {
      artwork_style: field("artwork_style").filter(|v| matches!(*v, "fold" | "blueprint"))?.to_owned(),
      primary_color: color("primary_color"),
      secondary_color: color("secondary_color"),
      mode: self.appearance_mode.as_str().filter(|v| matches!(*v, "dark" | "light" | "system")).map(str::to_owned),
    })
  }

  fn profile(self, issuer: &str) -> Option<CraftProfile> {
    let profile = self.profile?;
    let prefix = format!("{issuer}/picture/");
    Some(CraftProfile {
      handle: self.handle.filter(|v| (1..=48).contains(&v.len())
        && v.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))),
      picture: profile.picture.filter(|url| url.strip_prefix(&prefix).is_some_and(is_handle)),
      display_name: profile.display_name.filter(|s| !s.trim().is_empty() && s.chars().count() <= 80),
    })
  }
}

impl CraftIdentity {
  pub(crate) fn from_env(cfg: &config::Config) -> anyhow::Result<Option<Self>> {
    use std::env::var_os;
    let trust = var_os("TOKENCRAFT_CRAFT_IDENTITY_CA_FILE");
    let (api, issuer, secret) = match (
      var_os("TOKENCRAFT_CRAFT_IDENTITY_ORIGIN"),
      var_os("TOKENCRAFT_CRAFT_IDENTITY_ISSUER"),
      var_os("TOKENCRAFT_CRAFT_IDENTITY_SECRET"),
    ) {
      (None, None, None) => {
        anyhow::ensure!(trust.is_none(), "TOKENCRAFT_CRAFT_IDENTITY_CA_FILE requires Craft Auth configuration");
        return Ok(None);
      }
      (Some(api), Some(issuer), secret) => (api, issuer, secret),
      _ => anyhow::bail!("set the Craft Auth origin and issuer"),
    };
    let read = |value: std::ffi::OsString| {
      value
        .into_string()
        .map_err(|_| anyhow::anyhow!("invalid TOKENCRAFT_CRAFT_IDENTITY setting"))
    };
    let local = cfg.environment.is_dev();
    let ca_bundle = trust.map(|path| -> anyhow::Result<Vec<u8>> {
      let mut pem = Vec::new();
      std::fs::File::open(path).context("open TOKENCRAFT_CRAFT_IDENTITY_CA_FILE")?
        .take(65_537).read_to_end(&mut pem)?;
      anyhow::ensure!(pem.len() <= 65_536, "Craft Auth CA file exceeds 64 KiB");
      Ok(pem)
    }).transpose()?;
    let mut config = Self::new_with_ca(
      &read(api)?,
      &read(issuer)?,
      secret.map(read).transpose()?,
      &cfg.app_base_url,
      &cfg.session_secret,
      local,
      ca_bundle.as_deref(),
    )?;
    if let Some(portal) = var_os("TOKENCRAFT_ARTCRAFT_PORTAL_URL") {
      let mut url = trusted_url(&read(portal)?, local)?;
      anyhow::ensure!(url.path() == "/auth/craft", "TOKENCRAFT_ARTCRAFT_PORTAL_URL must end in /auth/craft");
      url.query_pairs_mut().append_pair("continue", "tokencraft");
      config.legacy_artcraft_portal = Some(url);
    }
    match (var_os("TOKENCRAFT_LEGACY_GOOGLE_CLIENT_ID"), var_os("TOKENCRAFT_LEGACY_GOOGLE_CLIENT_SECRET")) {
      (None, None) => {}
      (Some(id), Some(secret)) => config = config.with_legacy_google(GoogleProofAuth::new(read(id)?, read(secret)?)?),
      _ => anyhow::bail!("set both TOKENCRAFT_LEGACY_GOOGLE OAuth credentials"),
    }
    Ok(Some(config))
  }

  pub fn new(
    api: &str,
    issuer: &str,
    secret: String,
    origin: &str,
    session_secret: &str,
    local: bool,
  ) -> anyhow::Result<Self> {
    Self::new_with_ca(api, issuer, Some(secret), origin, session_secret, local, None)
  }

  fn new_with_ca(
    api: &str,
    issuer: &str,
    secret: Option<String>,
    origin: &str,
    session_secret: &str,
    local: bool,
    ca_bundle: Option<&[u8]>,
  ) -> anyhow::Result<Self> {
    let api = if api == WORKER_RELAY_ORIGIN && secret.is_none() {
      Url::parse(WORKER_RELAY_ORIGIN)?
    } else {
      anyhow::ensure!(secret.as_deref().is_some_and(is_handle), "invalid Craft Auth product secret");
      trusted_url(api, local)?
    };
    let issuer = trusted_url(issuer, local)?;
    let app = trusted_url(origin, local)?;
    anyhow::ensure!(
      api.path() == "/" && app.path() == "/" && !issuer.path().ends_with('/'),
      "invalid Craft Auth origin or issuer"
    );
    let mut http = Client::builder()
      .redirect(reqwest::redirect::Policy::none())
      .no_proxy()
      .connect_timeout(Duration::from_millis(750))
      .timeout(Duration::from_secs(2));
    if let Some(pem) = ca_bundle {
      anyhow::ensure!(api.scheme() == "https", "Craft Auth CA requires an HTTPS origin");
      let certificates = Certificate::from_pem_bundle(pem).context("decode Craft Auth CA file")?;
      anyhow::ensure!(!certificates.is_empty(), "Craft Auth CA file must contain a certificate");
      http = http.tls_built_in_root_certs(false);
      for certificate in certificates {
        http = http.add_root_certificate(certificate);
      }
    }
    let root = hmac::Key::new(hmac::HMAC_SHA256, session_secret.as_bytes());
    let derive = |domain: &[u8]| hmac::Key::new(hmac::HMAC_SHA256, hmac::sign(&root, domain).as_ref());
    Ok(Self {
      http: http.build()?,
      api,
      issuer,
      secret,
      origin: app.origin().ascii_serialization(),
      lookup_key: derive(b"tokencraft/craft-identity/lookup/v1"),
      provision_key: derive(b"tokencraft/craft-identity/consent/v1"),
      browser_cookie_key: derive(b"tokencraft/craft-identity/browser-cookie/v1"),
      legacy_artcraft_portal: None,
      legacy_google: None,
    })
  }

  pub fn with_legacy_google(mut self, verifier: GoogleProofAuth) -> Self {
    self.legacy_google = Some(verifier);
    self
  }

  pub(crate) fn handle_digest(&self, handle: &str) -> [u8; 32] {
    let mut digest = [0; 32];
    digest.copy_from_slice(hmac::sign(&self.lookup_key, handle.as_bytes()).as_ref());
    digest
  }

  pub(crate) fn browser_cookie_name(&self, state: &str) -> String {
    let tag = hmac::sign(&self.browser_cookie_key, state.as_bytes());
    format!("__Host-tokencraft-shared-browser-v2-{}", hex::encode(&tag.as_ref()[..12]))
  }

  pub(crate) fn provision_attempt(&self, handle: &str) -> String {
    URL_SAFE_NO_PAD.encode(hmac::sign(&self.provision_key, handle.as_bytes()).as_ref())
  }

  pub(crate) fn verify_provision_attempt(&self, handle: &str, attempt: &str) -> bool {
    attempt.len() == 43 && URL_SAFE_NO_PAD.decode(attempt).is_ok_and(|tag| {
      hmac::verify(&self.provision_key, handle.as_bytes(), &tag).is_ok()
    })
  }

  pub(crate) fn require_origin(&self, headers: &HeaderMap) -> ApiResult<()> {
    let mut origins = headers.get_all(axum::http::header::ORIGIN).iter();
    if origins.next().and_then(|value| value.to_str().ok()) != Some(self.origin.as_str())
      || origins.next().is_some()
    {
      return Err(ApiError::Forbidden(
        "this request must come from TokenCraft".into(),
      ));
    }
    Ok(())
  }

  pub(crate) fn callback_uri(&self, path: &str) -> String {
    format!("{}{path}", self.origin)
  }

  async fn call<T: DeserializeOwned>(&self, route: &str, input: Value) -> ApiResult<T> {
    let url = self
      .api
      .join(&format!("v1/products/tokencraft/{route}"))
      .map_err(|_| unavailable())?;
    let mut request = self.http.post(url).json(&input);
    if let Some(secret) = &self.secret {
      request = request.bearer_auth(secret);
    }
    let mut response = request.send().await.map_err(|_| unavailable())?;
    let status = response.status();
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| unavailable())? {
      if body.len() + chunk.len() > 24 * 1024 {
        return Err(unavailable());
      }
      body.extend_from_slice(&chunk);
    }
    if status != StatusCode::OK {
      let value: Value = serde_json::from_slice(&body).map_err(|_| unavailable())?;
      return Err(match (status, value.get("error").and_then(Value::as_str)) {
        (StatusCode::UNAUTHORIZED, Some("invalid_session")) => invalid_session(),
        (StatusCode::BAD_REQUEST, Some("unknown_enterprise_organization")) => {
          ApiError::BadRequest("Use the domain your organization provided.".into())
        }
        (StatusCode::FORBIDDEN, Some("recent_proof_required")) => {
          ApiError::Forbidden("sign in to both accounts again".into())
        }
        (StatusCode::CONFLICT, code) => {
          let message = "This account needs review before it can be connected.";
          let reference = value.get("reviewReference").and_then(Value::as_str).filter(|reference| {
            code == Some("account_conflict") && reference.len() == 36
              && reference.split('-').zip([8, 4, 4, 4, 12]).all(|(part, size)| {
                part.len() == size && part.bytes().all(|byte| byte.is_ascii_hexdigit())
              })
          });
          ApiError::Conflict(match reference {
            Some(reference) => format!("{message} Share review reference {reference} with TokenCraft support."),
            None => message.into(),
          })
        }
        _ => unavailable(),
      });
    }
    serde_json::from_slice(&body).map_err(|_| unavailable())
  }

  pub(crate) async fn supports_enterprise_sso(&self) -> ApiResult<bool> {
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Options {
      enterprise_sso: bool,
    }
    self.call::<Options>("browser/options", json!({})).await.map(|options| options.enterprise_sso)
  }

  pub(crate) async fn start(&self, action: BrowserAction, organization: Option<&str>) -> ApiResult<BrowserFlow> {
    let fresh = matches!(action, BrowserAction::SignIn { fresh: true } | BrowserAction::Link);
    let mut input = match action {
      BrowserAction::SignIn { fresh } => json!({ "intent": "sign-in", "reauthenticate": fresh }),
      BrowserAction::Register => json!({ "intent": "register" }),
      // Linking has its own short proof window, even when ordinary sign-in allows longer.
      BrowserAction::Link => json!({ "reauthenticate": true }),
    };
    if let Some(organization) = organization {
      if organization.len() > 255 {
        return Err(ApiError::BadRequest("Use the domain your organization provided.".into()));
      }
      input["organization"] = json!(organization);
    }
    let result: BrowserStart = self
      .call("browser/start", input)
      .await?;
    let url = Url::parse(&result.authorization_url).map_err(|_| unavailable())?;
    let callback = format!("{}{CALLBACK}", self.origin);
    let values = |name: &str| {
      url
        .query_pairs()
        .filter_map(|(key, value)| (key == name).then_some(value))
        .collect::<Vec<_>>()
    };
    let state = values("state");
    let challenge = values("code_challenge");
    let nonce = values("nonce");
    if url.origin() != self.issuer.origin()
      || url.authority().contains('@')
      || url.fragment().is_some()
      || url.path() != format!("{}/protocol/openid-connect/auth", self.issuer.path())
      || values("redirect_uri") != [callback.as_str()]
      || values("response_type") != ["code"]
      || values("code_challenge_method") != ["S256"]
      || challenge.len() != 1 || !is_handle(&challenge[0])
      || nonce.len() != 1 || !is_handle(&nonce[0])
      || (matches!(action, BrowserAction::Register) && values("prompt") != ["create"])
      || (fresh && (values("prompt") != ["login"] || values("max_age") != ["0"]))
      || !(1..=MAX_SIGN_IN_SECONDS).contains(&result.expires_in)
      || state.len() != 1
      || !is_handle(&state[0])
      || !is_handle(&result.browser_binding)
    {
      return Err(unavailable());
    }
    let lifetime = if matches!(action, BrowserAction::SignIn { .. }) && organization.is_none() {
      result.expires_in
    } else {
      result.expires_in.min(FLOW_SECONDS)
    };
    Ok(BrowserFlow {
      authorization_url: url.to_string(),
      state: state[0].to_string(),
      binding: result.browser_binding,
      lifetime,
    })
  }

  pub(crate) fn sign_in_methods_url(&self) -> String {
    format!("{}/account/credentials", self.issuer.as_str())
  }

  pub(crate) fn legacy_artcraft_subject(&self, subject: &str) -> ApiResult<String> {
    if subject.is_empty() || subject.len() > 255 || !subject.bytes().all(|byte| byte.is_ascii_graphic()) {
      return Err(unavailable());
    }
    Ok(format!("{}#{subject}", self.issuer))
  }

  pub(crate) async fn finish(
    &self,
    state: &str,
    code: &str,
    binding: &str,
  ) -> ApiResult<BrowserFinish> {
    let result: BrowserFinish = self
      .call(
        "browser/finish",
        json!({ "state": state, "code": code, "browserBinding": binding }),
      )
      .await?;
    if !is_handle(&result.sign_in) {
      return Err(unavailable());
    }
    Ok(result)
  }

  pub(crate) async fn linked(&self, user: &UserId) -> ApiResult<bool> {
    #[derive(Deserialize)]
    struct LinkStatus {
      linked: bool,
    }
    let result: LinkStatus = self
      .call(
        "account-links/status",
        json!({ "localAccountId": user.as_str() }),
      )
      .await?;
    Ok(result.linked)
  }

  pub(crate) async fn begin_provisioning(&self, sign_in: &str) -> ApiResult<Provisioning> {
    self.call("provisioning/begin", json!({ "signIn": sign_in })).await
  }

  pub(crate) async fn cancel_provisioning(&self, sign_in: &str, operation: &str) -> ApiResult<()> {
    let _: Value = self.call("provisioning/cancel", json!({ "signIn": sign_in, "operationId": operation })).await?;
    Ok(())
  }

  pub(crate) async fn complete_provisioning(&self, sign_in: &str, operation: &str, user: &UserId) -> ApiResult<()> {
    let result: LocalAccount = self.call("provisioning/complete", json!({
      "signIn": sign_in, "operationId": operation, "localAccountId": user.as_str(),
    })).await?;
    if result.local_account_id != user.as_str() {
      return Err(unavailable());
    }
    Ok(())
  }

  pub(crate) async fn link(
    &self,
    sign_in: &str,
    user: &UserId,
    authenticated_at: DateTime<Utc>,
  ) -> ApiResult<()> {
    let result: LocalAccount = self.call("account-links", json!({
          "signIn": sign_in, "localAccountId": user.as_str(),
          "localAuthenticatedAt": authenticated_at.to_rfc3339_opts(SecondsFormat::Millis, true), "confirmed": true,
    })).await?;
    if result.local_account_id != user.as_str() {
      return Err(unavailable());
    }
    Ok(())
  }

  pub(crate) async fn issue(&self, sign_in: &str) -> ApiResult<IssuedSession> {
    let result: IssuedSession = self
      .call("sessions/issue", json!({ "signIn": sign_in }))
      .await?;
    if !is_handle(&result.session)
      || result.expires_at <= Utc::now()
      || result.local_account_id.parse::<UserId>().is_err()
    {
      return Err(unavailable());
    }
    Ok(result)
  }

  pub(crate) async fn check(&self, session: &str, include_appearance: bool) -> ApiResult<(UserId, Option<String>, Option<String>, Option<CraftProfile>, Option<CraftAppearance>)> {
    let mut request = json!({ "session": session });
    if include_appearance { request["includeAppearance"] = json!(true); }
    let mut result: SessionAccount = self
      .call("sessions/check", request)
      .await?;
    if result.craft_user_id.as_ref().is_some_and(|id| !id_core::is_crockford_id(id, "usr")) {
      return Err(unavailable());
    }
    let appearance = result.appearance();
    Ok((result.local_account_id.parse().map_err(|_| unavailable())?, result.craft_user_id.take(),
      result.preferred_locale.take(), result.profile(self.issuer.as_str()), appearance))
  }

  pub(crate) async fn set_language(&self, session: &str, user: &UserId, language: &serde_json::Value) -> ApiResult<()> {
    let receipt: serde_json::Value = self.call("account-settings/language", json!({
      "session": session, "preferredLocale": language,
    })).await?;
    if receipt["localAccountId"].as_str() != Some(user.to_string().as_str())
      || receipt.get("preferredLocale") != Some(language)
    {
      return Err(unavailable());
    }
    Ok(())
  }

  pub(crate) async fn revoke(&self, session: &str) -> ApiResult<()> {
    #[derive(Deserialize)]
    struct Revocation { revoked: bool }

    let receipt: Revocation = self
      .call("sessions/revoke", json!({ "session": session }))
      .await
      .map_err(|_| unavailable())?;
    if !receipt.revoked {
      return Err(unavailable());
    }
    Ok(())
  }
}

fn trusted_url(input: &str, local: bool) -> anyhow::Result<Url> {
  let url = Url::parse(input).map_err(|_| anyhow::anyhow!("invalid Craft Auth URL"))?;
  let secure = url.scheme() == "https"
    || (local
      && url.scheme() == "http"
      && matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")));
  anyhow::ensure!(
    secure
      && !url.authority().contains('@')
      && url.query().is_none()
      && url.fragment().is_none(),
    "Craft Auth URLs require HTTPS and must omit credentials, queries, and fragments"
  );
  Ok(url)
}

pub(crate) fn new_handle() -> String {
  URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>())
}

pub(crate) fn new_pkce_pair() -> (String, String) {
  let verifier = new_handle();
  // S256 hashes the ASCII verifier as specified by PKCE.
  let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
  (verifier, challenge)
}

pub(crate) fn is_handle(handle: &str) -> bool {
  handle.len() == 43
    && URL_SAFE_NO_PAD
      .decode(handle)
      .is_ok_and(|value| value.len() == 32)
}

pub(crate) fn opaque_cookie<'a>(headers: &'a HeaderMap, name: &str) -> SessionCookie<'a> {
  match read_cookie(headers, name) {
    SessionCookie::Token(token) if !is_handle(token) => SessionCookie::Invalid,
    cookie => cookie,
  }
}

pub(crate) fn cookie(name: &str, value: &str, age: i64) -> String {
  format!("{name}={value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age={age}")
}

pub(crate) fn unavailable() -> ApiError {
  ApiError::ServiceUnavailable("Craft ID is temporarily unavailable".into())
}

pub(crate) fn invalid_session() -> ApiError {
  ApiError::Unauthorized("invalid session".into())
}

#[cfg(test)]
mod tests {
  use super::{new_handle, trusted_url, CraftIdentity, Engine, URL_SAFE_NO_PAD, WORKER_RELAY_ORIGIN};

  #[test]
  fn only_the_worker_relay_can_omit_the_product_secret() {
    let client = |api, secret| CraftIdentity::new_with_ca(
      api, "https://identity.fixture.test/realms/example", secret,
      "https://tokencraft.fixture.test", "fixture", false, None,
    );
    assert!(client(WORKER_RELAY_ORIGIN, None).is_ok());
    assert!(client("https://craft-auth.fixture.test", None).is_err());
    assert!(client("http://other.fixture.test", None).is_err());
    assert!(client(WORKER_RELAY_ORIGIN, Some(new_handle())).is_err());
  }

  #[test]
  fn session_picture_is_bounded_to_the_exact_issuer() {
    let issuer = "https://auth.craft.ing/realms/artcraft";
    let key = new_handle();
    let check = |url: String| {
      let account: super::SessionAccount = serde_json::from_value(serde_json::json!({
        "localAccountId":"fixture", "handle":"river", "profile":{"displayName":"River","picture":url}
      })).unwrap();
      account.profile(issuer).unwrap().picture
    };
    let valid = format!("{issuer}/picture/{key}");
    assert_eq!(check(valid.clone()), Some(valid));
    assert_eq!(check(format!("https://elsewhere.test/picture/{key}")), None);
    assert_eq!(check(format!("{issuer}/picture/{key}?redirect=1")), None);
  }

  #[test]
  fn rejects_userinfo_in_configured_identity_urls() {
    assert!(trusted_url("https://craft-auth.fixture.test:8443", false).is_ok());
    assert!(trusted_url("https://fixture@craft-auth.fixture.test:8443", false).is_err());
    assert!(trusted_url("https://:fixture@craft-auth.fixture.test:8443", false).is_err());
  }

  #[test]
  fn consent_attempts_are_bound_to_the_handle_and_separate_from_lookups() {
    let configure = |session_secret| CraftIdentity::new(
      "https://craft-auth.fixture.test", "https://login.fixture.test/realms/craft",
      new_handle(), "https://console.fixture.test", session_secret, false,
    ).unwrap();
    let client = configure("fixture-session-secret");
    let peer = configure("fixture-session-secret");
    let handle = new_handle();
    let attempt = client.provision_attempt(&handle);
    assert!(peer.verify_provision_attempt(&handle, &attempt));
    assert!(!peer.verify_provision_attempt(&new_handle(), &attempt));
    assert!(!configure("different-fixture-key").verify_provision_attempt(&handle, &attempt));
    assert_ne!(client.handle_digest(&handle).as_slice(), URL_SAFE_NO_PAD.decode(attempt).unwrap());
    assert_eq!(client.handle_digest(&handle), peer.handle_digest(&handle));
  }

  #[test]
  fn rejects_missing_certificates_and_plaintext_origins_when_a_private_ca_is_configured() {
    let configure = |api, ca| {
      CraftIdentity::new_with_ca(api, "https://auth-staging.example/realms/craft-staging",
        Some(new_handle()), "https://tokencraft-staging.example", "fixture-session-secret", true, Some(ca))
    };
    let error = configure("https://craft-auth-staging.example", b"").err().expect("empty bundle");
    assert!(error.to_string().contains("must contain a certificate"));
    let error = configure("http://localhost:8443", b"").err().expect("plaintext origin");
    assert!(error.to_string().contains("requires an HTTPS origin"));
  }
}
