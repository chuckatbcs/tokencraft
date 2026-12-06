use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

/// Optional metadata supplied with a connector's completed image artifact.
pub(super) const HEADER: &str = "x-tokencraft-image-usage";
const MAX_COUNT: i32 = 10_000_000;
const MAX_HEADER_BYTES: usize = 512;

#[derive(Clone, Copy, Serialize, ToSchema)]
pub(crate) struct ImageTokenUsage {
    pub(super) input_tokens: i32,
    pub(super) output_tokens: i32,
    total_tokens: i32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) input_tokens_details: Option<ImageInputTokens>,
}

#[derive(Clone, Copy, Deserialize, Serialize, ToSchema)]
pub(crate) struct ImageInputTokens {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) image_tokens: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) text_tokens: Option<i32>,
}

#[derive(Deserialize)]
struct WireUsage {
    input_tokens: i32,
    output_tokens: i32,
    total_tokens: i32,
    input_tokens_details: Option<Value>,
}

impl ImageTokenUsage {
    pub(super) fn from_header(header: &[u8]) -> Option<Self> {
        if header.len() > MAX_HEADER_BYTES {
            return None;
        }
        let wire: WireUsage = serde_json::from_slice(header).ok()?;
        let total = wire.input_tokens.checked_add(wire.output_tokens)?;
        if wire.total_tokens != total {
            return None;
        }
        let details = wire.input_tokens_details.and_then(|details| serde_json::from_value(details).ok());
        Self::validated(wire.input_tokens, wire.output_tokens, total, details)
    }

    pub(super) fn recorded(input: i32, output: i32, image: Option<i32>, text: Option<i32>) -> Option<Self> {
        Self::validated(input, output, input.checked_add(output)?,
            Some(ImageInputTokens { image_tokens: image, text_tokens: text }))
    }

    fn validated(input_tokens: i32, output_tokens: i32, total_tokens: i32, details: Option<ImageInputTokens>) -> Option<Self> {
        if input_tokens < 0 || output_tokens < 0 || total_tokens > MAX_COUNT {
            return None;
        }
        let input_tokens_details = details.filter(|details| match (details.image_tokens, details.text_tokens) {
            (None, None) => false,
            (Some(a), Some(b)) => a >= 0 && b >= 0 && a.checked_add(b) == Some(input_tokens),
            (Some(count), None) | (None, Some(count)) => (0..=input_tokens).contains(&count),
        });
        Some(Self { input_tokens, output_tokens, total_tokens, input_tokens_details })
    }
}

#[cfg(test)]
mod tests {
    use super::ImageTokenUsage;

    #[test]
    fn optional_supplied_tokens_are_bounded_and_subtotals_remain_optional() {
        for raw in [
            r#"{"input_tokens":5,"output_tokens":1,"total_tokens":4}"#,
            r#"{"input_tokens":-5,"output_tokens":6,"total_tokens":1}"#,
            r#"{"input_tokens":10000000,"output_tokens":1,"total_tokens":10000001}"#,
            r#"{"input_tokens":1,"output_tokens":1.5,"total_tokens":2}"#,
            r#"{"input_tokens":0,"output_tokens":0}"#,
        ] {
            assert!(ImageTokenUsage::from_header(raw.as_bytes()).is_none(), "{raw}");
        }
        for raw in [
            r#"{"input_tokens":5,"output_tokens":1,"total_tokens":6,"input_tokens_details":{"image_tokens":2,"text_tokens":2}}"#,
            r#"{"input_tokens":5,"output_tokens":1,"total_tokens":6,"input_tokens_details":{"text_tokens":"5"}}"#,
        ] {
            let usage = ImageTokenUsage::from_header(raw.as_bytes()).unwrap();
            assert!(usage.input_tokens_details.is_none(), "{raw}");
        }
        let raw = br#"{"input_tokens":5,"output_tokens":1,"total_tokens":6,"input_tokens_details":{"image_tokens":0}}"#;
        let usage = ImageTokenUsage::from_header(raw).unwrap();
        let details = usage.input_tokens_details.unwrap();
        assert_eq!((details.image_tokens, details.text_tokens), (Some(0), None));
    }
}
