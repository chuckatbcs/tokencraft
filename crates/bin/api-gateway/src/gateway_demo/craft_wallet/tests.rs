use super::settlement::{advance, reserve};
use super::*;
use axum::{extract::State, http::StatusCode, routing::post};
use db_queries::gateway_requests::{
    DispatchAuthorization, SubmitBindings, begin_provider_submission, claim_provider_run,
};
use std::sync::atomic::{AtomicUsize, Ordering};

#[test]
fn craft_wallet_receipt_segments_preserve_legacy_and_opaque_ids() {
    for id in [
        "ae8c13ad-8e6d-4d8a-8e5a-66d92d2ea361",
        "topup_01jgfjjz3ywwy04eheht8396xm",
        "FutureId_2ygPqz",
    ] {
        assert!(safe_receipt_segment(id));
    }
    for id in ["", "../topups", "a/b", "a%2Fb", "a?x=y"] {
        assert!(!safe_receipt_segment(id));
    }
}

#[test]
fn wallet_requests_preserve_the_configured_authority_and_route() {
    let origin = Url::parse("https://wallet.test/").unwrap();
    let wallet = Settings {
        console: origin.clone(), origin: origin.clone(), key: String::new(),
        http: Client::new(), read_only: true,
    };
    for (item, method, path) in [
        (WalletItem::Topup, Method::GET, "/v1/topups/ref_1"),
        (WalletItem::Capture, Method::POST, "/v2/holds/ref_1/capture"),
        (WalletItem::Release, Method::POST, "/v2/holds/ref_1/release"),
    ] {
        let req = wallet.item_request(item, "ref_1").unwrap().build().unwrap();
        assert_eq!(req.method(), method);
        assert_eq!(req.url().origin(), origin.origin());
        assert_eq!(req.url().path(), path);
        assert!(req.url().query().is_none() && req.url().fragment().is_none());
        for invalid in ["", "embedded/slash", "name?field", "part#two", &"a".repeat(129)] {
            assert!(wallet.item_request(item, invalid).is_none());
        }
    }
}

#[tokio::test]
async fn craft_wallet_admission_reports_limits_and_declines_paused_reservations() {
    let app = Router::new()
        .route(
            "/v2/holds",
            post(|Json(body): Json<serde_json::Value>| async move {
                let error = if body["operationId"] == "closed-fixture" {
                    "wallet_account_closed"
                } else {
                    "wallet_spending_paused"
                };
                (
                    StatusCode::CONFLICT,
                    Json(serde_json::json!({ "error": error })),
                )
            }),
        )
        .route(
            "/topups",
            post(|| async {
                (
                    StatusCode::CONFLICT,
                    Json(serde_json::json!({ "error": "wallet_checkout_limit" })),
                )
            }),
        )
        .route(
            "/limit",
            post(|| async {
                (
                    StatusCode::CONFLICT,
                    Json(serde_json::json!({ "error": "wallet_balance_limit" })),
                )
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let wallet = Settings {
        console: origin.clone(),
        origin,
        key: "fixture".into(),
        http: Client::new(),
        read_only: false,
    };
    let mut job = db_queries::gateway_craft_wallet::Job {
        request_id: "job-fixture".into(),
        local_user_id: "user-fixture".into(),
        linked_subject: "sandbox-subject".into(),
        amount_usd_units: "1200000000000000".into(),
        lease: 1,
        action: "reserve".into(),
    };
    assert!(!reserve(&wallet, &job).await.unwrap());
    job.request_id = "closed-fixture".into();
    assert!(!reserve(&wallet, &job).await.unwrap());
    assert!(matches!(
        wallet.billing_response::<TopupReceipt>(wallet.request(Method::POST, "/topups")).await,
        Err(ApiError::Conflict(message)) if message == "Finish an open checkout or wait for it to expire before starting another."
    ));
    assert!(matches!(
        wallet.billing_response::<TopupReceipt>(wallet.request(Method::POST, "/limit")).await,
        Err(ApiError::Conflict(message)) if message == "This top-up would exceed your wallet balance limit. Choose a smaller amount or check pending payments."
    ));
    server.abort();
}

#[tokio::test]
async fn craft_wallet_recovers_a_lost_reservation_and_captures_once() {
    // A claimant takes the oldest due job across all accounts in the DB.
    // Run the lost-capture case after the normal queue is drained.
    settlement_journey(false).await;
    settlement_journey(true).await;
}

async fn settlement_journey(refund_after_capture: bool) {
    let pool = db::test_fixtures::create_test_pool().await;
    let account = ids::AccountId::generate();
    let user = ids::UserId::generate();
    let project = ids::GatewayProjectId::generate();
    let request = ids::GatewayRequestId::generate();
    let subject: String = sqlx::query_scalar("SELECT gen_random_uuid()::text")
        .fetch_one(&pool)
        .await
        .unwrap();
    let linked = format!("https://example.test/realms/artcraft#{subject}");
    let email = format!("{user}@example.test");
    sqlx::query("INSERT INTO accounts (id, placeholder_business_name, status) VALUES ($1, 'wallet fixture', 'active')")
        .bind(account.as_str()).execute(&pool).await.unwrap();
    sqlx::query(
        "INSERT INTO users (id, email, email_clean, email_original) VALUES ($1, $2, $2, $2)",
    )
    .bind(user.as_str())
    .bind(&email)
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO user_sso_connections (user_id, provider, provider_user_id, provider_email, last_used_at)
                 VALUES ($1, 'artcraft', $2, $3, statement_timestamp())")
        .bind(user.as_str()).bind(&linked).bind(&email).execute(&pool).await.unwrap();
    sqlx::query(
        "INSERT INTO gateway_projects (id, account_id, name) VALUES ($1, $2, 'wallet fixture')",
    )
    .bind(project.as_str())
    .bind(account.as_str())
    .execute(&pool)
    .await
    .unwrap();
    sqlx::query("INSERT INTO gateway_requests (id, account_id, project_id, actor_id, idempotency_digest, intent_digest,
                 model, offer_id, provider, quote, adapter, estimated_usd_nanos)
                 VALUES ($1, $2, $3, $4, repeat('b',64), repeat('c',64), 'fixture', 'fixture', 'fal',
                 '{\"currency\":\"USD\",\"funding\":{\"mode\":\"managed_credits\",\"managed_wallet_amount_usd_units\":\"1200000000000000\"}}', 'connector_queue', 100)")
        .bind(request.as_str()).bind(account.as_str()).bind(project.as_str()).bind(user.as_str())
        .execute(&pool).await.unwrap();
    let binding = crate::auth::service::sha256_hex(request.as_str());
    sqlx::query("INSERT INTO gateway_provider_runs (request_id, binding_digest, upstream_model, request_payload)
                 VALUES ($1, $2, 'fixture', $3)")
        .bind(request.as_str())
        .bind(&binding)
        .bind(b"fixture".as_slice())
        .execute(&pool)
        .await
        .unwrap();
    let mut connection = pool.acquire().await.unwrap();
    db_queries::gateway_craft_wallet::enqueue(
        &mut connection,
        request.as_str(),
        user.as_str(),
        &linked,
    )
    .await
    .unwrap();
    drop(connection);

    let dispatch = "UPDATE gateway_requests SET dispatched_at = statement_timestamp(), guarded_dispatch_at = statement_timestamp()
                    WHERE id = $1";
    assert!(
        sqlx::query(dispatch)
            .bind(request.as_str())
            .execute(&pool)
            .await
            .is_err()
    );

    // The first reply goes missing after the simulated wallet receives the
    // reservation. The next claimant must use the same operation ID.
    let reservations = Arc::new(AtomicUsize::new(0));
    let captures = Arc::new(AtomicUsize::new(0));
    let request_id = request.to_string();
    let app = Router::new()
        .route("/v2/holds", post({
            let request_id = request_id.clone();
            let local = user.to_string();
            move |State((reservations, _)): State<(Arc<AtomicUsize>, Arc<AtomicUsize>)>,
                headers: HeaderMap, Json(body): Json<serde_json::Value>| {
                assert_eq!(headers["x-craft-client"], "tokencraft");
                assert_eq!(headers["x-craft-local-user"], local);
                assert_eq!(headers["x-craft-linked-subject"], linked);
                let request_id = request_id.clone();
                async move {
                    assert_eq!(body["operationId"], request_id);
                    assert_eq!(body["amountUsdUnits"], "1200000000000000");
                    let status = if reservations.fetch_add(1, Ordering::SeqCst) == 0 {
                        StatusCode::SERVICE_UNAVAILABLE
                    } else {
                        StatusCode::OK
                    };
                    (status, Json(serde_json::json!({
                        "operationId": request_id, "amountUsdUnits": "1200000000000000", "status": "held",
                    })))
                }
            }
        }))
        .route("/v2/holds/:id/capture", post(
            move |State((_, captures)): State<(Arc<AtomicUsize>, Arc<AtomicUsize>)>,
                Path(id): Path<String>| async move {
                let attempt = captures.fetch_add(1, Ordering::SeqCst);
                // The capture committed, but its acknowledgement was lost. The
                // Wallet returns its current state when the same capture is retried.
                if refund_after_capture && attempt == 0 {
                    return (StatusCode::BAD_GATEWAY, Json(serde_json::Value::Null));
                }
                let status = if refund_after_capture { "refunded" } else { "captured" };
                let amount = if refund_after_capture && attempt == 1 { "1" } else { "1200000000000000" };
                (StatusCode::OK, Json(serde_json::json!({
                    "operationId": id, "amountUsdUnits": amount, "status": status
                })))
            }
        ))
        .with_state((Arc::clone(&reservations), Arc::clone(&captures)));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = Url::parse(&format!("http://{}/", listener.local_addr().unwrap())).unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let wallet = Settings {
        console: origin.clone(),
        origin,
        key: "fixture".into(),
        http: Client::new(),
        read_only: false,
    };

    assert!(advance(&pool, &wallet).await.is_err());
    assert!(
        sqlx::query(dispatch)
            .bind(request.as_str())
            .execute(&pool)
            .await
            .is_err()
    );
    sqlx::query("UPDATE gateway_craft_wallet_jobs SET retry_after = statement_timestamp() WHERE request_id = $1")
        .bind(request.as_str()).execute(&pool).await.unwrap();
    advance(&pool, &wallet).await.unwrap();
    assert_eq!(reservations.load(Ordering::SeqCst), 2);
    let run = claim_provider_run(
        &pool,
        SubmitBindings {
            local_chat: &[],
            connectors: &[binding],
            connector_recovery: &[],
            cell: None,
        },
        || true,
    )
    .await
    .unwrap()
    .unwrap();
    assert_eq!(run.request_id, request.as_str());
    let authorized = begin_provider_submission(
        &pool,
        &run,
        DispatchAuthorization {
            organization: 0,
            project: 0,
            alternate_estimated_usd_nanos: None,
            credential_model: None,
            cell: None,
        },
    )
    .await
    .unwrap();
    assert!(
        authorized,
        "the shared-wallet hold authorizes the provider send"
    );
    sqlx::query("UPDATE gateway_requests SET succeeded_at = statement_timestamp() WHERE id = $1")
        .bind(request.as_str())
        .execute(&pool)
        .await
        .unwrap();

    if refund_after_capture {
        // Neither a lost reply nor a mismatched refund receipt proves capture.
        for _ in 0..2 {
            assert!(advance(&pool, &wallet).await.is_err());
            let pending = sqlx::query(
                "UPDATE gateway_craft_wallet_jobs SET retry_after = statement_timestamp()
                 WHERE request_id = $1 AND state = 'held'",
            )
            .bind(request.as_str())
            .execute(&pool)
            .await
            .unwrap();
            assert_eq!(pending.rows_affected(), 1);
        }
    }
    advance(&pool, &wallet).await.unwrap();
    advance(&pool, &wallet).await.unwrap();
    let attempts = if refund_after_capture { 3 } else { 1 };
    assert_eq!(captures.load(Ordering::SeqCst), attempts);
    assert_eq!(reservations.load(Ordering::SeqCst), 2);
    let state: String =
        sqlx::query_scalar("SELECT state FROM gateway_craft_wallet_jobs WHERE request_id = $1")
            .bind(request.as_str())
            .fetch_one(&pool)
            .await
            .unwrap();
    assert_eq!(state, "captured");
    server.abort();
}

#[tokio::test]
async fn linked_balance_checks_the_production_ledger_and_forwards_both_identifiers() {
    const SUBJECT: &str =
        "https://example.test/realms/artcraft#c1111111-1111-4111-8111-111111111111";
    let app = Router::new().route("/v2/wallet", get(|headers: HeaderMap| async move {
        assert_eq!(headers["x-craft-client"], "tokencraft");
        assert_eq!(headers["x-craft-local-user"], "local-user");
        let mut response = HeaderMap::new();
        if headers["x-craft-linked-subject"] == SUBJECT {
            response.insert("X-Craft-Wallet-Environment", header::HeaderValue::from_static("production"));
        }
        (response, Json(serde_json::json!({
            "currency": "USD", "postedUsdUnits": "9007199254740993",
            "availableUsdUnits": "9007199254740992", "reservedUsdUnits": "1", "underReview": false
        })))
    }));
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let mut wallet = Settings {
        console: origin.clone(),
        origin,
        key: "fixture".into(),
        http: Client::new(),
        read_only: true,
    };
    assert!(matches!(
        linked_balance(&wallet, "local-user", "unmarked").await,
        Err(ApiError::ServiceUnavailable(_))
    ));
    let balance = linked_balance(&wallet, "local-user", SUBJECT)
        .await
        .unwrap();
    assert_eq!(balance.posted_usd_units, "9007199254740993");
    wallet.read_only = false;
    assert!(
        linked_balance(&wallet, "local-user", "unmarked")
            .await
            .is_ok()
    );
    server.abort();
}
