use std::time::Duration;

use serde_json::json;
use tokencraft_sdk::{
    AssetReference, AssetSource, ChatBatchInput, ChatBatchOptions, ChatBatchStatus, ChatCacheStatus, ChatContentPart, ChatMessage, CompatibleChatOptions, CurrentKeyKind, Error, InferenceInput, InferenceOptions, InferenceOutput, InferenceRequest,
    ChatPerformanceTargetsOutcome, ChatResponseHealingOutcome, GenerationPerformanceSort, InferenceResult, InputKind, ModelFilters, ModelInputModality, ModelOutputModality, OperationFeature,
    OperationKind, OperationWorkload, Provider, Quote, QuoteInput, Ranking,
    RequestStatus, Role, SubmitOptions, TokenCraftClient, VideoCapability, WaitOptions, Workload,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    task::JoinHandle,
    time::timeout,
};

const REQUEST: &str = "req_01m881w0c8np13xfvetqsbk8m0";
const PROJECT: &str = "proj_01m881w0c8np13xfvetqsbk8m0";
const TRACEPARENT: &str = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";

#[tokio::test]
async fn chat_synthesis_preserves_the_signed_quote_intent_and_client_scope() {
    use tokencraft_sdk::ChatSynthesisInput;

    let batch = REQUEST.replacen("req_", "batch_", 1);
    let quote_id = format!("quo_s1_{}", "a".repeat(96));
    let input = ChatSynthesisInput {
        model: "third-fixture", question: "What do they agree on?", ordinals: &[1, 0], max_total_usd_nanos: 1000,
    };
    let wire = json!({
        "id": quote_id, "catalog_revision": "synthetic", "currency": "USD", "expires_at": "2099-01-01T00:00:00Z",
        "selected_offer_id": null, "candidates": [],
        "input": {"model": "third-fixture", "workload": {"kind": "text", "max_input_tokens": 100, "max_output_tokens": 1500},
            "max_total_usd_nanos": 1000},
        "synthesis": { "batch_id": batch, "sources": [
            {"ordinal": 0, "request_id": REQUEST, "model": "first-fixture"},
            {"ordinal": 1, "request_id": format!("{}1", &REQUEST[..REQUEST.len()-1]), "model": "second-fixture"},
        ] }
    });
    let (origin, captured) = reply("200 OK", "", &wire.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let quote = client.quote_chat_synthesis(&batch, &input, Some("studio")).await.unwrap();
    assert_eq!(quote.synthesis.sources.len(), 2);
    let (head, sent) = captured.await.unwrap();
    assert!(head.starts_with(&format!("post /edge/v1/chat/batches/{batch}/synthesis/quote http/")));
    assert!(head.contains("x-tokencraft-client-ref: studio\r\n"));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&sent).unwrap(), json!(input));

    let location = format!("/v1/requests/{REQUEST}");
    let receipt_headers = format!("TokenCraft-Request-Id: {REQUEST}\r\nLocation: {location}\r\n");
    let receipt = json!({ "id": REQUEST, "project_id": PROJECT, "status_url": location });
    let (origin, captured) = reply("202 Accepted", &receipt_headers, &receipt.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let accepted = client.submit_chat_synthesis(&batch, &input, &quote, "fixture-synthesis", Some("studio")).await.unwrap();
    assert_eq!(accepted.id, REQUEST);
    let (head, sent) = captured.await.unwrap();
    assert!(head.starts_with(&format!("post /edge/v1/chat/batches/{batch}/synthesis http/")));
    assert!(head.contains("x-tokencraft-client-ref: studio\r\n"));
    assert!(head.contains("idempotency-key: fixture-synthesis\r\n"));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&sent).unwrap(), json!({"input": input, "quote_id": quote_id}));
}

#[tokio::test]
async fn private_request_metadata_reads_exact_client_and_keeps_debug_redacted() {
    let (origin, captured) = reply("200 OK", "Cache-Control: private, no-store\r\n",
        r#"{"metadata":{"episode":"fixture-private-value"},"expires_at":"2099-01-01T00:00:00Z"}"#).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let value = client.request_metadata(REQUEST, Some("scope:fixture")).await.unwrap();
    assert_eq!(value.metadata.0["episode"], "fixture-private-value");
    assert_eq!(value.expires_at.as_deref(), Some("2099-01-01T00:00:00Z"));
    assert!(!format!("{value:?}").contains("fixture-private-value"));
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with(&format!("get /edge/v1/requests/{REQUEST}/metadata http/")));
    assert!(head.contains("x-tokencraft-client-ref: scope:fixture\r\n"));
    assert!(head.contains("cache-control: no-store\r\n"));
}

#[tokio::test]
async fn background_responses_validate_receipt_identity_and_read_current_results() {
    use tokencraft_sdk::{BackgroundResponseOptions, ResponseOutput, ResponseResultStatus, ResponseStatus};

    let id = REQUEST.replacen("req_", "resp_", 1);
    let previous = "resp_01m881w0c8np13xfvetqsbk8m1";
    let location = format!("/v1/responses/{id}?client_ref=writer");
    let receipt = json!({ "id":id, "object":"response", "background":true, "request_id":REQUEST,
        "project_id":PROJECT, "response_url":location, "status_url":format!("/v1/requests/{REQUEST}"),
        "status":"queued", "store":true, "previous_response_id":previous });
    let headers = format!("Location: {location}\r\nTokenCraft-Request-Id: {REQUEST}\r\n");
    let (origin, captured) = reply("202 Accepted", &headers, &receipt.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let input = json!({"model":"fixture-chat","input":"A synthetic request","max_output_tokens":24,
        "store":true,"previous_response_id":previous});
    let accepted = client.submit_background_response(&input, BackgroundResponseOptions {
        client_ref: Some("writer"), max_cost_nanos: Some(100_000),
        ..BackgroundResponseOptions::new("queue-response-once")
    }).await.unwrap();
    assert_eq!(accepted.request_id, REQUEST);
    assert_eq!(accepted.status, ResponseStatus::Queued);
    assert!(accepted.store);
    assert_eq!(accepted.previous_response_id.as_deref(), Some(previous));
    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with("post /edge/v1/responses http/"));
    assert!(head.contains("idempotency-key: queue-response-once\r\n"));
    assert!(head.contains("x-tokencraft-client-ref: writer\r\n"));
    assert!(head.contains("x-tokencraft-max-cost-nanos: 100000\r\n"));
    let mut expected = input.clone();
    expected["background"] = json!(true);
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(), expected);

    let mut completed = receipt;
    completed.as_object_mut().unwrap().extend(json!({
        "status":"completed", "request_status":"succeeded", "created_at":123, "completed_at":124,
        "model":"fixture-chat", "service_tier":"default", "can_cancel":false, "result_status":"available",
        "result_expires_at":"2090-01-01T00:00:00Z", "usage":null, "error":null, "incomplete_details":null,
        "output":[{"id":"fc_test","type":"function_call","status":"completed",
            "call_id":"tool_fixture","name":"calendar","arguments":"{}"}]
    }).as_object().unwrap().clone());
    let (origin, captured) = reply("200 OK", "", &completed.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let result = client.background_response(&id, Some("writer")).await.unwrap();
    assert_eq!(result.result_status, Some(ResponseResultStatus::Available));
    assert_eq!(result.result_expires_at.as_deref(), Some("2090-01-01T00:00:00Z"));
    assert!(matches!(&result.output[0], ResponseOutput::FunctionCall { name, .. } if name == "calendar"));
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with(&format!("get /edge/v1/responses/{id}?client_ref=writer ")));
    assert!(matches!(client.background_response(REQUEST, None).await, Err(Error::InvalidInput(_))));
}

#[tokio::test]
async fn router_activity_uses_an_exact_client_window_and_preserves_reported_zero() {
    use tokencraft_sdk::{ChatRouter, RouterActivityOptions};
    let report = json!({
        "project_id": PROJECT, "client_ref":"route:client", "router":"auto-code",
        "from":"2026-12-01", "to":"2026-12-02",
        "buckets":[{
            "day":"2026-12-01","model":"fixture-chat","provider":"self_hosted","requests":1,"succeeded":1,
            "failed":0,"pending":0,"unconfirmed":0,"canceled":0,"fell_back":1,"provider_cost_requests":1,
            "estimated_usd_nanos":"2000","provider_reported_usd_nanos":"0",
            "latest_request_id":REQUEST,"latest_request_at":"2026-12-01T06:00:00Z"
        }]
    });
    let (origin, captured) = reply("200 OK", "", &report.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let result = client.router_activity(ChatRouter::AutoCode, RouterActivityOptions {
        from: Some("2026-12-01"), to: Some("2026-12-02"), client_ref: Some("route:client"),
    }).await.unwrap();
    assert_eq!(result.router, ChatRouter::AutoCode);
    assert_eq!(result.buckets[0].provider_reported_usd_nanos.as_deref(), Some("0"));
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with("get /edge/v1/requests/router-activity?router=auto-code"));
    assert!(head.contains("from=2026-12-01&to=2026-12-02&client_ref=route%3aclient"));
    assert!(head.contains("cache-control: no-store\r\n"));
}

#[tokio::test]
async fn video_uses_signed_preview_and_verifies_the_scoped_download() {
    use sha2::{Digest, Sha256};
    use tokencraft_sdk::{VideoContentStatus, VideoGeneration, VideoGenerationInput};

    let input = VideoGenerationInput {
        model: "studio-video".into(), prompt: "Synthetic blue vase".into(),
        duration_seconds: 5, aspect_ratio: "16:9".into(), resolution: "720p".into(),
        client_ref: Some("studio".into()), seed: Some(0),
        ..Default::default()
    };
    let (origin, captured) = reply("200 OK", "", r#"{"id":"quote1","catalog_revision":"v1","candidates":[]}"#).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let quote = client.preview_video(&input).await.unwrap();
    assert_eq!(quote.id, "quote1");
    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with("post /edge/v1/videos http/"));
    assert!(!head.contains("idempotency-key:"));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(), json!({
        "model":"studio-video", "prompt":"Synthetic blue vase", "duration_seconds":5,
        "aspect_ratio":"16:9", "resolution":"720p", "client_ref":"studio", "seed":0, "dry_run":true
    }));

    let video_url = format!("/v1/videos/{REQUEST}?client_ref=studio");
    let accepted = json!({"id":REQUEST,"project_id":PROJECT,"status_url":format!("/v1/requests/{REQUEST}"),
        "video_url":video_url});
    let headers = format!("Location: {video_url}\r\nTokenCraft-Request-Id: {REQUEST}\r\n");
    let (origin, captured) = reply("202 Accepted", &headers, &accepted.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let accepted = client.submit_video_generation(&VideoGenerationInput { quote_id: Some(quote.id), ..input }, "video-once").await.unwrap();
    assert_eq!(accepted.video_url, video_url);
    let (head, _) = captured.await.unwrap();
    assert!(head.contains("idempotency-key: video-once\r\n"));

    let bytes = "synthetic";
    let checksum = format!("{:x}", Sha256::digest(bytes.as_bytes()));
    let job = json!({
        "id":REQUEST, "project_id":PROJECT, "status":"succeeded", "cost_state":"estimated",
        "model":"studio-video", "provider":"fal", "created":123,
        "duration_seconds":5, "resolution":"720p", "requested_aspect_ratio":"16:9", "requested_seed":0, "client_ref":"studio",
        "status_url":format!("/v1/requests/{REQUEST}")
    });
    let page = json!({"videos":[job.clone()],"next_after":null});
    let (origin, captured) = reply("200 OK", "", &page.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let history = client.list_videos(tokencraft_sdk::AttributedRequestFilters {
        filters: tokencraft_sdk::RequestFilters { model: Some("studio-video"), client_ref: Some("studio"),
            status: Some(RequestStatus::Succeeded), after: Some(REQUEST), ..Default::default() },
        ..Default::default()
    }).await.unwrap();
    assert_eq!(history.videos[0].id, REQUEST);
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with("get /edge/v1/videos?"));
    assert!(head.contains("client_ref=studio") && head.contains("model=studio-video") && head.contains("status=succeeded"));

    let mut saved = job;
    saved["content_status"] = json!("available");
    saved["video"] = json!({"url":"https://untrusted.example/movie", "content_type":"video/mp4", "duration_ms":5000,
        "width":1280, "height":720, "provider_reported_seed":7, "artifact":{"slot":0,"byte_length":bytes.len(),"sha256":checksum}});
    let saved: VideoGeneration = serde_json::from_value(saved).unwrap();
    assert_eq!(saved.content_status, Some(VideoContentStatus::Available));
    assert_eq!(saved.job.requested_seed, Some(0));
    assert_eq!(saved.video.as_ref().unwrap().provider_reported_seed, Some(7));
    let wire = format!("HTTP/1.1 200 OK\r\nContent-Type: video/mp4\r\nContent-Length: {}\r\nX-TokenCraft-Content-Sha256: {checksum}\r\nConnection: close\r\n\r\n{bytes}", bytes.len());
    let (origin, captured) = reply_wire(wire).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    assert_eq!(client.download_video(&saved, Some("studio")).await.unwrap().bytes, bytes.as_bytes());
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with(&format!("get /edge/v1/videos/{REQUEST}/content?client_ref=studio ")));
    assert!(head.contains("cache-control: no-store\r\n") && head.contains("authorization: bearer fixture\r\n"));
}

#[tokio::test]
async fn tool_checks_use_scoped_json_without_a_receipt() {
    use tokencraft_sdk::ChatToolCheckStatus;

    let (origin, captured) = reply("200 OK", "", r#"{"cases":[{"status":"inconclusive","issues":[{"code":"schema_unverified","call_index":0}]}]}"#).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let suite = json!({
        "tools": [{"type": "function", "function": {"name": "fixture", "parameters": {"allOf": [{}]}}}],
        "cases": [{"tool_calls": [{"id": "example", "type": "function",
            "function": {"name": "fixture", "arguments": "{}"}}]}]
    });
    let report = client.check_chat_tool_calls(&suite, Some("studio:fixture")).await.unwrap();
    assert_eq!(report.cases[0].status, ChatToolCheckStatus::Inconclusive);
    assert_eq!(report.cases[0].issues[0].call_index, Some(0));
    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with("post /edge/v1/chat/tool-checks "));
    assert!(head.contains("authorization: bearer fixture\r\n"));
    assert!(head.contains("x-tokencraft-client-ref: studio:fixture\r\n"));
    assert!(!head.contains("idempotency-key:"));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(), suite);
}

#[tokio::test]
async fn inference_app_code_exchange_is_unauthenticated_and_bound_to_the_registered_callback() {
    use tokencraft_sdk::{InferenceAppAuthorization, InferenceAppExchange};

    let client_id = REQUEST.replacen("req_", "svc_", 1);
    let key_id = REQUEST.replacen("req_", "pkey_", 1);
    let code = "A".repeat(43);
    let verifier = "x".repeat(43);
    let redirect_uri = "https://fixture.example/authorized";
    let response = json!({ "access_token":format!("tc_project_{}", "a".repeat(64)), "token_type":"Bearer",
        "client_id":client_id, "key_id":key_id, "expires_in":3600, "expires_at":"2099-01-01T00:00:00Z" });
    let (origin, captured) = reply("200 OK", "", &response.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let url = client.inference_app_authorization_url(InferenceAppAuthorization {
        client_id: &client_id, redirect_uri, state: "fixture-state-with-entropy", code_challenge: &code,
    }).unwrap();
    assert_eq!(url.path(), "/edge/inference/oauth/authorize");
    assert!(url.query_pairs().any(|(key, value)| key == "code_challenge_method" && value == "S256"));
    let token = client.exchange_inference_app_code(InferenceAppExchange {
        client_id: &client_id, redirect_uri, code: &code, code_verifier: &verifier,
    }).await.unwrap();
    assert_eq!(token.key_id, key_id);
    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with("post /edge/v1/auth/inference/token http/"));
    assert!(!head.contains("authorization:"));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(),
        json!({ "grant_type":"authorization_code", "client_id":client_id, "redirect_uri":redirect_uri,
            "code":code, "code_verifier":verifier }));
}

#[tokio::test]
async fn request_histogram_is_scoped_and_catalog_release_feed_is_public() {
    use tokencraft_sdk::{AttributedRequestFilters, RequestFilters};

    let histogram = json!({"project_id":PROJECT, "client_ref":"studio", "from":"2026-12-01", "to":"2026-12-02",
        "total":5, "buckets":[{"day":"2026-12-01", "total":5, "succeeded":4, "failed":1,
            "canceled":0, "queued":0, "running":0, "awaiting_reconciliation":0}]});
    let (origin, captured) = reply("200 OK", "", &histogram.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let report = client.request_histogram(AttributedRequestFilters {
        filters: RequestFilters { client_ref: Some("studio"), from: Some("2026-12-01"), to: Some("2026-12-02"), ..Default::default() },
        api_key_ref: Some("svc_fixture"),
        ..Default::default()
    }).await.unwrap();
    assert_eq!((report.total, report.buckets[0].failed), (5, 1));
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with("get /edge/v1/requests/histogram?"));
    assert!(head.contains("authorization: bearer fixture\r\n"));
    assert!(head.contains("client_ref=studio") && head.contains("api_key_ref=svc_fixture"));
    assert!(head.contains("cache-control: no-store\r\n"));

    let feed = json!({"enabled":true, "latest":{"sequence":5, "observed_at":"2026-12-05T00:00:00Z"},
        "releases":[{"sequence":3, "previous_sequence":2, "observed_at":"2026-12-03T00:00:00Z",
            "added_models":["fixture-v3"], "retired_models":["fixture-v2"], "alias_promotions":[
                {"alias":"fixture", "previous_model":"fixture-v2", "model":"fixture-v3"}]}], "next_before":null,
        "rss_path":"/v1/catalog/releases.rss"});
    let (origin, captured) = reply("200 OK", "", &feed.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let releases = client.catalog_releases(Some(5), Some(2)).await.unwrap();
    assert_eq!(releases.releases[0].alias_promotions[0].model, "fixture-v3");
    assert_eq!(releases.rss_path.as_deref(), Some("/v1/catalog/releases.rss"));
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with("get /edge/v1/catalog/releases?before=5&limit=2 http/"));
    assert!(!head.contains("authorization:"));
}

#[tokio::test]
async fn project_provider_directory_preserves_declarations_in_the_key_scope() {
    use tokencraft_sdk::ProjectProviderDataPolicy;

    let directory = json!({"account_id":"acct_fixture", "project_id":PROJECT, "client_ref":"studio",
        "catalog_revision":"fixture-revision", "data_requirements":{"max_retention_seconds":0}, "offers":[{
            "offer_id":"declared", "model":"fixture-chat", "provider":"self_hosted", "adapter":"openai_compatible_chat",
            "service_tier":"default", "consumer_funding_required":false, "data_handling":{"retention_seconds":0},
            "data_policy":"meets_requirements"}, {"offer_id":"unknown", "model":"fixture-chat", "provider":"self_hosted",
            "adapter":"openai_compatible_chat", "service_tier":"default", "consumer_funding_required":false,
            "data_policy":"retention_unmet"}]});
    let (origin, captured) = reply("200 OK", "", &directory.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let result = client.project_provider_directory().await.unwrap();
    assert_eq!(result.client_ref.as_deref(), Some("studio"));
    assert_eq!(result.data_requirements.max_retention_seconds, Some(0));
    assert_eq!(result.offers[0].data_handling.as_ref().unwrap().retention_seconds, Some(0));
    assert_eq!(result.offers[1].data_policy, ProjectProviderDataPolicy::RetentionUnmet);
    assert!(result.offers[1].data_handling.is_none());
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with("get /edge/v1/catalog/providers/scoped http/"));
    assert!(head.contains("authorization: bearer fixture\r\n"));
    assert!(head.contains("cache-control: no-store\r\n"));
}

#[tokio::test]
async fn decisions_send_a_native_receipt_and_read_a_scoped_typed_answer() {
    use tokencraft_sdk::{DecisionAnswer, DecisionAnswerSpec, DecisionRequest};

    let decision_url = format!("/v1/decisions/{REQUEST}");
    let status_url = format!("/v1/requests/{REQUEST}");
    let receipt = json!({"id":REQUEST, "project_id":PROJECT, "status_url":status_url, "decision_url":decision_url});
    let headers = format!("Location: {decision_url}\r\nTokenCraft-Request-Id: {REQUEST}\r\n");
    let (origin, captured) = reply("202 Accepted", &headers, &receipt.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let input = DecisionRequest {
        model: "fixture-chat".into(), input: "Synthetic data".into(), question: "Ready?".into(),
        answer: DecisionAnswerSpec::Boolean, client_ref: None, app_ref: None, max_total_usd_nanos: None,
    };
    let admitted = client.submit_decision(&input, "decision-fixture").await.unwrap();
    assert_eq!(admitted.receipt.id, REQUEST);
    assert_eq!(admitted.decision_url, decision_url);
    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with("post /edge/v1/decisions http/"));
    assert!(head.contains("idempotency-key: decision-fixture\r\n"));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(), serde_json::to_value(&input).unwrap());

    let view = json!({"id":REQUEST, "project_id":PROJECT, "status":"succeeded", "model":"fixture-chat",
        "provider":"self_hosted", "status_url":status_url, "answer_spec":{"type":"boolean"},
        "answer":{"type":"boolean", "value":false}, "cost_state":"provider_reported", "provider_reported_usd_nanos":"0"});
    let (origin, captured) = reply("200 OK", "", &view.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let observed = client.decision(REQUEST, Some("studio")).await.unwrap();
    assert_eq!(observed.answer, Some(DecisionAnswer::Boolean { value: false }));
    assert_eq!(observed.provider_reported_usd_nanos.as_deref(), Some("0"));
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with(&format!("get /edge/v1/decisions/{REQUEST}?client_ref=studio http/")));
}

#[tokio::test]
async fn management_rotation_recovers_metadata_without_redisclosing_credentials() {
    use tokencraft_sdk::ManagedInferenceScope;

    let key = REQUEST.replacen("req_", "pkey_", 1);
    let principal = REQUEST.replacen("req_", "svc_", 1);
    let metadata = json!({"id":key, "principal_id":principal, "name":"Pipeline", "client_ref":"studio",
        "scopes":["requests:read"], "key_prefix":"tc_project_aaaaaaaa",
        "created_at":"2026-12-06T00:00:00Z", "expires_at":"2026-12-07T00:00:00Z", "revoked_at":null});
    let (origin, captured) = reply("200 OK", "", &metadata.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let result = client.rotate_managed_inference_key(&key, Some(45), "management-fixture").await.unwrap();
    assert!(result.token.is_none());
    assert_eq!(result.key.id, key);
    assert_eq!(result.key.scopes, [ManagedInferenceScope::Read]);
    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with(&format!("post /edge/v1/management/inference-keys/{key}/rotate http/")));
    assert!(head.contains("idempotency-key: management-fixture\r\n"));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(), json!({"expires_in_days":45}));
}

#[tokio::test]
async fn compatible_audio_checks_verified_speech_and_scoped_transcript() {
    use sha2::{Digest, Sha256};
    use tokencraft_sdk::{CompatibleInferenceOptions, SpeechRequest, TranscriptionRequest, TranscriptionSource, TranscriptionUpload, RecordingFormat};

    let location = format!("/v1/requests/{REQUEST}");
    let receipt = format!("Location: {location}\r\nTokenCraft-Request-Id: {REQUEST}\r\n");
    let wav = "RIFF0000WAVE";
    let digest = format!("{:x}", Sha256::digest(wav.as_bytes()));
    let wire = format!("HTTP/1.1 200 OK\r\nContent-Type: audio/wav\r\nContent-Length: {}\r\nConnection: close\r\n{receipt}X-TokenCraft-Content-Sha256: {digest}\r\n\r\n{wav}", wav.len());
    let (origin, captured) = reply_wire(wire).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let options = CompatibleInferenceOptions { idempotency_key: Some("audio-test"), ..Default::default() };
    let spoken = client.speech(&SpeechRequest {
        model: "fixture-voice".into(), input: "Synthetic source".into(), voice: "studio".into(), provider: None,
    }, options).await.unwrap();
    assert_eq!(spoken.audio.bytes, wav.as_bytes());
    assert_eq!(spoken.receipt.location, location);
    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with("post /edge/v1/audio/speech http/"));
    assert!(head.contains("accept: audio/wav\r\n") && head.contains("idempotency-key: audio-test\r\n"));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap()["voice"], "studio");

    let (origin, captured) = reply("200 OK", &receipt, r#"{"text":"Synthetic transcript"}"#).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let transcribed = client.transcribe(&TranscriptionRequest {
        model: "fixture-transcribe".into(), language: Some("en".into()), provider: None,
        source: TranscriptionSource::Scoped { audio: AssetSource::Artifact { request_id: REQUEST.into(), slot: 0 }, byte_length: wav.len() as u32 },
    }, options).await.unwrap();
    assert_eq!(transcribed.transcript.text, "Synthetic transcript");
    assert_eq!(transcribed.receipt, spoken.receipt);
    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with("post /edge/v1/audio/transcriptions http/"));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap()["audio"],
        json!({"type":"artifact", "request_id":REQUEST, "slot":0}));

    let (origin, captured) = reply("200 OK", &receipt, r#"{"text":""}"#).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let uploaded = client.transcribe_upload(TranscriptionUpload {
        model: "fixture-transcribe", file: wav.as_bytes(), format: RecordingFormat::Wav, language: Some("en"),
    }, options).await.unwrap();
    assert_eq!(uploaded.transcript.text, "");
    let (head, body) = captured.await.unwrap();
    assert!(head.contains("content-type: multipart/form-data; boundary="));
    assert!(body.contains("name=\"file\"; filename=\"recording\"") && body.contains(wav));
}

#[tokio::test]
async fn request_sessions_keep_scope_window_and_exact_zero_evidence() {
    use tokencraft_sdk::RequestSessionOptions;

    let id = format!("ses_{}", "1".repeat(64));
    let from = "2026-12-06T14:00:00Z";
    let to = "2026-12-06T15:00:00Z";
    let payload = json!({"window":{"from":from,"to":to}, "session":{"id":&id,"first_request_at":from,
        "last_request_at":from,"requests":1,"statuses":{"queued":0,"running":0,"succeeded":1,"failed":0,
        "canceled":0,"awaiting_reconciliation":0}}, "estimated_usd_nanos":"123","provider_reported_usd_nanos":"0",
        "provider_reported_requests":1,"tokens":{"reported_requests":1,"input":4,"output":1,"reasoning":null,
        "cached_input":0,"cache_write_input":null},"providers":[],"requests":[],"next_after":null});
    let (origin, captured) = reply("200 OK", "", &payload.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let result = client.request_session(&id, RequestSessionOptions {
        client_ref: Some("studio"), from: Some(from), to: Some(to), after: Some(REQUEST), limit: Some(5),
    }).await.unwrap();
    assert_eq!(result.provider_reported_usd_nanos.as_deref(), Some("0"));
    assert_eq!(result.tokens.cached_input, Some(0));
    assert!(result.tokens.cache_write_input.is_none());
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with(&format!("get /edge/v1/requests/sessions/{id}?client_ref=studio&from=2026-12-06t14%3a00%3a00z&to=2026-12-06t15%3a00%3a00z&after={REQUEST}&limit=5 http/")));
    assert!(head.contains("cache-control: no-store\r\n"));
}

#[tokio::test]
async fn audio_discovery_preserves_project_voice_declarations_and_scope() {
    use tokencraft_sdk::{AudioCatalogOperation, AudioModelResponseFormat};

    let voice = json!({"object":"model", "id":"studio-release", "resolved_model":"studio-v1", "operation":"speech_synthesis",
        "offers":[{"id":"actual", "provider":"self_hosted", "response_formats":["wav"], "voices":["studio"]},
            {"id":"legacy", "provider":"self_hosted", "response_formats":["wav"]}]});
    let (origin, captured) = reply("200 OK", "", &voice.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let model = client.audio_model(AudioCatalogOperation::SpeechSynthesis, "studio-release", Some("studio")).await.unwrap();
    assert_eq!(model.resolved_model.as_deref(), Some("studio-v1"));
    assert_eq!(model.offers[0].response_formats, [AudioModelResponseFormat::Wav]);
    assert_eq!(model.offers[0].voices.as_ref().unwrap(), &["studio"]);
    assert!(model.offers[1].voices.is_none());
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with("get /edge/v1/audio/speech/models/studio-release?client_ref=studio http/"));
    assert!(head.contains("authorization: bearer fixture\r\n") && head.contains("cache-control: no-store\r\n"));
}

#[tokio::test]
async fn timestamped_transcription_preserves_exact_spans_and_rejects_missing_arrays() {
    use tokencraft_sdk::{CompatibleInferenceOptions, RecordingFormat, TranscriptionFormat, TranscriptionRequest, TranscriptionSource,
        TranscriptionTimestampGranularity, TranscriptionUpload};

    let headers = format!("Location: /v1/requests/{REQUEST}\r\nTokenCraft-Request-Id: {REQUEST}\r\n");
    let output = r#"{"text":"Fixture label","language":"english","duration":0.875,"words":[{"start":0.125,"end":0.375,"word":"Fixture"}]}"#;
    let (origin, captured) = reply("200 OK", &headers, output).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let input = TranscriptionUpload { model: "fixture-transcribe", file: b"RIFF0000WAVE", format: RecordingFormat::Wav, language: None };
    let format = TranscriptionFormat::VerboseJson { timestamp_granularities: Some(&[TranscriptionTimestampGranularity::Word]) };
    let result = client.transcribe_upload_with_format(input, format, CompatibleInferenceOptions::default()).await.unwrap();
    assert_eq!(result.transcript.duration, Some(0.875));
    assert_eq!(result.transcript.words.unwrap()[0].start, 0.125);
    assert_eq!(result.receipt.request_id, REQUEST);
    let (_, body) = captured.await.unwrap();
    assert!(body.contains("name=\"timestamp_granularities[]\"\r\n\r\nword\r\n"));
    assert!(body.contains("name=\"response_format\"\r\n\r\nverbose_json\r\n"));

    let (origin, captured) = reply("200 OK", &headers, output).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let request = TranscriptionRequest {
        model: "fixture-transcribe".into(), language: None, provider: None,
        source: TranscriptionSource::Scoped { audio: AssetSource::Artifact { request_id: REQUEST.into(), slot: 0 }, byte_length: 8000 },
    };
    client.transcribe_with_format(&request, format, CompatibleInferenceOptions::default()).await.unwrap();
    let (_, body) = captured.await.unwrap();
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(), json!({
        "model": "fixture-transcribe", "audio": {"type":"artifact", "request_id":REQUEST, "slot":0},
        "byte_length": 8000, "response_format":"verbose_json", "timestamp_granularities":["word"],
    }));

    let (origin, _) = reply("200 OK", &headers, r#"{"text":"Fixture label"}"#).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    assert!(matches!(client.transcribe_upload_with_format(input, format, CompatibleInferenceOptions::default()).await,
        Err(Error::Gateway { code, .. }) if code == "invalid_response"));
}

#[tokio::test]
async fn extractions_preserve_typed_values_and_scope() {
    use tokencraft_sdk::{ExtractionField, ExtractionFieldEvidence, ExtractionFieldSpec, ExtractionRequest, ExtractionScalar,
                        ExtractionScalarKind, ExtractionSourceSpan, ExtractionValue};

    let extraction_url = format!("/v1/extractions/{REQUEST}");
    let status_url = format!("/v1/requests/{REQUEST}");
    let receipt = json!({"id":REQUEST, "project_id":PROJECT, "status_url":status_url, "extraction_url":extraction_url});
    let headers = format!("Location: {extraction_url}\r\nTokenCraft-Request-Id: {REQUEST}\r\n");
    let (origin, captured) = reply("202 Accepted", &headers, &receipt.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let input = ExtractionRequest {
        model: "fixture-chat".into(), input: Some("Synthetic document".into()), assets: Vec::new(),
        fields: [("items".into(), ExtractionField { spec: ExtractionFieldSpec::List { items: ExtractionScalarKind::Text },
            instructions: Some("Line items".into()) })].into(),
        max_output_tokens: Some(100), max_total_usd_nanos: None, client_ref: None, app_ref: None,
    };
    let accepted = client.submit_extraction_with_source_evidence(&input, "extraction-fixture").await.unwrap();
    assert_eq!(accepted.receipt.id, REQUEST);
    assert_eq!(accepted.extraction_url, extraction_url);
    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with("post /edge/v1/extractions http/"));
    assert!(head.contains("idempotency-key: extraction-fixture\r\n"));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap()["fields"]["items"],
        json!({"type":"list", "items":"text", "instructions":"Line items"}));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap()["source_evidence"], true);

    let view = json!({"id":REQUEST, "project_id":PROJECT, "status":"succeeded", "model":"fixture-chat",
        "provider":"self_hosted", "status_url":status_url, "fields":{"items":{"type":"list", "items":"text"},
        "missing":{"type":"text"}, "count":{"type":"integer"}, "weight":{"type":"number"}},
        "values":{"items":[], "missing":null, "count":0, "weight":12.25}, "cost_state":"provider_reported",
        "source_evidence":{"items":[], "missing":null, "count":null, "weight":{"start":0, "end":5, "excerpt":"12.25"}}});
    let (origin, captured) = reply("200 OK", "", &view.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let view = client.extraction(REQUEST, Some("studio")).await.unwrap();
    let values = view.values.unwrap();
    let evidence = view.source_evidence.unwrap();
    assert_eq!(evidence["weight"], ExtractionFieldEvidence::Span(ExtractionSourceSpan { start: 0, end: 5, excerpt: "12.25".into() }));
    assert_eq!(evidence["items"], ExtractionFieldEvidence::List(Vec::new()));
    assert_eq!(values["missing"], ExtractionValue::Null);
    assert_eq!(values["count"], ExtractionValue::Scalar(ExtractionScalar::Integer(0)));
    assert_eq!(values["items"], ExtractionValue::List(Vec::new()));
    assert_eq!(values["weight"], ExtractionValue::Scalar(ExtractionScalar::Number(serde_json::Number::from_f64(12.25).unwrap())));
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with(&format!("get /edge/v1/extractions/{REQUEST}?client_ref=studio http/")));
}

#[tokio::test]
async fn rerank_verifies_original_text_and_native_receipt() {
    use tokencraft_sdk::{RerankDocument, RerankInput, RerankOptions};

    let input = RerankInput {
        model: "fixture-rerank".into(), query: "What is blue?".into(),
        documents: vec![RerankDocument::Text("red".into()), RerankDocument::Structured { text: "blue".into() }],
        top_n: Some(1), provider: None,
    };
    let payload = json!({"id":REQUEST, "model":"fixture-rerank", "results":[
        {"index":1, "relevance_score":1.0, "document":{"text":"blue"}}
    ]});
    let headers = format!("Location: /v1/requests/{REQUEST}\r\nTokenCraft-Request-Id: {REQUEST}\r\n");
    let (origin, captured) = reply("200 OK", &headers, &payload.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let result = client.rerank(&input, RerankOptions { idempotency_key: Some("rerank-fixture"), ..Default::default() }).await.unwrap();
    assert_eq!(result.receipt.request_id, REQUEST);
    assert_eq!(result.ranking.results[0].index, 1);
    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with("post /edge/v1/rerank http/"));
    assert!(head.contains("idempotency-key: rerank-fixture\r\n"));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(), serde_json::to_value(&input).unwrap());
}

#[tokio::test]
async fn multimodal_rerank_rejects_a_substituted_image_at_the_same_ordinal() {
    use tokencraft_sdk::{RerankImageDocument, RerankImageSource, RerankMultimodalDocument, RerankMultimodalInput};

    let asset = REQUEST.replacen("req_", "asset_", 1);
    let document = RerankImageDocument {
        image: RerankImageSource::Upload { id: asset.clone() }, text: Some("Blue fixture".into()),
    };
    let input = RerankMultimodalInput {
        model: "fixture-rerank".into(), query: "What is blue?".into(),
        documents: vec![RerankMultimodalDocument::Text("red".into()), RerankMultimodalDocument::Image(document.clone())],
        top_n: Some(1), provider: None,
    };
    let mut payload = json!({"id":REQUEST, "model":"fixture-rerank", "results":[
        {"index":1, "relevance_score":1.0, "document":document}
    ]});
    let headers = format!("Location: /v1/requests/{REQUEST}\r\nTokenCraft-Request-Id: {REQUEST}\r\n");
    let (origin, captured) = reply("200 OK", &headers, &payload.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let result = client.rerank_multimodal(&input, Default::default()).await.unwrap();
    assert_eq!(result.ranking.results[0].index, 1);
    let (_, wire) = captured.await.unwrap();
    assert_eq!(serde_json::from_str::<serde_json::Value>(&wire).unwrap()["documents"][1]["image"]["id"], asset);

    payload["results"][0]["document"]["image"]["id"] = json!(asset + "substituted");
    let (origin, _) = reply("200 OK", &headers, &payload.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    assert!(matches!(client.rerank_multimodal(&input, Default::default()).await,
        Err(Error::Gateway { code, .. }) if code == "invalid_response"));
}

#[tokio::test]
async fn workload_exchange_uses_only_the_subject_assertion() {
    let payload = json!({"token_type": "Bearer", "access_token": format!("tc_project_{}", "a".repeat(64)),
        "account_id": REQUEST.replacen("req_", "acct_", 1), "project_id": PROJECT,
        "principal_id": REQUEST.replacen("req_", "svc_", 1), "credential_id": REQUEST.replacen("req_", "pkey_", 1),
        "expires_at": "2026-12-07T00:00:00Z", "expires_in": 90});
    let (origin, captured) = reply("200 OK", "", &payload.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("unused-fixture")).unwrap();
    let token = client.exchange_workload_identity("fixture-build", "test.subject.assertion").await.unwrap();
    assert_eq!(token.project_id, PROJECT);
    assert_eq!(token.expires_in, 90);
    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with("post /edge/v1/auth/workload-exchange http/"));
    assert!(!head.contains("authorization:"));
    assert!(head.contains("cache-control: no-store\r\n"));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(),
               json!({"binding": "fixture-build", "subject_token": "test.subject.assertion"}));
}

#[tokio::test]
async fn generation_metadata_preserves_scope_cost_basis_and_explicit_zero() {
    let account = REQUEST.replacen("req_", "acct_", 1);
    let scope = format!("account_id={account}&project_id={PROJECT}");
    let payload = json!({"id": REQUEST, "account_id": account, "project_id": PROJECT, "status": "succeeded",
        "request_url": format!("/v1/requests/{REQUEST}?{scope}"),
        "trace_url": format!("/v1/requests/{REQUEST}/trace?{scope}"),
        "route": {"requested_model": "fixture", "model": "fixture", "provider": "self_hosted", "offer_switches": 0,
            "same_offer_retries": 1, "requested_performance_sort": "throughput", "performance_sort_applied": false,
            "requested_performance_targets": {"min_throughput_p10_tokens_per_second": 25}, "performance_targets_outcome": "met"},
        "response_healing": "repaired",
        "timing": {"admitted_at": "2026-12-06T12:00:00Z", "end_to_end_ms": 120},
        "costs": {"state": "provider_reported", "currency": "USD", "provider_reported_usd_nanos": "0"},
        "tokens": {"input": 20, "cached_input": 0}});
    let (origin, captured) = reply("200 OK", "", &payload.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let metadata = client.generation_metadata(REQUEST, Some("studio")).await.unwrap();
    assert_eq!(metadata.route.requested_performance_sort, Some(GenerationPerformanceSort::Throughput));
    assert_eq!(metadata.route.performance_targets_outcome, Some(ChatPerformanceTargetsOutcome::Met));
    assert_eq!(metadata.route.requested_performance_targets.unwrap().min_throughput_p10_tokens_per_second, Some(25));
    assert_eq!(metadata.response_healing, Some(ChatResponseHealingOutcome::Repaired));
    assert_eq!(metadata.costs.provider_reported_usd_nanos.as_deref(), Some("0"));
    assert_eq!(metadata.tokens.unwrap().cached_input, Some(0));
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with(&format!("get /edge/v1/generations/{REQUEST} http/")));
    assert!(head.contains("x-tokencraft-client-ref: studio\r\n"));
    assert!(head.contains("cache-control: no-store\r\n"));
}

fn input() -> QuoteInput {
    QuoteInput {
        model: "studio_image_demo".into(),
        workload: Workload::Image {
            count: 1,
            aspect_ratio: "7:5".into(),
            max_relative_error_bps: None,
        },
        provider: None,
        max_total_usd_nanos: None,
    }
}

fn quote_fixture() -> Quote {
    serde_json::from_value(json!({
        "id": "quo_fixture", "catalog_revision": "fixture", "input": input(),
        "currency": "USD", "pinned_offer_id": "image_fixture",
        "selected_offer_id": "image_fixture", "candidates": []
    })).unwrap()
}

fn receipt_fixture() -> serde_json::Value {
    json!({ "id": REQUEST, "project_id": PROJECT, "status_url": format!("/v1/requests/{REQUEST}") })
}

async fn reply(status: &str, headers: &str, body: &str) -> (String, JoinHandle<(String, String)>) {
    reply_wire(wire_response(status, headers, body)).await
}

async fn reply_wire(response: String) -> (String, JoinHandle<(String, String)>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let capture = tokio::spawn(async move { capture_and_reply(&listener, &response).await });
    (origin, capture)
}

fn wire_response(status: &str, headers: &str, body: &str) -> String {
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n{body}",
        body.len()
    )
}

async fn capture_and_reply(listener: &TcpListener, response: &str) -> (String, String) {
    let (mut socket, head, body) = capture_request(listener).await;
    socket.write_all(response.as_bytes()).await.unwrap();
    (head, body)
}

async fn capture_request(listener: &TcpListener) -> (TcpStream, String, String) {
    let (socket, _) = listener.accept().await.unwrap();
    let mut socket = BufReader::new(socket);
    let mut head = String::new();
    loop {
        let mut line = String::new();
        assert!(socket.read_line(&mut line).await.unwrap() > 0);
        if line == "\r\n" {
            break;
        }
        head.push_str(&line);
    }
    let length = head
        .lines()
        .find_map(|line| {
            let (name, value) = line.split_once(':')?;
            name.eq_ignore_ascii_case("content-length")
                .then(|| value.trim().parse::<usize>().unwrap())
        })
        .unwrap_or(0);
    let mut body = vec![0; length];
    socket.read_exact(&mut body).await.unwrap();
    (socket.into_inner(), head.to_lowercase(), String::from_utf8(body).unwrap())
}

#[tokio::test]
async fn compatible_embeddings_validate_receipts_and_return_reported_usage() {
    use tokencraft_sdk::{CompatibleInferenceOptions, EmbeddingInput, EmbeddingRequest, EmbeddingVector};

    let headers = format!("TokenCraft-Request-Id: {REQUEST}\r\nLocation: /v1/requests/{REQUEST}\r\n");
    let body = json!({"object":"list", "model":"fixture", "data":[
        {"object":"embedding", "index":0, "embedding":[0.125,-0.25]},
    ], "usage":{"prompt_tokens":0, "total_tokens":0}});
    let (origin, captured) = reply("200 OK", &headers, &body.to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let request = EmbeddingRequest {
        model: "fixture".into(), input: EmbeddingInput::Text("sample".into()),
        dimensions: Some(2), encoding_format: None, provider: None,
    };
    let response = client.embeddings(&request, CompatibleInferenceOptions {
        idempotency_key: Some("embed-fixture"), max_cost_nanos: Some(50), ..Default::default()
    }).await.unwrap();
    assert_eq!(response.receipt.request_id, REQUEST);
    assert!(matches!(&response.embeddings.data[0].embedding, EmbeddingVector::Float(values)
        if values == &[0.125, -0.25]));
    assert_eq!(response.embeddings.usage.unwrap().total_tokens, 0);
    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with("post /v1/embeddings "));
    assert!(head.contains("idempotency-key: embed-fixture\r\n"));
    assert!(head.contains("x-tokencraft-max-cost-nanos: 50\r\n"));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(),
        json!({"model":"fixture", "input":"sample", "dimensions":2}));
}

#[tokio::test]
async fn native_chat_controls_survive_quote_and_submission() {
    use tokencraft_sdk::{QuoteOptions, ReasoningEffort, ServiceTier};

    let input = QuoteInput {
        model: "fixture-chat".into(),
        workload: Workload::Text { max_input_tokens: 64, max_output_tokens: 16 },
        provider: None,
        max_total_usd_nanos: Some(500_000),
    };
    for (effort, budget) in [(None, None), (Some(ReasoningEffort::Xhigh), None), (None, Some(8))] {
        let mut wire_quote = serde_json::to_value(quote_fixture()).unwrap();
        let mut expected_input = serde_json::to_value(&input).unwrap();
        expected_input["service_tier"] = json!("flex");
        if let Some(effort) = effort {
            expected_input["reasoning_effort"] = json!(effort);
        }
        if let Some(budget) = budget {
            expected_input["reasoning_max_tokens"] = json!(budget);
        }
        wire_quote["input"] = expected_input.clone();
        let (origin, captured) = reply("200 OK", "", &wire_quote.to_string()).await;
        let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
        let options = QuoteOptions::default();
        let quote = match (effort, budget) {
            (Some(effort), _) => client.quote_with_reasoning_effort(&input, effort, Some(ServiceTier::Flex), options).await,
            (_, Some(budget)) => client.quote_with_reasoning_budget(&input, budget, Some(ServiceTier::Flex), options).await,
            _ => client.quote_with_service_tier(&input, ServiceTier::Flex, options).await,
        }.unwrap();
        assert_eq!(quote.input.service_tier, Some(ServiceTier::Flex));
        assert_eq!(quote.input.reasoning_effort, effort);
        assert_eq!(quote.input.reasoning_max_tokens, budget);
        let (head, body) = captured.await.unwrap();
        assert!(head.starts_with("post /v1/quotes/scoped "));
        assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(), expected_input);

        let (origin, captured) = reply("202 Accepted", "", &receipt_fixture().to_string()).await;
        let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
        client.submit(&quote, SubmitOptions::new("chat-controls-test")).await.unwrap();
        let (_, body) = captured.await.unwrap();
        assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap()["input"], expected_input);
    }
}

#[tokio::test]
async fn compatible_chat_validates_receipt_and_exposes_cache_status_and_healing() {
    let headers = format!("TokenCraft-Request-Id: {REQUEST}\r\nLocation: /v1/requests/{REQUEST}\r\nTokenCraft-Cache-Status: BYPASS\r\nTokenCraft-Response-Healing: repaired\r\nTokenCraft-Context-Messages-Dropped: 0\r\nTokenCraft-Tool-Results-Truncated: 0\r\n");
    let body = json!({ "id": REQUEST, "object": "chat.completion", "created": 1, "model": "fixture-chat", "choices": [], "service_tier": "priority" });
    let (origin, captured) = reply("200 OK", &headers, &body.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap().with_app_ref("demo");
    let input = json!({ "model": "fixture-chat", "messages": [{ "role": "user", "content": "Hello" }],
        "response_format": {"type": "json_object"}, "response_healing": true, "context_compression": true, "service_tier": "fast",
        "tool_result_max_bytes": 64 });
    let options = CompatibleChatOptions { max_cost_nanos: Some(500_000), cache_response: true, ..Default::default() };
    let result = client.chat_completion(&input, options).await.unwrap();
    assert_eq!(result.completion.model, "fixture-chat");
    assert_eq!(result.completion.service_tier, tokencraft_sdk::ServiceTier::Priority);
    assert_eq!(result.receipt.cache_status, Some(ChatCacheStatus::Bypass));
    assert_eq!(result.receipt.response_healing, Some(ChatResponseHealingOutcome::Repaired));
    assert_eq!(result.receipt.context_messages_dropped, Some(0));
    assert_eq!(result.receipt.tool_results_truncated, Some(0));
    assert_eq!(result.receipt.request_id, REQUEST);
    let (head, sent) = captured.await.unwrap();
    assert!(head.starts_with("post /edge/v1/chat/completions"));
    assert!(head.contains("authorization: bearer fixture\r\n"));
    assert!(head.contains("x-tokencraft-cache: true\r\n"));
    assert!(head.contains("x-tokencraft-max-cost-nanos: 500000\r\n"));
    assert!(head.contains("x-tokencraft-app-ref: demo\r\n"));
    let mut expected = input.clone();
    expected["stream"] = json!(false);
    assert_eq!(serde_json::from_str::<serde_json::Value>(&sent).unwrap(), expected);

    let (origin, captured) = reply("200 OK", &headers, &body.to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let invalid = CompatibleChatOptions { cache_ttl_seconds: Some(0), ..options };
    assert!(matches!(client.chat_completion(&input, invalid).await, Err(Error::InvalidInput(_))));
    let custom = CompatibleChatOptions { cache_ttl_seconds: Some(12), ..options };
    client.chat_completion(&input, custom).await.unwrap();
    let (head, _) = captured.await.unwrap();
    assert!(head.contains("x-tokencraft-cache-ttl: 12\r\n"));
    assert!(!head.contains("x-tokencraft-cache: true\r\n"));

    let bad_headers = format!("TokenCraft-Request-Id: {REQUEST}\r\nLocation: /example\r\n");
    let (origin, captured) = reply("200 OK", &bad_headers, &body.to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let error = client.chat_completion(&input, options).await.unwrap_err();
    assert_eq!(error.request_id(), Some(REQUEST));
    assert!(matches!(error, Error::Gateway { code, .. } if code == "invalid_response"));
    captured.await.unwrap();
}

#[tokio::test]
async fn current_key_uses_the_bearer_without_scope_selectors() {
    let suffix = &REQUEST[4..];
    let id = format!("key_{suffix}");
    let body = json!({ "data": {
        "kind": "account", "account_id": format!("acct_{suffix}"), "credential_id": id, "api_key_ref": id,
        "project_id": null, "principal_id": null, "label": "Automation", "client_ref": null,
        "scopes": [], "created_at": "2026-12-06T12:00:00Z", "expires_at": null,
        "budget": { "limit_usd_nanos": 1000000, "period": "lifetime", "resets_at": null,
            "reserved_usd_nanos": "9007199254740993", "remaining_usd_nanos": "0" }
    }});
    let (origin, captured) = reply("200 OK", "", &body.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let key = client.current_key().await.unwrap();
    assert_eq!(key.kind, CurrentKeyKind::Account);
    assert_eq!(key.credential_id, id);
    assert!(key.monthly_usage.is_none());
    assert!(key.usage_windows.is_none());
    let budget = key.budget.unwrap();
    assert_eq!(budget.period, tokencraft_sdk::CredentialBudgetPeriod::Lifetime);
    assert_eq!(budget.limit_usd_nanos, Some(1_000_000));
    assert_eq!(budget.resets_at, None);
    assert_eq!(budget.reserved_usd_nanos.as_deref(), Some("9007199254740993"));
    assert_eq!(budget.remaining_usd_nanos.as_deref(), Some("0"));
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with("get /edge/v1/key http/"));
    assert!(head.contains("cache-control: no-store\r\n"));
    assert!(head.contains("authorization: bearer fixture\r\n"));
}

#[tokio::test]
async fn a_managed_issuance_sends_the_explicit_budget_with_the_original_intent() {
    use tokencraft_sdk::{CredentialBudgetPeriod, ManagedInferenceKeyBudget, ManagedInferenceKeyInput, ManagedInferenceScope};

    let response = json!({ "id":REQUEST.replacen("req_", "pkey_", 1), "principal_id":REQUEST.replacen("req_", "svc_", 1),
        "name":"Weekly fixture", "scopes":["requests:submit"], "client_ref":"studio", "key_prefix":"tc_project_aaaaaaaa",
        "created_at":"2026-12-06T00:00:00Z", "expires_at":"2026-12-07T00:00:00Z", "revoked_at":null,
        "token":format!("tc_project_{}", "a".repeat(64)) });
    let (origin, captured) = reply("201 Created", "", &response.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let input = ManagedInferenceKeyInput { name: "Weekly fixture".into(), scopes: vec![ManagedInferenceScope::Submit], expires_in_days: None };
    let budget = ManagedInferenceKeyBudget { limit_usd_nanos: 0, period: CredentialBudgetPeriod::Weekly };
    let receipt = client.issue_managed_inference_key_with_budget(&input, &budget, "weekly-fixture").await.unwrap();
    assert!(receipt.token.is_some());
    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with("post /edge/v1/management/inference-keys http/"));
    assert!(head.contains("idempotency-key: weekly-fixture\r\n"));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(), json!({
        "name":"Weekly fixture", "scopes":["requests:submit"], "budget":{"limit_usd_nanos":0,"period":"weekly"},
    }));
}

#[tokio::test]
async fn chat_batch_preserves_retry_intent_and_native_row_receipts() {
    let suffix = &REQUEST[4..];
    let batch = format!("batch_{suffix}");
    let query = format!("account_id=acct_{suffix}&project_id={PROJECT}");
    let body = json!({ "id": batch, "status_url": format!("/v1/chat/batches/{batch}?{query}"),
        "created_at": "2026-12-06T12:00:00Z", "item_count": 1, "status": "in_progress",
        "progress": {"submitting": 0, "queued": 1, "running": 0, "succeeded": 0, "failed": 0, "canceled": 0, "awaiting_reconciliation": 0},
        "items": [{ "ordinal": 0, "custom_id": "review-1", "status": "queued", "request_id": REQUEST,
            "status_url": format!("/v1/requests/{REQUEST}?{query}"), "error_code": null, "can_cancel": true }] });
    let (origin, captured) = reply("202 Accepted", "", &body.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge"), Some("fixture")).unwrap();
    let requests = [ChatBatchInput { custom_id: "review-1".into(), body: json!({"model": "fixture-chat", "messages": []}) }];
    let admitted = client.create_chat_batch(&requests, "fixture-chat-batch", ChatBatchOptions { client_ref: Some("studio"), ..Default::default() }).await.unwrap();
    assert_eq!(admitted.summary.status, ChatBatchStatus::InProgress);
    assert_eq!(admitted.items[0].request_id.as_deref(), Some(REQUEST));
    let (head, sent) = captured.await.unwrap();
    assert!(head.starts_with("post /edge/v1/chat/batches http/"));
    assert!(head.contains("idempotency-key: fixture-chat-batch\r\n"));
    assert!(head.contains("x-tokencraft-client-ref: studio\r\n"));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&sent).unwrap(), json!({ "requests": requests }));

    let suite = tokencraft_sdk::ChatBatchEvaluationSuite { slug: "support-regression".into(), revision: 3 };
    let (origin, _) = reply("202 Accepted", "", &body.to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let error = client.create_evaluation_chat_batch(&requests, &suite, "fixture-bound-batch", Default::default()).await.unwrap_err();
    assert!(matches!(error, Error::Gateway { code, .. } if code == "invalid_response"));

    let mut bound = body;
    bound["evaluation_suite"] = json!(suite);
    let (origin, captured) = reply("202 Accepted", "", &bound.to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let admitted = client.create_evaluation_chat_batch(&requests, &suite, "fixture-bound-batch", Default::default()).await.unwrap();
    assert_eq!(admitted.summary.evaluation_suite, Some(suite.clone()));
    let (_, sent) = captured.await.unwrap();
    assert_eq!(serde_json::from_str::<serde_json::Value>(&sent).unwrap(), json!({ "requests": requests, "evaluation_suite": suite }));
}

#[tokio::test]
async fn public_requests_omit_keys_and_respect_base_path() {
    let (origin, captured) = reply("200 OK", "", r#"{"revision":"fixture","base_revision":"reviewed",
        "offers":[{"id":"example","provider":"self_hosted","model":"example","fixture":false,
        "pricing":{"kind":"image","usd_nanos_per_image":0,"aspect_ratios":["1:1"]}}]}"#).await;
    let client = TokenCraftClient::new(&format!("{origin}/api"), Some("fixture")).unwrap();
    let catalog = client.catalog().await.unwrap();
    assert_eq!(catalog.revision, "fixture");
    assert_eq!(catalog.base_revision.as_deref(), Some("reviewed"));
    assert_eq!(catalog.offers[0].fixture, Some(false));
    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with("get /api/v1/catalog/offers"));
    assert!(!head.contains("authorization:"));
    assert!(body.is_empty());
    assert!(TokenCraftClient::new("http://example.com", Some("fixture")).is_err());
    assert!(TokenCraftClient::new("https://usr@example.com", Some("fixture")).is_err());
    assert!(TokenCraftClient::new(&origin, Some("bad\nkey")).is_err());
}

#[tokio::test]
async fn asset_upload_checks_the_scoped_receipt_against_the_original_bytes() {
    use sha2::{Digest, Sha256};

    let bytes = b"fixture asset";
    let checksum = format!("{:x}", Sha256::digest(bytes));
    let asset = json!({
        "id": "asset_01m881w0c8np13xfvetqsbk8m0",
        "content_type": "image/png",
        "byte_length": bytes.len(),
        "sha256": checksum,
        "expires_at": "2026-11-29T18:00:00Z",
    });
    let mut changed_digest = asset.clone();
    changed_digest["sha256"] = json!("0".repeat(64));
    for (document, valid) in [(asset.clone(), true), (changed_digest, false)] {
        let (origin, captured) = reply("201 Created", "", &document.to_string()).await;
        let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
        let result = client.upload_asset("image/png", bytes.to_vec(), Some("studio-a")).await;
        if valid {
            let uploaded = result.unwrap();
            assert_eq!(uploaded.id, asset["id"].as_str().unwrap());
            assert_eq!(uploaded.sha256, checksum);
        } else {
            assert!(matches!(result, Err(Error::Gateway { code, .. }) if code == "invalid_response"));
        }
        let (head, sent) = captured.await.unwrap();
        assert!(head.starts_with("post /v1/assets "));
        assert!(head.contains("authorization: bearer fixture\r\n"));
        assert!(head.contains("content-type: image/png\r\n"));
        assert!(head.contains("x-tokencraft-client-ref: studio-a\r\n"));
        assert!(head.contains(&format!("x-tokencraft-content-sha256: {checksum}\r\n")));
        assert_eq!(sent.as_bytes(), bytes);
    }
}

#[tokio::test]
async fn native_chat_preserves_ordered_upload_and_artifact_references_from_the_quote() {
    let upload = AssetReference {
        kind: InputKind::Document,
        source: AssetSource::Upload { id: "asset_01m881w0c8np13xfvetqsbk8m0".into() },
    };
    let prior = AssetReference {
        kind: InputKind::ReferenceAudio,
        source: AssetSource::Artifact { request_id: REQUEST.into(), slot: 0 },
    };
    let quote: Quote = serde_json::from_value(json!({
        "id": "quo_fixture", "catalog_revision": "fixture", "currency": "USD",
        "selected_offer_id": "chat_fixture", "candidates": [],
        "input": {
            "model": "studio-chat", "workload": {"kind": "text", "max_input_tokens": 16000, "max_output_tokens": 200},
            "operation": {"kind": "chat", "assets": [&upload, &prior], "features": ["text_output"]},
        },
    })).unwrap();
    let (origin, captured) = reply("202 Accepted", "", &receipt_fixture().to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let messages = [ChatMessage::Parts {
        role: Role::User,
        content: &[
            ChatContentPart::Asset { asset: &upload },
            ChatContentPart::Text { text: "Compare these inputs." },
            ChatContentPart::Asset { asset: &prior },
        ],
    }];
    let mut options = SubmitOptions::new("studio-scoped-chat");
    options.client_ref = Some("studio-a");
    assert_eq!(client.submit_chat(&quote, &messages, options).await.unwrap().id, REQUEST);

    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with("post /v1/requests "));
    assert!(head.contains("idempotency-key: studio-scoped-chat\r\n"));
    let body: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["client_ref"], "studio-a");
    assert_eq!(body["input"]["operation"], json!({
        "kind": "chat", "assets": [&upload, &prior], "features": ["text_output"],
    }));
    assert_eq!(body["messages"], json!([{"role": "user", "content": [
        {"type": "asset", "asset": &upload},
        {"type": "text", "text": "Compare these inputs."},
        {"type": "asset", "asset": &prior},
    ]}]));
}

#[tokio::test]
async fn transcription_sends_an_exact_prior_artifact_reference_and_scoped_headers() {
    let (origin, captured) = reply(
        "202 Accepted",
        &format!("TokenCraft-Request-Id: {REQUEST}\r\n"),
        &receipt_fixture().to_string(),
    ).await;
    let client = TokenCraftClient::new(&format!("{origin}/api"), Some("fixture")).unwrap()
        .with_app_ref("studio").with_submit_traceparent(TRACEPARENT).unwrap();
    let mut request = InferenceRequest::new("studio-transcription", InferenceInput::Transcription {
        audio: AssetSource::Artifact { request_id: REQUEST.into(), slot: 0 },
        byte_length: 640_044,
        language: Some("en"),
    });
    request.quote_id = Some("quo_fixture");
    request.pinned_offer_id = Some("transcription-fixture");
    let mut options = InferenceOptions::new("transcription-artifact");
    options.client_ref = Some("studio-a");
    options.webhook_subscription_id = Some("fixture-subscription");
    assert_eq!(client.infer(&request, options).await.unwrap().id, REQUEST);

    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with("post /api/v1/inference "));
    assert!(head.contains("authorization: bearer fixture\r\n"));
    assert!(head.contains("idempotency-key: transcription-artifact\r\n"));
    assert!(head.contains("x-tokencraft-client-ref: studio-a\r\n"));
    assert!(head.contains("x-tokencraft-app-ref: studio\r\n"));
    assert!(head.contains("x-tokencraft-webhook-subscription-id: fixture-subscription\r\n"));
    assert!(head.contains(&format!("traceparent: {TRACEPARENT}\r\n")));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(), json!({
        "model": "studio-transcription",
        "quote_id": "quo_fixture",
        "pinned_offer_id": "transcription-fixture",
        "input": {
            "type": "transcription", "language": "en", "byte_length": 640_044,
            "audio": {"type": "artifact", "request_id": REQUEST, "slot": 0},
        },
    }));
}

#[tokio::test]
async fn connector_inference_uses_the_default_single_attempt_even_with_retry_hint() {
    let (origin, captured) = reply(
        "503 Service Unavailable", "Retry-After: 0\r\n",
        r#"{"error":{"code":"queue_busy","message":"Inference queue is busy."}}"#,
    ).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let request = InferenceRequest::new("studio-speech", InferenceInput::SpeechSynthesis {
        text: "Fixture.", voice: "studio",
    });
    assert!(matches!(
        client.infer(&request, InferenceOptions::new("single-speech-attempt")).await,
        Err(Error::Gateway { code, .. }) if code == "queue_busy"
    ));
    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with("post /v1/inference "));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&body).unwrap(), json!({
        "model": "studio-speech", "input": {"type": "speech_synthesis", "text": "Fixture.", "voice": "studio"},
    }));
}

#[tokio::test]
async fn reads_typed_inference_results_including_large_embedding_vectors() {
    async fn read(result: serde_json::Value) -> InferenceOutput {
        let body = json!({"result": result, "expires_at": "2026-11-29T18:00:00Z"}).to_string();
        let (origin, captured) = reply("200 OK", "", &body).await;
        let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
        let value = client.inference_result(REQUEST).await.unwrap();
        assert_eq!(value.expires_at, "2026-11-29T18:00:00Z");
        let (head, _) = captured.await.unwrap();
        assert!(head.starts_with(&format!("get /v1/requests/{REQUEST}/result ")));
        assert!(head.contains("authorization: bearer fixture\r\n"));
        value.result
    }

    let speech = read(json!({"audio": {
        "url": format!("/v1/requests/{REQUEST}/artifacts/0"),
        "content_type": "audio/wav", "duration_ms": 20_000, "sample_rate_hz": 16_000, "channels": 1,
        "artifact": {"slot": 0, "byte_length": 640_044, "sha256": "a".repeat(64)},
    }})).await;
    let InferenceOutput::Speech { audio } = speech else { panic!("expected verified speech output") };
    assert_eq!(audio.artifact.slot, 0);
    assert_eq!(audio.artifact.byte_length, 640_044);

    let result = read(json!({"inference": {"type": "transcription", "text": "Fixture."}})).await;
    assert!(matches!(result, InferenceOutput::Structured {
        inference: InferenceResult::Transcription { text, .. }
    } if text == "Fixture."));

    let result = read(json!({"inference": {"type": "rerank", "ranking": [{"index": 1, "score": 0.997}]}})).await;
    assert!(matches!(result, InferenceOutput::Structured {
        inference: InferenceResult::Rerank { ranking }
    } if ranking == [Ranking { index: 1, score: 0.997 }]));

    let vector: Vec<f32> = (1..=1536).map(|index| index as f32 / 100_003.0).collect();
    let large = json!({"inference": {"type": "embeddings", "embeddings": vec![vector.clone(); 24]}});
    assert!(large.to_string().len() > 256 * 1024);
    let result = read(large).await;
    assert!(matches!(result, InferenceOutput::Structured {
        inference: InferenceResult::Embeddings { embeddings }
    } if embeddings.len() == 24 && embeddings[0] == vector));
}

#[tokio::test]
async fn model_discovery_routes_public_and_project_calls() {
    let animation = json!({
        "durations_seconds": [5], "aspect_ratios": ["16:9"], "resolution": "720p",
    });
    let mut animation_preset = animation.clone();
    animation_preset["kind"] = json!("video");
    let mut body = json!({
        "revision": "fixture",
        "models": [{
            "id": "fixture_operation_workloads", "image": true, "text": false, "aspect_ratios": ["4:3"],
            "image_edit_aspect_ratios": ["1:1"],
            "video": [
                animation,
                { "durations_seconds": [10], "aspect_ratios": ["9:16"], "resolution": "1080p" },
            ],
            "operation_workloads": {
                "image_edit": [{ "kind": "image", "aspect_ratios": ["1:1"] }],
                "image_to_video": [animation_preset],
            },
            "capabilities": [{
                "kind": "image_to_video",
                "inputs": {
                    "first_frame": {
                        "media_types": ["image/png"], "min_count": 1, "max_count": 1, "max_bytes": 4096
                    }
                },
                "output": {"formats": ["mp4"]}
            }],
        }]
    });
    let mut scoped_body = body.clone();
    scoped_body["models"][0]["operation_profiles"] = json!({
        "image_to_video": [{
            "capability": body["models"][0]["capabilities"][0],
            "workload": body["models"][0]["operation_workloads"]["image_to_video"][0],
        }],
    });
    scoped_body["providers"] = json!(["private-connector"]);
    let (origin, captured) = reply("200 OK", "", &scoped_body.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/api"), Some("fixture")).unwrap();
    let models = client.models().await.unwrap();
    assert_eq!(models.providers, Some(vec![Provider::Custom("private-connector".into())]));
    let model = &models.models[0];
    assert_eq!(model.aspect_ratios, ["4:3"]);
    assert_eq!(model.image_edit_aspect_ratios, ["1:1"]);
    assert_eq!(model.video[0].durations_seconds, [5]);
    assert_eq!(model.video[1].durations_seconds, [10]);
    assert!(model.audio.is_empty());
    assert_eq!(
        model.operation_workloads[&OperationKind::ImageEdit],
        [OperationWorkload::Image { aspect_ratios: vec!["1:1".into()] }],
    );
    assert_eq!(
        model.operation_workloads[&OperationKind::ImageToVideo],
        [OperationWorkload::Video(VideoCapability {
            durations_seconds: vec![5],
            aspect_ratios: vec!["16:9".into()],
            resolution: "720p".into(),
        })],
    );
    let capability = &model.capabilities[0];
    assert_eq!(capability.kind, OperationKind::ImageToVideo);
    let first_frame = &capability.inputs[&tokencraft_sdk::InputKind::FirstFrame];
    assert!(first_frame.media_types.contains("image/png"));
    assert_eq!(first_frame.max_count, 1);
    assert_eq!(capability.output.formats, [tokencraft_sdk::OutputFormat::Mp4]);
    let profiles = &model.operation_profiles[&OperationKind::ImageToVideo];
    assert_eq!(profiles.len(), 1);
    assert_eq!(&profiles[0].capability, capability);
    assert_eq!(profiles[0].workload, model.operation_workloads[&OperationKind::ImageToVideo][0]);
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with("get /api/v1/catalog/models/scoped "));
    assert!(head.contains("authorization: bearer fixture\r\n"));

    body["models"][0].as_object_mut().unwrap().remove("operation_workloads");
    let (origin, captured) = reply("200 OK", "", &body.to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let legacy = client.models_public().await.unwrap();
    assert_eq!(legacy.providers, None);
    assert!(legacy.models[0].operation_workloads.is_empty());
    assert!(legacy.models[0].operation_profiles.is_empty());
    assert_eq!(legacy.models[0].video, model.video);
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with("get /v1/catalog/models "));
    assert!(!head.contains("authorization:"));
}

#[tokio::test]
async fn model_discovery_sends_filters_and_authenticates_offer_detail() {
    let (origin, captured) = reply("200 OK", "", r#"{"revision":"fixture","models":[]}"#).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    client.models_public_filtered(&ModelFilters {
        q: Some("fixture model"),
        input_modalities: &[ModelInputModality::Text, ModelInputModality::Image],
        output_modalities: &[ModelOutputModality::Text],
        operation: Some(OperationKind::Chat),
        features: &[OperationFeature::ToolCalls, OperationFeature::StructuredOutput],
        provider: Some(&Provider::OpenRouter),
    }).await.unwrap();
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with("get /v1/catalog/models?"));
    assert!(!head.contains("authorization:"));
    let url = reqwest::Url::parse(&format!("{origin}{}", head.split_whitespace().nth(1).unwrap())).unwrap();
    let filters = url.query_pairs().collect::<std::collections::BTreeMap<_, _>>();
    for (field, value) in [("q", "fixture model"), ("input_modalities", "text,image"),
        ("output_modalities", "text"), ("operation", "chat"), ("features", "tool_calls,structured_output"), ("provider", "openrouter")] {
        assert_eq!(filters[field], value);
    }

    let response = json!({"model":"fixture:chat", "catalog_revision":"fixture", "offers":[{
        "id":"fixture-offer", "provider":"openrouter", "fixture":false, "consumer_funding_required":false,
        "pricing":{"kind":"text", "usd_nanos_per_1000_input_tokens":1, "usd_nanos_per_1000_output_tokens":2},
        "capabilities":[{"kind":"chat", "features":["tool_calls"]}], "rate_valid_until":"2026-12-31T00:00:00Z"
    }]});
    let (origin, captured) = reply("200 OK", "", &response.to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    assert!(matches!(client.model_offers("../bad").await, Err(Error::InvalidInput(_))));
    let offers = client.model_offers("fixture:chat").await.unwrap();
    assert_eq!(offers.offers[0].capabilities[0].kind, OperationKind::Chat);
    assert_eq!(offers.offers[0].rate_valid_until.as_deref(), Some("2026-12-31T00:00:00Z"));
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with("get /v1/catalog/models/fixture:chat/offers "));
    assert!(head.contains("authorization: bearer fixture\r\n"));
}

#[tokio::test]
async fn endpoint_history_uses_scoped_paths_and_optional_metric_values() {
    use tokencraft_sdk::{EndpointPerformanceOptions, EndpointPerformanceRange};

    let endpoint = json!({"model":"fixture-chat", "offer_id":"fixture:offer", "provider":"self_hosted",
        "service_tier":"default", "latency_basis":"provider_send_to_completion"});
    let (origin, captured) = reply("200 OK", "", &json!({"endpoints":[endpoint.clone()]}).to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    assert_eq!(client.performance_endpoints(Some("studio")).await.unwrap().endpoints[0].offer_id, "fixture:offer");
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with("get /v1/catalog/performance/endpoints?client_ref=studio "));
    assert!(head.contains("authorization: bearer fixture\r\n"));

    let mut history = endpoint;
    let from = "2026-12-01T00:00:00Z";
    let to = "2026-12-01T00:04:00Z";
    history.as_object_mut().unwrap().extend(json!({
        "range":"24h", "interval":"hour", "from":from, "to":to, "observed_at":to,
        "sample_limit_per_bucket":500, "minimum_tail_samples":20, "buckets":[{
            "start":from, "end":to, "samples":1, "succeeded":1, "failed":0, "unconfirmed":0, "truncated":false,
            "completion":{"samples":1,"p50_ms":0,"p90_ms":null}, "first_output":{"samples":0,"p50_ms":null,"p90_ms":null},
            "throughput":{"samples":0,"p10_tokens_per_second":null,"p50_tokens_per_second":null}
        }]
    }).as_object().unwrap().clone());
    let (origin, captured) = reply("200 OK", "", &history.to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    assert!(matches!(client.endpoint_performance("fixture-chat", "../sibling", Default::default()).await, Err(Error::InvalidInput(_))));
    let history = client.endpoint_performance("fixture-chat", "fixture:offer", EndpointPerformanceOptions {
        range: Some(EndpointPerformanceRange::Hours24), client_ref: Some("studio"),
    }).await.unwrap();
    assert_eq!(history.buckets[0].completion.p50_ms, Some(0));
    assert_eq!(history.buckets[0].completion.p90_ms, None);
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with("get /v1/catalog/models/fixture-chat/offers/fixture:offer/performance?range=24h&client_ref=studio "));
    assert!(head.contains("authorization: bearer fixture\r\n"));
}

#[tokio::test]
async fn model_benchmarks_keeps_concrete_score_provenance_and_scoped_query() {
    use tokencraft_sdk::{ModelBenchmarkDirection, ModelBenchmarkOptions, ModelBenchmarkUnit};

    let body = json!({"version": 1, "models": [{"requested_model": "stable", "resolved_model": "fixture-v2"}],
        "series": [{"id": "fixture-series", "source": "Synthetic publisher", "task": "Synthetic task",
            "metric": "Mean duration", "unit": "milliseconds", "direction": "lower_is_better", "as_of": "2025-07-18",
            "minimum": 0, "maximum": 100, "scores": [{"model": "fixture-v2", "value": 36.5}]}]});
    let (origin, captured) = reply("200 OK", "", &body.to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let report = client.model_benchmarks(&["stable"], ModelBenchmarkOptions {
        series: Some("fixture-series"), client_ref: Some("fixture-client"), ..Default::default()
    }).await.unwrap();
    assert_eq!(report.models[0].resolved_model, "fixture-v2");
    assert_eq!(report.series[0].unit, ModelBenchmarkUnit::Milliseconds);
    assert_eq!(report.series[0].direction, ModelBenchmarkDirection::LowerIsBetter);
    assert_eq!(report.series[0].scores[0].value, 36.5);
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with("get /v1/catalog/benchmarks/scoped?models=stable&series=fixture-series&client_ref=fixture-client "));
    assert!(head.contains("authorization: bearer fixture\r\n"));
}

#[tokio::test]
async fn compatible_model_discovery_keeps_the_offer_context_and_selected_filters() {
    use tokencraft_sdk::{ChatQuantization, CompatibleModelOptions, ModelDataFilters, ModelDiscoverySort,
        ModelMetadataFilters, ModelSupportedParameter, RetentionTier};

    let response = json!({"object":"list", "total_count":1, "data":[{
        "id":"fixture", "object":"model", "owned_by":"unknown", "created":0,
        "model_metadata":{"author":"studio-labs","family":"studio-chat"},
        "context_length":8192, "operations":["chat"], "supported_parameters":["tools", "prompt_cache_key"],
        "architecture":{"input_modalities":["text"], "output_modalities":["text"]},
        "chat_offers":[{
            "offer_id":"configured-offer", "provider":"self_hosted", "service_tier":"default",
            "chat_limits":{"context_length":8192}, "quantization":"mxfp8", "supported_parameters":["tools", "prompt_cache_key"],
            "architecture":{"input_modalities":["text"], "output_modalities":["text"]},
        }],
    }]});
    let (origin, captured) = reply("200 OK", "", &response.to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let result = client.compatible_models_with_model_metadata(&CompatibleModelOptions {
        filters: ModelFilters { operation: Some(OperationKind::Chat), ..Default::default() },
        context: Some(8192), supported_parameters: &[ModelSupportedParameter::Tools, ModelSupportedParameter::PromptCacheKey],
        quantizations: &[ChatQuantization::Fp8, ChatQuantization::Bf16],
        sort: Some(ModelDiscoverySort::ContextHighToLow), limit: Some(1), offset: Some(0),
        ..Default::default()
    }, ModelDataFilters { region: Some("eu-west-1"), zdr: Some(false), retention_tier: Some(RetentionTier::Unknown) },
        ModelMetadataFilters { model_authors: &["studio-labs", "other-lab"], arch: Some("studio-chat") },
    ).await.unwrap();
    assert_eq!(result.total_count, Some(1));
    assert_eq!(result.data[0].chat_offers[0].chat_limits.unwrap().context_length, Some(8192));
    assert_eq!(result.data[0].chat_offers[0].quantization, Some(ChatQuantization::Mxfp8));
    assert_eq!(result.data[0].model_metadata.as_ref().unwrap().author.as_deref(), Some("studio-labs"));
    assert!(result.data[0].chat_offers[0].supported_parameters.contains(&ModelSupportedParameter::PromptCacheKey));
    let (head, _) = captured.await.unwrap();
    assert!(head.contains("authorization: bearer fixture\r\n"));
    let url = reqwest::Url::parse(&format!("{origin}{}", head.split_whitespace().nth(1).unwrap())).unwrap();
    assert_eq!(url.path(), "/v1/models");
    let filters = url.query_pairs().collect::<std::collections::BTreeMap<_, _>>();
    for (name, value) in [("operation", "chat"), ("context", "8192"), ("supported_parameters", "tools,prompt_cache_key"),
        ("quantizations", "fp8,bf16"), ("sort", "context-high-to-low"), ("limit", "1"), ("offset", "0"),
        ("region", "eu-west-1"), ("zdr", "false"), ("retention_tier", "unknown"),
        ("model_authors", "studio-labs,other-lab"), ("arch", "studio-chat")] {
        assert_eq!(filters[name], value);
    }
}

#[tokio::test]
async fn scoped_quote_uses_bearer_and_preserves_gateway_error() {
    let headers = format!("TokenCraft-Request-Id: {REQUEST}\r\n");
    let (origin, captured) = reply(
        "409 Conflict",
        &headers,
        r#"{"error":{"code":"stale","message":"quote changed"}}"#,
    )
    .await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let error = client.quote(&input()).await.unwrap_err();
    assert!(matches!(error, Error::Gateway { ref code, .. } if code == "stale"));
    assert_eq!(error.status().unwrap(), 409);
    assert_eq!(error.request_id(), Some(REQUEST));
    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with("post /v1/quotes/scoped"));
    assert!(head.contains("authorization: bearer fixture\r\n"));
    let encoded: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(encoded["workload"]["aspect_ratio"], "7:5");
}

#[tokio::test]
async fn unusable_error_bodies_preserve_the_http_status_and_request_id() {
    let prefix = format!(
        "HTTP/1.1 502 Bad Gateway\r\nTokenCraft-Request-Id: {REQUEST}\r\nConnection: close\r\n"
    );
    let diagnostic = json!({
        "error": { "code": "proxy_diagnostic", "message": "diagnostic line\n".repeat(5_000) }
    }).to_string();
    let responses = [
        format!("{prefix}Content-Length: 65537\r\n\r\n"),
        format!("{prefix}Content-Length: 32\r\n\r\n{{"),
        format!(
            "{prefix}Transfer-Encoding: chunked\r\n\r\n{:x}\r\n{diagnostic}\r\n0\r\n\r\n",
            diagnostic.len()
        ),
    ];
    for wire in responses {
        let (origin, captured) = reply_wire(wire).await;
        let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
        let error = client.quote(&input()).await.unwrap_err();
        assert_eq!(error.status().map(|status| status.as_u16()), Some(502));
        assert_eq!(error.request_id(), Some(REQUEST));
        assert!(matches!(error, Error::Gateway { code, .. } if code == "http_error"));
        captured.await.unwrap();
    }
}

#[tokio::test]
async fn stalled_error_bodies_do_not_hide_the_known_http_error() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.unwrap();
        let mut reader = BufReader::new(socket);
        assert!(reader.read_line(&mut String::new()).await.unwrap() > 0);
        let headers = format!(
            "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 32\r\nTokenCraft-Request-Id: {REQUEST}\r\n\r\n{{"
        );
        reader.get_mut().write_all(headers.as_bytes()).await.unwrap();
        std::future::pending::<()>().await;
    });
    let client = TokenCraftClient::with_timeout(&origin, Some("fixture"), Duration::from_secs(5)).unwrap();
    let result = timeout(Duration::from_secs(3), client.quote(&input())).await;
    server.abort();
    let error = result.unwrap().unwrap_err();
    assert_eq!(error.request_id(), Some(REQUEST));
    assert!(matches!(error, Error::Gateway { status, code, .. } if status.as_u16() == 502 && code == "http_error"));
}

#[tokio::test]
async fn reads_provider_path_from_scoped_trace() {
    use tokencraft_sdk::{DownstreamProvider, Provider, ProviderAttemptState};

    let body = json!({
        "provider_path": {
            "admitted_offer_id": "openrouter_fixture",
            "attempts": [{
                "offer_id": "openrouter_fixture",
                "provider": "openrouter",
                "state": "succeeded",
                "step_id": "provider",
                "correlation_id": "gen_fixture"
            }],
            "downstream": {"status": "reported", "provider": "Fixture Provider"}
        }
    });
    let (origin, captured) = reply("200 OK", "", &body.to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let path = client.provider_path(REQUEST).await.unwrap().unwrap();
    let [attempt] = path.attempts.as_slice() else {
        panic!("expected one recorded attempt");
    };
    assert!(matches!(attempt.provider, Some(Provider::OpenRouter)));
    assert!(matches!(attempt.state, ProviderAttemptState::Succeeded));
    assert_eq!(attempt.correlation_id.as_deref(), Some("gen_fixture"));
    assert!(matches!(
        path.downstream,
        Some(DownstreamProvider::Reported { provider }) if provider == "Fixture Provider"
    ));
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with(&format!("get /v1/requests/{REQUEST}/trace ")));
    assert!(head.contains("authorization: bearer fixture\r\n"));
}

#[tokio::test]
async fn reads_trace_evidence_and_downloads_scoped_otlp() {
    let body = json!({
        "revision": "trace-v1",
        "observed_at": "2026-11-25T18:00:00Z",
        "analysis_available": false,
        "correlation": {"trace_id": "11111111111111111111111111111111", "admission_span_id": "2222222222222222"},
        "provider_path": {
            "admitted_offer_id": "example_custom_image",
            "attempts": [{
                "offer_id": "example_custom_image", "provider": "example-custom", "state": "succeeded", "step_id": "provider",
                "compute_attempts": [{
                    "step_id": "compute-attempt-1",
                    "selection": {"home_cell": "home", "stack": "chat", "target": "standby", "cloud": "aws",
                                  "region": "us-west-2", "zone": "west-b", "priority": 20}
                }]
            }]
        },
        "evidence": {
            "schema_version": 1, "request_id": REQUEST, "status": "succeeded", "subscription_configured": false,
            "delivery_status": null, "delivery_attempts_omitted": 0, "coverage": [],
            "summary": {
                "headline": "Request succeeded.", "next_check": {"label": "Inspect dispatch", "step_id": "compute-attempt-1"},
                "signals": [{"label": "Execution", "value": "Succeeded", "tone": "ok", "step_id": "compute-attempt-1"}]
            },
            "routing": {"admitted_offer_id": "example_custom_image", "attempts": [
                {"offer_id": "example_custom_image", "provider": "example-custom", "state": "succeeded", "step_id": "provider"}
            ]},
            "steps": [{
                "id": "compute-attempt-1", "parent_id": "provider", "name": "Compute attempt 1",
                "component": "compute dispatch", "kind": "interval", "status": "Response started", "tone": "ok",
                "started_at": "2026-11-25T18:00:00Z", "ended_at": "2026-11-25T18:00:01Z",
                "logs": [{"at": "2026-11-25T18:00:00Z", "code": "compute.dispatch_recorded", "message": "Dispatch recorded.", "severity": "active"}],
                "attributes": [{"label": "HTTP status", "value": "200"}]
            }]
        }
    });
    let (origin, captured) = reply("200 OK", "", &body.to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let trace = client.trace(REQUEST).await.unwrap();
    let path = trace.provider_path.unwrap();
    assert_eq!(path.attempts[0].attempt.provider.as_ref().unwrap().as_str(), "example-custom");
    let target = &path.attempts[0].compute_attempts[0];
    assert_eq!(trace.revision, "trace-v1");
    assert_eq!(trace.evidence.request_id, REQUEST);
    assert_eq!(target.selection.region, "us-west-2");
    assert_eq!(trace.evidence.steps[0].id, target.step_id);
    assert_eq!(trace.evidence.steps[0].logs[0].code, "compute.dispatch_recorded");
    assert_eq!(trace.evidence.summary.unwrap().next_check.step_id, target.step_id);
    assert_eq!(trace.evidence.routing.unwrap().attempts[0].offer_id, "example_custom_image");
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with(&format!("get /v1/requests/{REQUEST}/trace ")));
    assert!(head.contains("authorization: bearer fixture\r\n"));

    let otlp = json!({"resourceSpans": [{"scopeSpans": [{"spans": [{"startTimeUnixNano": "1795629600000000000"}]}]}]});
    let (origin, captured) = reply("200 OK", "", &otlp.to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let export = client.trace_otlp(REQUEST).await.unwrap();
    assert_eq!(serde_json::to_value(export).unwrap(), otlp);
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with(&format!("get /v1/requests/{REQUEST}/trace/otlp ")));
    assert!(head.contains("authorization: bearer fixture\r\n"));
}

#[tokio::test]
async fn preferred_order_reaches_quotes_and_preserves_request_overrides_on_submit() {
    use tokencraft_sdk::{CandidateReason, Provider, QuoteOptions, SubmitOptions};

    let auto = QuoteInput { model: "auto".into(), ..input() };
    let order = json!(["openrouter", "fal"]);
    let document = |source: &str| {
        json!({
            "id": "quo_fixture",
            "catalog_revision": "fixture",
            "input": auto,
            "currency": "USD",
            "selected_offer_id": "openrouter_image",
            "candidates": [{
                "offer_id": "openrouter_image", "model": "selected_image", "provider": "openrouter",
                "reason": "eligible", "estimated_usd_nanos": 10,
            }, {
                "offer_id": "fal_image", "model": "excluded_image", "provider": "fal",
                "reason": "below_model_usage",
            }],
            "routing": {
                "organization_revision": 0,
                "project_revision": 0,
                "provider_preference": { "source": source, "value": order },
                "min_quality": { "source": source, "value": 6 },
                "min_usage_accounts": { "source": source, "value": 5 },
            },
        })
    };
    let (origin, captured) = reply("200 OK", "", &document("request").to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let explicit = client
        .quote_with_options(&auto, QuoteOptions {
            preferred_providers: Some(&[Provider::OpenRouter, Provider::Fal]),
            min_quality: Some(6),
            min_usage_accounts: Some(5),
            client_ref: Some("fixture-client"),
            ..QuoteOptions::default()
        })
        .await
        .unwrap();
    assert_eq!(explicit.candidates[0].model.as_deref(), Some("selected_image"));
    assert_eq!(explicit.candidates[1].reason, CandidateReason::BelowModelUsage);
    let (head, body) = captured.await.unwrap();
    assert!(head.starts_with("post /v1/quotes/scoped?client_ref=fixture-client "));
    let body: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["preferred_providers"], order);
    assert_eq!(body["min_quality"], 6);
    assert_eq!(body["min_usage_accounts"], 5);
    assert!(body.get("client_ref").is_none());

    let inherited = serde_json::from_value(document("organization_default")).unwrap();
    for (quote, expected) in [(explicit, Some(&order)), (inherited, None)] {
        let (origin, captured) = reply(
            "409 Conflict",
            "",
            r#"{"error":{"code":"stale","message":"quote changed"}}"#,
        )
        .await;
        let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
        let mut submission = SubmitOptions::new("fixture-order");
        submission.client_ref = Some("fixture-client");
        assert!(client
            .submit(&quote, submission)
            .await
            .is_err());
        let (_, body) = captured.await.unwrap();
        let body: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(body["client_ref"], "fixture-client");
        assert_eq!(body["input"]["model"], "auto");
        assert_eq!(body["input"].get("preferred_providers"), expected);
        assert_eq!(body["input"]["min_quality"].as_u64(), expected.map(|_| 6));
        assert_eq!(body["input"]["min_usage_accounts"].as_u64(), expected.map(|_| 5));
    }
}

#[tokio::test]
async fn saved_quotes_replay_requested_data_limits_and_leave_inherited_limits_to_the_gateway() {
    use tokencraft_sdk::{DataRequirements, QuoteOptions, SubmitOptions};

    let requested = json!({
        "allowed_regions": ["eu-west-1", "us-east-1"],
        "max_retention_seconds": 90,
        "require_no_training": true,
    });
    let requested_options = DataRequirements {
        allowed_regions: Some(vec!["us-east-1".into(), "eu-west-1".into()]),
        max_retention_seconds: Some(90),
        require_no_training: Some(true),
        ..Default::default()
    };
    let effective = json!({
        "allowed_regions": ["eu-west-1"],
        "max_retention_seconds": 30,
        "require_no_training": true,
    });
    for limits in [Some(&requested), None] {
        let mut wire_input = serde_json::to_value(input()).unwrap();
        if let Some(limits) = limits {
            wire_input["data_requirements"] = limits.clone();
        }
        let document = json!({
            "id": "quo_fixture", "catalog_revision": "fixture", "currency": "USD",
            "input": wire_input, "selected_offer_id": "eligible_image", "candidates": [],
            "routing": {
                "organization_revision": 1, "project_revision": 2, "data_requirements": effective,
            },
        });
        let (origin, captured) = reply("200 OK", "", &document.to_string()).await;
        let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
        let quote = client
            .quote_with_options(&input(), QuoteOptions {
                data_requirements: limits.map(|_| &requested_options),
                ..QuoteOptions::default()
            })
            .await
            .unwrap();
        let (_, body) = captured.await.unwrap();
        let quoted: serde_json::Value = serde_json::from_str(&body).unwrap();
        let sent = limits.map(|_| serde_json::to_value(&requested_options).unwrap());
        assert_eq!(quoted.get("data_requirements"), sent.as_ref());
        let saved = serde_json::to_string(&quote).unwrap();
        let restored: Quote = serde_json::from_str(&saved).unwrap();
        let (origin, captured) = reply("202 Accepted", "", &receipt_fixture().to_string()).await;
        let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
        assert_eq!(
            client.submit(&restored, SubmitOptions::new("fixture-data-policy")).await.unwrap().id,
            REQUEST,
        );
        let (_, body) = captured.await.unwrap();
        let submitted: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(submitted["input"].get("data_requirements"), limits);
    }
}

#[tokio::test]
async fn saved_quote_reuses_the_same_artifact_output_and_fallbacks_after_lost_receipt() {
    use tokencraft_sdk::{
        AssetReference, AssetSource, InputKind, OperationInput, OperationKind, OutputFormat,
        QuoteOptions, SubmitOptions,
    };

    let mut operation = OperationInput::new(OperationKind::ImageEdit);
    operation.assets.push(AssetReference {
        kind: InputKind::SourceImage,
        source: AssetSource::Artifact { request_id: REQUEST.into(), slot: 1 },
    });
    operation.output.format = Some(OutputFormat::Png);
    let encoded_operation = json!({
        "kind": "image_edit",
        "assets": [{
            "kind": "source_image",
            "source": {"type": "artifact", "request_id": REQUEST, "slot": 1},
        }],
        "output": {"format": "png"},
    });
    let mut wire_input = serde_json::to_value(input()).unwrap();
    wire_input["operation"] = encoded_operation.clone();
    wire_input["fallback_offer_ids"] = json!(["other_fixture"]);
    let mut document = serde_json::to_value(quote_fixture()).unwrap();
    document["input"] = wire_input;
    document["other_supported_offers"] = json!([{
        "offer_id": "other_fixture", "provider": "fal", "reason": "eligible",
        "estimated_usd_nanos": 12,
    }]);
    document["fallback_max_estimated_usd_nanos"] = json!(12);

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let quoted = wire_response("200 OK", "", &document.to_string());
        let (head, body) = capture_and_reply(&listener, &quoted).await;
        assert!(head.starts_with("post /v1/quotes/scoped "));
        assert!(head.contains("authorization: bearer fixture\r\n"));
        let quoted_input: serde_json::Value = serde_json::from_str(&body).unwrap();
        assert_eq!(quoted_input["operation"], encoded_operation);
        assert_eq!(quoted_input["fallback_offer_ids"], json!(["other_fixture"]));

        let accepted = wire_response("200 OK", "", &receipt_fixture().to_string());
        let first = capture_and_reply(&listener, "").await;
        let replay = capture_and_reply(&listener, &accepted).await;
        assert_eq!(first, replay);
        assert!(replay.0.starts_with("post /v1/requests "));
        assert!(replay.0.contains("idempotency-key: studio-edit-1\r\n"));
        let submitted: serde_json::Value = serde_json::from_str(&replay.1).unwrap();
        assert_eq!(submitted["input"]["operation"], encoded_operation);
        assert_eq!(submitted["input"]["fallback_offer_ids"], json!(["other_fixture"]));
        assert_eq!(submitted["image_prompt"], "Retouch the background");
    });
    let authenticated = TokenCraftClient::new(&origin, Some("fixture"))
        .unwrap()
        .with_submit_max_attempts(2)
        .unwrap();
    let public = TokenCraftClient::new(&origin, None).unwrap();
    assert!(matches!(
        public.quote_operation(&input(), &operation, QuoteOptions::default()).await,
        Err(Error::MissingKey)
    ));
    let quote = authenticated
        .quote_with_fallbacks(
            &input(),
            QuoteOptions::default(),
            Some(&operation),
            &["other_fixture".into()],
        )
        .await
        .unwrap();
    assert_eq!(quote.input.operation.as_ref(), Some(&operation));
    assert_eq!(quote.other_supported_offers[0].offer_id, "other_fixture");
    assert_eq!(quote.fallback_max_estimated_usd_nanos, Some(12));
    let restored: Quote = serde_json::from_slice(&serde_json::to_vec(&quote).unwrap()).unwrap();
    let mut options = SubmitOptions::new("studio-edit-1");
    options.image_prompt = Some("Retouch the background");
    assert_eq!(authenticated.submit(&restored, options).await.unwrap().id, REQUEST);
    server.await.unwrap();
}

#[tokio::test]
async fn exact_offer_pin_reaches_quote_and_submit() {
    use tokencraft_sdk::SubmitOptions;

    let (origin, captured) = reply(
        "200 OK",
        "",
        &json!({
            "id": "quo_pinned",
            "catalog_revision": "fixture",
            "input": input(),
            "currency": "USD",
            "pinned_offer_id": "fal_image",
            "selected_offer_id": "fal_image",
            "candidates": [{
                "offer_id": "fal_image",
                "provider": "fal",
                "reason": "eligible",
                "estimated_usd_nanos": 31_000_000,
                "applied_aspect_ratio": "4:3",
                "artcraft_reference": {
                    "offer_id": "artcraft_fal_image",
                    "revision": "fixture_01",
                    "sha256": "a".repeat(64),
                    "public_key_sha256": "b".repeat(64),
                },
                "rate_evidence": {
                    "source_url": "https://vendor.example/prices",
                    "observed_at": "2026-11-25T00:00:00Z",
                    "valid_until": "2026-11-26T00:00:00Z",
                },
            }],
        })
        .to_string(),
    )
    .await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let quote = client
        .quote_offer(&input(), "fal_image", Some("studio_a"))
        .await
        .unwrap();
    let candidate = &quote.candidates[0];
    let preset = candidate.artcraft_reference.as_ref().unwrap();
    assert_eq!(preset.offer_id, "artcraft_fal_image");
    assert_eq!(preset.public_key_sha256.as_deref(), Some("b".repeat(64).as_str()));
    let rate = candidate.rate_evidence.as_ref().unwrap();
    assert_eq!(rate.valid_until, "2026-11-26T00:00:00Z");
    assert_eq!(candidate.estimated_usd_nanos, Some(31_000_000));
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with("post /v1/quotes/scoped?"));
    assert!(head.contains("pinned_offer_id=fal_image"));
    assert!(head.contains("client_ref=studio_a"));

    let (origin, captured) = reply("409 Conflict", "", "{}").await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    assert!(client
        .submit(&quote, SubmitOptions::new("fixture-pin"))
        .await
        .is_err());
    let (_, body) = captured.await.unwrap();
    let body: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["pinned_offer_id"], "fal_image");
    assert_eq!(body["quote_id"], "quo_pinned");
}

#[tokio::test]
async fn usage_sends_the_app_filter_with_grouping_and_client_scope() {
    use tokencraft_sdk::{UsageGroup, UsageOptions};

    let (origin, captured) = reply("404 Not Found", "", "{}").await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let error = client
        .usage_for_app(
            "craft:film",
            UsageOptions {
                client_ref: Some("studio_a"),
                group_by: Some(UsageGroup::App),
                ..Default::default()
            },
        )
        .await
        .unwrap_err();
    assert_eq!(error.status(), Some(reqwest::StatusCode::NOT_FOUND));
    let (head, _) = captured.await.unwrap();
    let target = head.lines().next().unwrap().split_whitespace().nth(1).unwrap();
    let url = reqwest::Url::parse(&format!("{origin}{target}")).unwrap();
    assert_eq!(url.path(), "/v1/usage");
    let query: std::collections::BTreeMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(query.get("client_ref").map(String::as_str), Some("studio_a"));
    assert_eq!(query.get("group_by").map(String::as_str), Some("app"));
    assert_eq!(query.get("app_ref").map(String::as_str), Some("craft:film"));
}

#[tokio::test]
async fn cache_activity_preserves_scoped_filters_and_absent_coverage() {
    use tokencraft_sdk::ResponseCacheActivityOptions;
    let body = json!({"project_id": PROJECT, "window": {"from": "2000-01-01", "to": "2000-01-02"},
        "as_of": "2026-12-06T12:00:00Z", "coverage": null, "totals": null}).to_string();
    let (origin, captured) = reply("200 OK", "", &body).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let report = client.response_cache_activity(ResponseCacheActivityOptions {
        from: Some("2000-01-01"), to: Some("2000-01-02"), client_ref: Some("studio-a"),
        app_ref: Some("craft:film"), credential_id: Some("pkey_fixture"), ..Default::default()
    }).await.unwrap();
    assert!(report.coverage.is_none() && report.totals.is_none());
    let (head, _) = captured.await.unwrap();
    let target = head.lines().next().unwrap().split_whitespace().nth(1).unwrap();
    let url = reqwest::Url::parse(&format!("{origin}{target}")).unwrap();
    assert_eq!(url.path(), "/v1/usage/response-cache");
    let query: std::collections::BTreeMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(query, [("from", "2000-01-01"), ("to", "2000-01-02"), ("client_ref", "studio-a"),
        ("app_ref", "craft:film"), ("credential_id", "pkey_fixture")].into_iter()
        .map(|(key, value)| (key.to_owned(), value.to_owned())).collect());
}

#[tokio::test]
async fn inventory_retention_and_retirement_use_the_exact_asset_client() {
    use tokencraft_sdk::AssetInventoryOptions;
    let id = "asset_01m881w0c8np13xfvetqsbk8m0";
    let body = json!({ "client_ref": "studio-a", "items": [{"id": id, "content_type": "text/plain",
        "byte_length": 100, "retained_at": "2026-12-06T09:00:00Z", "expires_at": "2027-01-05T09:00:00Z",
        "retired_at": null}], "next_before": null }).to_string();
    let (origin, read) = reply("200 OK", "", &body).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let page = client.list_assets(AssetInventoryOptions {
        client_ref: Some("studio-a"), before: Some(id), limit: Some(2), include_retired: Some(true), retained_only: Some(true),
    }).await.unwrap();
    assert_eq!(page.items[0].id, id);
    let (request, _) = read.await.unwrap();
    let request = request.to_ascii_lowercase();
    assert!(request.starts_with("get /v1/assets?") && request.contains("include_retired=true"));
    assert!(request.contains("retained_only=true"));
    assert!(request.contains("x-tokencraft-client-ref: studio-a"));

    let body = json!({ "id": id, "content_type": "text/plain", "byte_length": 100, "sha256": "a".repeat(64),
        "retained_at": "2026-12-06T09:00:00Z", "expires_at": "2027-01-05T09:00:00Z" }).to_string();
    let (origin, retained) = reply("200 OK", "", &body).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let kept = client.retain_asset(id, Some("studio-a")).await.unwrap();
    assert_eq!(kept.retained_at, page.items[0].retained_at);
    let (request, _) = retained.await.unwrap();
    let request = request.to_ascii_lowercase();
    assert!(request.starts_with(&format!("post /v1/assets/{id}/retain ")));
    assert!(request.contains("x-tokencraft-client-ref: studio-a"));

    let (origin, retired) = reply("204 No Content", "", "").await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    client.retire_asset(id, Some("studio-a")).await.unwrap();
    let (request, _) = retired.await.unwrap();
    let request = request.to_ascii_lowercase();
    assert!(request.starts_with(&format!("delete /v1/assets/{id} ")));
    assert!(request.contains("x-tokencraft-client-ref: studio-a"));
}

fn filtered_usage_fixture() -> String {
    let totals = json!({
        "requests": 1, "succeeded": 1, "canceled": 0, "failed": 0,
        "awaiting_reconciliation": 0, "in_progress": 0, "provider_requests": 1,
        "completed_outputs": 1, "estimated_usd_nanos": "9007199254740995",
        "in_progress_estimated_usd_nanos": "0", "mock_reported_usd_nanos": "0",
        "provider_reported_usd_nanos": null, "provider_reports_missing_cost": 0,
    });
    let mut group = totals.clone();
    group["key"] = json!("svc_fixture");
    group["key_label"] = json!("Rendering");
    json!({
        "project_id": PROJECT, "window": {"from": "2026-11-01", "to": "2026-11-10"},
        "as_of": "2026-11-10T00:00:00Z", "source": "provider", "currency": "USD",
        "group_by": "api_key", "client_ref": "studio-a", "app_ref": "craft:film",
        "api_key_ref": "svc_fixture", "credential_id": "gpk_fixture",
        "totals": totals, "groups": [group], "next_after": null,
    }).to_string()
}

#[tokio::test]
async fn filtered_usage_preserves_key_attribution_and_the_opaque_cursor() {
    use tokencraft_sdk::{UsageFilters, UsageGrouping};

    let (origin, captured) = reply("200 OK", "", &filtered_usage_fixture()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let report = client.usage_filtered(UsageFilters {
        client_ref: Some("studio-a"), app_ref: Some("craft:film"),
        api_key_ref: Some("svc_fixture"), credential_id: Some("gpk_fixture"),
        after: Some("!"), from: Some("2026-11-01"), to: Some("2026-11-10"),
        group_by: Some(UsageGrouping::ApiKey), limit: Some(1),
        ..Default::default()
    }).await.unwrap();
    assert_eq!(report.group_by, UsageGrouping::ApiKey);
    assert_eq!(report.api_key_ref.as_deref(), Some("svc_fixture"));
    assert_eq!(report.credential_id.as_deref(), Some("gpk_fixture"));
    assert_eq!(report.groups[0].key_label.as_deref(), Some("Rendering"));
    assert_eq!(report.groups[0].metrics.estimated_usd_nanos, "9007199254740995");
    assert!(report.next_after.is_none());

    let (head, _) = captured.await.unwrap();
    let target = head.lines().next().unwrap().split_whitespace().nth(1).unwrap();
    let url = reqwest::Url::parse(&format!("{origin}{target}")).unwrap();
    assert_eq!(url.path(), "/v1/usage");
    let query: std::collections::BTreeMap<_, _> = url.query_pairs().into_owned().collect();
    for (name, value) in [
        ("client_ref", "studio-a"), ("app_ref", "craft:film"),
        ("api_key_ref", "svc_fixture"), ("credential_id", "gpk_fixture"),
        ("group_by", "api_key"), ("limit", "1"), ("after", "!"),
        ("from", "2026-11-01"), ("to", "2026-11-10"),
    ] {
        assert_eq!(query.get(name).map(String::as_str), Some(value), "{name}");
    }
}

#[tokio::test]
async fn usage_grouping_and_csv_keep_scope_and_exact_amounts() {
    use tokencraft_sdk::{UsageFilters, UsageGrouping};

    let mut paired: serde_json::Value = serde_json::from_str(&filtered_usage_fixture()).unwrap();
    paired["secondary_group_by"] = json!("app");
    paired["groups"][0]["secondary_key"] = json!("craft:film");
    let (origin, captured) = reply("200 OK", "", &paired.to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let filters = UsageFilters { client_ref: Some("studio-a"), group_by: Some(UsageGrouping::ApiKey), ..Default::default() };
    let report = client.usage_grouped(filters.clone(), UsageGrouping::App).await.unwrap();
    assert_eq!(report.secondary_group_by, Some(UsageGrouping::App));
    assert_eq!(report.groups[0].secondary_key.as_deref(), Some("craft:film"));
    assert!(captured.await.unwrap().0.contains("secondary_group_by=app"));

    let csv = "row_type,key_label,estimated_usd_nanos\r\ngroup,Studio café,9007199254740995\r\n";
    let (origin, captured) = reply_wire(format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/csv; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{csv}",
        csv.len(),
    )).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    assert_eq!(client.usage_csv(filters.clone(), Some(UsageGrouping::App)).await.unwrap(), csv);
    let (head, _) = captured.await.unwrap();
    assert!(head.starts_with("get /v1/usage.csv?"));
    for part in ["client_ref=studio-a", "group_by=api_key", "secondary_group_by=app", "accept: text/csv", "authorization: bearer fixture"] {
        assert!(head.contains(part), "{part}");
    }
    assert!(matches!(client.usage_csv(UsageFilters { limit: Some(1), ..filters }, None).await, Err(Error::InvalidInput(_))));
}

#[tokio::test]
async fn filtered_usage_rejects_out_of_range_limits() {
    use tokencraft_sdk::UsageFilters;

    let client = TokenCraftClient::new("http://127.0.0.1:1", Some("fixture")).unwrap();
    for limit in [0, 93] {
        let result = client.usage_filtered(UsageFilters { limit: Some(limit), ..Default::default() }).await;
        assert!(matches!(result, Err(Error::InvalidInput("usage limit must be 1 to 92"))));
    }
}


#[tokio::test]
async fn usage_retries_the_same_scoped_page_after_backpressure() {
    use tokencraft_sdk::{UsageFilters, UsageGrouping};

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}/edge/", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let busy = wire_response("503 Service Unavailable", "Retry-After: 0\r\n", "{}");
        let limited = wire_response(
            "429 Too Many Requests",
            "Retry-After: Sun, 06 Nov 1994 08:49:37 GMT\r\n",
            "{}",
        );
        let ready = wire_response("200 OK", "", &filtered_usage_fixture());
        let (first, _) = capture_and_reply(&listener, &busy).await;
        for response in [limited, ready] {
            let (repeated, _) = capture_and_reply(&listener, &response).await;
            assert_eq!(first, repeated);
        }
        first
    });
    let client = TokenCraftClient::with_timeout(&origin, Some("fixture"), Duration::from_secs(2))
        .unwrap().with_usage_max_attempts(3).unwrap();
    let page = client.usage_filtered(UsageFilters {
        client_ref: Some("studio-a"), app_ref: Some("craft:film"),
        api_key_ref: Some("svc_fixture"), credential_id: Some("gpk_fixture"),
        after: Some("!"), group_by: Some(UsageGrouping::ApiKey), limit: Some(1),
        ..Default::default()
    }).await.unwrap();
    assert_eq!(page.groups[0].key_label.as_deref(), Some("Rendering"));
    let head = server.await.unwrap();
    assert!(head.starts_with("get /edge/v1/usage?"));
    assert!(head.contains("after=%21"));
    assert!(head.contains("authorization: bearer fixture\r\n"));
    assert!(head.contains("cache-control: no-store\r\n"));
}

#[tokio::test]
async fn usage_retry_is_opt_in_and_requires_an_unambiguous_hint() {
    use tokencraft_sdk::UsageOptions;

    let problem = r#"{"error":{"code":"usage_capacity","message":"busy"}}"#;
    for (attempts, status, header, expected) in [
        (1, "503 Service Unavailable", "Retry-After: 0\r\n", 503),
        (2, "503 Service Unavailable", "", 503),
        (2, "503 Service Unavailable", "Retry-After: 0\r\nRetry-After: 1\r\n", 503),
        (2, "404 Not Found", "Retry-After: 0\r\n", 404),
    ] {
        let (origin, captured) = reply(status, header, problem).await;
        let client = TokenCraftClient::with_timeout(&origin, Some("fixture"), Duration::from_secs(2))
            .unwrap().with_submit_max_attempts(3).unwrap();
        let client = if attempts == 1 { client } else {
            client.with_usage_max_attempts(attempts).unwrap()
        };
        let error = client.usage_for_app("craft:film", UsageOptions::default()).await.unwrap_err();
        assert!(matches!(error, Error::Gateway { status, code, .. }
            if status.as_u16() == expected && code == "usage_capacity"));
        captured.await.unwrap();
    }

    let (origin, captured) = reply(
        "503 Service Unavailable",
        &format!("Retry-After: 60\r\nTokenCraft-Request-Id: {REQUEST}\r\n"),
        problem,
    ).await;
    let client = TokenCraftClient::with_timeout(&origin, Some("fixture"), Duration::from_millis(250))
        .unwrap();
    for invalid in [0, 9] {
        assert!(matches!(client.clone().with_usage_max_attempts(invalid), Err(Error::InvalidInput(_))));
    }
    let client = client.with_usage_max_attempts(2).unwrap();
    let error = client.usage(UsageOptions::default()).await.unwrap_err();
    assert!(matches!(error, Error::Timeout { request_id: Some(id) } if id == REQUEST));
    captured.await.unwrap();
}

#[tokio::test]
async fn history_sends_trace_and_group_filters_with_client_scope() {
    use tokencraft_sdk::RequestFilters;

    let trace_id = "4bf92f3577b34da6a3ce929d0e0e4736";
    let (origin, captured) = reply("200 OK", "", r#"{"requests":[],"next_after":null}"#).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let page = client.list_filtered(RequestFilters {
        client_ref: Some("studio_a"),
        trace_id: Some(trace_id),
        app_unattributed: Some(true),
        model: Some("studio_image_demo"),
        exact_model: Some(true),
        ..Default::default()
    }).await.unwrap();
    assert!(page.requests.is_empty());

    let (head, _) = captured.await.unwrap();
    let target = head.lines().next().unwrap().split_whitespace().nth(1).unwrap();
    let url = reqwest::Url::parse(&format!("{origin}{target}")).unwrap();
    assert_eq!(url.path(), "/v1/requests");
    let query: std::collections::BTreeMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(query.get("client_ref").map(String::as_str), Some("studio_a"));
    assert_eq!(query.get("trace_id").map(String::as_str), Some(trace_id));
    assert_eq!(query.get("app_unattributed").map(String::as_str), Some("true"));
    assert_eq!(query.get("exact_model").map(String::as_str), Some("true"));
}

#[tokio::test]
async fn request_history_carries_stable_and_exact_key_attribution() {
    use tokencraft_sdk::{AttributedRequestFilters, RequestDiagnostic, RequestFilters};

    let row = json!({
        "id": REQUEST, "project_id": PROJECT, "client_ref": "studio-a", "status": "queued",
        "api_key_ref": "svc_fixture", "credential_id": "gpk_fixture",
        "quote": quote_fixture(), "events": [],
    });
    let body = json!({"requests": [row], "next_after": REQUEST, "diagnostic": "warnings"});
    let (origin, captured) = reply("200 OK", "", &body.to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let page = client.list_attributed(AttributedRequestFilters {
        filters: RequestFilters {
            client_ref: Some("studio-a"),
            after: Some(REQUEST),
            app_ref: Some("craft:film"),
            ..Default::default()
        },
        api_key_ref: Some("svc_fixture"),
        credential_id: Some("gpk_fixture"),
        diagnostic: Some(RequestDiagnostic::Warnings),
        ..Default::default()
    }).await.unwrap();
    let first = &page.requests[0];
    assert_eq!(first.request.id, REQUEST);
    assert_eq!(first.api_key_ref.as_deref(), Some("svc_fixture"));
    assert_eq!(first.credential_id.as_deref(), Some("gpk_fixture"));
    assert_eq!(page.next_after.as_deref(), Some(REQUEST));
    let (head, _) = captured.await.unwrap();
    assert!(head.contains("cache-control: no-store\r\n"));
    let target = head.lines().next().unwrap().split_whitespace().nth(1).unwrap();
    let url = reqwest::Url::parse(&format!("{origin}{target}")).unwrap();
    let query: std::collections::BTreeMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(query, [
        ("client_ref", "studio-a"), ("app_ref", "craft:film"), ("after", REQUEST),
        ("api_key_ref", "svc_fixture"), ("credential_id", "gpk_fixture"), ("diagnostic", "warnings"),
    ].into_iter().map(|(key, value)| (key.to_owned(), value.to_owned())).collect());

    let (older, captured) = reply("200 OK", "", &json!({
        "id": REQUEST, "project_id": PROJECT, "status": "queued", "quote": quote_fixture(), "events": [],
    }).to_string()).await;
    let client = TokenCraftClient::new(&older, Some("fixture")).unwrap();
    let detail = client.get_attributed(REQUEST).await.unwrap();
    assert_eq!(detail.request.id, REQUEST);
    assert!(detail.api_key_ref.is_none() && detail.credential_id.is_none());
    assert!(captured.await.unwrap().0.starts_with(&format!("get /v1/requests/{REQUEST} ")));
}

#[tokio::test]
async fn diagnostic_history_uses_scoped_filters_and_requires_the_gateway_echo() {
    use tokencraft_sdk::{RequestDiagnostic, RequestFilters};

    let (origin, captured) = reply(
        "200 OK",
        "",
        r#"{"requests":[],"next_after":null,"diagnostic":"warnings"}"#,
    ).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let result = client.list_diagnostic(RequestFilters {
        client_ref: Some("studio_a"),
        after: Some(REQUEST),
        ..Default::default()
    }, RequestDiagnostic::Warnings).await.unwrap();
    assert_eq!(result.diagnostic, RequestDiagnostic::Warnings);
    let (head, _) = captured.await.unwrap();
    let target = head.lines().next().unwrap().split_whitespace().nth(1).unwrap();
    let url = reqwest::Url::parse(&format!("{origin}{target}")).unwrap();
    assert_eq!(url.path(), "/v1/requests");
    let query: std::collections::BTreeMap<_, _> = url.query_pairs().into_owned().collect();
    assert_eq!(query.get("client_ref").map(String::as_str), Some("studio_a"));
    assert_eq!(query.get("after").map(String::as_str), Some(REQUEST));
    assert_eq!(query.get("diagnostic").map(String::as_str), Some("warnings"));

    let (old_origin, _) = reply("200 OK", "", r#"{"requests":[],"next_after":null}"#).await;
    let old = TokenCraftClient::new(&old_origin, Some("fixture")).unwrap();
    assert!(matches!(old.list_diagnostic(RequestFilters::default(), RequestDiagnostic::Warnings).await,
        Err(tokencraft_sdk::Error::Response { .. })));
}

#[tokio::test]
async fn redirects_are_returned_without_forwarding_bearer() {
    let target = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let location = format!(
        "Location: http://{}/private\r\n",
        target.local_addr().unwrap()
    );
    let (origin, captured) = reply("302 Found", &location, "{}").await;
    let client =
        TokenCraftClient::with_timeout(&origin, Some("fixture"), Duration::from_secs(1)).unwrap();
    let error = client.quote(&input()).await.unwrap_err();
    assert_eq!(error.status().unwrap(), 302);
    assert!(captured
        .await
        .unwrap()
        .0
        .contains("authorization: bearer fixture\r\n"));
    assert!(timeout(Duration::from_millis(50), target.accept())
        .await
        .is_err());
}

#[tokio::test]
async fn submission_reuses_the_same_wire_intent_after_hinted_failures() {
    use tokencraft_sdk::SubmitOptions;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let captured = tokio::spawn(async move {
        let unavailable = wire_response(
            "503 Service Unavailable", "Retry-After: Sun Nov  6 08:49:37 1994\r\n", "{}",
        );
        let limited = wire_response("429 Too Many Requests", "Retry-After: 0\r\n", "{}");
        let admitted = wire_response("202 Accepted", "", &receipt_fixture().to_string());
        let first = capture_and_reply(&listener, &unavailable).await;
        let second = capture_and_reply(&listener, &limited).await;
        let third = capture_and_reply(&listener, &admitted).await;
        assert_eq!(first, second);
        assert_eq!(first, third);
        first
    });
    let client = TokenCraftClient::with_timeout(&origin, Some("fixture"), Duration::from_secs(2))
        .unwrap().with_submit_max_attempts(3).unwrap().with_app_ref("studio")
        .with_submit_traceparent(TRACEPARENT).unwrap();
    let mut options = SubmitOptions::new("fixture-retry");
    options.client_ref = Some("customer-1");
    options.image_prompt = Some("A violet paper kite");
    assert_eq!(client.submit(&quote_fixture(), options).await.unwrap().id, REQUEST);
    let (head, body) = captured.await.unwrap();
    assert!(head.contains("idempotency-key: fixture-retry\r\n"));
    assert!(head.contains("authorization: bearer fixture\r\n"));
    assert!(head.contains(&format!("traceparent: {TRACEPARENT}\r\n")));
    let body: serde_json::Value = serde_json::from_str(&body).unwrap();
    assert_eq!(body["pinned_offer_id"], "image_fixture");
    assert_eq!(body["app_ref"], "studio");
    assert_eq!(body["client_ref"], "customer-1");
    assert_eq!(body["image_prompt"], "A violet paper kite");
}

#[tokio::test]
async fn submission_recovers_a_receipt_after_connection_loss() {
    use tokencraft_sdk::SubmitOptions;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let body = receipt_fixture().to_string();
        let headers = format!("TokenCraft-Request-Id: {REQUEST}\r\n");
        let admitted = wire_response("202 Accepted", &headers, &body);
        let replay = wire_response("200 OK", &headers, &body);
        let first = capture_and_reply(&listener, "").await;
        let second = capture_and_reply(&listener, &admitted[..admitted.len() - 8]).await;
        let third = capture_and_reply(&listener, &replay).await;
        assert_eq!(first, second);
        assert_eq!(first, third);
        assert!(first.0.starts_with("post /v1/requests http/1.1"));
        assert!(first.0.contains("idempotency-key: fixture-recover\r\n"));
        assert!(first.0.contains("authorization: bearer fixture\r\n"));
        assert!(first.0.contains(&format!("traceparent: {TRACEPARENT}\r\n")));
    });
    let client = TokenCraftClient::with_timeout(&origin, Some("fixture"), Duration::from_secs(2))
        .unwrap()
        .with_submit_max_attempts(3).unwrap()
        .with_submit_traceparent(TRACEPARENT).unwrap();
    let mut options = SubmitOptions::new("fixture-recover");
    options.client_ref = Some("customer-1");
    assert_eq!(client.submit(&quote_fixture(), options).await.unwrap().id, REQUEST);
    server.await.unwrap();
}

#[tokio::test]
async fn submission_leaves_complete_invalid_receipts_terminal() {
    use tokencraft_sdk::SubmitOptions;

    let headers = format!("TokenCraft-Request-Id: {REQUEST}\r\n");
    let (origin, captured) = reply("202 Accepted", &headers, "{").await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap()
        .with_submit_max_attempts(3).unwrap();
    let error = client.submit(&quote_fixture(), SubmitOptions::new("fixture-invalid"))
        .await.unwrap_err();
    assert!(matches!(error, Error::Response { .. }));
    assert_eq!(error.request_id(), Some(REQUEST));
    captured.await.unwrap();
}

#[tokio::test]
async fn native_admission_rejects_inconsistent_receipt_evidence() {
    use tokencraft_sdk::SubmitOptions;

    let other = "req_00000000000000000000000000";
    let original = receipt_fixture();
    let mut wrong_path = original.clone();
    wrong_path["status_url"] = json!(format!("/v1/requests/{other}"));
    let mut absolute_path = original.clone();
    absolute_path["status_url"] = json!(format!("https://other.example/v1/requests/{REQUEST}"));
    let mut wrong_id = original.clone();
    wrong_id["id"] = json!(PROJECT);
    let mut wrong_project = original.clone();
    wrong_project["project_id"] = json!(REQUEST);
    let wrong_header = format!("TokenCraft-Request-Id: {other}\r\n");
    let repeated_header = format!("TokenCraft-Request-Id: {REQUEST}\r\n").repeat(2);

    for (wire_status, expected_status, headers, body) in [
        ("202 Accepted", 202, "", &wrong_path),
        ("202 Accepted", 202, "", &absolute_path),
        ("202 Accepted", 202, "", &wrong_id),
        ("202 Accepted", 202, "", &wrong_project),
        ("201 Created", 201, "", &original),
        ("202 Accepted", 202, wrong_header.as_str(), &original),
        ("202 Accepted", 202, repeated_header.as_str(), &original),
    ] {
        let (origin, captured) = reply(wire_status, headers, &body.to_string()).await;
        let client = TokenCraftClient::new(&origin, Some("fixture"))
            .unwrap()
            .with_submit_max_attempts(3)
            .unwrap();
        let error = client
            .submit(&quote_fixture(), SubmitOptions::new("receipt-check"))
            .await
            .unwrap_err();
        assert!(matches!(&error, Error::Gateway { code, .. } if code == "invalid_response"));
        assert_eq!(error.status().map(|value| value.as_u16()), Some(expected_status));
        assert_eq!(error.request_id(), None);
        let (head, _) = captured.await.unwrap();
        assert!(head.starts_with("post /v1/requests "));
        assert!(head.contains("idempotency-key: receipt-check\r\n"));
    }
}

#[tokio::test]
async fn caller_context_is_validated_and_applies_only_to_the_scoped_client_submissions() {
    use tokencraft_sdk::SubmitOptions;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let catalog = wire_response("200 OK", "", r#"{"revision":"fixture","offers":[]}"#);
        let receipt = wire_response("202 Accepted", "", &receipt_fixture().to_string());
        let (read, _) = capture_and_reply(&listener, &catalog).await;
        let (linked, _) = capture_and_reply(&listener, &receipt).await;
        let (unlinked, _) = capture_and_reply(&listener, &receipt).await;
        (read, linked, unlinked)
    });
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let future = TRACEPARENT.replacen("00-", "01-", 1) + "-extension";
    for invalid in [
        TRACEPARENT.replacen("00-", "ff-", 1),
        TRACEPARENT.replace("00f067aa0ba902b7", "0000000000000000"),
        TRACEPARENT.replace("4bf92f3577b34da6a3ce929d0e0e4736", "0".repeat(32).as_str()),
        format!("{TRACEPARENT}, {TRACEPARENT}"),
        format!("{TRACEPARENT}-extra"),
        format!("{future}{}", "a".repeat(256)),
        format!("{TRACEPARENT}\r\nX-Other: discarded"),
    ] {
        assert!(matches!(client.clone().with_submit_traceparent(&invalid), Err(Error::InvalidInput(_))));
    }
    let traced = client.clone().with_submit_traceparent(&future).unwrap();
    traced.catalog().await.unwrap();
    traced.submit(&quote_fixture(), SubmitOptions::new("fixture-linked")).await.unwrap();
    client.submit(&quote_fixture(), SubmitOptions::new("fixture-unlinked")).await.unwrap();
    let (read, linked, unlinked) = server.await.unwrap();
    assert!(!read.contains("traceparent:"));
    assert!(linked.contains(&format!("traceparent: {future}\r\n")));
    assert!(!unlinked.contains("traceparent:"));
    assert!(!linked.contains("tracestate:") && !linked.contains("baggage:"));
}

#[tokio::test]
async fn submission_retries_require_opt_in_an_unambiguous_hint_and_remaining_attempts() {
    use tokencraft_sdk::SubmitOptions;

    let problem = r#"{"error":{"code":"unavailable","message":"try again"}}"#;
    for (attempts, status, hint, expected) in [
        (1, "503 Service Unavailable", "Retry-After: 0\r\n", 503),
        (3, "503 Service Unavailable", "", 503),
        (3, "503 Service Unavailable", "Retry-After: 0\r\nRetry-After: 1\r\n", 503),
        (3, "503 Service Unavailable", "Retry-After: Sun, 06 Nov 1994 08:49:37 GMT, 0\r\n", 503),
        (3, "409 Conflict", "Retry-After: 0\r\n", 409),
    ] {
        let (origin, captured) = reply(status, hint, problem).await;
        let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
        let client = if attempts == 1 { client } else {
            client.with_submit_max_attempts(attempts).unwrap()
        };
        let error = client.submit(&quote_fixture(), SubmitOptions::new("fixture-err"))
            .await.unwrap_err();
        assert!(matches!(error, Error::Gateway { status, code, .. }
            if status.as_u16() == expected && code == "unavailable"));
        captured.await.unwrap();
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let first = wire_response(
            "503 Service Unavailable",
            &format!("Retry-After: 0\r\nTokenCraft-Request-Id: {REQUEST}\r\n"),
            problem,
        );
        let response = wire_response("503 Service Unavailable", "Retry-After: 0\r\n", problem);
        capture_and_reply(&listener, &first).await;
        capture_and_reply(&listener, &response).await;
        assert!(timeout(Duration::from_millis(30), listener.accept()).await.is_err());
    });
    let client = TokenCraftClient::with_timeout(&origin, Some("fixture"), Duration::from_secs(2))
        .unwrap().with_submit_max_attempts(2).unwrap();
    let error = client.submit(&quote_fixture(), SubmitOptions::new("fixture-err"))
        .await.unwrap_err();
    assert_eq!(error.request_id(), Some(REQUEST));
    assert!(matches!(error, Error::Gateway { code, .. } if code == "unavailable"));
    server.await.unwrap();
}

#[tokio::test]
async fn submission_retry_sleep_preserves_the_deadline_and_request_id() {
    use std::time::SystemTime;
    use tokencraft_sdk::SubmitOptions;

    let later = httpdate::fmt_http_date(SystemTime::now() + Duration::from_secs(30));
    let headers = format!("Retry-After: {later}\r\nTokenCraft-Request-Id: {REQUEST}\r\n");
    let (origin, captured) = reply("503 Service Unavailable", &headers, "{}").await;
    let client = TokenCraftClient::with_timeout(&origin, Some("fixture"), Duration::from_millis(100))
        .unwrap().with_submit_max_attempts(3).unwrap();
    let error = timeout(Duration::from_secs(2),
        client.submit(&quote_fixture(), SubmitOptions::new("fixture-later")))
        .await.unwrap().unwrap_err();
    assert!(matches!(error, Error::Timeout { request_id: Some(id) } if id == REQUEST));
    captured.await.unwrap();
}

#[tokio::test]
async fn wait_reuses_validator_through_rollout_and_respects_poll_hint() {
    use std::time::Instant;

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let trace = |status| {
        json!({
            "id": REQUEST, "project_id": "fixture", "status": status, "events": [],
            "quote": {"id": "quo_fixture", "catalog_revision": "fixture", "input": input(),
                      "currency": "USD", "selected_offer_id": null, "candidates": []}
        })
        .to_string()
    };
    let captured = tokio::spawn(async move {
        let queued = wire_response("200 OK", "ETag: W/\"queued\"\r\nRetry-After: 1\r\n", &trace("queued"));
        let (first, _) = capture_and_reply(&listener, &queued).await;
        let started = Instant::now();
        let rollout = wire_response(
            "503 Service Unavailable", "Retry-After: Sunday, 06-Nov-94 08:49:37 GMT\r\nETag: \"invalidated\"\r\n", "{}",
        );
        let (second, _) = capture_and_reply(&listener, &rollout).await;
        let elapsed = started.elapsed();
        let no_change = wire_response("304 Not Modified", "Retry-After: Sun Nov  6 08:49:37 1994\r\n", "");
        let (third, _) = capture_and_reply(&listener, &no_change).await;
        let succeeded = wire_response("200 OK", "", &trace("succeeded"));
        let (fourth, _) = capture_and_reply(&listener, &succeeded).await;
        (first, [second, third, fourth], elapsed)
    });
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let result = client.wait(REQUEST, WaitOptions {
        timeout: Duration::from_secs(4),
        poll_interval: Duration::from_millis(5),
    }).await.unwrap();
    assert_eq!(result.status, RequestStatus::Succeeded);
    let (first, later, elapsed) = captured.await.unwrap();
    assert!(!first.contains("if-none-match:"));
    for head in later {
        assert!(head.contains("if-none-match: w/\"queued\""));
    }
    assert!(elapsed >= Duration::from_millis(900));
}

#[tokio::test]
async fn wait_resumes_after_disconnected_truncated_and_stalled_reads() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let trace = |status| {
        json!({
            "id": REQUEST, "project_id": "fixture", "status": status, "events": [],
            "quote": quote_fixture()
        })
        .to_string()
    };
    let captured = tokio::spawn(async move {
        let queued = wire_response("200 OK", "ETag: W/\"queued\"\r\n", &trace("queued"));
        let (first, _) = capture_and_reply(&listener, &queued).await;
        let (disconnected, _) = capture_and_reply(&listener, "").await;
        let partial = "HTTP/1.1 200 OK\r\nContent-Length: 80\r\nConnection: close\r\nETag: \"invalidated\"\r\n\r\n{";
        let (truncated, _) = capture_and_reply(&listener, partial).await;
        let (mut held, stalled, _) = capture_request(&listener).await;
        held.write_all(partial.as_bytes()).await.unwrap();
        let unchanged = wire_response("304 Not Modified", "", "");
        let (validated, _) = capture_and_reply(&listener, &unchanged).await;
        drop(held);
        let complete = wire_response("200 OK", "", &trace("succeeded"));
        let (last, _) = capture_and_reply(&listener, &complete).await;
        (first, [disconnected, truncated, stalled, validated, last])
    });
    let client = TokenCraftClient::with_timeout(&origin, Some("fixture"), Duration::from_millis(300)).unwrap();
    let result = client.wait(REQUEST, WaitOptions {
        timeout: Duration::from_secs(3),
        poll_interval: Duration::from_millis(5),
    }).await.unwrap();
    assert_eq!(result.status, RequestStatus::Succeeded);
    let (first, later) = captured.await.unwrap();
    assert!(!first.contains("if-none-match:"));
    for head in std::iter::once(&first).chain(later.iter()) {
        assert!(head.starts_with(&format!("get /v1/requests/{REQUEST} ")));
    }
    for head in later {
        assert!(head.contains("if-none-match: w/\"queued\""));
    }
}

#[tokio::test]
async fn wait_returns_invalid_status_documents() {
    let (origin, captured) = reply("200 OK", "", "{").await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let error = client.wait(REQUEST, WaitOptions {
        timeout: Duration::from_secs(1),
        poll_interval: Duration::from_millis(5),
    }).await.unwrap_err();
    assert!(matches!(error, Error::Response { request_id: Some(id), .. } if id == REQUEST));
    captured.await.unwrap();
}

#[tokio::test]
async fn native_request_reads_reject_evidence_for_a_different_request() {
    const OTHER: &str = "req_00000000000000000000000000";
    let status = json!({
        "id": OTHER, "project_id": "fixture", "status": "succeeded", "events": [],
        "quote": quote_fixture()
    });
    let trace = json!({
        "revision": "trace-v1", "observed_at": "2026-11-25T18:00:00Z", "analysis_available": false,
        "evidence": { "schema_version": 1, "request_id": OTHER, "status": "succeeded",
            "subscription_configured": false, "delivery_attempts_omitted": 0, "steps": [], "coverage": [] },
        "provider_path": { "attempts": [] }
    });

    for operation in ["wait", "get", "events", "trace", "provider_path", "cancel"] {
        let body = if matches!(operation, "trace" | "provider_path") { &trace } else { &status };
        let (origin, captured) = reply("200 OK", "", &body.to_string()).await;
        let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
        let result = match operation {
            "wait" => client.wait(REQUEST, WaitOptions::default()).await.map(drop),
            "get" => client.get(REQUEST).await.map(drop),
            "events" => client.events(REQUEST).await.map(drop),
            "trace" => client.trace(REQUEST).await.map(drop),
            "provider_path" => client.provider_path(REQUEST).await.map(drop),
            "cancel" => client.cancel(REQUEST).await.map(drop),
            _ => unreachable!(),
        };
        let error = result.expect_err(operation);
        assert!(matches!(&error, Error::Gateway { code, .. } if code == "invalid_response"));
        assert_eq!(error.request_id(), Some(REQUEST));
        let (head, _) = captured.await.unwrap();
        assert!(head.contains(&format!("/v1/requests/{REQUEST}")));
    }
}

#[tokio::test]
async fn wait_stops_at_a_denied_status_even_if_its_error_body_stalls() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let (mut socket, _, _) = capture_request(&listener).await;
        socket
            .write_all(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 32\r\n\r\n{")
            .await
            .unwrap();
        // Hold the body while watching for an unexpected second read.
        assert!(timeout(Duration::from_millis(200), listener.accept()).await.is_err());
    });
    let client = TokenCraftClient::with_timeout(&origin, Some("fixture"), Duration::from_millis(100)).unwrap();
    let error = client.wait(REQUEST, WaitOptions {
        timeout: Duration::from_secs(1),
        poll_interval: Duration::from_millis(5),
    }).await.unwrap_err();
    assert_eq!(error.status().map(|status| status.as_u16()), Some(403));
    assert_eq!(error.request_id(), Some(REQUEST));
    server.await.unwrap();
}

#[tokio::test]
async fn wait_preserves_request_id_when_a_read_stalls() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let client = TokenCraftClient::new(
        &format!("http://{}", listener.local_addr().unwrap()),
        Some("fixture"),
    )
    .unwrap();
    let receiver = tokio::spawn(async move {
        let (_socket, _) = listener.accept().await.unwrap();
        std::future::pending::<()>().await;
    });
    let result = client
        .wait(
            REQUEST,
            WaitOptions {
                timeout: Duration::from_millis(100),
                poll_interval: Duration::from_millis(5),
            },
        )
        .await;
    receiver.abort();
    assert!(matches!(result, Err(Error::Timeout { request_id: Some(id) }) if id == REQUEST));
}

#[tokio::test]
async fn unconfirmed_provider_outcome_returns_to_the_caller() {
    let body = json!({
        "id": REQUEST, "project_id": "project", "status": "awaiting_reconciliation",
        "quote": { "id": "quote", "catalog_revision": "revision", "input": input(), "currency": "USD",
            "candidates": [] },
        "events": [ { "kind": "provider_outcome_unconfirmed", "sequence": 3, "at": "2026-11-24T12:00:00Z" } ],
    });
    let (origin, captured) = reply("200 OK", "", &body.to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let request = client.wait(REQUEST, WaitOptions::default()).await.unwrap();
    assert_eq!(request.status, RequestStatus::AwaitingReconciliation);
    assert!(!request.status.is_terminal());
    assert!(captured
        .await
        .unwrap()
        .0
        .starts_with(&format!("get /v1/requests/{REQUEST}")));
}

#[tokio::test]
async fn retained_history_reads_metadata_and_contents_on_separate_routes() {
    use tokencraft_sdk::{ContentPhase, RestoreState, RetainedResult};

    let metadata = json!({
        "phase": "archived", "media": true, "archive_at": null, "expires_at": "2027-12-25T00:00:00Z",
        "restore": {"state": "pending", "ready_objects": 1, "total_objects": 3,
                    "requested_at": "2026-12-25T00:00:00Z", "retry_at": "2026-12-26T00:00:00Z"}
    });
    let (origin, capture) = reply("200 OK", "", &metadata.to_string()).await;
    let client = TokenCraftClient::new(&format!("{origin}/edge/"), Some("fixture")).unwrap();
    let history = client.content_metadata(REQUEST).await.unwrap();
    assert_eq!(history.phase, ContentPhase::Archived);
    assert_eq!(history.restore.unwrap().state, RestoreState::Pending);
    let (head, _) = capture.await.unwrap();
    assert!(head.starts_with(&format!("get /edge/v1/requests/{REQUEST}/content?metadata_only=true ")));
    assert!(head.contains("authorization: bearer fixture\r\n"));
    assert!(head.contains("cache-control: no-store\r\n"));

    let chat = json!({"phase": "available", "input": {"messages": [{"content": "Synthetic input"}]},
                      "result": {"text": "Synthetic reply"}, "archive_at": null, "expires_at": null});
    let (origin, capture) = reply("200 OK", "", &chat.to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let saved = client.warm_content(REQUEST).await.unwrap();
    assert!(!saved.metadata.media);
    assert!(matches!(saved.result, Some(RetainedResult::Chat(value)) if value.text == "Synthetic reply"));
    assert_eq!(saved.input.unwrap()["messages"][0]["content"], "Synthetic input");
    assert!(capture.await.unwrap().0.starts_with(&format!("get /v1/requests/{REQUEST}/content ")));

    let (origin, capture) = reply("409 Conflict", "", r#"{"error":{"code":"archive_retrieval_required"}}"#).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let error = client.retrieve_content(REQUEST).await.err().unwrap();
    assert!(matches!(error, Error::Gateway { ref code, .. } if code == "archive_retrieval_required"));
    assert_eq!(error.request_id(), Some(REQUEST));
    let (head, body) = capture.await.unwrap();
    assert!(head.starts_with(&format!("post /v1/requests/{REQUEST}/content/retrieve ")));
    assert!(body.is_empty());
}

#[tokio::test]
async fn artifact_download_checks_slot_size_digest_and_scoped_gateway_errors() {
    use sha2::{Digest, Sha256};
    use tokencraft_sdk::{ArtifactLocation, ArtifactRef};

    let reference = ArtifactRef { slot: 1, byte_length: 3, sha256: format!("{:x}", Sha256::digest(b"abc")) };
    let body = |headers: &str, framed: &str| {
        format!("HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nX-TokenCraft-Content-Sha256: {}\r\nConnection: close\r\n{headers}\r\n{framed}", reference.sha256)
    };
    for (location, path) in [(ArtifactLocation::Warm, "artifacts"), (ArtifactLocation::Archived, "content/artifacts")] {
        let (origin, capture) = reply_wire(body("Content-Length: 3\r\n", "abc")).await;
        let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
        let verified = client.download_artifact(REQUEST, &reference, location).await.unwrap();
        assert_eq!(verified.content_type, "image/png");
        assert_eq!(verified.bytes, b"abc");
        let (head, _) = capture.await.unwrap();
        assert!(head.starts_with(&format!("get /v1/requests/{REQUEST}/{path}/1 ")));
        assert!(head.contains("accept: application/octet-stream\r\n"));
    }
    for response in [body("Content-Length: 3\r\n", "abd"),
                     body("Transfer-Encoding: chunked\r\n", "4\r\nabcd\r\n0\r\n\r\n"),
                     body("Content-Length: 2\r\n", "ab")] {
        let (origin, capture) = reply_wire(response).await;
        let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
        let client = client.with_download_max_attempts(2).unwrap();
        let error = client.download_artifact(REQUEST, &reference, ArtifactLocation::Archived).await.err().unwrap();
        assert!(matches!(error, Error::Gateway { ref code, .. } if code == "invalid_artifact"));
        assert_eq!(error.request_id(), Some(REQUEST));
        capture.await.unwrap();
    }
    let (origin, capture) = reply("404 Not Found", "", r#"{"error":{"code":"not_found"}}"#).await;
    let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
    let invalid = ArtifactRef { slot: 8, ..reference.clone() };
    assert!(matches!(client.download_artifact(REQUEST, &invalid, ArtifactLocation::Archived).await, Err(Error::InvalidInput(_))));
    let error = client.download_artifact(REQUEST, &reference, ArtifactLocation::Archived).await.err().unwrap();
    assert_eq!(error.status().unwrap(), 404);
    capture.await.unwrap();
}

#[tokio::test]
async fn downloads_retry_backpressure_on_the_same_scoped_route_and_verify_the_bytes() {
    use tokencraft_sdk::{ArtifactLocation, ArtifactRef};

    const SHA: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let project = REQUEST.replace("req_", "proj_");
    let workflow = REQUEST.replace("req_", "wf_");
    let run = REQUEST.replace("req_", "wfr_");
    let routes = [
        format!("/v1/requests/{REQUEST}/artifacts/1"),
        format!("/v1/requests/{REQUEST}/content/artifacts/1"),
        format!("/v1/projects/{project}/workflow-endpoints/{workflow}/runs/{run}/outputs/captions"),
    ];
    let server = tokio::spawn(async move {
        for (path, status, delay, mime) in [
            (&routes[0], "503 Service Unavailable", "1", "image/png"),
            (&routes[1], "429 Too Many Requests", "0", "image/png"),
            (&routes[2], "503 Service Unavailable", "Sun, 06 Nov 1994 08:49:37 GMT", "text/vtt"),
        ] {
            let busy = wire_response(
                status,
                &format!("Retry-After: {delay}\r\n"),
                r#"{"error":{"code":"artifact_download_capacity"}}"#,
            );
            let first = capture_and_reply(&listener, &busy).await;
            let started = std::time::Instant::now();
            let ok = format!("HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: 3\r\nX-TokenCraft-Content-Sha256: {SHA}\r\nConnection: close\r\n\r\nabc");
            let second = capture_and_reply(&listener, &ok).await;
            if delay == "1" {
                assert!(started.elapsed() >= Duration::from_millis(900));
            }
            for (head, body) in [first, second] {
                assert!(head.starts_with(&format!("get {path} ")));
                assert!(head.contains("authorization: bearer fixture\r\n"));
                assert!(head.contains("accept: application/octet-stream\r\n"));
                assert!(head.contains("cache-control: no-store\r\n"));
                assert!(body.is_empty());
            }
        }
    });
    let client = TokenCraftClient::with_timeout(&origin, Some("fixture"), Duration::from_secs(4))
        .unwrap().with_download_max_attempts(2).unwrap();
    let reference = ArtifactRef { slot: 1, byte_length: 3, sha256: SHA.into() };
    for location in [ArtifactLocation::Warm, ArtifactLocation::Archived] {
        assert_eq!(client.download_artifact(REQUEST, &reference, location).await.unwrap().bytes, b"abc");
    }
    let endpoint = client.workflow(&project, &workflow).unwrap();
    assert_eq!(endpoint.download_output(&run, "captions").await.unwrap().bytes, b"abc");
    server.await.unwrap();
}

#[tokio::test]
async fn downloads_recover_interrupted_transfers_on_the_same_scoped_route() {
    use tokencraft_sdk::{ArtifactLocation, ArtifactRef};

    const SHA: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let project = REQUEST.replace("req_", "proj_");
    let workflow = REQUEST.replace("req_", "wf_");
    let run = REQUEST.replace("req_", "wfr_");
    let warm = format!("/v1/requests/{REQUEST}/artifacts/1");
    let archived = format!("/v1/requests/{REQUEST}/content/artifacts/1");
    let output = format!("/v1/projects/{project}/workflow-endpoints/{workflow}/runs/{run}/outputs/captions");
    let server = tokio::spawn(async move {
        for (path, mime, starts_without_headers) in [
            (warm, "image/png", false),
            (archived, "image/png", true),
            (output, "text/vtt", false),
        ] {
            let headers = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: 3\r\nX-TokenCraft-Content-Sha256: {SHA}\r\nConnection: close\r\n\r\n"
            );
            let partial = format!("{headers}a");
            let complete = format!("{headers}abc");
            let missing_headers = starts_without_headers.then_some("");
            for response in missing_headers.into_iter().chain([partial.as_str(), complete.as_str()]) {
                let (head, body) = capture_and_reply(&listener, response).await;
                assert!(head.starts_with(&format!("get {path} ")));
                assert!(head.contains("authorization: bearer fixture\r\n"));
                assert!(head.contains("accept: application/octet-stream\r\n"));
                assert!(head.contains("cache-control: no-store\r\n"));
                assert!(body.is_empty());
            }
        }
    });
    let client = TokenCraftClient::with_timeout(&origin, Some("fixture"), Duration::from_secs(3))
        .unwrap()
        .with_download_max_attempts(3)
        .unwrap();
    let reference = ArtifactRef { slot: 1, byte_length: 3, sha256: SHA.into() };
    for location in [ArtifactLocation::Warm, ArtifactLocation::Archived] {
        let artifact = client.download_artifact(REQUEST, &reference, location).await.unwrap();
        assert_eq!(artifact.content_type, "image/png");
        assert_eq!(artifact.bytes, b"abc");
    }
    let endpoint = client.workflow(&project, &workflow).unwrap();
    let output = endpoint.download_output(&run, "captions").await.unwrap();
    assert_eq!(output.content_type, "text/vtt");
    assert_eq!(output.bytes, b"abc");
    server.await.unwrap();
}

#[tokio::test]
async fn interrupted_downloads_share_the_deadline_and_keep_the_observed_id() {
    use tokencraft_sdk::{ArtifactLocation, ArtifactRef};

    let observed = "req_01m881w0c8np13xfvetqsbk8m1";
    let reference = ArtifactRef { slot: 0, byte_length: 3, sha256: "a".repeat(64) };
    for (retry, limit, expected_attempts) in [
        (false, Duration::from_secs(2), 1),
        (true, Duration::from_secs(2), 2),
        (true, Duration::from_millis(70), 1),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let response = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: 3\r\n\
             X-TokenCraft-Content-Sha256: {}\r\nTokenCraft-Request-Id: {observed}\r\n\
             Connection: close\r\n\r\na",
            reference.sha256,
        );
        let server = tokio::spawn(async move {
            capture_and_reply(&listener, &response).await;
            if expected_attempts == 2 {
                timeout(Duration::from_secs(1), capture_and_reply(&listener, ""))
                    .await
                    .expect("the client should make one retry");
            }
            assert!(timeout(Duration::from_millis(150), listener.accept()).await.is_err());
        });
        let client = TokenCraftClient::with_timeout(&origin, Some("fixture"), limit).unwrap();
        let client = if retry { client.with_download_max_attempts(2).unwrap() } else { client };
        let error = client
            .download_artifact(REQUEST, &reference, ArtifactLocation::Warm)
            .await
            .err()
            .expect("interrupted download should fail");
        if retry && expected_attempts == 1 {
            assert!(matches!(error, Error::Timeout { .. }));
        } else {
            assert!(matches!(error, Error::Transport { .. }));
        }
        assert_eq!(error.request_id(), Some(observed));
        server.await.unwrap();
    }
}

#[tokio::test]
async fn download_retries_require_opt_in_and_a_valid_hint_and_share_the_deadline() {
    use tokencraft_sdk::{ArtifactLocation, ArtifactRef};

    let reference = ArtifactRef { slot: 0, byte_length: 3, sha256: "a".repeat(64) };
    let unavailable = "503 Service Unavailable";
    let problem = r#"{"error":{"code":"artifact_download_capacity"}}"#;
    for (attempts, status, hint, expected) in [
        (None, unavailable, "Retry-After: 0\r\n", 503),
        (Some(2), unavailable, "", 503),
        (Some(2), unavailable, "Retry-After: 0\r\nRetry-After: 1\r\n", 503),
        (Some(2), "409 Conflict", "Retry-After: 0\r\n", 409),
    ] {
        let (origin, captured) = reply(status, hint, problem).await;
        let client = TokenCraftClient::new(&origin, Some("fixture")).unwrap();
        let client = match attempts {
            Some(attempts) => client.with_download_max_attempts(attempts).unwrap(),
            None => client,
        };
        let download = client.download_artifact(REQUEST, &reference, ArtifactLocation::Warm).await;
        assert!(matches!(download, Err(Error::Gateway { status, code, .. })
            if status.as_u16() == expected && code == "artifact_download_capacity"));
        captured.await.unwrap();
    }

    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        let busy = wire_response(unavailable, "Retry-After: 0\r\n", problem);
        for _ in 0..2 {
            capture_and_reply(&listener, &busy).await;
        }
        assert!(timeout(Duration::from_millis(30), listener.accept()).await.is_err());
    });
    let client = TokenCraftClient::with_timeout(&origin, Some("fixture"), Duration::from_secs(2))
        .unwrap().with_download_max_attempts(2).unwrap();
    let download = client.download_artifact(REQUEST, &reference, ArtifactLocation::Warm).await;
    assert!(matches!(download, Err(Error::Gateway { status, code, .. })
        if status.as_u16() == 503 && code == "artifact_download_capacity"));
    server.await.unwrap();

    let (origin, captured) = reply(unavailable, "Retry-After: 60\r\n", problem).await;
    let client = TokenCraftClient::with_timeout(&origin, Some("fixture"), Duration::from_millis(150))
        .unwrap().with_download_max_attempts(2).unwrap();
    let download = timeout(Duration::from_secs(2),
        client.download_artifact(REQUEST, &reference, ArtifactLocation::Warm)).await.unwrap();
    assert!(matches!(download, Err(Error::Timeout { request_id: Some(id) }) if id == REQUEST));
    assert!(client.with_download_max_attempts(9).is_err());
    captured.await.unwrap();
}

#[tokio::test]
async fn published_workflow_retries_and_polls_the_same_scoped_run() {
    use tokencraft_sdk::{WorkflowInput, WorkflowInvokeOptions, WorkflowRunStatus};

    let project = REQUEST.replace("req_", "proj_");
    let workflow_id = REQUEST.replace("req_", "wf_");
    let run = REQUEST.replace("req_", "wfr_");
    let reuse_id = "wfr_01m881w0c8np13xfvetqsbk8m1";
    let path = format!("/v1/projects/{project}/workflow-endpoints/{workflow_id}/runs");
    let location = format!("{path}/{run}");
    let admitted = json!({ "id": run, "workflow_version": 3, "replayed": false, "status_url": location });
    let status = |status| json!({
        "id": run, "status": status, "workflow_version": 3, "draft_revision": 8,
        "created_at": "2026-11-26T00:00:00Z", "client_ref": "studio.23", "steps": [],
    });
    let responses = [
        wire_response("429 Too Many Requests", "Retry-After: 0\r\n", "{}"),
        wire_response("202 Accepted", "", &admitted.to_string()),
        wire_response("200 OK", "ETag: \"run-1\"\r\n", &status("reconciling").to_string()),
        wire_response("304 Not Modified", "", ""),
        wire_response("200 OK", "", &status("expired").to_string()),
        wire_response("204 No Content", "", ""),
    ];
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}/edge", listener.local_addr().unwrap());
    let requests = tokio::spawn(async move {
        let mut seen = Vec::new();
        for response in responses {
            seen.push(capture_and_reply(&listener, &response).await);
        }
        seen
    });
    let client = TokenCraftClient::new(&origin, Some("app-fixture")).unwrap()
        .with_submit_max_attempts(2).unwrap();
    let endpoint = client.workflow(&project, &workflow_id).unwrap();
    let asset = |id: &str, name: &str| WorkflowInput::WorkflowOutput {
        run_id: id.to_owned(),
        output: name.to_owned(),
    };
    for input in [asset(REQUEST, "master_image"), asset(reuse_id, "../secret")] {
        let invalid = [("image".into(), input)].into();
        let result = endpoint.invoke(&invalid, WorkflowInvokeOptions::new("workflow-invalid")).await;
        assert!(matches!(result, Err(Error::InvalidInput(_))));
    }
    let inputs = [
        ("brief".into(), WorkflowInput::Text("Test shot".into())),
        ("image".into(), asset(reuse_id, "master_image")),
    ].into();
    let receipt = endpoint.invoke(&inputs, WorkflowInvokeOptions {
        idempotency_key: "workflow-retry", client_ref: Some("studio.23"), reuse_run_id: Some(reuse_id),
    }).await.unwrap();
    let finished = endpoint.wait(&receipt.id, WaitOptions {
        poll_interval: Duration::from_millis(1), timeout: Duration::from_secs(2),
    }).await.unwrap();
    assert_eq!(finished.status, WorkflowRunStatus::Expired);
    assert_eq!(finished.client_ref.as_deref(), Some("studio.23"));
    endpoint.cancel(&receipt.id).await.unwrap();

    let seen = requests.await.unwrap();
    assert_eq!(seen[0], seen[1]);
    assert!(seen[0].0.starts_with(&format!("post /edge{path} ")));
    assert!(seen[0].0.contains("idempotency-key: workflow-retry"));
    assert_eq!(serde_json::from_str::<serde_json::Value>(&seen[0].1).unwrap(), json!({
        "inputs": {
            "brief": "Test shot",
            "image": {"type": "workflow_output", "run_id": reuse_id, "output": "master_image"},
        },
        "client_ref": "studio.23", "reuse_run_id": reuse_id,
    }));
    assert!(!seen[2].0.contains("if-none-match:"));
    assert!(seen[3].0.contains("if-none-match: \"run-1\""));
    assert!(seen[4].0.contains("if-none-match: \"run-1\""));
    assert!(seen[5].0.starts_with(&format!("post /edge{location}/cancel ")));
    assert!(seen.iter().all(|(head, _)| head.contains("authorization: bearer app-fixture")));
}

#[tokio::test]
async fn published_workflow_checks_binary_io_and_rejects_unscoped_urls() {
    use tokencraft_sdk::{WorkflowInput, WorkflowInvokeOptions};

    const SHA: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
    let project = REQUEST.replace("req_", "proj_");
    let workflow_id = REQUEST.replace("req_", "wf_");
    let run = REQUEST.replace("req_", "wfr_");
    let upload_id = REQUEST.replace("req_", "wfu_");
    let (origin, capture) = reply("201 Created", "", &json!({
        "upload_id": upload_id, "expires_at": "2026-11-26T00:00:00Z",
    }).to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("app-fixture")).unwrap();
    let endpoint = client.workflow(&project, &workflow_id).unwrap();
    let uploaded = endpoint.upload("text/plain", b"abc".to_vec()).await.unwrap();
    assert!(matches!(uploaded.input(), WorkflowInput::Upload(reference) if reference.upload_id == upload_id));
    let (head, body) = capture.await.unwrap();
    assert!(head.starts_with(&format!("post /v1/projects/{project}/workflow-endpoints/{workflow_id}/uploads ")));
    assert!(head.contains("content-type: text/plain"));
    assert!(head.contains(&format!("x-tokencraft-content-sha256: {SHA}")));
    assert_eq!(body, "abc");

    let (origin, capture) = reply("202 Accepted", "", &json!({
        "id": run, "workflow_version": 1, "status_url": "https://outside.example/run", "replayed": false,
    }).to_string()).await;
    let client = TokenCraftClient::new(&origin, Some("app-fixture")).unwrap();
    assert!(client.workflow(&format!("{project}/.."), &workflow_id).is_err());
    let endpoint = client.workflow(&project, &workflow_id).unwrap();
    assert!(matches!(endpoint.download_output(&run, "../secret").await, Err(Error::InvalidInput(_))));
    let invalid = endpoint.invoke(&Default::default(), WorkflowInvokeOptions::new("workflow-fixture")).await;
    assert!(matches!(invalid, Err(Error::Gateway { code, .. }) if code == "invalid_response"));
    capture.await.unwrap();

    for (body, valid) in [("abc", true), ("bad", false)] {
        let wire = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/vtt\r\nTransfer-Encoding: chunked\r\nConnection: close\r\nX-TokenCraft-Content-Sha256: {SHA}\r\n\r\n3\r\n{body}\r\n0\r\n\r\n"
        );
        let (origin, capture) = reply_wire(wire).await;
        let client = TokenCraftClient::new(&origin, Some("app-fixture")).unwrap();
        let endpoint = client.workflow(&project, &workflow_id).unwrap();
        let artifact = endpoint.download_output(&run, "captions").await;
        if valid {
            let artifact = artifact.unwrap();
            assert_eq!(artifact.bytes, b"abc");
            assert_eq!(artifact.content_type, "text/vtt");
        } else {
            assert!(matches!(artifact, Err(Error::Gateway { code, .. }) if code == "invalid_artifact"));
        }
        let (head, _) = capture.await.unwrap();
        assert!(head.starts_with(&format!("get /v1/projects/{project}/workflow-endpoints/{workflow_id}/runs/{run}/outputs/captions ")));
        assert!(head.contains("accept: application/octet-stream"));
    }
}
