use std::sync::Arc;

use axum::{
    extract::{Extension, Form, OriginalUri, Query, State},
    http::{HeaderMap, HeaderValue, Uri, header},
    response::{Html, IntoResponse, Redirect, Response},
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::Utc;
use db_queries::{gateway_inference_apps as db, gateway_projects};
use enums::AuditEvent;
use rand::{RngCore, rngs::OsRng};
use reqwest::Url;
use ring::{digest, hmac};
use serde::{Deserialize, Serialize};
use utoipa::IntoParams;

use super::{Settings, callback, direct_session, unknown_app};
use super::super::{
    access::{lock_browser_account_admin, lock_browser_subject, parse_id, recheck_browser_account_admin},
    projects::audit,
};
use crate::{auth::service::sha256_hex, error::{ApiError, ApiResult}, middleware::AuthContext, state::AppState};

pub(super) const PATH: &str = "/inference/oauth/authorize";
const TICKET_SECONDS: i64 = 600;

#[derive(Deserialize, Serialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(in crate::gateway_demo) struct Authorization {
    response_type: String,
    client_id: String,
    redirect_uri: String,
    state: String,
    code_challenge: String,
    code_challenge_method: String,
}

impl Authorization {
    async fn app(&self, conn: &mut sqlx::PgConnection) -> ApiResult<db::App> {
        callback(&self.redirect_uri)?;
        if self.response_type != "code" || self.code_challenge_method != "S256"
            || !canonical_challenge(&self.code_challenge) || !(16..=128).contains(&self.state.len())
            || !unreserved(&self.state)
        {
            return Err(ApiError::BadRequest("invalid inference authorization request".into()));
        }
        let principal = parse_id(&self.client_id, "client_id")?;
        db::active_app(conn, &principal, &self.redirect_uri).await?.ok_or_else(unknown_app)
    }
}

#[derive(Deserialize, Serialize)]
struct Ticket {
    request: Authorization,
    session_binding: String,
    version: i32,
    expires: i64,
    nonce: String,
}

fn signed_ticket(settings: &Settings, auth: &AuthContext, request: Authorization) -> ApiResult<String> {
    let ticket = Ticket { request, session_binding: session_binding(auth),
        version: auth.user.session_version, expires: Utc::now().timestamp() + TICKET_SECONDS, nonce: random_token() };
    let body = serde_json::to_vec(&ticket).map_err(|_| ApiError::Internal("could not prepare authorization review".into()))?;
    let mac = hmac::sign(&settings.ticket_key, &body);
    Ok(format!("{}.{}", URL_SAFE_NO_PAD.encode(&body), URL_SAFE_NO_PAD.encode(mac.as_ref())))
}

fn parse_ticket(settings: &Settings, auth: &AuthContext, signed: &str) -> ApiResult<Ticket> {
    let invalid = || ApiError::BadRequest("authorization review expired or changed; open the app authorization link again".into());
    let (body, mac) = signed.split_once('.').ok_or_else(invalid)?;
    let body = URL_SAFE_NO_PAD.decode(body).map_err(|_| invalid())?;
    let mac = URL_SAFE_NO_PAD.decode(mac).map_err(|_| invalid())?;
    hmac::verify(&settings.ticket_key, &body, &mac).map_err(|_| invalid())?;
    let ticket: Ticket = serde_json::from_slice(&body).map_err(|_| invalid())?;
    if ticket.session_binding != session_binding(auth)
        || ticket.version != auth.user.session_version || ticket.expires <= Utc::now().timestamp() {
        return Err(invalid());
    }
    Ok(ticket)
}

fn session_binding(auth: &AuthContext) -> String {
    sha256_hex(&format!("inference-consent:{}:{}", auth.user.id, auth.session_id))
}

#[utoipa::path(get, path = "/inference/oauth/authorize", operation_id = "reviewInferenceAuthorization", tag = "native",
    security(("session_cookie" = [])), params(Authorization),
    responses((status = 200, description = "Browser consent for the registered app.", body = String, content_type = "text/html"),
              (status = 303, description = "Sign in to review this request."),
              (status = "default", response = super::super::RequestErrorResponse)))]
pub(in crate::gateway_demo) async fn show(
    State(state): State<AppState>, Extension(settings): Extension<Arc<Settings>>, auth: Result<AuthContext, ApiError>,
    headers: HeaderMap, OriginalUri(uri): OriginalUri, Query(request): Query<Authorization>,
) -> ApiResult<Response> {
    let auth = match auth {
        Ok(auth) => auth,
        Err(ApiError::Unauthorized(_)) => return login(&state, &uri),
        Err(error) => return Err(error),
    };
    direct_session(&auth, &headers)?;
    let app = super::super::scope_read(&state.pool, async |conn| request.app(conn).await).await?;
    recheck_browser_account_admin(&state.pool, &auth, &app.account_id).await?;
    let ticket = signed_ticket(&settings, &auth, request)?;
    let fields = [
        ("Organization", app.account_name.as_str()), ("Project", app.project_name.as_str()),
        ("Client reference", app.client_ref.as_deref().unwrap_or("Unattributed project access")),
        ("Callback", app.redirect_uri.as_str()),
    ].map(|(label, value)| format!("<dt>{label}</dt><dd>{}</dd>", escape(value))).join("");
    let scopes = app.scopes.iter().map(|scope| {
        let label = match scope.as_str() {
            "requests:submit" => "Submit requests and incur inference charges",
            "requests:read" => "Read requests and retained outputs in this scope",
            "requests:cancel" => "Cancel eligible requests in this scope",
            "usage:read" => "Read usage and cost reports in this scope",
            _ => "Unknown permission",
        };
        format!("<li>{label}</li>")
    }).collect::<String>();
    Ok(page("Authorize an inference app", &format!(
        "<p><strong>{}</strong> requests a TokenCraft inference key for the following scope.</p>
         <dl>{fields}<dt>App maximum key lifetime</dt><dd>{} hours</dd></dl><h2>Permissions</h2><ul>{scopes}</ul>
         <form method=post action=\"{PATH}\"><input type=hidden name=ticket value=\"{ticket}\">
         <button name=decision value=allow>Authorize app</button>
         <button name=decision value=deny>Decline</button></form>",
        escape(&app.name), app.key_ttl_hours,
    ), "'self'", None))
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Outcome { Allow, Deny }

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Consent {
    ticket: String,
    decision: Outcome,
}

pub(super) async fn submit(
    State(state): State<AppState>, Extension(settings): Extension<Arc<Settings>>, auth: AuthContext,
    headers: HeaderMap, Form(form): Form<Consent>,
) -> ApiResult<Response> {
    direct_session(&auth, &headers)?;
    if headers.get(header::ORIGIN).and_then(|value| value.to_str().ok()) != Some(settings.origin.as_str()) {
        return Err(ApiError::Forbidden("use the TokenCraft inference consent page".into()));
    }
    let ticket = parse_ticket(&settings, &auth, &form.ticket)?;
    let app = super::super::scope_read(&state.pool, async |conn| ticket.request.app(conn).await).await?;
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    lock_browser_subject(&mut tx, &auth, &app.account_id).await?;
    gateway_projects::lock_project_key(&mut tx, &app.account_id, &app.project_id).await?;
    lock_browser_account_admin(&mut tx, &auth, &app.account_id).await?;
    let app = ticket.request.app(&mut tx).await?;
    if ticket.expires <= Utc::now().timestamp() {
        return Err(ApiError::BadRequest("authorization review expired; open the app authorization link again".into()));
    }
    let code = matches!(form.decision, Outcome::Allow).then(random_token);
    let code_hash = code.as_deref().map(sha256_hex);
    let (key, value, event) = match code.as_deref() {
        Some(code) => ("code", code, AuditEvent::GatewayInferenceAppAllowed),
        None => ("error", "access_denied", AuditEvent::GatewayInferenceAppDeclined),
    };
    if !db::decide(&mut tx, db::Decision {
        ticket_hash: &sha256_hex(&form.ticket), code_hash: code_hash.as_deref(), app: &app,
        user: &auth.user.id, session: &auth.session_id, session_version: auth.user.session_version,
        challenge: &ticket.request.code_challenge,
    }).await? {
        return Err(ApiError::Conflict("authorization review was already used or paused; reopen the authorization link and try again".into()));
    }
    audit(&mut tx, &app.account_id, &auth.user.id, event, "gateway_inference_app", app.principal_id.as_str()).await?;
    tx.commit().await?;
    let callback = callback(&app.redirect_uri)?;
    Ok(form_post(&callback, key, value, &ticket.request.state, &settings.origin))
}

fn form_post(callback: &Url, key: &str, value: &str, state: &str, issuer: &str) -> Response {
    let nonce = random_token();
    let fields = [(key, value), ("state", state), ("iss", issuer)].map(|(name, value)| {
        format!("<input type=hidden name=\"{name}\" value=\"{}\">", escape(value))
    }).join("");
    let body = format!(
        "<p>Return to the registered application.</p>
         <form id=callback method=post action=\"{}\">{fields}<button>Return to application</button></form>
         <script nonce=\"{nonce}\">document.getElementById('callback').submit()</script>",
        escape(callback.as_str()),
    );
    page("Return to application", &body, &callback.origin().ascii_serialization(), Some(&nonce))
}

fn login(state: &AppState, uri: &Uri) -> ApiResult<Response> {
    let base = Url::parse(&state.app_base_url).map_err(|_| ApiError::Internal("invalid TokenCraft console URL".into()))?;
    let mut login = base.join("/login").map_err(|_| ApiError::Internal("invalid TokenCraft login URL".into()))?;
    let mut bridge = base.join("/connect/inference").map_err(|_| ApiError::Internal("invalid TokenCraft consent URL".into()))?;
    bridge.query_pairs_mut().append_pair("continue", &uri.to_string());
    let next = format!("{}?{}", bridge.path(), bridge.query().unwrap_or_default());
    login.query_pairs_mut().append_pair("redirect_to", &next);
    let mut response = Redirect::to(login.as_str()).into_response();
    private_headers(response.headers_mut());
    Ok(response)
}

fn page(title: &str, body: &str, form_origin: &str, nonce: Option<&str>) -> Response {
    let mut response = Html(format!(
        "<!doctype html><html lang=en><meta charset=utf-8>
         <meta name=viewport content=\"width=device-width,initial-scale=1\"><title>{title}</title>
         <style>body{{max-width:38rem;margin:3rem auto;padding:0 1rem;font:1rem/1.5 system-ui;color:#1b1726}}
         h1,h2{{line-height:1.2}}h2{{font-size:1rem}}dt{{font-weight:650}}dd{{margin:0 0 .65rem;overflow-wrap:anywhere}}
         button{{padding:.6rem .9rem;margin:.5rem .5rem 0 0;font:inherit;cursor:pointer}}</style>
         <main><h1>{title}</h1>{body}</main></html>"
    )).into_response();
    let script = nonce.map(|nonce| format!("; script-src 'nonce-{nonce}'")).unwrap_or_default();
    let policy = format!("default-src 'none'; base-uri 'none'; frame-ancestors 'none'; style-src 'unsafe-inline'; form-action {form_origin}{script}");
    let headers = response.headers_mut();
    headers.insert(header::CONTENT_SECURITY_POLICY, HeaderValue::from_str(&policy).expect("validated CSP sources"));
    private_headers(headers);
    if nonce.is_none() {
        // Keep the Origin header on the same-origin consent form POST without sending its query.
        headers.insert(header::REFERRER_POLICY, HeaderValue::from_static("origin"));
    }
    response
}

fn private_headers(headers: &mut HeaderMap) {
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(header::REFERRER_POLICY, HeaderValue::from_static("no-referrer"));
    headers.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    headers.insert(header::X_FRAME_OPTIONS, HeaderValue::from_static("DENY"));
}

fn escape(value: &str) -> String {
    value.replace('&', "&amp;").replace('<', "&lt;").replace('>', "&gt;")
        .replace('"', "&quot;").replace('\'', "&#39;")
}

fn random_token() -> String {
    let mut bytes = [0_u8; 32];
    OsRng.fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

fn unreserved(value: &str) -> bool {
    value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"-._~".contains(&byte))
}

pub(super) fn pkce_verifier(value: &str) -> bool {
    (43..=128).contains(&value.len()) && unreserved(value)
}

pub(super) fn canonical_challenge(value: &str) -> bool {
    value.len() == 43 && URL_SAFE_NO_PAD.decode(value).is_ok_and(|bytes| bytes.len() == 32 && URL_SAFE_NO_PAD.encode(bytes) == value)
}

pub(super) fn challenge(verifier: &str) -> String {
    URL_SAFE_NO_PAD.encode(digest::digest(&digest::SHA256, verifier.as_bytes()).as_ref())
}
