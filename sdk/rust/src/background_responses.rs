use serde::Deserialize;

use crate::{valid_id, ChatSourceCitation, Error, InlineRoutingMetadata, RequestMetadata, RequestStatus, ServiceTier};

#[derive(Clone, Copy, Debug)]
pub struct BackgroundResponseOptions<'a> {
    pub idempotency_key: &'a str,
    pub client_ref: Option<&'a str>,
    pub max_cost_nanos: Option<u64>,
    pub webhook_subscription_id: Option<&'a str>,
}

impl<'a> BackgroundResponseOptions<'a> {
    pub fn new(idempotency_key: &'a str) -> Self {
        Self { idempotency_key, client_ref: None, max_cost_nanos: None, webhook_subscription_id: None }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ResponseStatus {
    Queued,
    InProgress,
    Completed,
    Incomplete,
    Failed,
    Cancelled,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ResponseResultStatus { Available, Removed, Expired }

#[derive(Clone, Debug, Deserialize)]
pub struct BackgroundResponseReceipt {
    pub id: String,
    pub object: String,
    pub background: bool,
    pub request_id: String,
    pub project_id: String,
    pub response_url: String,
    pub status_url: String,
    pub status: ResponseStatus,
    #[serde(default)]
    pub metadata: RequestMetadata,
    #[serde(default)]
    pub store: bool,
    pub previous_response_id: Option<String>,
    pub tokencraft_metadata: Option<InlineRoutingMetadata>,
}

impl BackgroundResponseReceipt {
    pub(super) fn valid(&self, expected_response: Option<&str>) -> bool {
        valid_id(&self.request_id, "req_") && valid_id(&self.project_id, "proj_")
            && self.object == "response" && self.background
            && self.request_id.strip_prefix("req_")
                .is_some_and(|suffix| self.id.strip_prefix("resp_") == Some(suffix))
            && expected_response.is_none_or(|expected| self.id == expected)
            && self.previous_response_id.as_deref().is_none_or(|id| native_response_id(id).is_ok())
            && self.response_url.split('?').next() == Some(format!("/v1/responses/{}", self.id).as_str())
            && self.status_url == format!("/v1/requests/{}", self.request_id)
    }
}

#[derive(Clone, Deserialize)]
pub struct BackgroundResponse {
    #[serde(flatten)]
    pub receipt: BackgroundResponseReceipt,
    pub request_status: RequestStatus,
    pub created_at: i64,
    pub completed_at: Option<i64>,
    pub model: String,
    pub service_tier: ServiceTier,
    pub can_cancel: bool,
    pub result_status: Option<ResponseResultStatus>,
    pub result_expires_at: Option<String>,
    pub output: Vec<ResponseOutput>,
    pub usage: Option<ResponseUsage>,
    pub error: Option<ResponseError>,
    pub incomplete_details: Option<ResponseIncompleteDetails>,
}

#[derive(Clone, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ResponseOutput {
    Message { id: String, role: String, status: ResponseStatus, content: Vec<ResponseOutputText> },
    FunctionCall { id: String, status: ResponseStatus, call_id: String, name: String, arguments: String },
}

#[derive(Clone, Deserialize)]
pub struct ResponseOutputText {
    pub text: String,
    pub annotations: Vec<ChatSourceCitation>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ResponseUsage {
    pub input_tokens: u32,
    pub output_tokens: u32,
    pub total_tokens: u64,
    pub input_tokens_details: ResponseInputTokenDetails,
    pub output_tokens_details: ResponseOutputTokenDetails,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ResponseInputTokenDetails {
    pub cached_tokens: Option<u32>,
    pub cache_write_tokens: Option<u32>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ResponseOutputTokenDetails {
    pub reasoning_tokens: Option<u32>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ResponseError {
    pub code: String,
    pub message: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ResponseIncompleteDetails {
    pub reason: String,
}

pub(super) fn native_response_id(id: &str) -> Result<String, Error> {
    let suffix = id.strip_prefix("resp_").ok_or(Error::InvalidInput("supply a valid background response ID"))?;
    let native = format!("req_{suffix}");
    if !valid_id(&native, "req_") {
        return Err(Error::InvalidInput("supply a valid background response ID"));
    }
    Ok(native)
}
