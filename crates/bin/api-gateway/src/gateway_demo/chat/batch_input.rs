use axum::http::HeaderMap;
use serde::{de, Deserialize, Deserializer, Serialize};
use serde_json::{value::RawValue, Value};

use crate::gateway_demo::{request_metadata::RequestMetadata, requests::CompatibleAdmission};
use super::{AdmissionInput, ChatRequest};

#[derive(Serialize)]
#[serde(transparent)]
pub(in crate::gateway_demo) struct RowBody {
    value: Value,
    #[serde(skip)]
    pub(in crate::gateway_demo) ambiguous_metadata: bool,
}

impl RowBody {
    pub(in crate::gateway_demo) fn evaluation_fields(&self) -> Option<(&str, &str, u64)> {
        let body = self.value.as_object()?;
        if body.len() != 3 {
            return None;
        }
        let model = body.get("model")?.as_str()?;
        let max_tokens = body.get("max_completion_tokens")?.as_u64()?;
        let [message] = body.get("messages")?.as_array()?.as_slice() else { return None };
        let message = message.as_object()?;
        if message.len() != 2 || message.get("role")?.as_str()? != "user" {
            return None;
        }
        Some((model, message.get("content")?.as_str()?, max_tokens))
    }
}

impl<'de> Deserialize<'de> for RowBody {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        #[derive(Deserialize)]
        struct Labels {
            #[serde(rename = "metadata")]
            _labels: Option<RequestMetadata>,
        }

        let raw = Box::<RawValue>::deserialize(deserializer)?;
        let value: Value = serde_json::from_str(raw.get()).map_err(de::Error::custom)?;
        // The normalized body preserves the batch fingerprint and existing row validation.
        // Check for invalid metadata that would appear valid after duplicate keys collapse.
        let ambiguous_metadata = value.get("metadata").is_some_and(|labels| {
            serde_json::from_str::<Labels>(raw.get()).is_err()
                && serde_json::from_value::<Option<RequestMetadata>>(labels.clone()).is_ok()
        });
        Ok(Self { value, ambiguous_metadata })
    }
}

pub(in crate::gateway_demo) fn admission(
    row: RowBody,
    headers: &HeaderMap,
    client_ref: Option<&str>,
) -> Result<(AdmissionInput, CompatibleAdmission), &'static str> {
    let body = row.value;
    if body.get("session_id").is_some() {
        return Err("session_affinity_unsupported");
    }
    if body.get("response_healing").is_some() {
        return Err("response_healing_unsupported");
    }
    if body.get("context_compression").is_some() {
        return Err("context_compression_unsupported");
    }
    if body.get("tool_result_max_bytes").is_some() {
        return Err("tool_result_max_bytes_unsupported");
    }
    if row.ambiguous_metadata {
        return Err("invalid_request");
    }
    let mut body: ChatRequest = serde_json::from_value(body).map_err(|_| "invalid_request")?;
    if body.stream == Some(true) || body.stream_options.is_some() {
        return Err("streaming_unsupported");
    }
    if body.models.is_some() || body.model.starts_with("@preset/") || body.model == super::auto_code::MODEL {
        return Err("batch_requires_model");
    }
    if !body.tools.is_empty()
        || body.tool_choice.is_some()
        || body.parallel_tool_calls.is_some()
        || !body.modalities.is_empty()
        || body.audio.is_some()
        || !body.messages.iter().all(|message| message.is_text_only())
    {
        return Err("batch_requires_text");
    }
    let metadata = body.metadata.take().unwrap_or_default();
    let admission = body.into_admission(headers, client_ref.map(str::to_owned))
        .map_err(|error| error.batch_code())?;
    Ok((admission, CompatibleAdmission { metadata, ..CompatibleAdmission::default() }))
}
