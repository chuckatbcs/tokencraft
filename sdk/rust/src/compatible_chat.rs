use serde::{Deserialize, Serialize};
use serde_json::Value;
use crate::{ChatProviderSort, ChatSourceCitation, ServiceTier};

pub(super) const ROUTING_METADATA_HEADER: &str = "X-TokenCraft-Routing-Metadata";

pub const ZERO_RATED_CHAT_MODEL: &str = "zero-rated";
/// Selects from operator-reviewed coding offers within an explicit estimate cap.
pub const AUTO_CODE_CHAT_MODEL: &str = "auto-code";

/// Optional exact offer controls for the compatible JSON request's `provider` object.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct ChatOfferSelection {
    /// Restrict every attempt to these exact scoped catalog IDs.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub only_offers: Option<Vec<String>>,
    /// Exclude these exact catalog IDs from every attempt.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub ignore_offers: Vec<String>,
    /// Prefer these exact catalog IDs in order within each model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order_offers: Option<Vec<String>>,
    /// Set false to send to one offer. Also makes an exact order a hard admission filter.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allow_fallbacks: Option<bool>,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct CompatibleChatOptions<'a> {
    pub idempotency_key: Option<&'a str>,
    pub client_ref: Option<&'a str>,
    pub webhook_subscription_id: Option<&'a str>,
    pub max_cost_nanos: Option<u64>,
    /// Opt in to the default five-minute whole-response cache.
    pub cache_response: bool,
    /// Opt in with a 1–300 second lifetime. This takes precedence over the default flag.
    pub cache_ttl_seconds: Option<u16>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ChatCacheStatus {
    Hit,
    Miss,
    Coalesced,
    Bypass,
}

impl ChatCacheStatus {
    pub(super) fn from_header(value: &str) -> Option<Self> {
        match value {
            "HIT" => Some(Self::Hit),
            "MISS" => Some(Self::Miss),
            "COALESCED" => Some(Self::Coalesced),
            "BYPASS" => Some(Self::Bypass),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ChatResponseHealingOutcome {
    Unchanged,
    Repaired,
    Skipped,
    Unrepairable,
}

impl ChatResponseHealingOutcome {
    pub(super) fn from_success_header(value: &str) -> Option<Self> {
        match value {
            "unchanged" => Some(Self::Unchanged),
            "repaired" => Some(Self::Repaired),
            "skipped" => Some(Self::Skipped),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompatibleChatReceipt {
    pub request_id: String,
    pub location: String,
    pub preset: Option<String>,
    pub cache_status: Option<ChatCacheStatus>,
    pub response_healing: Option<ChatResponseHealingOutcome>,
    pub context_messages_dropped: Option<u8>,
    pub tool_results_truncated: Option<u8>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct ChatToolResultClipping {
    pub max_bytes_per_result: u16,
    pub truncated_results: u8,
    pub original_bytes: u32,
    pub sent_bytes: u32,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ChatCompletion {
    pub id: String,
    pub object: String,
    pub created: i64,
    pub model: String,
    #[serde(default)]
    pub service_tier: ServiceTier,
    pub choices: Vec<Value>,
    pub usage: Option<Value>,
    pub tokencraft_metadata: Option<InlineRoutingMetadata>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum InlineRoutingStage { Admission, Current, Terminal }

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum InlineModelSelection { Explicit, Automatic, ModelChain }

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct InlineGuardrailEvidence {
    pub principal_guardrail: bool,
    pub credential_guardrail: bool,
    pub data_requirements: bool,
    pub estimate_cap: bool,
}

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct InlineRoutingMetadata {
    pub stage: InlineRoutingStage,
    pub model_selection: InlineModelSelection,
    pub service_tier: ServiceTier,
    pub guardrails: Option<InlineGuardrailEvidence>,
    pub requested_provider_sort: Option<ChatProviderSort>,
    pub performance_sort_applied: Option<bool>,
    pub context_messages_dropped: Option<u8>,
    pub offer_switches: Option<u32>,
    pub same_offer_retries: Option<u32>,
    pub response_healing: Option<ChatResponseHealingOutcome>,
}

impl ChatCompletion {
    /// Read optional token probabilities on a buffered choice while keeping raw choices accessible.
    pub fn token_logprobs(&self, choice: usize) -> Option<ChatLogprobs> {
        serde_json::from_value(self.choices.get(choice)?.get("logprobs")?.clone()).ok()
    }

    /// Read the provider-reported URL citations on a buffered choice.
    pub fn url_citations(&self, choice: usize) -> Vec<ChatSourceCitation> {
        self.choices.get(choice)
            .and_then(|entry| entry.pointer("/message/annotations"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|entry| entry.get("type").and_then(Value::as_str) == Some("url_citation"))
            .filter_map(|entry| serde_json::from_value(entry.get("url_citation")?.clone()).ok())
            .collect()
    }
}

#[derive(Clone, Debug, Deserialize)]
pub struct ChatLogprobs {
    pub content: Vec<ChatTokenLogprob>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ChatTokenLogprob {
    pub token: String,
    pub logprob: f64,
    pub bytes: Option<Vec<u8>>,
    pub top_logprobs: Option<Vec<ChatTopLogprob>>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ChatTopLogprob {
    pub token: String,
    pub logprob: f64,
    pub bytes: Option<Vec<u8>>,
}

#[derive(Clone, Debug)]
pub struct ChatCompletionResult {
    pub completion: ChatCompletion,
    pub receipt: CompatibleChatReceipt,
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    #[test]
    fn reads_typed_citations_without_changing_raw_chat_choices() {
        let citation = json!({"url": "https://fixture.example/source", "title": "Source", "start_index": 2, "end_index": 8});
        let choices = json!([{"message": {"content": "🚀 Source", "annotations": [
            {"type": "url_citation", "url_citation": citation}, {"type": "file_citation"},
        ]}}]);
        let completion: ChatCompletion = serde_json::from_value(json!({
            "id": "req_fixture", "object": "chat.completion", "created": 1, "model": "fixture",
            "choices": choices,
        })).unwrap();
        let sources = completion.url_citations(0);
        let [source] = sources.as_slice() else { panic!("expected one URL citation") };
        assert_eq!((&*source.url, &*source.title, source.start_index, source.end_index),
            ("https://fixture.example/source", "Source", 2, 8));
        assert_eq!(completion.choices.as_slice(), choices.as_array().unwrap());
        assert!(completion.url_citations(1).is_empty());
    }

    #[test]
    fn reads_token_logprobs_and_preserves_raw_choices() {
        let choices = json!([{"logprobs":{"content":[{"token":"hi","logprob":-0.125,"bytes":[104,105],"top_logprobs":[]}]}}]);
        let completion: ChatCompletion = serde_json::from_value(json!({
            "id": "req_fixture", "object": "chat.completion", "created": 1, "model": "fixture",
            "choices": choices,
        })).unwrap();
        let evidence = completion.token_logprobs(0).unwrap();
        assert_eq!(evidence.content[0].logprob, -0.125);
        assert_eq!(evidence.content[0].bytes.as_deref(), Some(&[104, 105][..]));
        assert!(completion.token_logprobs(1).is_none());
        assert_eq!(completion.choices.as_slice(), choices.as_array().unwrap());
    }
}
