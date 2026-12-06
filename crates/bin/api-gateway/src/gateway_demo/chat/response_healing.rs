use std::{collections::BTreeSet, fmt};

use axum::http::HeaderValue;
use serde::de::{self, MapAccess, SeqAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

use super::super::chat_input::ResponseFormat;

pub(crate) const HEADER: &str = "tokencraft-response-healing";
const MAX_SCHEMA_CHECKS: usize = 32_768;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ChatResponseHealingOutcome)]
pub(in crate::gateway_demo) enum Outcome {
    Unchanged,
    Repaired,
    Skipped,
    Unrepairable,
}

impl Outcome {
    pub(in crate::gateway_demo) fn as_str(self) -> &'static str {
        match self {
            Self::Unchanged => "unchanged",
            Self::Repaired => "repaired",
            Self::Skipped => "skipped",
            Self::Unrepairable => "unrepairable",
        }
    }

    pub(in crate::gateway_demo) fn parse(value: &str) -> Option<Self> {
        match value {
            "unchanged" => Some(Self::Unchanged),
            "repaired" => Some(Self::Repaired),
            "skipped" => Some(Self::Skipped),
            "unrepairable" => Some(Self::Unrepairable),
            _ => None,
        }
    }

    pub(super) fn header(self) -> HeaderValue {
        HeaderValue::from_static(self.as_str())
    }
}

/// Propose a syntax-only repair. The original provider text is already bounded by chat transport.
pub(in crate::gateway_demo) fn repair(text: &str, format: &ResponseFormat) -> Option<String> {
    let inner = whole_fence(text).unwrap_or(text);
    let candidate = remove_trailing_commas(inner)?;
    if candidate == text {
        return None;
    }
    let value = serde_json::from_str::<Value>(&candidate).ok()?;
    if !unique_object_keys(&candidate) {
        return None;
    }
    let accepted = match format {
        ResponseFormat::JsonObject => value.is_object(),
        ResponseFormat::JsonSchema { json_schema } => {
            let mut budget = MAX_SCHEMA_CHECKS;
            schema_accepts(&json_schema.schema, &value, &mut budget)
        }
        ResponseFormat::Text => false,
    };
    accepted.then_some(candidate)
}

fn whole_fence(text: &str) -> Option<&str> {
    let (opening, rest) = text.trim_matches([' ', '\t', '\r', '\n']).split_once('\n')?;
    let opening = opening.trim_end_matches([' ', '\t', '\r']);
    if opening != "```" && !opening.eq_ignore_ascii_case("```json") {
        return None;
    }
    let (inner, closing) = rest.rsplit_once('\n')?;
    (closing == "```").then_some(inner.trim_matches([' ', '\t', '\r', '\n']))
}

fn remove_trailing_commas(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut result = Vec::with_capacity(bytes.len());
    let mut in_string = false;
    let mut escaped = false;
    let mut previous = None;
    for (index, &byte) in bytes.iter().enumerate() {
        let trailing = !in_string && byte == b','
            && previous.is_some_and(|previous| !matches!(previous, b'{' | b'[' | b',' | b':'))
            && matches!(bytes[index + 1..].iter().copied().find(|byte| !json_space(*byte)), Some(b'}' | b']'));
        if !trailing {
            result.push(byte);
        }
        if !json_space(byte) {
            previous = Some(byte);
        }
        if escaped {
            escaped = false;
        } else if in_string && byte == b'\\' {
            escaped = true;
        } else if byte == b'"' {
            in_string = !in_string;
        }
    }
    String::from_utf8(result).ok()
}

fn json_space(byte: u8) -> bool {
    matches!(byte, b' ' | b'\t' | b'\r' | b'\n')
}

fn spend(budget: &mut usize) -> bool {
    let Some(remaining) = budget.checked_sub(1) else { return false };
    *budget = remaining;
    true
}

pub(super) fn unique_object_keys(text: &str) -> bool {
    serde_json::from_str::<UniqueObjectKeys>(text).is_ok()
}

/// Reuse structural validation only when every schema branch is understood by the gateway.
pub(super) fn check_tool_schema(schema: &Value, value: &Value) -> Option<bool> {
    let mut remaining = MAX_SCHEMA_CHECKS;
    let mut integer_used = false;
    if !tool_schema_supported(schema, &mut remaining, &mut integer_used)
        || (integer_used && contains_floating_number(value))
    {
        return None;
    }
    let mut remaining = MAX_SCHEMA_CHECKS;
    let valid = schema_accepts(schema, value, &mut remaining);
    (remaining > 0).then_some(valid)
}

fn tool_schema_supported(schema: &Value, budget: &mut usize, integer_used: &mut bool) -> bool {
    if !spend(budget) {
        return false;
    }
    schema.is_boolean() || schema.as_object().is_some_and(|keywords| {
        keywords.iter().all(|(keyword, rule)| {
            if !spend(budget) {
                return false;
            }
            match keyword.as_str() {
                "type" => {
                    let types = rule.as_array().map(Vec::as_slice).unwrap_or_else(|| std::slice::from_ref(rule));
                    !types.is_empty() && types.iter().all(|kind| match kind.as_str() {
                        Some("integer") => { *integer_used = true; true }
                        Some("object" | "array" | "string" | "boolean" | "number" | "null") => true,
                        _ => false,
                    })
                }
                "properties" => rule.as_object().is_some_and(|properties| {
                    properties.values().all(|property| tool_schema_supported(property, budget, integer_used))
                }),
                "required" => rule.as_array().is_some_and(|keys| keys.iter().all(Value::is_string)),
                "additionalProperties" | "items" => tool_schema_supported(rule, budget, integer_used),
                "enum" => rule.as_array().is_some_and(|variants| {
                    !variants.is_empty() && variants.iter().all(|variant| variant.is_string() || variant.is_boolean() || variant.is_null())
                }),
                "title" | "description" => rule.is_string(),
                _ => false,
            }
        })
    })
}

fn contains_floating_number(value: &Value) -> bool {
    match value {
        Value::Number(number) => number.is_f64(),
        Value::Object(object) => object.values().any(contains_floating_number),
        Value::Array(array) => array.iter().any(contains_floating_number),
        _ => false,
    }
}

/// Validate the structural keywords handled here. An unsupported applicable keyword fails closed.
fn schema_accepts(schema: &Value, value: &Value, budget: &mut usize) -> bool {
    if !spend(budget) {
        return false;
    }
    if let Some(boolean) = schema.as_bool() {
        return boolean;
    }
    let Some(schema) = schema.as_object() else { return false };
    let object = value.as_object();
    schema.iter().all(|(keyword, rule)| {
        if !spend(budget) {
            return false;
        }
        match keyword.as_str() {
            "type" => type_accepts(rule, value),
            "properties" => rule.as_object().is_some_and(|properties| {
                properties.iter().all(|(name, property)| {
                    spend(budget) && object.and_then(|object| object.get(name))
                        .is_none_or(|field| schema_accepts(property, field, budget))
                })
            }),
            "required" => rule.as_array().is_some_and(|keys| keys.iter().all(|key| {
                spend(budget) && key.as_str().is_some_and(|name| object.is_none_or(|object| object.contains_key(name)))
            })),
            "additionalProperties" => (rule.is_boolean() || rule.is_object()) && object.is_none_or(|object| {
                let declared = schema.get("properties").and_then(Value::as_object);
                object.iter().all(|(name, field)| {
                    spend(budget) && (declared.is_some_and(|properties| properties.contains_key(name))
                        || schema_accepts(rule, field, budget))
                })
            }),
            "items" => (rule.is_boolean() || rule.is_object()) && value.as_array().is_none_or(|items| {
                items.iter().all(|item| schema_accepts(rule, item, budget))
            }),
            "enum" => rule.as_array().is_some_and(|variants| {
                !variants.is_empty() && variants.iter().all(|variant| {
                    spend(budget) && (variant.is_string() || variant.is_boolean() || variant.is_null())
                }) && variants.contains(value)
            }),
            "title" | "description" => rule.is_string(),
            _ => false,
        }
    })
}

fn type_accepts(rule: &Value, value: &Value) -> bool {
    let types = rule.as_array().map(Vec::as_slice).unwrap_or_else(|| std::slice::from_ref(rule));
    let mut any = false;
    for kind in types {
        any |= match kind.as_str() {
            Some("object") => value.is_object(),
            Some("array") => value.is_array(),
            Some("string") => value.is_string(),
            Some("boolean") => value.is_boolean(),
            Some("integer") => value.is_i64() || value.is_u64(),
            Some("number") => value.is_number(),
            Some("null") => value.is_null(),
            _ => return false,
        };
    }
    any
}

/// A repaired object must not rely on a parser's choice between duplicate keys.
struct UniqueObjectKeys;

impl<'de> Deserialize<'de> for UniqueObjectKeys {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        deserializer.deserialize_any(Self)
    }
}

impl<'de> Visitor<'de> for UniqueObjectKeys {
    type Value = Self;

    fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str("JSON without duplicate object keys")
    }

    fn visit_i64<E>(self, _: i64) -> Result<Self, E> { Ok(self) }
    fn visit_u64<E>(self, _: u64) -> Result<Self, E> { Ok(self) }
    fn visit_f64<E>(self, _: f64) -> Result<Self, E> { Ok(self) }
    fn visit_bool<E>(self, _: bool) -> Result<Self, E> { Ok(self) }
    fn visit_str<E>(self, _: &str) -> Result<Self, E> { Ok(self) }
    fn visit_unit<E>(self) -> Result<Self, E> { Ok(self) }

    fn visit_seq<A: SeqAccess<'de>>(self, mut sequence: A) -> Result<Self, A::Error> {
        while sequence.next_element::<Self>()?.is_some() {}
        Ok(self)
    }

    fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self, A::Error> {
        let mut keys = BTreeSet::new();
        while let Some(key) = map.next_key::<String>()? {
            if !keys.insert(key) {
                return Err(de::Error::custom("duplicate object key"));
            }
            map.next_value::<Self>()?;
        }
        Ok(self)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gateway_demo::chat_input::OutputSchema;
    use serde_json::json;

    #[test]
    fn repairs_a_whole_fence_and_commas_without_changing_values() {
        assert_eq!(
            repair("```JSON\r\n{\"text\":\"comma, } and \\\"\",\"array\":[1,2,],}\r\n```", &ResponseFormat::JsonObject),
            Some(r#"{"text":"comma, } and \"","array":[1,2]}"#.into()),
        );
        for text in [r#" {"x":true} "#, "prose\n```json\n{}\n```", "```\n{}\n```\nmore", "{,}",
                     r#"{"x":[1,,]}"#, r#"{"x":1,"x":2,}"#, r#"{"x":1"#, "[1,]"] {
            assert_eq!(repair(text, &ResponseFormat::JsonObject), None, "{text}");
        }
    }

    #[test]
    fn schema_repair_requires_declared_types_and_required_properties() {
        let format = ResponseFormat::JsonSchema { json_schema: OutputSchema {
            name: "typed".into(), description: None, strict: Some(true),
            schema: json!({"type":"object", "properties":{"x":{"type":"integer"}},
                           "required":["x"], "additionalProperties":false}),
        } };
        assert_eq!(repair(r#"{"x":1,}"#, &format), Some(r#"{"x":1}"#.into()));
        for text in ["```json\n{}\n```", r#"{"x":"1",}"#, r#"{"x":1,"extra":true,}"#] {
            assert_eq!(repair(text, &format), None);
        }
    }

    #[test]
    fn unsupported_schema_keywords_fail_closed() {
        for schema in [json!({"$ref":"file:///synthetic.json"}), json!({"minimum":2})] {
            let format = ResponseFormat::JsonSchema { json_schema: OutputSchema {
                name: "typed".into(), description: None, strict: Some(true), schema,
            } };
            assert_eq!(repair("```json\n1\n```", &format), None);
        }
    }
}
