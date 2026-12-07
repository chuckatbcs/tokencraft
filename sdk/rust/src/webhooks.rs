use std::time::{Duration, SystemTime, UNIX_EPOCH};

use base64::{engine::general_purpose::STANDARD, Engine};
use hmac::{Hmac, Mac};
use reqwest::header::HeaderMap;
use serde::Deserialize;
use sha2::Sha256;

use crate::valid_id;

mod verification;
mod catalog;
pub use catalog::{verify_catalog_webhook, CatalogAliasPromotion, CatalogReleaseData, VerifiedCatalogWebhook};
pub use verification::{verify_otlp_test, verify_webhook_test, VerifiedOtlpTest, VerifiedWebhookTest, WebhookTestData};

#[derive(Clone, Copy, Debug)]
pub struct WebhookOptions {
    pub now_seconds: Option<u64>,
    pub tolerance: Duration,
}

impl Default for WebhookOptions {
    fn default() -> Self {
        Self {
            now_seconds: None,
            tolerance: Duration::from_secs(300),
        }
    }
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub enum VerificationError {
    #[error("a required webhook header is invalid")]
    Headers,
    #[error("the webhook timestamp is outside the allowed window")]
    Timestamp,
    #[error("a TokenCraft webhook signing secret is invalid")]
    Secret,
    #[error("no signature matched the webhook body")]
    Signature,
    #[error("the signed event does not match the TokenCraft v1 contract")]
    Payload,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
pub enum WebhookKind {
    #[serde(rename = "request.succeeded")]
    Succeeded,
    #[serde(rename = "request.canceled")]
    Canceled,
    #[serde(rename = "request.failed")]
    Failed,
}

#[derive(Clone, Debug, Deserialize)]
pub struct WebhookData {
    pub request_id: String,
    #[serde(flatten)]
    pub attributes: serde_json::Map<String, serde_json::Value>,
}

impl WebhookData {
    /// The optional client reference recorded when the request was admitted.
    pub fn client_ref(&self) -> Option<&str> {
        self.attributes
            .get("client_ref")?
            .as_str()
            .filter(|value| valid_client_ref(value))
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct VerifiedWebhook {
    pub id: String,
    pub schema_version: u32,
    #[serde(rename = "type")]
    pub kind: WebhookKind,
    pub occurred_at: String,
    pub sequence: u32,
    pub data: WebhookData,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
pub enum WorkflowWebhookKind {
    #[serde(rename = "workflow.run.succeeded")]
    Succeeded,
    #[serde(rename = "workflow.run.failed")]
    Failed,
    #[serde(rename = "workflow.run.canceled")]
    Canceled,
    #[serde(rename = "workflow.run.expired")]
    Expired,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WorkflowWebhookStatus {
    Succeeded,
    Failed,
    Canceled,
    Expired,
}

#[derive(Clone, Debug, Deserialize)]
pub struct WorkflowWebhookData {
    pub run_id: String,
    pub workflow_id: String,
    pub project_id: String,
    pub workflow_version: u32,
    pub status: WorkflowWebhookStatus,
    pub fetch_url: String,
    /// The customer reference supplied when the published run was invoked.
    pub client_ref: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct VerifiedWorkflowWebhook {
    pub id: String,
    pub schema_version: u32,
    #[serde(rename = "type")]
    pub kind: WorkflowWebhookKind,
    pub occurred_at: String,
    pub sequence: u64,
    pub data: WorkflowWebhookData,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BudgetWebhookScope {
    Project,
    Client,
    Principal,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum BudgetWebhookPeriod {
    Daily,
    Weekly,
    Monthly,
    Lifetime,
}

#[derive(Clone, Debug, Deserialize)]
pub struct BudgetWebhookData {
    pub budget_alert_id: String,
    pub project_id: String,
    pub scope: BudgetWebhookScope,
    pub subject_ref: Option<String>,
    pub period: BudgetWebhookPeriod,
    pub resets_at: Option<String>,
    pub threshold_percent: u8,
    pub limit_usd_nanos: String,
    pub reserved_usd_nanos: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct VerifiedBudgetWebhook {
    pub id: String,
    pub schema_version: u32,
    #[serde(rename = "type")]
    pub kind: String,
    pub occurred_at: String,
    pub sequence: u32,
    pub data: BudgetWebhookData,
}

/// Check the original received bytes before deserializing them into a v1 event.
pub fn verify_webhook(
    headers: &HeaderMap,
    body: &[u8],
    signing_secrets: &[&str],
    options: WebhookOptions,
) -> Result<VerifiedWebhook, VerificationError> {
    let id = verify_signature(headers, body, signing_secrets, options)?;
    let event: VerifiedWebhook =
        serde_json::from_slice(body).map_err(|_| VerificationError::Payload)?;
    let request_id = &event.data.request_id;
    let attributes = &event.data.attributes;
    let status = match event.kind {
        WebhookKind::Succeeded => "succeeded",
        WebhookKind::Canceled => "canceled",
        WebhookKind::Failed => "failed",
    };
    let fetch_url = format!("/v1/requests/{request_id}");
    if event.id != id
        || event.schema_version != 1
        || event.sequence == 0
        || event.occurred_at.is_empty()
        || !valid_id(request_id, "req_")
        || id.strip_prefix("whd_") != request_id.strip_prefix("req_")
        || !attributes.get("project_id").and_then(serde_json::Value::as_str)
            .is_some_and(|project| valid_id(project, "proj_"))
        || attributes.get("status").and_then(serde_json::Value::as_str) != Some(status)
        || attributes.get("fetch_url").and_then(serde_json::Value::as_str) != Some(fetch_url.as_str())
        || attributes.get("client_ref").is_some_and(|value| {
            !value.is_null() && event.data.client_ref().is_none()
        })
    {
        return Err(VerificationError::Payload);
    }
    Ok(event)
}

/// Verify a signed terminal notification for a published workflow run.
pub fn verify_workflow_webhook(
    headers: &HeaderMap,
    body: &[u8],
    signing_secrets: &[&str],
    options: WebhookOptions,
) -> Result<VerifiedWorkflowWebhook, VerificationError> {
    let id = verify_signature(headers, body, signing_secrets, options)?;
    let event: VerifiedWorkflowWebhook =
        serde_json::from_slice(body).map_err(|_| VerificationError::Payload)?;
    let data = &event.data;
    let status = match event.kind {
        WorkflowWebhookKind::Succeeded => WorkflowWebhookStatus::Succeeded,
        WorkflowWebhookKind::Failed => WorkflowWebhookStatus::Failed,
        WorkflowWebhookKind::Canceled => WorkflowWebhookStatus::Canceled,
        WorkflowWebhookKind::Expired => WorkflowWebhookStatus::Expired,
    };
    if event.id != id
        || event.schema_version != 1
        || event.sequence == 0
        || event.occurred_at.is_empty()
        || !valid_id(&data.run_id, "wfr_")
        || !valid_id(&data.workflow_id, "wf_")
        || !valid_id(&data.project_id, "proj_")
        || data.workflow_version == 0
        || data.status != status
        || data
            .client_ref
            .as_deref()
            .is_some_and(|value| !valid_client_ref(value))
        || data.fetch_url != format!(
            "/v1/projects/{}/workflow-endpoints/{}/runs/{}",
            data.project_id, data.workflow_id, data.run_id
        )
    {
        return Err(VerificationError::Payload);
    }
    Ok(event)
}

/// Verify a signed project budget alert without inspecting provider or request content.
pub fn verify_budget_webhook(
    headers: &HeaderMap,
    body: &[u8],
    signing_secrets: &[&str],
    options: WebhookOptions,
) -> Result<VerifiedBudgetWebhook, VerificationError> {
    let id = verify_signature(headers, body, signing_secrets, options)?;
    let event: VerifiedBudgetWebhook = serde_json::from_slice(body).map_err(|_| VerificationError::Payload)?;
    let data = &event.data;
    let valid_subject = match data.scope {
        BudgetWebhookScope::Project => data.subject_ref.is_none(),
        BudgetWebhookScope::Client => data.subject_ref.as_deref().is_some_and(valid_client_ref),
        BudgetWebhookScope::Principal => data.subject_ref.as_deref().is_some_and(|value| valid_id(value, "svc_")),
    };
    let valid_period = match data.period {
        BudgetWebhookPeriod::Lifetime => data.resets_at.is_none(),
        _ => data.resets_at.as_ref().is_some_and(|value| !value.is_empty()),
    };
    let limit = budget_nanos(&data.limit_usd_nanos).ok_or(VerificationError::Payload)?;
    let reserved = budget_nanos(&data.reserved_usd_nanos).ok_or(VerificationError::Payload)?;
    if event.id != id || event.schema_version != 1 || event.sequence != 1 || event.occurred_at.is_empty()
        || event.kind != "budget.threshold_reached" || !valid_id(&data.project_id, "proj_")
        || !valid_subject || !valid_period || !valid_budget_alert_id(&data.budget_alert_id)
        || !matches!(data.threshold_percent, 80 | 100) || reserved > limit
        || reserved * 100 < limit * u64::from(data.threshold_percent)
    {
        return Err(VerificationError::Payload);
    }
    Ok(event)
}

fn valid_budget_alert_id(value: &str) -> bool {
    if let Some(suffix) = value.strip_prefix("bal_") {
        return suffix.len() == 26
            && suffix.as_bytes()[0] <= b'7'
            && suffix.bytes().all(|byte| b"0123456789abcdefghjkmnpqrstvwxyz".contains(&byte));
    }
    value.len() == 36 && value.bytes().enumerate().all(|(offset, byte)| {
        if matches!(offset, 8 | 13 | 18 | 23) { byte == b'-' }
        else { byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte) }
    })
}

fn budget_nanos(value: &str) -> Option<u64> {
    if value.starts_with('0') || !value.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    value.parse::<u64>().ok().filter(|&amount| (1..=1_000_000_000_000_000).contains(&amount))
}

fn valid_client_ref(value: &str) -> bool {
    let mut bytes = value.bytes();
    value.len() <= 64
        && bytes.next().is_some_and(|byte| byte.is_ascii_alphanumeric())
        && bytes.all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.' | b':'))
}

fn verify_signature<'a>(
    headers: &'a HeaderMap,
    body: &[u8],
    signing_secrets: &[&str],
    options: WebhookOptions,
) -> Result<&'a str, VerificationError> {
    let id = single_header(headers, "webhook-id")?;
    let timestamp = single_header(headers, "webhook-timestamp")?;
    let signature = single_header(headers, "webhook-signature")?;
    if !valid_id(id, "whd_")
        || timestamp.len() > 12
        || !timestamp.bytes().all(|byte| byte.is_ascii_digit())
        || signature.len() > 1024
    {
        return Err(VerificationError::Headers);
    }
    let sent: u64 = timestamp.parse().map_err(|_| VerificationError::Headers)?;
    let now = match options.now_seconds {
        Some(now) => now,
        None => SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| VerificationError::Timestamp)?
            .as_secs(),
    };
    if now.abs_diff(sent) > options.tolerance.as_secs() {
        return Err(VerificationError::Timestamp);
    }
    if body.len() > 1_048_576 {
        return Err(VerificationError::Payload);
    }
    if !(1..=4).contains(&signing_secrets.len()) {
        return Err(VerificationError::Secret);
    }
    let keys = signing_secrets
        .iter()
        .map(|secret| {
            secret
                .strip_prefix("whsec_")
                .and_then(decode_sha256)
                .ok_or(VerificationError::Secret)
        })
        .collect::<Result<Vec<_>, _>>()?;
    let signatures: Vec<_> = signature
        .split_ascii_whitespace()
        .filter_map(|token| token.strip_prefix("v1,").and_then(decode_sha256))
        .collect();

    let prefix = format!("{id}.{timestamp}.");
    let verified = keys.iter().any(|key| {
        let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC accepts a 32-byte key");
        mac.update(prefix.as_bytes());
        mac.update(body);
        signatures
            .iter()
            .any(|candidate| mac.clone().verify_slice(candidate).is_ok())
    });
    if !verified {
        return Err(VerificationError::Signature);
    }

    Ok(id)
}

fn single_header<'a>(
    headers: &'a HeaderMap,
    name: &'static str,
) -> Result<&'a str, VerificationError> {
    let values = headers.get_all(name);
    let mut values = values.iter();
    values
        .next()
        .filter(|_| values.next().is_none())
        .and_then(|value| value.to_str().ok())
        .filter(|value| !value.is_empty())
        .ok_or(VerificationError::Headers)
}

fn decode_sha256(raw: &str) -> Option<[u8; 32]> {
    if raw.len() != 44 {
        return None;
    }
    STANDARD.decode(raw).ok()?.try_into().ok()
}
