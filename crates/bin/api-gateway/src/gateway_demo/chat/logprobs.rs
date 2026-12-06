use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use utoipa::ToSchema;

const MAX_TOKEN_BYTES: usize = 1024;
const MAX_TOKEN_COUNT: usize = 4096;
const MAX_EVIDENCE_BYTES: usize = 256 * 1024;

/// Provider-reported log probabilities for generated text tokens.
#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[schema(as = ChatLogprobs)]
pub(in crate::gateway_demo) struct Logprobs {
    content: Vec<Token>,
}

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[schema(as = ChatTokenLogprob)]
struct Token {
    token: String,
    logprob: f64,
    bytes: Option<Vec<u8>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(max_items = 20)]
    top_logprobs: Option<Vec<Alternative>>,
}

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[schema(as = ChatTopLogprob)]
struct Alternative {
    token: String,
    logprob: f64,
    bytes: Option<Vec<u8>>,
}

fn valid_score(token: &str, logprob: f64, bytes: Option<&[u8]>) -> bool {
    token.len() <= MAX_TOKEN_BYTES
        && logprob.is_finite() && logprob <= 0.0
        && bytes.is_none_or(|value| value.len() <= MAX_TOKEN_BYTES)
}

pub(in crate::gateway_demo) fn read(raw: &RawValue, top_limit: Option<u8>) -> Option<Logprobs> {
    if raw.get().len() > MAX_EVIDENCE_BYTES {
        return None;
    }
    let evidence: Logprobs = serde_json::from_str(raw.get()).ok()?;
    if evidence.content.is_empty() || evidence.content.len() > MAX_TOKEN_COUNT
        || evidence.content.iter().any(|token| {
            !valid_score(&token.token, token.logprob, token.bytes.as_deref())
                || token.top_logprobs.as_ref().is_some_and(|top| {
                    top.len() > usize::from(top_limit.unwrap_or(0))
                        || top.iter().any(|entry| !valid_score(&entry.token, entry.logprob, entry.bytes.as_deref()))
                })
        })
    {
        return None;
    }
    (serde_json::to_vec(&evidence).ok()?.len() <= MAX_EVIDENCE_BYTES).then_some(evidence)
}

#[derive(Default)]
pub(in crate::gateway_demo) struct StreamEvidence {
    content: Vec<Token>,
    total_tokens: usize,
    total_bytes: usize,
    gap: bool,
}

impl StreamEvidence {
    pub(in crate::gateway_demo) fn append(
        &mut self,
        raw: Option<&RawValue>,
        top_limit: Option<u8>,
        has_text: bool,
    ) -> Option<Logprobs> {
        let evidence = raw.and_then(|raw| read(raw, top_limit)).and_then(|evidence| {
            let tokens = self.total_tokens + evidence.content.len();
            let size = self.total_bytes + serde_json::to_vec(&evidence).ok()?.len();
            if tokens > MAX_TOKEN_COUNT || size > MAX_EVIDENCE_BYTES {
                return None;
            }
            self.total_tokens = tokens;
            self.total_bytes = size;
            Some(evidence)
        });
        match &evidence {
            Some(evidence) if !self.gap => self.content.extend(evidence.content.iter().cloned()),
            None if has_text => {
                self.gap = true;
                self.content.clear();
            }
            _ => {}
        }
        evidence
    }

    pub(in crate::gateway_demo) fn finish(self) -> Option<Logprobs> {
        (!self.gap && !self.content.is_empty()).then_some(Logprobs { content: self.content })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw(value: &str) -> Box<RawValue> {
        RawValue::from_string(value.into()).unwrap()
    }

    #[test]
    fn caps_and_checks_provider_evidence_without_rewriting_it() {
        let valid = raw(r#"{"content":[{"token":"hi","logprob":-0.5,"bytes":[104,105],
            "top_logprobs":[{"token":"hi","logprob":-0.5,"bytes":null}]}]}"#);
        let evidence = read(&valid, Some(1)).unwrap();
        assert_eq!(evidence.content[0].logprob, -0.5);
        assert_eq!(evidence.content[0].bytes.as_deref(), Some(&[104, 105][..]));
        assert!(read(&valid, Some(0)).is_none());
        for invalid in [
            r#"{"content":[{"token":"hi","logprob":1}]}"#,
            r#"{"content":[{"token":"hi","logprob":-1e999}]}"#,
            r#"{"content":[{"token":"hi","logprob":0,"bytes":[256]}]}"#,
        ] {
            assert!(read(&raw(invalid), None).is_none());
        }
        let oversize = raw(&format!(r#"{{"content":[{{"token":"{}","logprob":0}}]}}"#, "x".repeat(MAX_TOKEN_BYTES + 1)));
        assert!(read(&oversize, None).is_none());
    }

    #[test]
    fn a_stream_retains_only_complete_aggregate_evidence() {
        let evidence = raw(r#"{"content":[{"token":"hi","logprob":0}]}"#);
        let mut stream = StreamEvidence::default();
        assert!(stream.append(Some(&evidence), None, true).is_some());
        assert!(stream.append(None, None, true).is_none());
        assert!(stream.append(Some(&evidence), None, true).is_some());
        assert!(stream.finish().is_none());
        let mut stream = StreamEvidence::default();
        assert!(stream.append(Some(&evidence), None, true).is_some());
        assert!(stream.finish().is_some());
    }
}
