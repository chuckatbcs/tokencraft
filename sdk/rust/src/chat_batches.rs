use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::{valid_id, Error, Quote};

#[derive(Clone, Debug, Serialize)]
pub struct ChatBatchInput {
    pub custom_id: String,
    /// One buffered text Chat Completions request with a concrete model alias and optional private metadata.
    pub body: Value,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct ChatBatchOptions<'a> {
    pub client_ref: Option<&'a str>,
    pub webhook_subscription_id: Option<&'a str>,
    pub max_cost_nanos: Option<u64>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ChatSynthesisInput<'a> {
    pub model: &'a str,
    pub question: &'a str,
    /// Two to four distinct zero-based batch row ordinals.
    pub ordinals: &'a [u16],
    pub max_total_usd_nanos: u64,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ChatSynthesisQuote {
    #[serde(flatten)]
    pub quote: Quote,
    pub synthesis: ChatSynthesisProvenance,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ChatSynthesisProvenance {
    pub batch_id: String,
    pub sources: Vec<ChatSynthesisSource>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ChatSynthesisSource {
    pub ordinal: u16,
    pub request_id: String,
    pub model: String,
}

impl ChatSynthesisQuote {
    pub(crate) fn checked(self, batch: &str, input: &ChatSynthesisInput<'_>) -> Result<Self, Error> {
        let mut ordinals = input.ordinals.to_vec();
        ordinals.sort_unstable();
        let signed = self.quote.id.strip_prefix("quo_s1_").is_some_and(|suffix| {
            suffix.len() == 96 && suffix.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
        });
        if self.synthesis.batch_id != batch || self.quote.expires_at.is_none()
            || !signed || self.quote.input.max_total_usd_nanos != Some(input.max_total_usd_nanos)
            || !self.synthesis.sources.iter().map(|source| source.ordinal).eq(ordinals)
            || self.synthesis.sources.iter().any(|source| !valid_id(&source.request_id, "req_"))
        {
            return Err(Error::InvalidInput("the gateway returned an inconsistent chat synthesis quote"));
        }
        Ok(self)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ChatBatchStatus {
    Submitting,
    InProgress,
    Completed,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ChatBatchProgress {
    pub submitting: u16,
    pub queued: u16,
    pub running: u16,
    pub succeeded: u16,
    pub failed: u16,
    pub canceled: u16,
    pub awaiting_reconciliation: u16,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ChatBatchSummary {
    pub id: String,
    pub status_url: String,
    pub created_at: String,
    pub item_count: u16,
    pub status: ChatBatchStatus,
    pub progress: ChatBatchProgress,
    pub evaluation_suite: Option<ChatBatchEvaluationSuite>,
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct ChatBatchEvaluationSuite {
    pub slug: String,
    pub revision: u64,
}

impl ChatBatchEvaluationSuite {
    pub(super) fn valid(&self) -> bool {
        (1..=9_007_199_254_740_991).contains(&self.revision) && self.slug.len() <= 48
            && self.slug.split('-').all(|word| !word.is_empty()
                && word.bytes().all(|byte| byte.is_ascii_digit() || byte.is_ascii_lowercase()))
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct ChatBatchItem {
    pub ordinal: u16,
    pub custom_id: String,
    pub request_id: Option<String>,
    pub status: String,
    pub error_code: Option<String>,
    pub status_url: Option<String>,
    pub can_cancel: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ChatBatch {
    #[serde(flatten)]
    pub summary: ChatBatchSummary,
    pub items: Vec<ChatBatchItem>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ChatBatchPage {
    pub batches: Vec<ChatBatchSummary>,
    pub next_cursor: Option<String>,
}

pub(super) fn chat_batch_path(id: &str) -> Result<String, Error> {
    if !valid_id(id, "batch_") {
        return Err(Error::InvalidInput("supply a valid TokenCraft batch ID"));
    }
    Ok(format!("v1/chat/batches/{id}"))
}

impl ChatBatchSummary {
    fn validate(&self, expected: Option<&str>) -> Result<&str, Error> {
        let (path, query) = self.status_url.split_once('?').ok_or_else(invalid_batch)?;
        let (account, project) = query.strip_prefix("account_id=").and_then(|params| params.split_once("&project_id="))
            .ok_or_else(invalid_batch)?;
        if !valid_id(&self.id, "batch_") || expected.is_some_and(|id| id != self.id)
            || path != format!("/v1/chat/batches/{}", self.id) || !valid_id(account, "acct_") || !valid_id(project, "proj_") {
            return Err(invalid_batch());
        }
        if self.evaluation_suite.as_ref().is_some_and(|suite| !suite.valid()) {
            return Err(invalid_batch());
        }
        Ok(query)
    }
}

impl ChatBatch {
    pub(super) fn checked(self, expected: Option<&str>) -> Result<Self, Error> {
        let scope = self.summary.validate(expected)?;
        if self.items.iter().any(|item| match &item.request_id {
            Some(id) => !valid_id(id, "req_") || item.status_url.as_deref() != Some(format!("/v1/requests/{id}?{scope}").as_str()),
            None => item.status_url.is_some(),
        }) {
            return Err(invalid_batch());
        }
        Ok(self)
    }
}

impl ChatBatchPage {
    pub(super) fn checked(self) -> Result<Self, Error> {
        if self.next_cursor.as_deref().is_some_and(|id| !valid_id(id, "batch_")) {
            return Err(invalid_batch());
        }
        for batch in &self.batches {
            batch.validate(None)?;
        }
        Ok(self)
    }
}

fn invalid_batch() -> Error {
    Error::Gateway {
        status: reqwest::StatusCode::OK,
        code: "invalid_response".into(),
        message: "the gateway returned inconsistent chat batch receipts".into(),
        request_id: None,
    }
}
