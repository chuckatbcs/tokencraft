use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json, value::RawValue};
use utoipa::ToSchema;

use super::{MAX_INPUT_BYTES, schema::{ExtractedValue, named_fields}};
use super::super::{chat_input::Message, outbound_chat_policy::Rules};

const MAX_EXCERPT_BYTES: usize = 256;

#[derive(Debug, PartialEq, Deserialize, Serialize, ToSchema)]
#[schema(as = ExtractionSourceSpan)]
pub(super) struct SourceSpan {
    /// Inclusive start in Unicode scalar values from the beginning of the submitted input.
    start: u16,
    /// Exclusive end in the same Unicode coordinates.
    end: u16,
    /// Exact, unique substring of the submitted input, up to 256 UTF-8 bytes.
    excerpt: String,
}

impl SourceSpan {
    fn verified(source: &str, excerpt: String) -> Option<Self> {
        if !valid_excerpt(&excerpt) {
            return None;
        }
        let byte = source.find(&excerpt)?;
        // Check from the next character so overlapping matches are ambiguous too.
        let next = byte + excerpt.chars().next()?.len_utf8();
        if source[next..].contains(&excerpt) {
            return None;
        }
        let start = u16::try_from(source[..byte].chars().count()).ok()?;
        let end = start.checked_add(u16::try_from(excerpt.chars().count()).ok()?)?;
        Some(Self { start, end, excerpt })
    }

    fn valid(&self) -> bool {
        valid_excerpt(&self.excerpt) && usize::from(self.end) <= MAX_INPUT_BYTES
            && self.end.checked_sub(self.start).map(usize::from) == Some(self.excerpt.chars().count())
    }
}

fn valid_excerpt(text: &str) -> bool {
    !text.trim().is_empty() && text.len() <= MAX_EXCERPT_BYTES && !text.contains('\0')
}

#[derive(Debug, PartialEq, Deserialize, Serialize, ToSchema)]
#[serde(untagged)]
#[schema(as = ExtractionFieldEvidence)]
pub(super) enum FieldEvidence {
    Span(SourceSpan),
    List(Vec<Option<SourceSpan>>),
    Null,
}

impl FieldEvidence {
    pub(super) fn matches(&self, value: &ExtractedValue) -> bool {
        match (self, value) {
            (Self::Null, ExtractedValue::Null | ExtractedValue::Scalar(_)) => true,
            (Self::Span(span), ExtractedValue::Scalar(_)) => span.valid(),
            (Self::List(spans), ExtractedValue::List(items)) => {
                spans.len() == items.len() && spans.iter().flatten().all(SourceSpan::valid)
            }
            _ => false,
        }
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum QuotedEvidence {
    Span(String),
    List(Vec<Option<String>>),
    Null,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct QuotedField<'a> {
    #[serde(borrow)]
    pub(super) value: &'a RawValue,
    quote: QuotedEvidence,
}

impl QuotedField<'_> {
    pub(super) fn verify(self, source: &str, value: &ExtractedValue) -> Option<FieldEvidence> {
        let evidence = match self.quote {
            QuotedEvidence::Span(excerpt) => FieldEvidence::Span(SourceSpan::verified(source, excerpt)?),
            QuotedEvidence::List(quotes) => FieldEvidence::List(quotes.into_iter().map(|quote| match quote {
                Some(excerpt) => SourceSpan::verified(source, excerpt).map(Some),
                None => Some(None),
            }).collect::<Option<_>>()?),
            QuotedEvidence::Null => FieldEvidence::Null,
        };
        evidence.matches(value).then_some(evidence)
    }
}

pub(super) fn quote_schema(value: Value, list: bool, max_items: usize) -> Value {
    let excerpt = json!({"type":"string","minLength":1,"maxLength":MAX_EXCERPT_BYTES});
    let quote = if list {
        json!({"type":"array","items":{"anyOf":[excerpt,{"type":"null"}]},"maxItems":max_items})
    } else {
        excerpt
    };
    json!({
        "type":"object", "properties":{"value":value,"quote":{"anyOf":[quote,{"type":"null"}]}},
        "required":["value","quote"], "additionalProperties":false,
    })
}

#[derive(Serialize)]
pub(super) struct Verified {
    pub(super) values: BTreeMap<String, ExtractedValue>,
    pub(super) source_evidence: BTreeMap<String, FieldEvidence>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Retained<'a> {
    #[serde(borrow)]
    pub(super) values: &'a RawValue,
    #[serde(deserialize_with = "named_fields")]
    pub(super) source_evidence: BTreeMap<String, FieldEvidence>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SourceDocument {
    document: String,
}

pub(super) fn document(messages: &[Message]) -> Option<String> {
    let source = serde_json::from_str::<SourceDocument>(encoded_document(messages)?).ok()?.document;
    (!source.trim().is_empty() && source.len() <= MAX_INPUT_BYTES && !source.contains('\0')).then_some(source)
}

fn encoded_document(messages: &[Message]) -> Option<&str> {
    let mut parts = messages.iter().flat_map(Message::user_text_parts);
    let source = parts.next()?;
    parts.next().is_none().then_some(source)
}

pub(in crate::gateway_demo) enum SourcePolicyError<'a> {
    Blocked(&'a str),
    Changed,
}

pub(in crate::gateway_demo) fn enforce_source_policy<'a>(
    rules: &Rules<'a>,
    messages: &mut [Message],
    exact: bool,
) -> Result<(), SourcePolicyError<'a>> {
    let original = if exact {
        Some(encoded_document(messages).ok_or(SourcePolicyError::Changed)?.to_owned())
    } else {
        None
    };
    rules.enforce(messages).map_err(SourcePolicyError::Blocked)?;
    if original.as_deref().is_some_and(|source| encoded_document(messages) != Some(source)) {
        return Err(SourcePolicyError::Changed);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evidence_checks_unicode_scalar_offsets_and_overlapping_duplicates() {
        let unicode = "🧾 Cafe\u{301} · 42";
        let span = SourceSpan::verified(unicode, "Cafe\u{301}".into()).unwrap();
        assert_eq!((span.start, span.end), (2, 7));
        assert!(SourceSpan::verified(unicode, "Café".into()).is_none());
        assert!(SourceSpan::verified("aaa", "aa".into()).is_none());
        assert!(SourceSpan::verified("42 then 42", "42".into()).is_none());
        assert!(SourceSpan::verified(unicode, "missing".into()).is_none());
    }
}
