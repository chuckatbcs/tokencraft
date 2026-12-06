//! Deterministic per-result clipping for opaque text returned by a tool.

use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;
use utoipa::ToSchema;

use super::super::chat_input::Message;

pub(crate) const HEADER: &str = "tokencraft-tool-results-truncated";
pub(super) const MIN_BYTES: u16 = 64;
pub(super) const MAX_BYTES: u16 = 4096;
const MARKER: &str = "\n[TokenCraft truncated tool result]\n";

#[derive(Clone, Copy, Debug, Serialize, Deserialize, ToSchema)]
#[schema(as = ChatToolResultClipping)]
pub(in crate::gateway_demo) struct Applied {
    pub(in crate::gateway_demo) max_bytes_per_result: u16,
    pub(in crate::gateway_demo) truncated_results: u8,
    /// UTF-8 bytes across the shortened tool results before shaping.
    pub(in crate::gateway_demo) original_bytes: u32,
    /// UTF-8 bytes across the shortened tool results as sent, including the markers.
    pub(in crate::gateway_demo) sent_bytes: u32,
}

struct Parts<'a> {
    first: &'a str,
    last: &'a str,
}

impl Parts<'_> {
    fn len(&self) -> usize {
        self.first.len() + MARKER.len() + self.last.len()
    }
}

fn parts(text: &str, cap: u16) -> Option<Parts<'_>> {
    if text.len() <= usize::from(cap) || serde_json::from_str::<&RawValue>(text).is_ok() {
        return None;
    }
    let room = usize::from(cap).checked_sub(MARKER.len())?;
    let first = text.floor_char_boundary(room / 2);
    let last = text.ceil_char_boundary(text.len() - (room - room / 2));
    Some(Parts { first: &text[..first], last: &text[last..] })
}

pub(in crate::gateway_demo) fn projected_length(text: &str, cap: u16) -> usize {
    parts(text, cap).map_or(text.len(), |parts| parts.len())
}

pub(in crate::gateway_demo) fn apply(messages: &mut [Message], cap: u16) -> Applied {
    let mut evidence = Applied { max_bytes_per_result: cap, truncated_results: 0, original_bytes: 0, sent_bytes: 0 };
    for text in messages.iter_mut().filter_map(Message::plain_tool_output_mut) {
        let Some(parts) = parts(text, cap) else { continue };
        let mut clipped = String::with_capacity(parts.len());
        clipped.push_str(parts.first);
        clipped.push_str(MARKER);
        clipped.push_str(parts.last);
        evidence.truncated_results += 1;
        evidence.original_bytes += text.len() as u32;
        evidence.sent_bytes += clipped.len() as u32;
        *text = clipped;
    }
    evidence
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway_demo::chat_input::Role;

    #[test]
    fn clips_at_unicode_boundaries_without_revising_the_result_again() {
        let original = "🧾é".repeat(30) + "ending";
        let mut messages = [
            Message::plain(Role::User, original.clone()),
            Message::tool_result("call_a".into(), original.clone()),
        ];
        let evidence = apply(&mut messages, 64);
        assert_eq!(evidence.truncated_results, 1);
        assert_eq!(evidence.original_bytes as usize, original.len());
        assert_eq!(evidence.sent_bytes as usize, projected_length(&original, 64));
        let clipped = messages[1].plain_tool_output_mut().unwrap();
        assert!(clipped.len() <= 64 && clipped.contains(MARKER) && clipped.ends_with("ending"));
        let first_pass = serde_json::to_value(&messages).unwrap();
        assert_eq!(first_pass[0]["content"], original);
        assert_eq!(first_pass[1]["tool_call_id"], "call_a");
        assert_eq!(apply(&mut messages, 64).truncated_results, 0);
        assert_eq!(serde_json::to_value(&messages).unwrap(), first_pass);
    }

    #[test]
    fn complete_json_text_and_structured_parts_keep_their_representation() {
        let json = format!(r#"{{"value":"{}"}}"#, "item ".repeat(30));
        let mut messages = [
            Message::tool_result("call_a".into(), json.clone()),
            Message::tool_result_parts("call_b".into(), vec![
                super::super::super::chat_input::ContentPart::Text { text: "item ".repeat(30) },
            ]),
        ];
        let before = serde_json::to_value(&messages).unwrap();
        assert_eq!(projected_length(&json, 64), json.len());
        assert_eq!(apply(&mut messages, 64).truncated_results, 0);
        assert_eq!(serde_json::to_value(&messages).unwrap(), before);
    }
}
