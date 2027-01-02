mod common;

use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use api_gateway::auth::craft_identity::CraftIdentity;
use api_gateway::auth::github::GithubAuth;
use api_gateway::auth::google::{GoogleAuth, GoogleProofAuth};
use axum::body::Body;
use axum::extract::{Form, Path, State};
use axum::http::{header, HeaderMap, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{routing::{get as route_get, post as route_post}, Json, Router};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use db_queries::{gateway_mcp, gateway_requests::RequestScope};
use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
use ring::hmac;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tower::ServiceExt;

use common::{body_json, callback_after_flow_expiry, get, post, session_cookie, test_state, unique_email};

const APP: &str = "https://token.fixture.test";
const ISSUER: &str = "https://login.fixture.test/realms/craft";
const CALLBACK: &str = "/v1/auth/craft/callback";
const GITHUB_CALLBACK: &str = "/v1/auth/craft/github/callback";
const GOOGLE_CALLBACK: &str = "/v1/auth/craft/google/callback";
const BROWSER: &str = "__Host-tokencraft-shared-browser-";
const GITHUB_BROWSER: &str = "__Host-tokencraft-github-proof";
const GOOGLE_BROWSER: &str = "__Host-tokencraft-google-proof";
const CONFIRM: &str = "__Host-tokencraft-shared-confirm";
const PROVISION: &str = "__Host-tokencraft-shared-provision";
const SESSION: &str = "__Host-tokencraft-shared";
const SIGNED_OUT: &str = "__Host-tokencraft-signed-out";
const SESSION_SECRET: &str = "fixture-tokencraft-session-key";
const PASSWORD: &str = "synthetic password for ownership";
const MCP_RESOURCE: &str = "https://token.fixture.test/mcp";
const MCP_CLIENT: &str = "fixture-client";
const MCP_REDIRECT: &str = "https://client.fixture.test/callback";
const MCP_CHALLENGE: &str = "fixture-s256-challenge";

fn handle(number: u8) -> String {
  URL_SAFE_NO_PAD.encode([number; 32])
}

fn flow_digest(state: &str) -> hmac::Tag {
  let root = hmac::Key::new(hmac::HMAC_SHA256, SESSION_SECRET.as_bytes());
  let lookup = hmac::sign(&root, b"tokencraft/craft-identity/lookup/v1");
  let key = hmac::Key::new(hmac::HMAC_SHA256, lookup.as_ref());
  hmac::sign(&key, state.as_bytes())
}

#[derive(Default)]
struct IdentityFixture {
  started: u8,
  linked: Option<String>,
  revoked: bool,
  unconfirmed_revocation: bool,
  revocation_calls: usize,
  unavailable: bool,
  reauthenticated: bool,
  expires_in: Option<i64>,
  omit_login_prompt: bool,
  finishes: usize,
  local_proof_at: Option<chrono::DateTime<chrono::Utc>>,
  provisioning_profile: Option<Value>,
  operation: Option<String>,
  operation_count: u32,
  fail_complete: bool,
  fail_cancel: bool,
  review_reference: Option<String>,
}

async fn identity_endpoint(
  Path(route): Path<String>,
  State(fixture): State<Arc<Mutex<IdentityFixture>>>,
  headers: HeaderMap,
  Json(input): Json<Value>,
) -> Response {
  assert_eq!(
    headers[header::AUTHORIZATION],
    format!("Bearer {}", handle(1))
  );
  let mut fixture = fixture.lock().unwrap();
  if fixture.unavailable {
    return (
      StatusCode::SERVICE_UNAVAILABLE,
      Json(json!({ "error": "identity_unavailable" })),
    )
      .into_response();
  }
  let reply = match route.as_str() {
    "browser/options" => json!({ "enterpriseSso": true }),
    "browser/start" => {
      assert!(input.get("return_to").is_none() && input.get("returnTo").is_none());
      let organization = input["organization"].as_str();
      if organization.is_some_and(|domain| domain != "design.example.test") {
        return (StatusCode::BAD_REQUEST, Json(json!({ "error": "unknown_enterprise_organization" }))).into_response();
      }
      fixture.started += 1;
      fixture.reauthenticated = input["reauthenticate"] == true;
      let mut url = reqwest::Url::parse(&format!("{ISSUER}/protocol/openid-connect/auth")).unwrap();
      url
        .query_pairs_mut()
        .append_pair("state", &handle(10 + fixture.started))
        .append_pair("response_type", "code")
        .append_pair("code_challenge_method", "S256")
        .append_pair("code_challenge", &handle(80))
        .append_pair("nonce", &handle(81))
        .append_pair("redirect_uri", &format!("{APP}{CALLBACK}"));
      if organization.is_some() {
        url.query_pairs_mut().append_pair("kc_idp_hint", "entra-design-oidc");
      }
      if input["intent"] == "register" {
        assert!(!fixture.reauthenticated && organization.is_none());
        url.query_pairs_mut().append_pair("prompt", "create");
      } else if fixture.reauthenticated && !fixture.omit_login_prompt {
        url.query_pairs_mut().append_pair("prompt", "login").append_pair("max_age", "0");
      }
      let ordinary = input["intent"] == "sign-in" && organization.is_none();
      let expires_in = fixture.expires_in.unwrap_or(if ordinary { 900 } else { 300 });
      json!({ "authorizationUrl": url.as_str(), "browserBinding": handle(20 + fixture.started), "expiresIn": expires_in })
    }
    "browser/finish" => {
      assert_eq!(
        input,
        json!({ "state": handle(10 + fixture.started), "code": "synthetic-code",
        "browserBinding": handle(20 + fixture.started) })
      );
      fixture.finishes += 1;
      json!({ "signIn": handle(30 + fixture.started), "linked": fixture.linked.is_some(),
        "provisioning": fixture.provisioning_profile })
    }
    "account-links" => {
      assert!(fixture.operation.is_none() || fixture.linked.is_some());
      assert!(fixture.reauthenticated);
      assert_eq!(input["signIn"], handle(30 + fixture.started));
      assert_eq!(input["confirmed"], true);
      let timestamp = input["localAuthenticatedAt"].as_str().unwrap();
      let authenticated_at = chrono::DateTime::parse_from_rfc3339(timestamp).unwrap().to_utc();
      assert_eq!(authenticated_at.to_rfc3339_opts(chrono::SecondsFormat::Millis, true), timestamp);
      assert!((chrono::Utc::now() - authenticated_at).num_seconds() < 60);
      fixture.local_proof_at = Some(authenticated_at);
      if let Some(reference) = &fixture.review_reference {
        return (StatusCode::CONFLICT, Json(json!({ "error": "account_conflict", "reviewReference": reference }))).into_response();
      }
      fixture.linked = input["localAccountId"].as_str().map(str::to_owned);
      json!({ "localAccountId": fixture.linked })
    }
    "account-links/status" => {
      json!({ "linked": fixture.linked.as_deref() == input["localAccountId"].as_str() })
    }
    "provisioning/begin" => {
      if let Some(user) = &fixture.linked {
        json!({ "localAccountId": user })
      } else {
        if fixture.operation.is_none() {
          fixture.operation_count += 1;
          fixture.operation = Some(format!("4699eabc-908e-4cb7-bb20-{:012x}", fixture.operation_count));
        }
        json!({ "operationId": fixture.operation })
      }
    }
    "provisioning/complete" => {
      assert_eq!(input["operationId"], json!(fixture.operation));
      if fixture.fail_complete {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
      }
      fixture.linked = input["localAccountId"].as_str().map(str::to_owned);
      json!({ "localAccountId": fixture.linked })
    }
    "provisioning/cancel" => {
      if fixture.fail_cancel {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
      }
      let cancelled = input["operationId"] == json!(fixture.operation);
      if cancelled {
        fixture.operation = None;
      }
      json!({ "cancelled": cancelled })
    }
    "sessions/issue" => {
      assert_eq!(input["signIn"], handle(30 + fixture.started));
      json!({ "session": handle(40 + fixture.started), "localAccountId": fixture.linked,
        "expiresAt": chrono::Utc::now() + chrono::Duration::days(2) })
    }
    "sessions/check" => {
      if fixture.revoked || input["session"] != handle(40 + fixture.started) {
        return (
          StatusCode::UNAUTHORIZED,
          Json(json!({ "error": "invalid_session" })),
        )
          .into_response();
      }
      let mut checked = json!({ "localAccountId": fixture.linked, "craftUserId": "usr_00000000000000000000000001" });
      if input["includeAppearance"] == true {
        checked["appearance"] = json!({"artwork_style":"blueprint","primary_color":"#55aa77","secondary_color":"invalid"});
        checked["appearanceMode"] = json!("dark");
      }
      checked
    }
    "sessions/revoke" => {
      fixture.revocation_calls += 1;
      if fixture.unconfirmed_revocation {
        json!({ "revoked": false })
      } else {
        fixture.revoked = true;
        json!({ "revoked": true })
      }
    }
    _ => panic!("unexpected fixture operation"),
  };
  Json(reply).into_response()
}

fn with_origin(mut request: Request<Body>, origin: &'static str) -> Request<Body> {
  request
    .headers_mut()
    .insert(header::ORIGIN, origin.parse().unwrap());
  request
}

fn get_cookie(response: &Response, name: &str) -> String {
  response
    .headers()
    .get_all(header::SET_COOKIE)
    .iter()
    .find_map(|value| {
      let value = value.to_str().unwrap();
      let (cookie_name, token) = value.split(';').next()?.split_once('=')?;
      let matches = if name == BROWSER { cookie_name.starts_with(name) } else { cookie_name == name };
      if !matches || token.is_empty() {
        return None;
      }
      assert!(value.contains("Path=/; HttpOnly; Secure; SameSite=Lax;"));
      assert!(!value.contains("Domain="));
      Some(format!("{cookie_name}={token}"))
    })
    .expect("opaque cookie")
}

async fn listen(router: Router) -> (String, tokio::task::JoinHandle<()>) {
  let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
  let base = format!("http://{}", listener.local_addr().unwrap());
  let task = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
  (base, task)
}

async fn begin_profile(
  app: &Router,
  invitation: Option<&str>,
  return_to: Option<&str>,
) -> (String, String) {
  let started = app.clone().oneshot(with_origin(post("/v1/auth/craft/start",
    json!({ "action": "sign_in", "invitation": invitation, "return_to": return_to }), None), APP)).await.unwrap();
  assert_eq!(started.status(), 200);
  let binding = get_cookie(&started, BROWSER);
  let data = body_json(started).await;
  let authorize = reqwest::Url::parse(data["authorization_url"].as_str().unwrap()).unwrap();
  let state = authorize.query_pairs().find(|(key, _)| key == "state").unwrap().1;
  assert!(authorize.query_pairs().all(|(key, _)| key != "invitation"));
  (binding, state.into_owned())
}

async fn start_profile(
  app: &Router,
  invitation: Option<&str>,
  destination: &str,
  return_to: Option<&str>,
) -> (String, String) {
  let (binding, state) = begin_profile(app, invitation, return_to).await;
  let response = app.clone().oneshot(get(&format!("{CALLBACK}?code=synthetic-code&state={state}"), Some(&binding))).await.unwrap();
  let location = response.headers()[header::LOCATION].to_str().unwrap();
  assert!(location.starts_with(destination), "expected {destination}, got {location}");
  let callback = reqwest::Url::parse(&format!("{APP}{location}")).unwrap();
  let params: HashMap<_, _> = callback.query_pairs().into_owned().collect();
  assert_eq!(params.get("redirect_to").map(String::as_str), return_to);
  let attempt = &params["attempt"];
  assert_eq!(attempt.len(), 43);
  (get_cookie(&response, PROVISION), attempt.clone())
}

#[tokio::test]
async fn provisions_the_invited_profile_once_and_recovers_a_lost_completion() {
  let pool = db::test_fixtures::create_test_pool().await;
  let email = unique_email();
  let principal = "5150ae61-c4f9-4d12-a092-000000000001";
  let fixture = Arc::new(Mutex::new(IdentityFixture {
    started: 175,
    provisioning_profile: Some(json!({ "principalId": principal, "verifiedEmail": email, "keycloakSubject": principal })),
    fail_complete: true,
    ..Default::default()
  }));
  let (base, task) = listen(Router::new().route("/v1/products/tokencraft/*route", route_post(identity_endpoint))
    .with_state(fixture.clone())).await;
  let mut state = test_state(pool.clone());
  state.craft_identity = Some(Arc::new(CraftIdentity::new(&base, ISSUER, handle(1), APP, SESSION_SECRET, true).unwrap()));
  let app = api_gateway::build_router(state);
  let owner = app.clone().oneshot(post("/v1/auth/signup", json!({ "email": unique_email(), "password": PASSWORD }), None)).await.unwrap();
  let owner_cookie = session_cookie(&owner).unwrap();
  let accounts = body_json(app.clone().oneshot(get("/v1/accounts", Some(&owner_cookie))).await.unwrap()).await;
  let workspace = accounts["accounts"][0]["account_id"].as_str().unwrap();
  let invited = app.clone().oneshot(post(&format!("/v1/accounts/{workspace}/invitations"),
    json!({ "email": email, "role": "member" }), Some(&owner_cookie))).await.unwrap();
  assert_eq!(invited.status(), 200);
  let data = body_json(invited).await;
  let code = data["code"].as_str().unwrap();
  let (binding, expired_state) = begin_profile(&app, Some(code), Some("/connect")).await;
  let expired = callback_after_flow_expiry(
    &pool,
    "UPDATE craft_identity_browser_flows SET expires_at = clock_timestamp() + interval '2 seconds' WHERE state_digest = $1",
    "SELECT expires_at FROM craft_identity_browser_flows WHERE state_digest = $1 FOR UPDATE",
    flow_digest(&expired_state).as_ref(), &app,
    get(&format!("{CALLBACK}?code=synthetic-code&state={expired_state}"), Some(&binding)),
  ).await;
  assert_eq!(fixture.lock().unwrap().finishes, 0, "expired flow reached Craft Auth");
  assert_eq!(expired.headers()[header::LOCATION], "/login?craft=failed");

  let (cookie, attempt) = start_profile(&app, Some(code), "/login?craft=join", Some("/connect")).await;
  let provision = |origin, confirm| with_origin(post("/v1/auth/craft/provision",
    json!({ "confirmed": confirm, "attempt": attempt }), Some(&cookie)), origin);
  assert_eq!(app.clone().oneshot(provision("https://another.fixture.test", true)).await.unwrap().status(), 403);
  assert_eq!(app.clone().oneshot(provision(APP, false)).await.unwrap().status(), 400);
  assert_eq!(app.clone().oneshot(with_origin(post("/v1/auth/craft/provision",
    json!({ "confirmed": true, "attempt": handle(201) }), Some(&cookie)), APP)).await.unwrap().status(), 401);
  assert!(db_queries::users::find_user_by_email(&pool, &email).await.unwrap().is_none());
  let (first, second) = tokio::join!(app.clone().oneshot(provision(APP, true)), app.clone().oneshot(provision(APP, true)));
  assert_eq!(first.unwrap().status(), 503);
  assert_eq!(second.unwrap().status(), 503);
  let saved = db_queries::users::find_user_by_email(&pool, &email).await.unwrap().unwrap();
  assert!(saved.password_hash.is_none() && saved.email_verified_at.is_some());
  assert_eq!(fixture.lock().unwrap().operation_count, 1);

  fixture.lock().unwrap().fail_complete = false;
  let join = format!("/join?code={code}");
  let (next_cookie, attempt) = start_profile(&app, Some(code), "/login?craft=join", Some(&join)).await;
  let recovered = app.clone().oneshot(with_origin(post("/v1/auth/craft/provision",
    json!({ "confirmed": true, "attempt": attempt }), Some(&next_cookie)), APP)).await.unwrap();
  assert_eq!(recovered.status(), 200);
  let shared = get_cookie(&recovered, SESSION);
  assert_eq!(body_json(recovered).await["redirect_to"], "/dashboard/organization");
  let me = body_json(app.clone().oneshot(get("/v1/auth/me", Some(&shared))).await.unwrap()).await;
  assert_eq!(me["user"]["id"], saved.id.as_str());
  assert_eq!(me["appearance"], json!({"artwork_style":"blueprint","primary_color":"#55aa77","secondary_color":null,"mode":"dark"}));
  let accounts = body_json(app.clone().oneshot(get("/v1/accounts", Some(&shared))).await.unwrap()).await;
  assert_eq!(accounts["accounts"].as_array().unwrap().len(), 1);
  assert_eq!(accounts["accounts"][0]["account_id"], workspace);
  assert_eq!(accounts["accounts"][0]["role"], "member");

  // A second fresh sign-in can recover when the successful provisioning response was lost.
  let (binding, state) = begin_profile(&app, Some(code), Some(&join)).await;
  let callback = format!("{CALLBACK}?code=synthetic-code&state={state}");
  let reopened = app.clone().oneshot(get(&callback, Some(&binding))).await.unwrap();
  assert_eq!(reopened.headers()[header::LOCATION], "/dashboard/organization");
  let reopened_cookie = get_cookie(&reopened, SESSION);
  let me = body_json(app.clone().oneshot(get("/v1/auth/me", Some(&reopened_cookie))).await.unwrap()).await;
  assert_eq!(me["user"]["id"], saved.id.as_str());

  let other_email = unique_email();
  let other_principal = "5150ae61-c4f9-4d12-a092-000000000002";
  {
    let mut identity = fixture.lock().unwrap();
    identity.linked = None;
    identity.provisioning_profile = Some(json!({
      "principalId": other_principal, "verifiedEmail": other_email, "keycloakSubject": other_principal,
    }));
  }
  let (binding, state) = begin_profile(&app, Some(code), Some(&join)).await;
  let callback = format!("{CALLBACK}?code=synthetic-code&state={state}");
  let refused = app.clone().oneshot(get(&callback, Some(&binding))).await.unwrap();
  assert_eq!(refused.headers()[header::LOCATION], join);
  assert!(refused.headers().get_all(header::SET_COOKIE).iter().all(|cookie| {
    let cookie = cookie.to_str().unwrap();
    !cookie.starts_with(&format!("{PROVISION}=")) && !cookie.starts_with(&format!("{SESSION}="))
  }));
  assert!(db_queries::users::find_user_by_email(&pool, &other_email).await.unwrap().is_none());
  task.abort();
}

#[tokio::test]
async fn cancels_a_collision_without_linking_and_recovers_an_interrupted_cancellation() {
  let pool = db::test_fixtures::create_test_pool().await;
  let email = unique_email();
  let principal = "5150ae61-c4f9-4d12-a092-000000000002";
  let fixture = Arc::new(Mutex::new(IdentityFixture {
    started: 200,
    provisioning_profile: Some(json!({ "principalId": principal, "verifiedEmail": email, "keycloakSubject": principal })),
    fail_cancel: true,
    ..Default::default()
  }));
  let (base, task) = listen(Router::new().route("/v1/products/tokencraft/*route", route_post(identity_endpoint))
    .with_state(fixture.clone())).await;
  let mut state = test_state(pool.clone());
  state.craft_identity = Some(Arc::new(CraftIdentity::new(&base, ISSUER, handle(1), APP, SESSION_SECRET, true).unwrap()));
  let app = api_gateway::build_router(state);
  let old = app.clone().oneshot(post("/v1/auth/signup", json!({ "email": email, "password": PASSWORD }), None)).await.unwrap();
  assert_eq!(old.status(), 201);
  let old_id = body_json(old).await["user"]["id"].as_str().unwrap().to_owned();
  let (cookie, attempt) = start_profile(&app, None, "/login?craft=create", None).await;
  let provision = || with_origin(post("/v1/auth/craft/provision", json!({ "confirmed": true, "attempt": attempt }), Some(&cookie)), APP);
  assert_eq!(app.clone().oneshot(provision()).await.unwrap().status(), 503);
  assert!(db_queries::craft_identity::pending_provision_cancellation(&pool, principal).await.unwrap().is_some());
  assert!(db_queries::craft_identity::provision_receipt(&pool, principal).await.unwrap().is_none());
  fixture.lock().unwrap().fail_cancel = false;
  assert_eq!(app.clone().oneshot(provision()).await.unwrap().status(), 409);
  assert!(db_queries::craft_identity::pending_provision_cancellation(&pool, principal).await.unwrap().is_none());
  assert!(fixture.lock().unwrap().linked.is_none());
  assert!(fixture.lock().unwrap().operation.is_none());
  let existing = db_queries::users::find_user_by_email(&pool, &email).await.unwrap().unwrap();
  assert_eq!(existing.id.as_str(), old_id);
  assert!(!db_queries::craft_identity::has_account(&pool, &existing.id).await.unwrap());

  let start = app.clone().oneshot(with_origin(post("/v1/auth/craft/start",
    json!({ "action": "connect", "email": email, "password": PASSWORD }), None), APP)).await.unwrap();
  assert_eq!(start.status(), 200);
  let binding = get_cookie(&start, BROWSER);
  let data = body_json(start).await;
  let url = reqwest::Url::parse(data["authorization_url"].as_str().unwrap()).unwrap();
  let state = url.query_pairs().find(|(key, _)| key == "state").unwrap().1;
  let callback = app.clone().oneshot(get(&format!("{CALLBACK}?code=synthetic-code&state={state}"), Some(&binding))).await.unwrap();
  assert_eq!(callback.headers()[header::LOCATION], "/login?craft=confirm");
  let proof = get_cookie(&callback, CONFIRM);
  let linked = app.clone().oneshot(with_origin(post("/v1/auth/craft/confirm",
    json!({ "confirmed": true }), Some(&proof)), APP)).await.unwrap();
  assert_eq!(linked.status(), 204);
  assert_eq!(fixture.lock().unwrap().linked.as_deref(), Some(old_id.as_str()));
  task.abort();
}

#[tokio::test]
async fn connects_a_google_only_profile_with_a_recent_signed_browser_bound_identity() {
  const LEGACY_CLIENT_ID: &str = "legacy-fixture.apps.googleusercontent.com";
  const MIGRATION_CLIENT_ID: &str = "migration-fixture.apps.googleusercontent.com";
  const SUBJECT: &str = "synthetic-google-only-migration-subject";
  const GOOGLE_FLOW_OFFSET: u8 = 140;
  let jwks = include_str!("fixtures/google_test_jwks.json");
  let sign = |claims: Value| {
    let mut header = Header::new(Algorithm::RS256);
    header.kid = Some("foundation-test-key".into());
    let key = EncodingKey::from_rsa_pem(include_bytes!("fixtures/google_test_key.pem")).unwrap();
    encode(&header, &claims, &key).unwrap()
  };

  let pool = db::test_fixtures::create_test_pool().await;
  let identity = Arc::new(Mutex::new(IdentityFixture { started: GOOGLE_FLOW_OFFSET, ..Default::default() }));
  let (craft_auth, craft_auth_task) = listen(Router::new()
    .route("/v1/products/tokencraft/*route", route_post(identity_endpoint)).with_state(identity.clone())).await;

  let expected_proof = Arc::new(Mutex::new((String::new(), String::new())));
  let exchange = expected_proof.clone();
  let email = unique_email();
  let response_email = email.clone();
  let auth_time = chrono::Utc::now().timestamp() - 15;
  let (google, google_task) = listen(Router::new().route("/token", route_post(move |Form(form): Form<HashMap<String, String>>| {
    let exchange = exchange.clone();
    let email = response_email.clone();
    async move {
      assert_eq!(form["client_id"], MIGRATION_CLIENT_ID);
      assert_eq!(form["client_secret"], "synthetic-google-client-secret");
      assert_eq!(form["grant_type"], "authorization_code");
      assert_eq!(form["redirect_uri"], format!("{APP}{GOOGLE_CALLBACK}"));
      let (challenge, nonce) = exchange.lock().unwrap().clone();
      assert_eq!(URL_SAFE_NO_PAD.encode(Sha256::digest(form["code_verifier"].as_bytes())), challenge);
      let now = chrono::Utc::now().timestamp();
      let mut claims = json!({ "iss": "https://accounts.google.com", "aud": MIGRATION_CLIENT_ID, "azp": MIGRATION_CLIENT_ID,
        "sub": SUBJECT, "email": email, "nonce": nonce, "iat": now, "auth_time": auth_time, "exp": now + 300 });
      match form["code"].as_str() {
        "wrong-subject" => claims["sub"] = json!("another-google-user"),
        "wrong-nonce" => claims["nonce"] = json!(handle(7)),
        "wrong-audience" => claims["aud"] = json!(LEGACY_CLIENT_ID),
        "wrong-party" => claims["azp"] = json!(LEGACY_CLIENT_ID),
        "wrong-issuer" => claims["iss"] = json!("https://wrong-issuer.fixture.test"),
        "missing-issuer" => { claims.as_object_mut().unwrap().remove("iss"); }
        "stale-token" => claims["iat"] = json!(now - 301),
        "stale-login" => claims["auth_time"] = json!(now - 301),
        "missing-time" => { claims.as_object_mut().unwrap().remove("auth_time"); }
        "known-subject" => {}
        _ => panic!("unrecognized Google fixture code"),
      }
      Json(json!({ "id_token": sign(claims) }))
    }
  }))).await;

  let mut state = test_state(pool.clone());
  state.google = Some(Arc::new(GoogleAuth::with_static_jwks(LEGACY_CLIENT_ID.into(), jwks)));
  let proof = GoogleProofAuth::with_token_endpoint(GoogleAuth::with_static_jwks(MIGRATION_CLIENT_ID.into(), jwks),
    "synthetic-google-client-secret".into(), format!("{google}/token")).unwrap();
  state.craft_identity = Some(Arc::new(CraftIdentity::new(&craft_auth, ISSUER, handle(1), APP, SESSION_SECRET, true).unwrap().with_legacy_google(proof)));
  let app = api_gateway::build_router(state);
  let request = async |req| app.clone().oneshot(req).await.unwrap();
  assert_eq!(body_json(request(get("/v1/auth/craft", None)).await).await["legacy_google_proof"], true);

  let now = chrono::Utc::now().timestamp();
  let credential = sign(json!({ "iss": "https://accounts.google.com", "aud": LEGACY_CLIENT_ID, "sub": SUBJECT,
    "email": email, "email_verified": true, "iat": now, "exp": now + 300 }));
  let before = request(post("/v1/auth/oauth/google/callback", json!({ "credential": credential }), None)).await;
  assert_eq!(before.status(), 200);
  let legacy_cookie = session_cookie(&before).unwrap();
  let user_id = body_json(before).await["user"]["id"].as_str().unwrap().to_owned();
  let memberships = body_json(request(get("/v1/accounts", Some(&legacy_cookie))).await).await;
  let password_hash: Option<String> = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = $1")
    .bind(&user_id).fetch_one(&pool).await.unwrap();
  assert!(password_hash.is_none());

  let begin_google = async || {
    let response = request(with_origin(post("/v1/auth/craft/start",
      json!({ "action": "connect_google", "organization": "design.example.test" }), None), APP)).await;
    assert_eq!(response.status(), 200);
    let binding = get_cookie(&response, GOOGLE_BROWSER);
    let data = body_json(response).await;
    let url = reqwest::Url::parse(data["authorization_url"].as_str().unwrap()).unwrap();
    assert_eq!(url.origin().ascii_serialization(), "https://accounts.google.com");
    assert_eq!(url.path(), "/o/oauth2/v2/auth");
    let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(params["client_id"], MIGRATION_CLIENT_ID);
    assert_eq!(params["redirect_uri"], format!("{APP}{GOOGLE_CALLBACK}"));
    assert_eq!(params["code_challenge_method"], "S256");
    assert_eq!(params["scope"], "openid");
    assert!(!params.contains_key("organization"));
    assert_eq!(serde_json::from_str::<Value>(&params["claims"]).unwrap(), json!({"id_token":{"auth_time":{"essential":true}}}));
    *expected_proof.lock().unwrap() = (params["code_challenge"].clone(), params["nonce"].clone());
    (binding, params["state"].clone())
  };
  for (code, destination) in [
    ("wrong-subject", "/login?craft=failed"), ("wrong-nonce", "/login?craft=failed"),
    ("wrong-audience", "/login?craft=failed"), ("wrong-party", "/login?craft=failed"),
    ("wrong-issuer", "/login?craft=failed"), ("missing-issuer", "/login?craft=failed"), ("stale-token", "/login?craft=failed"),
    ("stale-login", "/login?craft=google-reauthenticate"), ("missing-time", "/login?craft=google-reauthenticate"),
  ] {
    let (binding, state) = begin_google().await;
    let callback = format!("{GOOGLE_CALLBACK}?state={state}&code={code}");
    assert_eq!(request(get(&callback, Some(&binding))).await.headers()[header::LOCATION], destination);
    assert_eq!(request(get(&callback, Some(&binding))).await.headers()[header::LOCATION], "/login?craft=failed");
  }
  assert_eq!(identity.lock().unwrap().started, GOOGLE_FLOW_OFFSET);

  let (binding, state) = begin_google().await;
  let callback = format!("{GOOGLE_CALLBACK}?state={state}&code=known-subject");
  assert_eq!(request(get(&callback, None)).await.headers()[header::LOCATION], "/login?craft=failed");
  let authorized = request(get(&callback, Some(&binding))).await;
  let browser = get_cookie(&authorized, BROWSER);
  let keycloak = reqwest::Url::parse(authorized.headers()[header::LOCATION].to_str().unwrap()).unwrap();
  assert!(keycloak.as_str().starts_with(ISSUER));
  assert_eq!(keycloak.query_pairs().find(|(key, _)| key == "kc_idp_hint").unwrap().1, "entra-design-oidc");
  assert!(identity.lock().unwrap().reauthenticated);
  let state = keycloak.query_pairs().find(|(key, _)| key == "state").unwrap().1;
  let returned = request(get(&format!("{CALLBACK}?state={state}&code=synthetic-code"), Some(&browser))).await;
  assert_eq!(returned.headers()[header::LOCATION], "/login?craft=confirm");
  let pending = get_cookie(&returned, CONFIRM);
  assert!(identity.lock().unwrap().linked.is_none());
  let linked = request(with_origin(post("/v1/auth/craft/confirm", json!({ "confirmed": true }), Some(&pending)), APP)).await;
  assert_eq!(linked.status(), 204);
  assert_eq!(identity.lock().unwrap().local_proof_at.unwrap().timestamp(), auth_time);
  let shared = get_cookie(&linked, SESSION);
  assert_eq!(body_json(request(get("/v1/auth/me", Some(&shared))).await).await["user"]["id"], user_id);
  assert_eq!(body_json(request(get("/v1/accounts", Some(&shared))).await).await, memberships);
  assert_eq!(request(get("/v1/auth/me", Some(&legacy_cookie))).await.status(), 401);
  google_task.abort();
  craft_auth_task.abort();
}

#[tokio::test]
async fn connects_a_passwordless_github_account_only_with_current_provider_ownership() {
  let pool = db::test_fixtures::create_test_pool().await;
  const GITHUB_FLOW_OFFSET: u8 = 80;
  let identity = Arc::new(Mutex::new(IdentityFixture { started: GITHUB_FLOW_OFFSET, ..Default::default() }));
  let (craft_auth, craft_auth_task) = listen(Router::new()
    .route("/v1/products/tokencraft/*route", route_post(identity_endpoint)).with_state(identity.clone())).await;

  let challenge = Arc::new(Mutex::new(String::new()));
  let expected_challenge = challenge.clone();
  let exchanges = Arc::new(AtomicUsize::new(0));
  let token_requests = exchanges.clone();
  let email = unique_email();
  let github_email = email.clone();
  let (github, github_task) = listen(Router::new()
    .route("/login/oauth/access_token", route_post(move |Form(form): Form<HashMap<String, String>>| {
      let expected_challenge = expected_challenge.clone();
      token_requests.fetch_add(1, Ordering::Relaxed);
      async move {
        assert_eq!(form["client_id"], "fixture-github-client");
        assert_eq!(form["client_secret"], "fixture-github-secret");
        let token = match form["code"].as_str() {
          "legacy-sign-in" => "legacy-token",
          "known-subject" | "different-subject" => {
            assert_eq!(form["redirect_uri"], format!("{APP}{GITHUB_CALLBACK}"));
            let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(form["code_verifier"].as_bytes()));
            assert_eq!(challenge, *expected_challenge.lock().unwrap());
            if form["code"] == "known-subject" { "known-token" } else { "different-token" }
          }
          _ => panic!("unrecognized GitHub fixture code"),
        };
        Json(json!({ "access_token": token }))
      }
    }))
    .route("/user", route_get(move |headers: HeaderMap| {
      let email = github_email.clone();
      async move {
        let id = if headers[header::AUTHORIZATION] == "Bearer different-token" { 74129 } else { 583231 };
        Json(json!({ "id": id, "login": "fixture-user", "email": email }))
      }
    }))
    .route("/user/emails", route_get(move |headers: HeaderMap| {
      let email = email.clone();
      async move {
        assert_eq!(headers[header::AUTHORIZATION], "Bearer legacy-token");
        Json(json!([{ "email": email, "verified": true, "primary": true }]))
      }
    }))).await;

  let mut state = test_state(pool.clone());
  state.craft_identity = Some(Arc::new(CraftIdentity::new(&craft_auth, ISSUER, handle(1), APP, SESSION_SECRET, true).unwrap()));
  state.github = Some(Arc::new(GithubAuth::with_endpoints(
    "fixture-github-client".into(), "fixture-github-secret".into(), format!("{github}/login/oauth/access_token"), github,
  )));
  let app = api_gateway::build_router(state);
  let request = async |req| app.clone().oneshot(req).await.unwrap();
  let availability = request(get("/v1/auth/craft", None)).await;
  assert_eq!(body_json(availability).await["legacy_github_proof"], true);

  let old = request(post("/v1/auth/oauth/github/callback", json!({ "code": "legacy-sign-in" }), None)).await;
  assert_eq!(old.status(), 200);
  let legacy_cookie = session_cookie(&old).unwrap();
  let user_id = body_json(old).await["user"]["id"].as_str().unwrap().to_owned();
  let before = body_json(request(get("/v1/accounts", Some(&legacy_cookie))).await).await;
  assert_eq!(before["accounts"][0]["role"], "owner");
  let password_hash: Option<String> = sqlx::query_scalar("SELECT password_hash FROM users WHERE id = $1")
    .bind(&user_id).fetch_one(&pool).await.unwrap();
  assert!(password_hash.is_none());

  let start = |origin| with_origin(post("/v1/auth/craft/start", json!({ "action": "connect_github" }), None), origin);
  assert_eq!(request(start("https://outside.fixture.test")).await.status(), 403);
  let begin_github = async || {
    let response = request(start(APP)).await;
    assert_eq!(response.status(), 200);
    let binding = get_cookie(&response, GITHUB_BROWSER);
    let data = body_json(response).await;
    let auth = reqwest::Url::parse(data["authorization_url"].as_str().unwrap()).unwrap();
    assert_eq!(auth.origin().ascii_serialization(), "https://github.com");
    assert_eq!(auth.path(), "/login/oauth/authorize");
    let params: HashMap<_, _> = auth.query_pairs().into_owned().collect();
    assert_eq!(params["redirect_uri"], format!("{APP}{GITHUB_CALLBACK}"));
    assert_eq!(params["prompt"], "select_account");
    assert_eq!(params["code_challenge_method"], "S256");
    assert!(!params.contains_key("code_verifier"));
    *challenge.lock().unwrap() = params["code_challenge"].clone();
    (binding, params["state"].clone())
  };
  let (binding, state) = begin_github().await;
  let wrong = format!("{GITHUB_CALLBACK}?state={state}&code=different-subject");
  assert_eq!(request(get(&wrong, None)).await.headers()[header::LOCATION], "/login?craft=failed");
  assert_eq!(request(get(&wrong, Some(&binding))).await.headers()[header::LOCATION], "/login?craft=failed");
  assert_eq!(identity.lock().unwrap().started, GITHUB_FLOW_OFFSET, "a matching email must not start a shared link");
  assert_eq!(request(get(&wrong, Some(&binding))).await.headers()[header::LOCATION], "/login?craft=failed");

  let (binding, state) = begin_github().await;
  let digest = flow_digest(&state);
  let expired = sqlx::query(
    "UPDATE craft_identity_provider_proofs SET expires_at = now() WHERE provider = 'github' AND state_digest = $1",
  ).bind(digest.as_ref()).execute(&pool).await.unwrap();
  assert_eq!(expired.rows_affected(), 1);
  let expired = format!("{GITHUB_CALLBACK}?state={state}&code=known-subject");
  assert_eq!(request(get(&expired, Some(&binding))).await.headers()[header::LOCATION], "/login?craft=failed");

  let (binding, state) = begin_github().await;
  let previous_exchanges = exchanges.load(Ordering::Relaxed);
  let expired = callback_after_flow_expiry(
    &pool,
    "UPDATE craft_identity_provider_proofs SET expires_at = clock_timestamp() + interval '2 seconds' WHERE state_digest = $1",
    "SELECT expires_at FROM craft_identity_provider_proofs WHERE state_digest = $1 FOR UPDATE",
    flow_digest(&state).as_ref(), &app,
    get(&format!("{GITHUB_CALLBACK}?state={state}&code=known-subject"), Some(&binding)),
  ).await;
  assert_eq!(exchanges.load(Ordering::Relaxed), previous_exchanges, "expired proof reached GitHub");
  assert_eq!(expired.headers()[header::LOCATION], "/login?craft=failed");

  let make_confirmation = async || {
    let (binding, state) = begin_github().await;
    let callback = format!("{GITHUB_CALLBACK}?state={state}&code=known-subject");
    let next = request(get(&callback, Some(&binding))).await;
    assert_eq!(next.status(), 303);
    let cache = next.headers()[header::CACHE_CONTROL].to_str().unwrap();
    assert!(cache.split(',').any(|directive| directive.trim() == "no-store"));
    let shared_binding = get_cookie(&next, BROWSER);
    let keycloak = reqwest::Url::parse(next.headers()[header::LOCATION].to_str().unwrap()).unwrap();
    assert!(keycloak.as_str().starts_with(ISSUER));
    assert!(identity.lock().unwrap().reauthenticated);
    assert_eq!(request(get(&callback, Some(&binding))).await.headers()[header::LOCATION], "/login?craft=failed");
    let state = keycloak.query_pairs().find(|(key, _)| key == "state").unwrap().1;
    let next = request(get(&format!("{CALLBACK}?state={state}&code=synthetic-code"), Some(&shared_binding))).await;
    assert_eq!(next.headers()[header::LOCATION], "/login?craft=confirm");
    assert!(!next.headers().get_all(header::SET_COOKIE).iter().any(|cookie| {
      cookie.to_str().unwrap().split_once('=').is_some_and(|(name, _)| name == SESSION)
    }));
    get_cookie(&next, CONFIRM)
  };
  let confirm = |cookie| with_origin(post("/v1/auth/craft/confirm", json!({ "confirmed": true }), Some(cookie)), APP);
  assert_eq!(request(get("/v1/auth/me", Some(&legacy_cookie))).await.status(), 200);
  let stale = make_confirmation().await;
  sqlx::query("UPDATE user_sso_connections SET id = $2 WHERE user_id = $1 AND provider = 'github'")
    .bind(&user_id).bind(id_core::mint("sso")).execute(&pool).await.unwrap();
  assert_eq!(request(confirm(&stale)).await.status(), 401);
  assert!(identity.lock().unwrap().linked.is_none());
  assert_eq!(request(get("/v1/auth/me", Some(&legacy_cookie))).await.status(), 401);

  let pending = make_confirmation().await;
  let linked = request(confirm(&pending)).await;
  assert_eq!(linked.status(), 204);
  let shared = get_cookie(&linked, SESSION);
  let profile = body_json(request(get("/v1/auth/me", Some(&shared))).await).await;
  assert_eq!(profile["user"]["id"], user_id);
  let after = body_json(request(get("/v1/accounts", Some(&shared))).await).await;
  assert_eq!(after, before);
  assert_eq!(request(get("/v1/auth/me", Some(&legacy_cookie))).await.status(), 401);
  github_task.abort();
  craft_auth_task.abort();
}

#[tokio::test]
async fn hosted_sign_in_reuses_craft_id_unless_fresh_login_is_required_and_respects_deadlines() {
  let pool = db::test_fixtures::create_test_pool().await;
  let fixture = Arc::new(Mutex::new(IdentityFixture { started: 100, ..Default::default() }));
  let (base, task) = listen(Router::new().route("/v1/products/tokencraft/*route", route_post(identity_endpoint))
    .with_state(fixture.clone())).await;
  let mut state = test_state(pool.clone());
  state.environment = config::Environment::Prod;
  state.craft_identity = Some(Arc::new(CraftIdentity::new(&base, ISSUER, handle(1), APP, SESSION_SECRET, true).unwrap()));
  let app = api_gateway::build_router(state);
  let start = async |payload| app.clone().oneshot(with_origin(post("/v1/auth/craft/start", payload, None), APP)).await.unwrap();

  for (payload, deadline, expected, prompt) in [
    (json!({ "link": false, "return_to": "/dashboard" }), None, 900, None),
    (json!({ "action": "sign_in", "reauthenticate": false }), Some(300), 300, None),
    (json!({ "action": "sign_in" }), Some(123), 123, None),
    (json!({ "action": "sign_in", "reauthenticate": true }), None, 900, Some("login")),
    (json!({ "action": "sign_in", "intent": "register" }), Some(900), 300, Some("create")),
    (json!({ "action": "sign_in", "organization": "design.example.test" }), Some(900), 300, Some("login")),
  ] {
    fixture.lock().unwrap().expires_in = deadline;
    let response = start(payload).await;
    assert_eq!(response.status(), 200);
    let binding = get_cookie(&response, BROWSER);
    assert!(response.headers().get_all(header::SET_COOKIE).iter().any(|cookie| {
      let cookie = cookie.to_str().unwrap();
      cookie.starts_with(&binding) && cookie.ends_with(&format!("Max-Age={expected}"))
    }));
    let url = reqwest::Url::parse(body_json(response).await["authorization_url"].as_str().unwrap()).unwrap();
    let params: HashMap<_, _> = url.query_pairs().collect();
    assert_eq!(params.get("prompt").map(|s| s.as_ref()), prompt);
    assert_eq!(params.get("max_age").map(|s| s.as_ref()), (prompt == Some("login")).then_some("0"));
    let remaining: f64 = sqlx::query_scalar(
      "SELECT extract(epoch FROM expires_at - clock_timestamp())::float8 FROM craft_identity_browser_flows WHERE state_digest = $1",
    ).bind(flow_digest(&params["state"]).as_ref()).fetch_one(&pool).await.unwrap();
    assert!((f64::from(expected) - 5.0..=f64::from(expected)).contains(&remaining));
  }

  // A login started on the previous gateway can finish on the new one.
  let response = start(json!({ "action": "sign_in" })).await;
  let cookie = get_cookie(&response, BROWSER);
  let url = reqwest::Url::parse(body_json(response).await["authorization_url"].as_str().unwrap()).unwrap();
  let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
  let state = &params["state"];
  let old = "aa112233445566778899bbcc";
  let legacy = format!("{BROWSER}{old}={}", cookie.split_once('=').unwrap().1);
  let path = format!("{CALLBACK}?state={state}&error=access_denied");
  let ambiguous = format!("{legacy}; {BROWSER}0123456789abcdef01234567={}", handle(33));
  let wrong = format!("{BROWSER}{old}={}", handle(34));
  for cookie in [ambiguous, wrong] {
    let denied = app.clone().oneshot(get(&path, Some(&cookie))).await.unwrap();
    assert_eq!(denied.headers()[header::LOCATION], "/login?craft=failed");
  }
  let callback = app.clone().oneshot(get(&path, Some(&legacy))).await.unwrap();
  assert!(callback.headers()[header::LOCATION].to_str().unwrap().contains("cancelled"));
  assert!(callback.headers().get_all(header::SET_COOKIE).iter().any(|value| {
    let line = value.to_str().unwrap();
    line.starts_with(&format!("{BROWSER}{old}=;")) && line.ends_with("Max-Age=0")
  }));

  for (deadline, omit_login_prompt) in [(0, false), (901, false), (300, true)] {
    {
      let mut service = fixture.lock().unwrap();
      service.expires_in = Some(deadline);
      service.omit_login_prompt = omit_login_prompt;
    }
    let response = start(json!({ "action": "sign_in", "reauthenticate": omit_login_prompt })).await;
    assert_eq!(response.status(), 503);
    assert!(!response.headers().contains_key(header::SET_COOKIE));
  }
  task.abort();
}

#[tokio::test]
async fn connects_the_proven_tokencraft_user_and_checks_their_existing_access() {
  let pool = db::test_fixtures::create_test_pool().await;
  let fixture = Arc::new(Mutex::new(IdentityFixture::default()));
  let service = Router::new()
    .route(
      "/v1/products/tokencraft/*route",
      route_post(identity_endpoint),
    )
    .with_state(fixture.clone());
  let (base, task) = listen(service).await;
  let mut state = test_state(pool.clone());
  let legacy = api_gateway::build_router(state.clone());
  state.environment = config::Environment::Prod;
  let unconfigured = api_gateway::build_router(state.clone());
  let response = unconfigured.clone().oneshot(get("/v1/auth/craft", None)).await.unwrap();
  let options = body_json(response).await;
  assert_eq!(options["enabled"], false);
  assert_eq!(options["legacy_sign_in"], true);
  assert_eq!(unconfigured.oneshot(post("/v1/auth/login",
    json!({ "email": unique_email(), "password": PASSWORD }), None)).await.unwrap().status(), 401);
  state.craft_identity = Some(Arc::new(
    CraftIdentity::new(
      &base,
      ISSUER,
      handle(1),
      APP,
      SESSION_SECRET,
      true,
    )
    .unwrap(),
  ));
  let app = api_gateway::build_router(state.clone());
  let request = async |req| app.clone().oneshot(req).await.unwrap();

  let email = unique_email();
  let signup = legacy.clone().oneshot(post(
    "/v1/auth/signup",
    json!({ "email": email, "password": PASSWORD }),
    None,
  ))
  .await.unwrap();
  assert_eq!(signup.status(), StatusCode::CREATED);
  let old_cookie = session_cookie(&signup).unwrap();
  let signup = body_json(signup).await;
  let user_id = signup["user"]["id"].as_str().unwrap();
  let accounts = legacy.oneshot(get("/v1/accounts", Some(&old_cookie))).await.unwrap();
  assert_eq!(accounts.status(), 200);
  assert_eq!(request(get("/v1/accounts", Some(&old_cookie))).await.status(), 401);
  let old_accounts = body_json(accounts).await;
  assert_eq!(old_accounts["accounts"][0]["role"], "owner");
  let user: ids::UserId = user_id.parse().unwrap();
  let account: ids::AccountId = old_accounts["accounts"][0]["account_id"].as_str().unwrap().parse().unwrap();
  db_queries::gateway_projects::ensure_default(&pool, &account).await.unwrap();
  let project: ids::GatewayProjectId = sqlx::query_scalar::<_, String>(
    "SELECT id FROM gateway_projects WHERE account_id = $1 AND is_default",
  ).bind(account.as_str()).fetch_one(&pool).await.unwrap().parse().unwrap();
  let scope = RequestScope { account: &account, project: &project, client_ref: None };
  let credential = |name| format!("{user_id}-{name}");
  let prior_code = credential("prior-code");
  let prior_pending_code = credential("prior-pending-code");
  let prior_access = credential("prior-access");
  let prior_refresh = credential("prior-refresh");
  let prior_grant = seed_mcp_grant(&pool, &user, scope, &prior_code).await;
  seed_mcp_grant(&pool, &user, scope, &prior_pending_code).await;
  let scopes = gateway_mcp::exchange_code(&pool, mcp_exchange(&prior_code, &prior_access, &prior_refresh)).await.unwrap();
  assert!(scopes.is_some());
  assert!(gateway_mcp::find_access(&pool, &prior_access, MCP_RESOURCE).await.unwrap().is_some());

  let options = body_json(request(get("/v1/auth/craft", None)).await).await;
  assert_eq!(options["enabled"], true);
  assert_eq!(options["legacy_sign_in"], false);
  assert_eq!(options["enterprise_sso"], true);
  assert_eq!(request(post("/v1/auth/login",
    json!({ "email": email, "password": PASSWORD }), None)).await.status(), 403);
  assert_eq!(request(post("/v1/auth/signup",
    json!({ "email": unique_email(), "password": PASSWORD }), None)).await.status(), 403);
  assert_eq!(request(post("/v1/auth/oauth/github/callback",
    json!({ "code": "synthetic-code" }), None)).await.status(), 403);

  let start = |payload, origin| with_origin(post("/v1/auth/craft/start", payload, None), origin);
  for invalid in ["//external.fixture.test", "/\\external.fixture.test",
    "/..//external.fixture.test", "https://external.fixture.test"] {
    assert_eq!(request(start(json!({ "action": "sign_in", "return_to": invalid }), APP)).await.status(), 400);
  }
  assert_eq!(fixture.lock().unwrap().started, 0);

  let invalid_registration = start(json!({ "action": "sign_in", "intent": "register", "reauthenticate": true }), APP);
  assert_eq!(request(invalid_registration).await.status(), 400);
  let registration = request(start(json!({ "link": false, "intent": "register", "return_to": "/connect" }), APP)).await;
  assert_eq!(registration.status(), 200);
  let body = body_json(registration).await;
  let authorization = reqwest::Url::parse(body["authorization_url"].as_str().unwrap()).unwrap();
  assert!(authorization.query_pairs().any(|(key, value)| key == "prompt" && value == "create"));

  let connect = || json!({ "action": "connect", "email": email, "password": PASSWORD });
  assert_eq!(
    request(start(connect(), "https://other.fixture.test"))
      .await
      .status(),
    403
  );
  assert_eq!(
    request(start(
      json!({"action": "connect", "email": email, "password": "wrong"}),
      APP
    ))
    .await
    .status(),
    401
  );

  let produce_confirmation = async || {
    let begin = request(start(connect(), APP)).await;
    assert_eq!(begin.status(), 200);
    assert!(begin.headers().get_all(header::SET_COOKIE).iter().any(|cookie| {
      let cookie = cookie.to_str().unwrap();
      cookie.starts_with(BROWSER) && cookie.ends_with("Max-Age=300")
    }));
    let binding = get_cookie(&begin, BROWSER);
    let data = body_json(begin).await;
    let url = reqwest::Url::parse(data["authorization_url"].as_str().unwrap()).unwrap();
    let state = url
      .query_pairs()
      .find(|(name, _)| name == "state")
      .unwrap()
      .1;
    let callback = format!("{CALLBACK}?state={state}&code=synthetic-code");
    assert_eq!(
      request(get(&callback, None)).await.headers()[header::LOCATION],
      "/login?craft=failed"
    );
    let returned = request(get(&callback, Some(&binding))).await;
    assert_eq!(returned.headers()[header::LOCATION], "/login?craft=confirm");
    assert_eq!(
      request(get(&callback, Some(&binding))).await.headers()[header::LOCATION],
      "/login?craft=failed"
    );
    get_cookie(&returned, CONFIRM)
  };
  let confirm = |cookie: &str, origin| {
    with_origin(
      post(
        "/v1/auth/craft/confirm",
        json!({ "confirmed": true }),
        Some(cookie),
      ),
      origin,
    )
  };
  let stale = produce_confirmation().await;
  sqlx::query("UPDATE users SET password_version = password_version + 1 WHERE id = $1")
    .bind(user_id)
    .execute(&pool)
    .await
    .unwrap();
  assert_eq!(request(confirm(&stale, APP)).await.status(), 401);
  assert!(fixture.lock().unwrap().linked.is_none());

  let pending = produce_confirmation().await;
  assert_eq!(
    request(confirm(&pending, "https://other.fixture.test"))
      .await
      .status(),
    403
  );
  let review = "82244a30-adc6-4d28-b672-e454cff1d46d";
  fixture.lock().unwrap().review_reference = Some(review.into());
  let disputed = request(confirm(&pending, APP)).await;
  assert_eq!(disputed.status(), 409);
  assert!(session_cookie(&disputed).is_none());
  assert!(body_json(disputed).await["error"]["message"].as_str().unwrap().contains(review));
  assert!(fixture.lock().unwrap().linked.is_none());
  assert_eq!(request(get("/v1/auth/me", Some(&old_cookie))).await.status(), 401);
  fixture.lock().unwrap().review_reference = None;
  let linked = request(confirm(&pending, APP)).await;
  assert_eq!(linked.status(), 204);
  let shared = get_cookie(&linked, SESSION);
  assert_eq!(fixture.lock().unwrap().linked.as_deref(), Some(user_id));
  assert_eq!(fixture.lock().unwrap().finishes, 2);
  assert_eq!(
    request(get("/v1/auth/me", Some(&old_cookie)))
      .await
      .status(),
    401
  );
  let me = request(get("/v1/auth/me", Some(&shared))).await;
  assert_eq!(me.status(), 200);
  let me = body_json(me).await;
  assert_eq!(me["user"]["id"], user_id);
  let accounts = request(get("/v1/accounts", Some(&shared))).await;
  assert_eq!(accounts.status(), 200);
  assert_eq!(body_json(accounts).await, old_accounts);
  assert!(gateway_mcp::find_access(&pool, &prior_access, MCP_RESOURCE).await.unwrap().is_none());
  assert!(gateway_mcp::list_grants(&pool, &user, MCP_RESOURCE).await.unwrap().is_empty());
  let mut tx = pool.begin().await.unwrap();
  assert!(gateway_mcp::lock_access(&mut tx, scope, &prior_grant, &user, &prior_access, "requests:read").await.unwrap().is_none());
  tx.rollback().await.unwrap();
  assert!(gateway_mcp::exchange_code(&pool,
    mcp_exchange(&prior_pending_code, &credential("pending-access"), &credential("pending-refresh")),
  ).await.unwrap().is_none());
  assert!(gateway_mcp::rotate_token(&pool,
    mcp_exchange(&prior_refresh, &credential("prior-access-rotated"), &credential("prior-refresh-rotated")).rotation,
  ).await.unwrap().is_none());

  let new_code = credential("new-code");
  let new_access = credential("new-access");
  let new_refresh = credential("new-refresh");
  let new_grant = seed_mcp_grant(&pool, &user, scope, &new_code).await;
  assert!(gateway_mcp::exchange_code(&pool, mcp_exchange(&new_code, &new_access, &new_refresh)).await.unwrap().is_some());
  assert!(gateway_mcp::find_access(&pool, &new_access, MCP_RESOURCE).await.unwrap().is_some());
  let grants = gateway_mcp::list_grants(&pool, &user, MCP_RESOURCE).await.unwrap();
  assert_eq!(grants.len(), 1);
  assert_eq!(grants[0].id, new_grant);

  fixture.lock().unwrap().unavailable = true;
  assert_eq!(request(get("/v1/auth/craft", None)).await.status(), 503);
  assert_eq!(
    request(get("/v1/auth/me", Some(&shared))).await.status(),
    503
  );
  fixture.lock().unwrap().unavailable = false;
  let session_id = me["session_id"].as_str().unwrap();
  let removed = request(common::delete(
    &format!("/v1/auth/sessions/{session_id}"),
    Some(&shared),
  ))
  .await;
  assert_eq!(removed.status(), 200);
  assert_eq!(get_cookie(&removed, SIGNED_OUT), format!("{SIGNED_OUT}=1"));
  assert!(!removed.headers().get_all(header::SET_COOKIE).iter().any(|cookie|
    cookie.to_str().unwrap().starts_with(&format!("{SESSION}="))));
  assert_eq!(
    request(get("/v1/auth/me", Some(&shared))).await.status(),
    401
  );

  let deep_link = "/connect?source=setup#keys";
  let returning = request(start(json!({ "action": "sign_in", "return_to": deep_link }), APP)).await;
  let binding = get_cookie(&returning, BROWSER);
  let oauth_state = handle(10 + fixture.lock().unwrap().started);
  let returning = request(get(
    &format!("{CALLBACK}?state={oauth_state}&code=synthetic-code"),
    Some(&binding),
  ))
  .await;
  assert_eq!(returning.headers()[header::LOCATION], deep_link);
  assert!(gateway_mcp::find_access(&pool, &new_access, MCP_RESOURCE).await.unwrap().is_some());
  assert!(gateway_mcp::rotate_token(&pool,
    mcp_exchange(&new_refresh, &credential("new-access-rotated"), &credential("new-refresh-rotated")).rotation,
  ).await.unwrap().is_some());
  let browser_age = returning.headers().get_all(header::SET_COOKIE).iter()
    .filter_map(|v| v.to_str().ok()).find(|v| v.starts_with(&format!("{SESSION}=")))
    .and_then(|v| v.split("; ").find_map(|field| field.strip_prefix("Max-Age=")))
    .and_then(|v| v.parse::<i64>().ok()).unwrap();
  assert!((172_740..=172_800).contains(&browser_age));
  let shared = get_cookie(&returning, SESSION);
  let me = request(get("/v1/auth/me", Some(&shared))).await;
  assert_eq!(me.status(), StatusCode::OK);
  let me = body_json(me).await;
  let session_id = me["session_id"].as_str().unwrap();
  let logout = |origin| with_origin(post("/v1/auth/logout", json!({}), Some(&shared)), origin);
  let local_revoked = || async {
    sqlx::query_scalar::<_, bool>("SELECT revoked_at IS NOT NULL FROM sessions WHERE id = $1")
      .bind(session_id).fetch_one(&pool).await.unwrap()
  };
  let calls = fixture.lock().unwrap().revocation_calls;
  assert_eq!(request(logout("https://other.fixture.test")).await.status(), StatusCode::FORBIDDEN);
  assert_eq!(fixture.lock().unwrap().revocation_calls, calls);

  fixture.lock().unwrap().unconfirmed_revocation = true;
  let unconfirmed = request(logout(APP)).await;
  assert_eq!(unconfirmed.status(), StatusCode::SERVICE_UNAVAILABLE);
  assert!(!unconfirmed.headers().contains_key(header::SET_COOKIE));
  assert_eq!(request(get("/v1/auth/me", Some(&shared))).await.status(), StatusCode::OK);
  fixture.lock().unwrap().unconfirmed_revocation = false;

  let readonly_pool = sqlx::postgres::PgPoolOptions::new().max_connections(1)
    .connect_with(pool.connect_options().as_ref().clone().options([("default_transaction_read_only", "on")]))
    .await.unwrap();
  let mut readonly_state = state;
  readonly_state.pool = readonly_pool.clone();
  let partial = api_gateway::build_router(readonly_state).oneshot(logout(APP)).await.unwrap();
  assert_eq!(partial.status(), StatusCode::INTERNAL_SERVER_ERROR);
  assert!(!partial.headers().contains_key(header::SET_COOKIE));
  readonly_pool.close().await;
  assert!(fixture.lock().unwrap().revoked);
  assert!(!local_revoked().await);
  assert_eq!(request(get("/v1/accounts", Some(&shared))).await.status(), 401);
  assert_eq!(
    request(get("/v1/auth/me", Some(&format!("{shared}; {old_cookie}"))))
      .await
      .status(),
    401
  );
  for _ in 0..2 {
    let retry = request(logout(APP)).await;
    assert_eq!(retry.status(), StatusCode::OK);
    assert!(retry.headers().get_all(header::SET_COOKIE).iter().any(|cookie| {
      cookie.to_str().unwrap() == format!("{SESSION}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0")
    }));
    assert!(retry.headers().get_all(header::SET_COOKIE).iter().any(|cookie| {
      cookie.to_str().unwrap() == format!("{SIGNED_OUT}=1; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=2592000")
    }));
    let marker = get_cookie(&retry, SIGNED_OUT);
    let next = request(with_origin(post("/v1/auth/craft/start",
      json!({ "action": "sign_in", "reauthenticate": false }), Some(&marker)), APP)).await;
    assert_eq!(next.status(), 200);
    assert!(fixture.lock().unwrap().reauthenticated);
    assert!(local_revoked().await);
  }
  task.abort();
}

async fn seed_mcp_grant(
  pool: &db::PgPool, user: &ids::UserId, scope: RequestScope<'_>, code_hash: &str,
) -> ids::GatewayMcpGrantId {
  let session_version = db_queries::users::find_user_by_id(pool, user).await.unwrap().unwrap().session_version;
  let id = ids::GatewayMcpGrantId::generate();
  gateway_mcp::create_grant(pool, gateway_mcp::NewGrant {
    id: &id, user, session_version, account: scope.account, project: scope.project, client_ref: None,
    client: MCP_CLIENT, redirect_uri: MCP_REDIRECT, resource: MCP_RESOURCE, scopes: &["requests:read".into()],
    challenge: MCP_CHALLENGE, code_hash,
  }).await.unwrap();
  id
}

fn mcp_exchange<'a>(previous_hash: &'a str, access_hash: &'a str, refresh_hash: &'a str) -> gateway_mcp::CodeExchange<'a> {
  gateway_mcp::CodeExchange {
    rotation: gateway_mcp::TokenRotation { previous_hash, access_hash, refresh_hash, client: MCP_CLIENT, resource: MCP_RESOURCE },
    redirect_uri: MCP_REDIRECT,
    challenge: MCP_CHALLENGE,
  }
}

#[tokio::test]
async fn reconciles_a_direct_artcraft_id_profile_by_subject_after_fresh_sign_in() {
  let pool = db::test_fixtures::create_test_pool().await;
  let state = test_state(pool.clone());
  let legacy = api_gateway::build_router(state.clone());
  let email = unique_email();
  let created = legacy.clone().oneshot(post("/v1/auth/signup",
    json!({ "email": email, "password": PASSWORD }), None)).await.unwrap();
  let old_cookie = session_cookie(&created).unwrap();
  let body = body_json(created).await;
  let user = body["user"]["id"].as_str().unwrap().parse::<ids::UserId>().unwrap();
  let old_accounts = body_json(legacy.oneshot(get("/v1/accounts", Some(&old_cookie))).await.unwrap()).await;
  let subject = format!("fixture-{email}");
  db_queries::sso::create_sso_connection(&pool, db_queries::sso::NewSsoConnection {
    user_id: &user,
    provider: "artcraft",
    provider_user_id: &format!("{ISSUER}#{subject}"),
    provider_email: &email,
    provider_user_display_name: None,
  }).await.unwrap();
  sqlx::query("UPDATE users SET password_hash = NULL, email_verified_at = now() WHERE id = $1")
    .bind(user.as_str()).execute(&pool).await.unwrap();

  let profile = |authenticated_at| json!({
    "principalId": "44212ae4-b195-49d3-b3f4-09039762f2ac",
    "keycloakSubject": subject,
    "authenticatedAt": authenticated_at,
    "verifiedEmail": "changed-email@example.test",
  });
  let fixture = Arc::new(Mutex::new(IdentityFixture {
    started: 40,
    provisioning_profile: Some(profile(chrono::Utc::now() - chrono::Duration::minutes(6))),
    ..Default::default()
  }));
  let (base, task) = listen(Router::new().route("/v1/products/tokencraft/*route", route_post(identity_endpoint))
    .with_state(fixture.clone())).await;
  let app = api_gateway::build_router(api_gateway::state::AppState {
    craft_identity: Some(Arc::new(CraftIdentity::new(&base, ISSUER, handle(1), APP, SESSION_SECRET, true).unwrap())),
    environment: config::Environment::Prod,
    ..state
  });
  let request = async |req| app.clone().oneshot(req).await.unwrap();
  let begin = async |reauthenticate| {
    let response = request(with_origin(post("/v1/auth/craft/start",
      json!({ "action": "sign_in", "reauthenticate": reauthenticate, "return_to": "/connect" }), None), APP)).await;
    let cookie = get_cookie(&response, BROWSER);
    let url = reqwest::Url::parse(body_json(response).await["authorization_url"].as_str().unwrap()).unwrap();
    let state = url.query_pairs().find(|(name, _)| name == "state").unwrap().1;
    request(get(&format!("{CALLBACK}?state={state}&code=synthetic-code"), Some(&cookie))).await
  };
  let stale = begin(false).await;
  assert_eq!(stale.headers()[header::LOCATION], "/login?craft=reauthenticate&redirect_to=%2Fconnect");
  assert!(fixture.lock().unwrap().linked.is_none());

  fixture.lock().unwrap().provisioning_profile = Some(profile(chrono::Utc::now()));
  let fresh = begin(true).await;
  assert_eq!(fresh.headers()[header::LOCATION], "/login?craft=confirm&redirect_to=%2Fconnect");
  assert!(fixture.lock().unwrap().linked.is_none());
  let consent = get_cookie(&fresh, CONFIRM);
  let confirmed = request(with_origin(post("/v1/auth/craft/confirm",
    json!({ "confirmed": true }), Some(&consent)), APP)).await;
  assert_eq!(confirmed.status(), 204);
  assert!(confirmed.headers().get_all(header::SET_COOKIE).iter().any(|cookie| {
    cookie.to_str().unwrap() == format!("{SIGNED_OUT}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0")
  }));
  let shared = get_cookie(&confirmed, SESSION);
  let me = body_json(request(get("/v1/auth/me", Some(&shared))).await).await;
  assert_eq!(me["user"]["id"], user.as_str());
  assert_eq!(body_json(request(get("/v1/accounts", Some(&shared))).await).await, old_accounts);
  assert_eq!(fixture.lock().unwrap().operation_count, 0);
  task.abort();
}

#[tokio::test]
async fn homepage_resume_requires_a_link_and_preserves_current_browser_choices() {
  let pool = db::test_fixtures::create_test_pool().await;
  let fixture = Arc::new(Mutex::new(IdentityFixture { started: 120, ..Default::default() }));
  let (base, task) = listen(Router::new().route("/v1/products/tokencraft/*route", route_post(identity_endpoint))
    .with_state(fixture.clone())).await;
  let mut state = test_state(pool);
  let legacy = api_gateway::build_router(state.clone());
  let signup = legacy.oneshot(post("/v1/auth/signup", json!({ "email": unique_email(), "password": PASSWORD }), None)).await.unwrap();
  let user = body_json(signup).await["user"]["id"].as_str().unwrap().to_owned();
  state.environment = config::Environment::Prod;
  state.craft_identity = Some(Arc::new(CraftIdentity::new(&base, ISSUER, handle(1), APP, SESSION_SECRET, true).unwrap()));
  let app = api_gateway::build_router(state);
  let request = async |req| app.clone().oneshot(req).await.unwrap();
  fn start(cookie: Option<&str>) -> Request<Body> {
    with_origin(post("/v1/auth/craft/start", json!({ "action": "resume" }), cookie), APP)
  }
  for name in [SIGNED_OUT, SESSION, CONFIRM, PROVISION, GOOGLE_BROWSER, GITHUB_BROWSER, BROWSER, "foundation_session"] {
    let cookie = format!("{name}=busy");
    let response = request(start(Some(&cookie))).await;
    assert_eq!(response.status(), 403);
    assert!(!response.headers().contains_key(header::SET_COOKIE));
  }
  assert_eq!(fixture.lock().unwrap().started, 120);
  for outcome in ["guest", "unlinked", "signed-out", "linked"] {
    if outcome == "linked" || outcome == "signed-out" {
      fixture.lock().unwrap().linked = Some(user.clone());
    }
    let response = request(start(None)).await;
    assert_eq!(response.status(), 200);
    assert_eq!(response.headers().get_all(header::SET_COOKIE).iter().count(), 1);
    let mut binding = get_cookie(&response, BROWSER);
    assert!(binding.starts_with(&format!("{BROWSER}v2-")));
    let url = reqwest::Url::parse(body_json(response).await["authorization_url"].as_str().unwrap()).unwrap();
    let params: HashMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(params["prompt"], "none");
    if outcome == "signed-out" {
      binding.push_str(&format!("; {SIGNED_OUT}=1"));
    }
    let result = if outcome == "guest" { "error=login_required" } else { "code=synthetic-code" };
    let path = format!("{CALLBACK}?{result}&state={}", params["state"]);
    let callback = request(get(&path, Some(&binding))).await;
    if outcome == "linked" {
      assert_eq!(callback.headers()[header::LOCATION], "/dashboard");
      let shared = get_cookie(&callback, SESSION);
      assert_eq!(request(get("/v1/auth/me", Some(&shared))).await.status(), 200);
    } else {
      assert_eq!(callback.headers()[header::LOCATION], "/?craft=checked");
      assert_eq!(callback.headers().get_all(header::SET_COOKIE).iter().count(), 1);
    }
  }
  assert_eq!(fixture.lock().unwrap().finishes, 2);
  task.abort();
}
