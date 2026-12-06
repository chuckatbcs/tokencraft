use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

use super::quote::{Reason, Workload};

const MAX_INPUT_TOKENS: u32 = 128_000;
const MAX_OUTPUT_TOKENS: u32 = 64_000;

pub(super) fn valid_bounds(input: u32, output: u32) -> bool {
    (1..=MAX_INPUT_TOKENS).contains(&input) && (1..=MAX_OUTPUT_TOKENS).contains(&output)
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ChatLimits {
    /// Maximum total input and completion tokens supported by this offer.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(minimum = 1)]
    context_length: Option<u32>,
    /// Maximum requested completion tokens supported by this offer.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(minimum = 1)]
    max_completion_tokens: Option<u32>,
}

impl ChatLimits {
    pub(super) fn context_length(self) -> Option<u32> {
        self.context_length
    }

    pub(super) fn max_completion_tokens(self) -> Option<u32> {
        self.max_completion_tokens
    }

    pub(super) fn valid(self) -> bool {
        (self.context_length.is_some() || self.max_completion_tokens.is_some())
            && self.context_length != Some(0)
            && self.max_completion_tokens != Some(0)
            && self.context_length.zip(self.max_completion_tokens).is_none_or(|(context, output)| {
                output <= context
            })
    }

    pub(super) fn exclusion(self, input: u32, output: u32) -> Option<Reason> {
        if self.max_completion_tokens.is_some_and(|limit| output > limit) {
            Some(Reason::MaxCompletionTokensExceeded)
        } else if self.context_length.is_some_and(|limit| u64::from(input) + u64::from(output) > u64::from(limit)) {
            Some(Reason::ContextLengthExceeded)
        } else {
            None
        }
    }

    pub(super) fn dispatch_rejection(self, workload: Option<&Value>) -> Option<&'static str> {
        let decoded = workload.and_then(|workload| Workload::deserialize(workload).ok());
        let Some(Workload::Text { max_input_tokens, max_output_tokens }) = decoded else {
            return Some("provider_chat_limit_unverified");
        };
        if !valid_bounds(max_input_tokens, max_output_tokens) {
            return Some("provider_chat_limit_unverified");
        }
        match self.exclusion(max_input_tokens, max_output_tokens) {
            Some(Reason::MaxCompletionTokensExceeded) => Some("provider_max_completion_tokens_exceeded"),
            Some(Reason::ContextLengthExceeded) => Some("provider_context_length_exceeded"),
            Some(_) => Some("provider_chat_limit_unverified"),
            None => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use serde_json::{from_value, json};

    use super::*;

    #[test]
    fn chat_limits_accept_independent_caps_and_include_the_exact_boundary() {
        let limits: ChatLimits = from_value(json!({"context_length": 96, "max_completion_tokens": 32})).unwrap();
        assert!(limits.valid());
        assert_eq!(limits.exclusion(64, 32), None);
        assert_eq!(limits.exclusion(65, 32), Some(Reason::ContextLengthExceeded));
        assert_eq!(limits.exclusion(1, 33), Some(Reason::MaxCompletionTokensExceeded));

        let context: ChatLimits = from_value(json!({"context_length": 96})).unwrap();
        assert!(context.valid());
        assert_eq!(context.exclusion(31, 65), None);
        let completion: ChatLimits = from_value(json!({"max_completion_tokens": 32})).unwrap();
        assert!(completion.valid());
        assert_eq!(completion.exclusion(128_000, 32), None);

        for invalid in [json!({}), json!({"context_length": 0}), json!({"max_completion_tokens": 0}),
            json!({"context_length": 32, "max_completion_tokens": 33})] {
            assert!(!from_value::<ChatLimits>(invalid).unwrap().valid());
        }
    }

    #[test]
    fn scheduled_chat_uses_the_admitted_token_bounds() {
        let tightened: ChatLimits = from_value(json!({"context_length": 90})).unwrap();
        let stored = |input| json!({"kind": "text", "max_input_tokens": input, "max_output_tokens": 16});
        assert_eq!(tightened.dispatch_rejection(Some(&stored(74))), None);
        assert_eq!(tightened.dispatch_rejection(Some(&stored(75))), Some("provider_context_length_exceeded"));
        assert_eq!(tightened.dispatch_rejection(Some(&stored(0))), Some("provider_chat_limit_unverified"));
        assert_eq!(tightened.dispatch_rejection(Some(&json!({}))), Some("provider_chat_limit_unverified"));
        assert_eq!(tightened.dispatch_rejection(None), Some("provider_chat_limit_unverified"));
    }
}
