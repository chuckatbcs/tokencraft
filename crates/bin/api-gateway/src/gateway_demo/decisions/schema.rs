use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use utoipa::ToSchema;

use crate::{error::{ApiError, ApiResult}, gateway_demo::{catalog::valid_identifier, chat_input::ChatResult}};

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
#[schema(as = DecisionAnswerSpec)]
pub(in crate::gateway_demo) enum AnswerSpec {
    Choice {
        /// Distinct opaque labels. The answer must match one exactly.
        #[schema(min_items = 2, max_items = 16)]
        options: Vec<String>,
    },
    Boolean,
    Score {
        /// Inclusive integer bounds. Minimum must be smaller than maximum.
        #[schema(minimum = -10000, maximum = 10000)]
        min: i32,
        #[schema(minimum = -10000, maximum = 10000)]
        max: i32,
    },
}

#[derive(Debug, PartialEq, Serialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
#[schema(as = DecisionAnswer)]
pub(in crate::gateway_demo) enum Answer {
    Choice { value: String },
    Boolean { value: bool },
    Score { value: i32 },
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProviderAnswer {
    answer: Value,
}

impl AnswerSpec {
    pub(super) fn validate(&self) -> ApiResult<()> {
        match self {
            Self::Choice { options } => {
                let mut seen = BTreeSet::new();
                if !(2..=16).contains(&options.len()) || !options.iter().all(|option| {
                    valid_identifier(option) && seen.insert(option)
                }) {
                    return Err(ApiError::BadRequest("choice requires 2 to 16 distinct opaque identifiers".into()));
                }
            }
            Self::Score { min, max } if !(-10_000..=10_000).contains(min) || !(-10_000..=10_000).contains(max) || min >= max => {
                return Err(ApiError::BadRequest("score requires ordered integer bounds between -10000 and 10000".into()));
            }
            _ => {}
        }
        Ok(())
    }

    pub(super) fn json_schema(&self) -> Value {
        let answer = match self {
            Self::Choice { options } => json!({"type":"string", "enum":options}),
            Self::Boolean => json!({"type":"boolean"}),
            Self::Score { min, max } => json!({"type":"integer", "minimum":min, "maximum":max}),
        };
        json!({"type":"object", "properties":{"answer":answer}, "required":["answer"], "additionalProperties":false})
    }

    pub(in crate::gateway_demo) fn validate_result(&self, result: &ChatResult) -> Option<Answer> {
        if result.finish_reason.as_deref() != Some("stop") || !result.tool_calls.is_empty()
            || !result.images.is_empty() || result.audio.is_some()
        {
            return None;
        }
        self.decode(&result.text)
    }

    fn decode(&self, text: &str) -> Option<Answer> {
        if !text.trim_start().starts_with('{') {
            return None;
        }
        let ProviderAnswer { answer } = serde_json::from_str(text).ok()?;
        match self {
            Self::Choice { options } => {
                let value = answer.as_str()?;
                options.iter().any(|option| option == value).then(|| Answer::Choice { value: value.to_owned() })
            }
            Self::Boolean => answer.as_bool().map(|value| Answer::Boolean { value }),
            Self::Score { min, max } => {
                let value = i32::try_from(answer.as_i64()?).ok()?;
                (*min..=*max).contains(&value).then_some(Answer::Score { value })
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decision_answers_reject_extra_fields_duplicates_and_type_coercion() {
        let spec = AnswerSpec::Boolean;
        assert_eq!(spec.decode(r#" {"answer":false} "#), Some(Answer::Boolean { value: false }));
        for bad in ["[true]", "true", r#"{"answer":"false"}"#, r#"{"answer":true,"answer":false}"#,
                    r#"{"answer":false,"reason":"extra"}"#, "```json\n{\"answer\":false}\n```"] {
            assert_eq!(spec.decode(bad), None, "{bad}");
        }
    }

    #[test]
    fn decision_choices_and_scores_obey_declared_values() {
        let choice = AnswerSpec::Choice { options: vec!["keep".into(), "review".into()] };
        assert_eq!(choice.decode(r#"{"answer":"review"}"#), Some(Answer::Choice { value: "review".into() }));
        assert!(choice.decode(r#"{"answer":"Review"}"#).is_none());
        let score = AnswerSpec::Score { min: -2, max: 2 };
        assert_eq!(score.decode(r#"{"answer":-2}"#), Some(Answer::Score { value: -2 }));
        for bad in [r#"{"answer":3}"#, r#"{"answer":1.0}"#, r#"{"answer":true}"#] {
            assert!(score.decode(bad).is_none());
        }
    }
}
