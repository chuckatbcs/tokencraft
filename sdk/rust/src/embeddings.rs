use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};

use crate::Provider;

#[derive(Clone, Copy, Debug, Default)]
pub struct CompatibleInferenceOptions<'a> {
    /// Reuse for retries to retain the original native receipt.
    pub idempotency_key: Option<&'a str>,
    pub client_ref: Option<&'a str>,
    pub webhook_subscription_id: Option<&'a str>,
    pub max_cost_nanos: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct CompatibleInferenceReceipt {
    pub request_id: String,
    pub location: String,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct InferenceProviderSelection {
    /// A list containing one required provider.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub only: Option<Vec<Provider>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub order: Option<Vec<Provider>>,
}

#[derive(Clone, Debug, Serialize)]
pub struct EmbeddingRequest {
    pub model: String,
    pub input: EmbeddingInput,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dimensions: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub encoding_format: Option<EmbeddingEncoding>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<InferenceProviderSelection>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(untagged)]
pub enum EmbeddingInput {
    Text(String),
    Texts(Vec<String>),
}

#[derive(Clone, Copy, Debug, Default, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EmbeddingEncoding {
    #[default]
    Float,
    Base64,
}

#[derive(Clone, Debug, Deserialize)]
pub struct EmbeddingList {
    pub object: String,
    pub model: String,
    pub data: Vec<Embedding>,
    pub usage: Option<EmbeddingUsage>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Embedding {
    pub object: String,
    pub index: usize,
    pub embedding: EmbeddingVector,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(untagged)]
pub enum EmbeddingVector {
    Float(#[serde(deserialize_with = "number_vector")] Vec<f32>),
    /// Standard base64 for a little-endian float32 vector.
    Base64(String),
}

#[derive(Clone, Debug, Deserialize)]
pub struct EmbeddingUsage {
    pub prompt_tokens: u32,
    pub total_tokens: u32,
}

#[derive(Clone, Debug)]
pub struct EmbeddingResult {
    pub embeddings: EmbeddingList,
    pub receipt: CompatibleInferenceReceipt,
}

impl EmbeddingList {
    pub(super) fn matches(&self, input: &EmbeddingRequest) -> bool {
        let count = match &input.input {
            EmbeddingInput::Text(_) => 1,
            EmbeddingInput::Texts(items) => items.len(),
        };
        if self.object != "list" || self.model.is_empty() || !(1..=64).contains(&count)
            || self.data.len() != count
            || self.usage.as_ref().is_some_and(|usage| usage.prompt_tokens != usage.total_tokens)
        {
            return false;
        }
        let mut dimensions = input.dimensions.map(usize::from);
        self.data.iter().enumerate().all(|(index, item)| {
            let size = item.embedding.valid_dimensions(input.encoding_format.unwrap_or_default());
            item.object == "embedding" && item.index == index && size.is_some_and(|size| {
                *dimensions.get_or_insert(size) == size
            })
        })
    }
}

impl EmbeddingVector {
    fn valid_dimensions(&self, encoding: EmbeddingEncoding) -> Option<usize> {
        let count = match (self, encoding) {
            (Self::Float(values), EmbeddingEncoding::Float) => values.len(),
            (Self::Base64(value), EmbeddingEncoding::Base64) if value.len() <= 21_848 => {
                let bytes = STANDARD.decode(value).ok()?;
                let (floats, remainder) = bytes.as_chunks::<4>();
                if !remainder.is_empty() || floats.iter().any(|bytes| !f32::from_le_bytes(*bytes).is_finite()) {
                    return None;
                }
                floats.len()
            }
            _ => return None,
        };
        (1..=4096).contains(&count).then_some(count)
    }
}

fn number_vector<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<Vec<f32>, D::Error> {
    Vec::<serde_json::Number>::deserialize(decoder)?.into_iter().map(|value| {
        value.as_f64().map(|value| value as f32).filter(|value| value.is_finite())
            .ok_or_else(|| serde::de::Error::custom("invalid embedding element"))
    }).collect()
}
