use base64::{engine::general_purpose::STANDARD, Engine};
use hmac::{Hmac, Mac};
use reqwest::header::HeaderMap;
use sha2::Sha256;
use tokencraft_sdk::{
    verify_budget_webhook, verify_catalog_webhook, verify_otlp_test, verify_webhook, verify_webhook_test, verify_workflow_webhook,
    BudgetWebhookScope, VerificationError, WebhookKind, WebhookOptions, WorkflowWebhookKind, WorkflowWebhookStatus,
};

const ID: &str = "whd_01m881w0c8np13xfvetqsbk8m0";
const REQUEST: &str = "req_01m881w0c8np13xfvetqsbk8m0";
const NOW: u64 = 1_795_565_000;

fn sign(key: &[u8; 32], body: &[u8]) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).unwrap();
    mac.update(format!("{ID}.{NOW}.").as_bytes());
    mac.update(body);
    format!("v1,{}", STANDARD.encode(mac.finalize().into_bytes()))
}

#[test]
fn verifies_catalog_release_without_accepting_previous_model_metadata() {
    let key = [37; 32];
    let secret = format!("whsec_{}", STANDARD.encode(key));
    let options = WebhookOptions { now_seconds: Some(NOW), ..Default::default() };
    let mut headers = HeaderMap::new();
    headers.insert("webhook-id", ID.parse().unwrap());
    headers.insert("webhook-timestamp", NOW.to_string().parse().unwrap());
    let mut release = serde_json::json!({
        "id": ID, "schema_version": 1, "type": "catalog.release", "occurred_at": "2026-11-24T12:00:00Z", "sequence": 43,
        "data": {"project_id": REQUEST.replace("req_", "proj_"), "channel": "reviewed", "added_models": ["new-model"],
                 "alias_promotions": [{"alias": "stable", "model": "new-model"}], "omitted_entries": 0},
    });
    let raw = serde_json::to_vec(&release).unwrap();
    headers.insert("webhook-signature", sign(&key, &raw).parse().unwrap());
    let event = verify_catalog_webhook(&headers, &raw, &[&secret], options).unwrap();
    assert_eq!(event.sequence, 43);
    assert_eq!(event.data.alias_promotions[0].model, "new-model");
    release["data"]["alias_promotions"][0]["previous_model"] = "old-model".into();
    let changed = serde_json::to_vec(&release).unwrap();
    assert_eq!(verify_catalog_webhook(&headers, &changed, &[&secret], options).unwrap_err(), VerificationError::Signature);
    headers.insert("webhook-signature", sign(&key, &changed).parse().unwrap());
    assert_eq!(verify_catalog_webhook(&headers, &changed, &[&secret], options).unwrap_err(), VerificationError::Payload);
}

#[test]
fn verifies_synthetic_webhook_and_otlp_tests_without_accepting_them_as_terminal_events() {
    let key = [37; 32];
    let secret = format!("whsec_{}", STANDARD.encode(key));
    let options = WebhookOptions { now_seconds: Some(NOW), ..Default::default() };
    let signed_headers = |body: &[u8]| {
        let mut headers = HeaderMap::new();
        headers.insert("webhook-id", ID.parse().unwrap());
        headers.insert("webhook-timestamp", NOW.to_string().parse().unwrap());
        headers.insert("webhook-signature", sign(&key, body).parse().unwrap());
        headers
    };
    let mut webhook = serde_json::json!({
        "id": ID, "schema_version": 1, "type": "webhook.test", "occurred_at": "2026-11-24T12:00:00Z",
        "sequence": 1, "data": {"synthetic": true},
    });
    let body = serde_json::to_vec(&webhook).unwrap();
    let headers = signed_headers(&body);
    assert_eq!(verify_webhook_test(&headers, &body, &[&secret], options).unwrap().id, ID);
    assert_eq!(verify_webhook(&headers, &body, &[&secret], options).unwrap_err(), VerificationError::Payload);
    webhook["data"]["request_id"] = REQUEST.into();
    let invalid_body = serde_json::to_vec(&webhook).unwrap();
    assert_eq!(verify_webhook_test(&signed_headers(&invalid_body), &invalid_body, &[&secret], options).unwrap_err(), VerificationError::Payload);

    let trace_id = "1".repeat(32);
    let span_id = "2".repeat(16);
    let mut otlp = serde_json::json!({"resourceSpans": [{
        "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": "tokencraft"}}]},
        "scopeSpans": [{"scope": {"name": "tokencraft.webhook.verification"}, "spans": [{
            "name": "tokencraft.webhook.test", "kind": 1, "traceId": trace_id, "spanId": span_id,
            "startTimeUnixNano": "1795565000000000000", "endTimeUnixNano": "1795565000000000000",
            "attributes": [{"key": "tokencraft.synthetic", "value": {"boolValue": true}}],
        }]}],
    }]});
    let body = serde_json::to_vec(&otlp).unwrap();
    let headers = signed_headers(&body);
    let test = verify_otlp_test(&headers, &body, &[&secret], options).unwrap();
    assert_eq!((test.id.as_str(), test.trace_id, test.span_id), (ID, trace_id, span_id));
    assert_eq!(test.time_unix_nano, "1795565000000000000");
    otlp["resourceSpans"][0]["scopeSpans"][0]["spans"][0]["attributes"][0]["value"]["boolValue"] = false.into();
    let changed = serde_json::to_vec(&otlp).unwrap();
    assert_eq!(verify_otlp_test(&headers, &changed, &[&secret], options).unwrap_err(), VerificationError::Signature);
    assert_eq!(verify_otlp_test(&signed_headers(&changed), &changed, &[&secret], options).unwrap_err(), VerificationError::Payload);
}

#[test]
fn verifies_budget_webhook_threshold_evidence() {
    let mut event = serde_json::json!({
        "id": ID, "schema_version": 1, "type": "budget.threshold_reached",
        "occurred_at": "2026-11-24T12:00:00Z", "sequence": 1,
        "data": {"budget_alert_id": "88fcac40-8cbd-45c4-b976-ce768d090c3a", "project_id": REQUEST.replace("req_", "proj_"),
                 "scope": "client", "subject_ref": "customer-42", "period": "monthly", "resets_at": "2026-12-01T00:00:00Z",
                 "threshold_percent": 80, "reserved_usd_nanos": "8000000000", "limit_usd_nanos": "10000000000"},
    });
    let key = [37; 32];
    let secret = format!("whsec_{}", STANDARD.encode(key));
    let options = WebhookOptions { now_seconds: Some(NOW), ..Default::default() };
    let mut headers = HeaderMap::new();
    headers.insert("webhook-id", ID.parse().unwrap());
    headers.insert("webhook-timestamp", NOW.to_string().parse().unwrap());
    let raw = serde_json::to_vec(&event).unwrap();
    headers.insert("webhook-signature", sign(&key, &raw).parse().unwrap());
    let alert = verify_budget_webhook(&headers, &raw, &[&secret], options).unwrap();
    assert_eq!(alert.data.scope, BudgetWebhookScope::Client);
    assert_eq!(alert.data.reserved_usd_nanos, "8000000000");
    assert_eq!(verify_webhook(&headers, &raw, &[&secret], options).unwrap_err(), VerificationError::Payload);

    let alert_id = "bal_4m7q2h9x5k3d8t6way0vc1sbne";
    event["data"]["budget_alert_id"] = alert_id.into();
    let raw = serde_json::to_vec(&event).unwrap();
    headers.insert("webhook-signature", sign(&key, &raw).parse().unwrap());
    let alert = verify_budget_webhook(&headers, &raw, &[&secret], options).unwrap();
    assert_eq!(alert.data.budget_alert_id, alert_id);

    let mut verify_window = |scope, subject, period, reset: Option<&str>| {
        let mut window = event.clone();
        window["data"]["scope"] = scope;
        window["data"]["subject_ref"] = subject;
        window["data"]["period"] = period;
        window["data"]["resets_at"] = reset.into();
        let raw = serde_json::to_vec(&window).unwrap();
        headers.insert("webhook-signature", sign(&key, &raw).parse().unwrap());
        verify_budget_webhook(&headers, &raw, &[&secret], options)
    };
    for (period, reset) in [
        ("daily", Some("2026-11-25T00:00:00Z")),
        ("weekly", Some("2026-11-30T00:00:00Z")),
        ("lifetime", None),
    ] {
        assert!(verify_window("client".into(), "customer-42".into(), period.into(), reset).is_ok());
        assert!(verify_window("project".into(), serde_json::Value::Null, period.into(), reset).is_ok());
        let invalid_reset = reset.is_none().then_some("2026-12-01T00:00:00Z");
        assert_eq!(verify_window("project".into(), serde_json::Value::Null, period.into(), invalid_reset).unwrap_err(),
                   VerificationError::Payload);
    }

    event["data"]["reserved_usd_nanos"] = "7999999999".into();
    let raw = serde_json::to_vec(&event).unwrap();
    headers.insert("webhook-signature", sign(&key, &raw).parse().unwrap());
    assert_eq!(verify_budget_webhook(&headers, &raw, &[&secret], options).unwrap_err(), VerificationError::Payload);
}

#[test]
fn verifies_raw_bytes_with_both_keys_and_enforces_envelope_and_time() {
    let event = serde_json::json!({
        "id": ID,
        "schema_version": 1,
        "type": "request.succeeded",
        "occurred_at": "2026-11-24T12:00:00Z",
        "sequence": 3,
        "data": { "request_id": REQUEST, "project_id": REQUEST.replace("req_", "proj_"),
                  "status": "succeeded", "fetch_url": format!("/v1/requests/{REQUEST}"), "provider": "kinovi" },
    });
    let body = serde_json::to_vec_pretty(&event).unwrap();
    let old = [22; 32];
    let new = [41; 32];
    let old_secret = format!("whsec_{}", STANDARD.encode(old));
    let new_secret = format!("whsec_{}", STANDARD.encode(new));
    let options = WebhookOptions {
        now_seconds: Some(NOW),
        ..Default::default()
    };
    let mut headers = HeaderMap::new();
    headers.insert("webhook-id", ID.parse().unwrap());
    headers.insert("webhook-timestamp", NOW.to_string().parse().unwrap());
    headers.insert(
        "webhook-signature",
        format!("{} {}", sign(&new, &body), sign(&old, &body))
            .parse()
            .unwrap(),
    );
    for secret in [&old_secret, &new_secret] {
        let verified = verify_webhook(&headers, &body, &[secret], options).unwrap();
        assert_eq!(verified.kind, WebhookKind::Succeeded);
        assert_eq!(verified.data.request_id, REQUEST);
        assert_eq!(verified.data.attributes["provider"], "kinovi");
        assert_eq!(verified.data.client_ref(), None);
    }

    let mut tagged = event.clone();
    tagged["data"]["client_ref"] = "studio:customer-42".into();
    let tagged = serde_json::to_vec(&tagged).unwrap();
    let mut tagged_headers = headers.clone();
    tagged_headers.insert("webhook-signature", sign(&new, &tagged).parse().unwrap());
    let verified = verify_webhook(&tagged_headers, &tagged, &[&new_secret], options).unwrap();
    assert_eq!(verified.data.client_ref(), Some("studio:customer-42"));
    assert_eq!(verified.data.attributes["client_ref"], "studio:customer-42");

    let mut invalid = event.clone();
    invalid["data"]["client_ref"] = 42.into();
    let invalid = serde_json::to_vec(&invalid).unwrap();
    tagged_headers.insert("webhook-signature", sign(&new, &invalid).parse().unwrap());
    assert_eq!(
        verify_webhook(&tagged_headers, &invalid, &[&new_secret], options).unwrap_err(),
        VerificationError::Payload
    );

    let mut verify = |event: &serde_json::Value| {
        let encoded = serde_json::to_vec(event).unwrap();
        tagged_headers.insert("webhook-signature", sign(&new, &encoded).parse().unwrap());
        verify_webhook(&tagged_headers, &encoded, &[&new_secret], options)
    };
    for status in ["succeeded", "failed", "canceled"] {
        let mut terminal = event.clone();
        terminal["type"] = format!("request.{status}").into();
        terminal["data"]["status"] = status.into();
        assert!(verify(&terminal).is_ok());
    }
    for (field, value) in [
        ("status", "failed"),
        ("project_id", REQUEST),
        ("fetch_url", "/v1/requests/req_00000000000000000000000000"),
    ] {
        let mut invalid = event.clone();
        invalid["data"][field] = value.into();
        assert_eq!(verify(&invalid).unwrap_err(), VerificationError::Payload);
    }
    for field in ["project_id", "fetch_url"] {
        let mut missing = event.clone();
        missing["data"].as_object_mut().unwrap().remove(field);
        assert_eq!(verify(&missing).unwrap_err(), VerificationError::Payload);
    }
    let mut mismatched = event.clone();
    mismatched["data"]["request_id"] = "req_00000000000000000000000000".into();
    mismatched["data"]["fetch_url"] = "/v1/requests/req_00000000000000000000000000".into();
    assert_eq!(verify(&mismatched).unwrap_err(), VerificationError::Payload);

    let normalized = serde_json::to_vec(&event).unwrap();
    assert_eq!(
        verify_webhook(&headers, &normalized, &[&old_secret], options).unwrap_err(),
        VerificationError::Signature
    );
    let expired = WebhookOptions {
        now_seconds: Some(NOW + 301),
        ..options
    };
    assert_eq!(
        verify_webhook(&headers, &body, &[&new_secret], expired).unwrap_err(),
        VerificationError::Timestamp
    );
    headers.append("webhook-id", ID.parse().unwrap());
    assert_eq!(
        verify_webhook(&headers, &body, &[&new_secret], options).unwrap_err(),
        VerificationError::Headers
    );
}

#[test]
fn verifies_workflow_notifications_without_changing_request_events() {
    let run = REQUEST.replace("req_", "wfr_");
    let workflow = REQUEST.replace("req_", "wf_");
    let project = REQUEST.replace("req_", "proj_");
    let url = format!("/v1/projects/{project}/workflow-endpoints/{workflow}/runs/{run}");
    let mut event = serde_json::json!({
        "id": ID, "schema_version": 1, "type": "workflow.run.canceled",
        "occurred_at": "2026-11-24T12:00:00Z", "sequence": 4,
        "data": {"run_id": run, "workflow_id": workflow, "project_id": project,
                 "workflow_version": 1, "status": "canceled", "fetch_url": url},
    });
    let key = [22; 32];
    let secret = format!("whsec_{}", STANDARD.encode(key));
    let options = WebhookOptions { now_seconds: Some(NOW), ..Default::default() };
    let mut headers = HeaderMap::new();
    headers.insert("webhook-id", ID.parse().unwrap());
    headers.insert("webhook-timestamp", NOW.to_string().parse().unwrap());
    let body = serde_json::to_vec_pretty(&event).unwrap();
    headers.insert("webhook-signature", sign(&key, &body).parse().unwrap());
    let verified = verify_workflow_webhook(&headers, &body, &[&secret], options).unwrap();
    assert_eq!(verified.kind, WorkflowWebhookKind::Canceled);
    assert_eq!(verified.data.status, WorkflowWebhookStatus::Canceled);
    assert_eq!(verified.data.fetch_url, url);
    assert_eq!(verified.data.client_ref, None);
    assert_eq!(verify_webhook(&headers, &body, &[&secret], options).unwrap_err(), VerificationError::Payload);

    event["data"]["client_ref"] = "studio:customer-42".into();
    let tagged = serde_json::to_vec(&event).unwrap();
    assert_eq!(
        verify_workflow_webhook(&headers, &tagged, &[&secret], options).unwrap_err(),
        VerificationError::Signature
    );
    headers.insert("webhook-signature", sign(&key, &tagged).parse().unwrap());
    let tagged = verify_workflow_webhook(&headers, &tagged, &[&secret], options).unwrap();
    assert_eq!(tagged.data.client_ref.as_deref(), Some("studio:customer-42"));

    event["data"]["client_ref"] = "studio\n".into();
    let malformed = serde_json::to_vec(&event).unwrap();
    headers.insert("webhook-signature", sign(&key, &malformed).parse().unwrap());
    assert_eq!(
        verify_workflow_webhook(&headers, &malformed, &[&secret], options).unwrap_err(),
        VerificationError::Payload
    );

    event["data"].as_object_mut().unwrap().remove("client_ref");
    event["data"]["status"] = "succeeded".into();
    let mismatched = serde_json::to_vec(&event).unwrap();
    headers.insert("webhook-signature", sign(&key, &mismatched).parse().unwrap());
    assert_eq!(
        verify_workflow_webhook(&headers, &mismatched, &[&secret], options).unwrap_err(),
        VerificationError::Payload
    );
}
