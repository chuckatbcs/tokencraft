use axum::http::{header, StatusCode};
use chrono::SecondsFormat;
use db_queries::{gateway_projects, gateway_webhooks::verification as queries};
use serde_json::{json, Value};

use super::{
    access, audit, parse_id, receipt_key, ApiError, ApiResult, AppState, Arc, AuditEvent, AuthContext,
    DateTime, Deserialize, Extension, GatewayError, GatewayWebhookDeliveryId, GatewayWebhookSubscriptionId,
    HeaderMap, Json, OrganizationQuery, Path, Project, Query, RequestErrorResponse, Serialize, Sha256,
    Digest, State, ToSchema, Utc, WebhookConfig,
};
use crate::middleware::trace_context::stable_id;

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(in crate::gateway_demo) struct WebhookTestInput {
    #[schema(minimum = 1)]
    expected_signing_version: i32,
}

#[derive(Serialize, ToSchema)]
pub(in crate::gateway_demo) struct WebhookTestReceipt {
    delivery_id: String,
}

#[utoipa::path(
    post, path = "/v1/projects/{project}/webhooks/{subscription}/tests",
    operation_id = "sendProjectWebhookTest", tag = "webhooks",
    security(("session_cookie" = [])), request_body = WebhookTestInput,
    params(
        ("project" = String, Path, description = "Project ID."),
        ("subscription" = String, Path, description = "Webhook or OTLP subscription ID."),
        ("account_id" = String, Query, description = "Organization account ID."),
        ("Idempotency-Key" = String, Header, description = "A random key of 32 to 128 allowed characters. Reuse with the original signing version to recover a test receipt."),
    ),
    responses(
        (status = 202, description = "Synthetic signed test queued.", body = WebhookTestReceipt),
        (status = 200, description = "Existing test receipt recovered with no new send.", body = WebhookTestReceipt),
        (status = 404, description = "Subscription unavailable in this project.", body = GatewayError),
        (status = 409, description = "Revoked, destination unavailable, signing version changed, or a different intent used this key.", body = GatewayError),
        (status = 429, description = "Project or subscription test rate limit reached.", body = GatewayError),
        (status = "default", response = RequestErrorResponse),
    ),
)]
pub(in crate::gateway_demo) async fn send_test(
    State(state): State<AppState>,
    auth: AuthContext,
    Query(query): Query<OrganizationQuery>,
    Path((raw, subscription)): Path<(String, String)>,
    Extension(config): Extension<Arc<WebhookConfig>>,
    headers: HeaderMap,
    Json(input): Json<WebhookTestInput>,
) -> ApiResult<(StatusCode, [(header::HeaderName, &'static str); 1], Json<WebhookTestReceipt>)> {
    let project = Project::authorized(&state, &auth, &query, &raw).await?;
    let subscription: GatewayWebhookSubscriptionId = parse_id(&subscription, "subscription_id")?;
    let version = input.expected_signing_version;
    if version <= 0 {
        return Err(ApiError::BadRequest("expected_signing_version must be positive".into()));
    }
    let key = receipt_key(&headers)?;
    let receipt_scope = serde_json::to_vec(&(
        "tokencraft-webhook-test-v1", auth.user.id.as_str(), project.account.as_str(),
        project.id.as_str(), subscription.as_str(), key,
    )).expect("test receipt key serializes");
    let digest: [u8; 32] = Sha256::digest(receipt_scope).into();
    let mut tx = project.begin_write(&state, &auth).await?;
    gateway_projects::lock_project_key(&mut tx, &project.account, &project.id).await?;
    access::lock_browser_account_admin(&mut tx, &auth, &project.account).await?;

    let no_store = [(header::CACHE_CONTROL, "no-store")];
    let scope = project.scope();
    if let Some(receipt) = queries::receipt(&mut tx, scope, &subscription, &digest).await? {
        if receipt.signing_version != version {
            return Err(ApiError::Conflict("this test key was used with another signing version".into()));
        }
        tx.commit().await?;
        return Ok((StatusCode::OK, no_store, Json(WebhookTestReceipt { delivery_id: receipt.id })));
    }
    let destination = queries::lock_destination(&mut tx, scope, &subscription).await?
        .ok_or_else(|| ApiError::NotFound("subscription not found".into()))?;
    if destination.revoked_at.is_some() {
        return Err(ApiError::Conflict("subscription is revoked".into()));
    }
    if destination.signing_version != version {
        return Err(ApiError::Conflict("subscription signing version changed".into()));
    }
    if config.configured_destination(&destination.format, &destination.destination_id, &destination.destination_url).is_none() {
        return Err(ApiError::Conflict("subscription destination is unavailable in the current configuration".into()));
    }
    let occurred_at = queries::admitted_at(&mut tx, scope, &subscription).await?
        .ok_or_else(|| ApiError::TooManyRequests {
            code: "webhook_test_rate_limit",
            message: "one test per subscription and six per project per minute".into(),
            retry_after_seconds: 60,
        })?;
    let id = GatewayWebhookDeliveryId::generate();
    let payload = payload(&id, occurred_at, &destination.format)?.to_string();
    queries::enqueue(&mut tx, scope, queries::VerificationTest {
        id: &id, subscription: &subscription, occurred_at, payload: &payload,
        receipt_digest: &digest, signing_version: version,
    }).await?;
    audit(&mut tx, &project.account, &auth.user.id, AuditEvent::GatewayWebhookChanged,
        "gateway_webhook_test", id.as_str()).await?;
    tx.commit().await?;
    Ok((StatusCode::ACCEPTED, no_store, Json(WebhookTestReceipt { delivery_id: id.to_string() })))
}

fn payload(id: &GatewayWebhookDeliveryId, occurred_at: DateTime<Utc>, format: &str) -> ApiResult<Value> {
    if format != "otlp" {
        return Ok(json!({
            "id": id.as_str(), "type": "webhook.test", "schema_version": 1,
            "occurred_at": occurred_at.to_rfc3339_opts(SecondsFormat::Micros, true),
            "sequence": 1, "data": {"synthetic": true},
        }));
    }
    let nanos = occurred_at.timestamp_nanos_opt()
        .ok_or_else(|| ApiError::Internal("test timestamp is outside the OTLP range".into()))?;
    Ok(json!({"resourceSpans": [{
        "resource": {"attributes": [{"key": "service.name", "value": {"stringValue": "tokencraft"}}]},
        "scopeSpans": [{
            "scope": {"name": "tokencraft.webhook.verification"},
            "spans": [{
                "name": "tokencraft.webhook.test", "kind": 1,
                "traceId": stable_id(&format!("tokencraft.webhook.test.trace:{id}"), 32),
                "spanId": stable_id(&format!("tokencraft.webhook.test.span:{id}"), 16),
                "startTimeUnixNano": nanos.to_string(), "endTimeUnixNano": nanos.to_string(),
                "attributes": [{"key": "tokencraft.synthetic", "value": {"boolValue": true}}],
            }],
        }],
    }]}))
}
