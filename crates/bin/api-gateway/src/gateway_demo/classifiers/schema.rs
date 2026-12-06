use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use utoipa::ToSchema;

use super::super::{chat_input::{ChatParameters, ChatResult, OutputSchema, ResponseFormat}, extractions};
use crate::error::{ApiError, ApiResult};

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct ClassifierDimension {
    /// Between two and sixteen distinct label identifiers.
    #[schema(min_items = 2, max_items = 16)]
    labels: Vec<String>,
    /// Optional plain-language criterion for this dimension, up to 160 UTF-8 bytes.
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(transparent)]
#[schema(as = ClassifierTaxonomy)]
pub(in crate::gateway_demo) struct Taxonomy(
    #[serde(deserialize_with = "extractions::named_fields")]
    BTreeMap<String, ClassifierDimension>,
);

pub(in crate::gateway_demo) fn valid_name(value: &str) -> bool {
    (1..=40).contains(&value.len()) && value.as_bytes()[0].is_ascii_lowercase()
        && value.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-'))
}

impl Taxonomy {
    pub(super) fn validate(&self) -> ApiResult<()> {
        if !(1..=8).contains(&self.0.len()) || self.0.iter().any(|(name, dimension)| {
            !valid_name(name) || !(2..=16).contains(&dimension.labels.len())
                || dimension.labels.iter().any(|label| !valid_name(label))
                || dimension.labels.iter().collect::<BTreeSet<_>>().len() != dimension.labels.len()
                || dimension.description.as_ref().is_some_and(|text| text.trim().is_empty() || text.len() > 160 || text.contains('\0'))
        }) {
            return Err(ApiError::BadRequest("supply 1–8 named dimensions with 2–16 distinct labels each".into()));
        }
        if self.parameters().input_bound().is_none() {
            return Err(ApiError::BadRequest("classifier taxonomy exceeds the structured output budget".into()));
        }
        Ok(())
    }

    pub(super) fn parameters(&self) -> ChatParameters {
        let properties = self.0.iter().map(|(name, dimension)| {
            let mut field = json!({"type": "string", "enum": dimension.labels});
            if let Some(description) = &dimension.description {
                field["description"] = json!(description);
            }
            (name.clone(), field)
        }).collect::<serde_json::Map<_, _>>();
        ChatParameters {
            response_format: Some(ResponseFormat::JsonSchema { json_schema: OutputSchema {
                name: "tokencraft_classification".into(), description: None, strict: Some(true),
                schema: json!({"type": "object", "properties": properties,
                    "required": self.0.keys().collect::<Vec<_>>(), "additionalProperties": false}),
            } }),
            ..Default::default()
        }
    }

    pub(in crate::gateway_demo) fn labels(&self, result: &ChatResult) -> Option<Value> {
        if result.finish_reason.as_deref() != Some("stop") || !result.tool_calls.is_empty()
            || result.audio.is_some() || !result.images.is_empty() || result.text.len() > 2048
        {
            return None;
        }
        let mut decoder = serde_json::Deserializer::from_str(&result.text);
        let labels = extractions::named_fields::<_, String>(&mut decoder).ok()?;
        decoder.end().ok()?;
        if labels.len() != self.0.len() || self.0.iter().any(|(name, dimension)| {
            !labels.get(name).is_some_and(|label| dimension.labels.contains(label))
        }) {
            return None;
        }
        serde_json::to_value(labels).ok()
    }
}
