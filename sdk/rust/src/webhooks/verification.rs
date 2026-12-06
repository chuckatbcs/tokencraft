use reqwest::header::HeaderMap;
use serde::Deserialize;
use serde_json::{json, Value};

use super::{verify_signature, VerificationError, WebhookOptions};

#[derive(Clone, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct WebhookTestData {
    pub synthetic: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct VerifiedWebhookTest {
    pub id: String,
    pub schema_version: u32,
    #[serde(rename = "type")]
    pub kind: String,
    pub occurred_at: String,
    pub sequence: u32,
    pub data: WebhookTestData,
}

#[derive(Clone, Debug)]
pub struct VerifiedOtlpTest {
    /// The delivery ID authenticated by the signature, from the webhook-id header.
    pub id: String,
    pub trace_id: String,
    pub span_id: String,
    pub time_unix_nano: String,
}

/// Verify a synthetic test sent to an event or budget receiver.
pub fn verify_webhook_test(
    headers: &HeaderMap,
    body: &[u8],
    signing_secrets: &[&str],
    options: WebhookOptions,
) -> Result<VerifiedWebhookTest, VerificationError> {
    let id = verify_signature(headers, body, signing_secrets, options)?;
    let event: VerifiedWebhookTest =
        serde_json::from_slice(body).map_err(|_| VerificationError::Payload)?;
    if event.id != id || event.schema_version != 1 || event.sequence != 1
        || event.kind != "webhook.test" || !event.data.synthetic || event.occurred_at.is_empty()
    {
        return Err(VerificationError::Payload);
    }
    Ok(event)
}

/// Verify a synthetic OTLP/HTTP JSON span and authenticate its delivery ID.
pub fn verify_otlp_test(
    headers: &HeaderMap,
    body: &[u8],
    signing_secrets: &[&str],
    options: WebhookOptions,
) -> Result<VerifiedOtlpTest, VerificationError> {
    let id = verify_signature(headers, body, signing_secrets, options)?;
    let payload: Value = serde_json::from_slice(body).map_err(|_| VerificationError::Payload)?;
    let resource = one(&payload["resourceSpans"])?;
    let scope = one(&resource["scopeSpans"])?;
    let span = one(&scope["spans"])?;
    let service = one(&resource["resource"]["attributes"])?;
    let marker = one(&span["attributes"])?;
    if scope["scope"]["name"] != "tokencraft.webhook.verification"
        || service != &json!({"key": "service.name", "value": {"stringValue": "tokencraft"}})
        || marker != &json!({"key": "tokencraft.synthetic", "value": {"boolValue": true}})
        || span["name"] != "tokencraft.webhook.test" || span["kind"] != 1
        || span["startTimeUnixNano"] != span["endTimeUnixNano"]
    {
        return Err(VerificationError::Payload);
    }
    let trace_id = otlp_id(&span["traceId"], 32)?;
    let span_id = otlp_id(&span["spanId"], 16)?;
    let time = span["startTimeUnixNano"].as_str().ok_or(VerificationError::Payload)?;
    if time.starts_with('0') || !time.bytes().all(|byte| byte.is_ascii_digit())
        || time.parse::<i64>().ok().filter(|&value| value > 0).is_none()
    {
        return Err(VerificationError::Payload);
    }
    Ok(VerifiedOtlpTest {
        id: id.to_owned(),
        trace_id: trace_id.to_owned(),
        span_id: span_id.to_owned(),
        time_unix_nano: time.to_owned(),
    })
}

fn one(value: &Value) -> Result<&Value, VerificationError> {
    let [entry] = value.as_array().ok_or(VerificationError::Payload)?.as_slice() else {
        return Err(VerificationError::Payload);
    };
    Ok(entry)
}

fn otlp_id(value: &Value, length: usize) -> Result<&str, VerificationError> {
    value.as_str().filter(|id| id.len() == length
        && id.bytes().all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
        && id.bytes().any(|byte| byte != b'0'))
        .ok_or(VerificationError::Payload)
}
