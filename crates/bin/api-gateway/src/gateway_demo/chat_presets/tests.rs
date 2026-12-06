use std::sync::Arc;

use axum::{
    body::{to_bytes, Body},
    http::{header, Method, Request, StatusCode},
    response::Response,
    Router,
};
use db_queries::{
    gateway_projects::{self, ProjectGrant},
    members,
};
use enums::MemberRole;
use ids::{AccountId, GatewayProjectId, UserId};
use serde_json::{json, Value};
use tower::ServiceExt;

use crate::{auth::token::JwtKeys, AppState};

async fn send(
    app: &Router,
    method: Method,
    url: &str,
    cookie: Option<&str>,
    json: Option<Value>,
) -> Response {
    let mut request = Request::builder().method(method).uri(url);
    if let Some(cookie) = cookie {
        request = request.header(header::COOKIE, cookie);
    }
    let body = if let Some(value) = json {
        request = request.header(header::CONTENT_TYPE, "application/json");
        Body::from(value.to_string())
    } else {
        Body::empty()
    };
    app.clone()
        .oneshot(request.body(body).unwrap())
        .await
        .unwrap()
}

async fn body(response: Response) -> Value {
    serde_json::from_slice(&to_bytes(response.into_body(), 32 * 1024).await.unwrap()).unwrap()
}

async fn signup(app: &Router, pool: &db::PgPool) -> (String, UserId, AccountId) {
    let response = send(app, Method::POST, "/v1/auth/signup", None, Some(json!({
        "email": format!("{}@example.test", id_core::mint("fixture")), "password": "fixture-password",
    }))).await;
    assert_eq!(response.status(), StatusCode::CREATED);
    let cookie = response
        .headers()
        .get_all(header::SET_COOKIE)
        .iter()
        .find_map(|value| {
            let cookie = value.to_str().ok()?.split(';').next()?;
            cookie
                .starts_with("foundation_session=")
                .then(|| cookie.to_owned())
        })
        .unwrap();
    let user: UserId = body(response).await["user"]["id"]
        .as_str()
        .unwrap()
        .parse()
        .unwrap();
    let account = members::list_memberships_for_user(pool, &user)
        .await
        .unwrap()
        .remove(0)
        .account_id;
    (cookie, user, account)
}

#[tokio::test]
async fn scoped_preset_lifecycle_preserves_versions_and_rejects_client_access() {
    let pool = db::test_fixtures::create_test_pool().await;
    let state = AppState {
        pool: pool.clone(),
        jwt: Arc::new(JwtKeys::new("fixture-secret")),
        cookie_domain: "localhost".into(),
        cookie_secure: false,
        app_base_url: "http://localhost:3000".into(),
        email_from: "fixture@example.test".into(),
        resend_api_key: None,
        bucket: None,
        cdn_base_url: "http://localhost:9000".into(),
        environment: config::Environment::Test,
        status_message: None,
        google: None,
        github: None,
        artcraft: None,
    };
    let app = crate::build_router(state.clone()).merge(super::router().with_state(state));
    let (owner, _, account) = signup(&app, &pool).await;
    let (member, user, _) = signup(&app, &pool).await;
    let project = GatewayProjectId::generate();
    let other_project = GatewayProjectId::generate();
    for id in [&project, &other_project] {
        gateway_projects::create_project(&pool, &account, id, "Preset fixture")
            .await
            .unwrap();
    }
    let base = |id: &GatewayProjectId| format!("/v1/projects/{id}/presets");
    let url = |path: &str| format!("{path}?account_id={account}");
    let list = url(&base(&project));
    let current = url(&format!("{}/writer", base(&project)));
    let first = url(&format!("{}/writer/versions/1", base(&project)));
    let first_config =
        json!({"model":"fixture-chat", "system_message":"Use short answers.", "temperature":0.0});
    let create = json!({"slug":"writer", "config":first_config});
    let response = send(
        &app,
        Method::POST,
        &list,
        Some(&owner),
        Some(create.clone()),
    )
    .await;
    assert_eq!(response.status(), StatusCode::CREATED);
    assert_eq!(body(response).await["revision"], 1);
    assert_eq!(
        send(
            &app,
            Method::POST,
            &list,
            Some(&owner),
            Some(create.clone())
        )
        .await
        .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        send(&app, Method::GET, &current, Some(&member), None)
            .await
            .status(),
        StatusCode::NOT_FOUND
    );
    let cross_project = url(&format!("{}/writer", base(&other_project)));
    assert_eq!(
        send(&app, Method::GET, &cross_project, Some(&owner), None)
            .await
            .status(),
        StatusCode::NOT_FOUND
    );

    let left = json!({"expected_revision":1, "config":{"model":"fixture-chat", "system_message":"Draft A."}});
    let right = json!({"expected_revision":1, "config":{"model":"fixture-chat", "system_message":"Draft B."}});
    let (one, two) = tokio::join!(
        send(&app, Method::PUT, &current, Some(&owner), Some(left)),
        send(&app, Method::PUT, &current, Some(&owner), Some(right))
    );
    let mut statuses = [one.status(), two.status()];
    statuses.sort();
    assert_eq!(statuses, [StatusCode::OK, StatusCode::CONFLICT]);
    assert_eq!(
        body(send(&app, Method::GET, &first, Some(&owner), None).await).await["config"],
        first_config
    );
    assert_eq!(
        body(send(&app, Method::GET, &list, Some(&owner), None).await).await["presets"][0]
            ["revision"],
        2
    );

    let membership = members::create_membership(&pool, &account, &user, MemberRole::Member)
        .await
        .unwrap();
    gateway_projects::put_grant(
        &pool,
        ProjectGrant {
            account: &account,
            project: &project,
            membership: &membership.id,
            role: "client_viewer",
            client_ref: Some("test-client"),
        },
    )
    .await
    .unwrap();
    assert_eq!(
        send(&app, Method::GET, &first, Some(&member), None)
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
    gateway_projects::put_grant(
        &pool,
        ProjectGrant {
            account: &account,
            project: &project,
            membership: &membership.id,
            role: "developer",
            client_ref: None,
        },
    )
    .await
    .unwrap();
    assert_eq!(
        send(&app, Method::GET, &first, Some(&member), None)
            .await
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        send(&app, Method::POST, &list, Some(&member), Some(create))
            .await
            .status(),
        StatusCode::FORBIDDEN
    );
}
