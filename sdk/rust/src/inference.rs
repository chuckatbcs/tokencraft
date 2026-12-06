use serde::{Deserialize, Serialize};

use crate::{AssetSource, AudioFile, DataRequirements, Provider, TranscriptSegment, TranscriptWord, TranscriptionTimestampGranularity};

/// An inference operation submitted through the native connector queue.
#[derive(Clone, Debug, Serialize)]
pub struct InferenceRequest<'a> {
    pub model: &'a str,
    pub input: InferenceInput<'a>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quote_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pinned_offer_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_total_usd_nanos: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preferred_providers: Option<&'a [Provider]>,
    /// Ordered alternatives already approved by the signed native quote.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub fallback_offer_ids: Option<&'a [&'a str]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_requirements: Option<&'a DataRequirements>,
}

impl<'a> InferenceRequest<'a> {
    pub fn new(model: &'a str, input: InferenceInput<'a>) -> Self {
        Self {
            model,
            input,
            quote_id: None,
            pinned_offer_id: None,
            max_total_usd_nanos: None,
            preferred_providers: None,
            fallback_offer_ids: None,
            data_requirements: None,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum InferenceInput<'a> {
    SpeechSynthesis {
        text: &'a str,
        voice: &'a str,
    },
    Transcription {
        audio: AssetSource,
        /// The exact byte length from the original upload or artifact receipt.
        byte_length: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        language: Option<&'a str>,
    },
    #[serde(rename = "transcription")]
    TimestampedTranscription {
        audio: AssetSource,
        byte_length: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        language: Option<&'a str>,
        timestamp_granularities: &'a [TranscriptionTimestampGranularity],
    },
    Embeddings {
        input: &'a [&'a str],
        #[serde(skip_serializing_if = "Option::is_none")]
        dimensions: Option<u16>,
    },
    Rerank {
        query: &'a str,
        documents: &'a [&'a str],
        #[serde(skip_serializing_if = "Option::is_none")]
        top_n: Option<u16>,
    },
    WebSearch(WebSearchQuery<'a>),
    WebFetch { url: &'a str },
    ChatBatch { rows: &'a [ProviderChatBatchRow<'a>] },
}

#[derive(Clone, Debug, Serialize)]
pub struct ProviderChatBatchRow<'a> {
    pub custom_id: &'a str,
    pub prompt: &'a str,
    pub max_output_tokens: u16,
}

#[derive(Clone, Debug, Serialize)]
pub struct WebSearchQuery<'a> {
    pub query: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_results: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub include_domains: Option<&'a [&'a str]>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exclude_domains: Option<&'a [&'a str]>,
}

#[derive(Clone, Debug, Serialize)]
pub struct WebSearchRequest<'a> {
    pub model: &'a str,
    pub offer_id: &'a str,
    #[serde(flatten)]
    pub input: WebSearchQuery<'a>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_total_usd_nanos: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_requirements: Option<&'a DataRequirements>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct WebSearchHit {
    pub url: String,
    pub title: Option<String>,
    pub highlights: Vec<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct WebSearchProviderResult {
    pub result: WebSearchOutput,
    pub expires_at: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct WebSearchOutput {
    pub inference: WebSearchInferenceResult,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WebSearchInferenceResult {
    WebSearch { results: Vec<WebSearchHit> },
}

#[derive(Clone, Debug, Serialize)]
pub struct WebFetchRequest<'a> {
    pub model: &'a str,
    pub offer_id: &'a str,
    pub url: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quote_id: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_total_usd_nanos: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_requirements: Option<crate::DataRequirements>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum WebFetchSource { Cached }

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct WebFetchPage {
    pub url: String,
    pub title: Option<String>,
    pub text: String,
    pub truncated: bool,
    pub source: WebFetchSource,
}

#[derive(Clone, Debug, Deserialize)]
pub struct WebFetchProviderResult {
    pub result: WebFetchOutput,
    pub expires_at: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct WebFetchOutput { pub inference: WebFetchInferenceResult }

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum WebFetchInferenceResult { WebFetch { page: Option<WebFetchPage> } }

pub struct InferenceOptions<'a> {
    pub idempotency_key: &'a str,
    pub client_ref: Option<&'a str>,
    pub webhook_subscription_id: Option<&'a str>,
}

impl<'a> InferenceOptions<'a> {
    pub fn new(idempotency_key: &'a str) -> Self {
        Self {
            idempotency_key,
            client_ref: None,
            webhook_subscription_id: None,
        }
    }
}

#[derive(Clone, Deserialize)]
pub struct InferenceProviderResult {
    pub result: InferenceOutput,
    pub expires_at: String,
}

#[derive(Clone, Deserialize)]
#[serde(untagged)]
pub enum InferenceOutput {
    Speech { audio: AudioFile },
    Structured { inference: InferenceResult },
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum InferenceResult {
    Transcription {
        text: String,
        language: Option<String>,
        #[serde(default, deserialize_with = "crate::audio::optional_seconds")]
        duration: Option<f64>,
        segments: Option<Vec<TranscriptSegment>>,
        words: Option<Vec<TranscriptWord>>,
    },
    Embeddings {
        #[serde(deserialize_with = "embedding_vectors")]
        embeddings: Vec<Vec<f32>>,
    },
    Rerank {
        ranking: Vec<Ranking>,
    },
    WebSearch { results: Vec<WebSearchHit> },
    WebFetch { page: Option<WebFetchPage> },
    ChatBatch { rows: Vec<ProviderChatBatchRowResult> },
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct ProviderChatBatchRowResult {
    pub custom_id: String,
    #[serde(flatten)]
    pub outcome: ProviderChatBatchOutcome,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum ProviderChatBatchOutcome {
    Succeeded { text: String, finish_reason: ProviderChatBatchFinishReason },
    Failed { code: ProviderChatBatchErrorCode },
    Canceled,
    Expired,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProviderChatBatchFinishReason {
    Stop,
    Length,
    ContentFilter,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ProviderChatBatchErrorCode {
    ProviderRejected,
    ProviderFailed,
    ResultUnavailable,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Ranking {
    pub index: u16,
    #[serde(deserialize_with = "ranking_score")]
    pub score: f64,
}

// Tagged responses can buffer decimal tokens as numeric maps when a dependent
// crate enables serde_json arbitrary precision.
fn embedding_vectors<'de, D: serde::Deserializer<'de>>(
    decoder: D,
) -> Result<Vec<Vec<f32>>, D::Error> {
    Vec::<Vec<serde_json::Number>>::deserialize(decoder)?
        .into_iter()
        .map(|row| {
            row.into_iter()
                .map(|number| {
                    number
                        .as_f64()
                        .map(|value| value as f32)
                        .filter(|value| value.is_finite())
                        .ok_or_else(|| serde::de::Error::custom("invalid embedding element"))
                })
                .collect()
        })
        .collect()
}

fn ranking_score<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<f64, D::Error> {
    serde_json::Number::deserialize(decoder)?
        .as_f64()
        .filter(|value| value.is_finite())
        .ok_or_else(|| serde::de::Error::custom("invalid ranking score"))
}
