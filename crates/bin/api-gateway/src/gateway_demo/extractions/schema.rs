use std::{collections::BTreeMap, fmt, marker::PhantomData};

use chrono::NaiveDate;
use serde::{Deserialize, Serialize, de::{self, MapAccess, Visitor}};
use serde_json::{Number, Value, json, value::RawValue};
use utoipa::ToSchema;

use super::{evidence, super::{catalog::valid_identifier, chat_input::ChatResult}};
use crate::error::{ApiError, ApiResult};

const MAX_FIELDS: usize = 16;
const MAX_HINT_BYTES: usize = 256;
const MAX_VALUE_BYTES: usize = 1024;
const MAX_ITEMS: usize = 16;
const MAX_INTEGER: i64 = 9_007_199_254_740_991;

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ExtractionScalarKind)]
enum Scalar {
    Text,
    Integer,
    Number,
    Boolean,
    Date,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ExtractionFieldKind)]
enum Kind {
    Text,
    Integer,
    Number,
    Boolean,
    Date,
    List,
}

impl Kind {
    fn scalar(self) -> Option<Scalar> {
        Some(match self {
            Self::Text => Scalar::Text,
            Self::Integer => Scalar::Integer,
            Self::Number => Scalar::Number,
            Self::Boolean => Scalar::Boolean,
            Self::Date => Scalar::Date,
            Self::List => return None,
        })
    }
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ExtractionFieldRequest)]
pub(super) struct FieldRequest {
    #[serde(rename = "type")]
    kind: Kind,
    /// Scalar item type for a list field.
    items: Option<Scalar>,
    /// A short instruction about which value to extract.
    instructions: Option<String>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ExtractionFieldSpec)]
struct FieldSpec {
    #[serde(rename = "type")]
    kind: Kind,
    #[serde(skip_serializing_if = "Option::is_none")]
    items: Option<Scalar>,
}

impl FieldSpec {
    fn valid(self) -> bool {
        (self.kind == Kind::List) == self.items.is_some()
    }

    fn json_schema(self, instructions: Option<&str>) -> Value {
        let shape = match self.items {
            Some(items) => json!({"type":"array","items":items.json_schema(),"maxItems":MAX_ITEMS}),
            None => self.kind.scalar().expect("validated field type").json_schema(),
        };
        let mut schema = json!({"anyOf":[shape, {"type":"null"}]});
        if let Some(description) = instructions {
            schema["description"] = Value::String(description.to_owned());
        }
        schema
    }

    fn value(self, value: &RawValue) -> Option<ExtractedValue> {
        let value = value.get();
        if value == "null" {
            return Some(ExtractedValue::Null);
        }
        if let Some(items) = self.items {
            let values: Vec<&RawValue> = serde_json::from_str(value).ok()?;
            if values.len() > MAX_ITEMS {
                return None;
            }
            return values.into_iter().map(|value| items.value(value.get()))
                .collect::<Option<Vec<_>>>().map(ExtractedValue::List);
        }
        self.kind.scalar()?.value(value).map(ExtractedValue::Scalar)
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(transparent)]
pub(in crate::gateway_demo) struct ExtractionFields(
    #[serde(deserialize_with = "named_fields")]
    BTreeMap<String, FieldSpec>,
);

impl ExtractionFields {
    pub(super) fn from_request(mut fields: BTreeMap<String, FieldRequest>, source_evidence: bool) -> ApiResult<(Self, Value)> {
        let mut descriptions = BTreeMap::new();
        let manifest = Self(fields.iter_mut().map(|(name, field)| {
            descriptions.insert(name.clone(), field.instructions.take());
            (name.clone(), FieldSpec { kind: field.kind, items: field.items })
        }).collect());
        if !manifest.valid() || descriptions.values().flatten().any(|hint| {
            hint.trim().is_empty() || hint.len() > MAX_HINT_BYTES || hint.contains('\0')
        }) {
            return Err(ApiError::BadRequest(
                "supply 1 to 16 named fields, scalar items only for lists, and instructions of at most 256 bytes".into(),
            ));
        }
        let properties = manifest.0.iter().map(|(name, field)| {
            let value = field.json_schema(descriptions[name].as_deref());
            let shape = if source_evidence { evidence::quote_schema(value, field.items.is_some(), MAX_ITEMS) } else { value };
            (name.clone(), shape)
        }).collect::<serde_json::Map<_, _>>();
        let schema = json!({
            "type":"object", "properties":properties, "required":manifest.0.keys().collect::<Vec<_>>(),
            "additionalProperties":false,
        });
        Ok((manifest, schema))
    }

    pub(super) fn valid(&self) -> bool {
        (1..=MAX_FIELDS).contains(&self.0.len()) && self.0.iter().all(|(name, field)| {
            valid_identifier(name) && field.valid()
        })
    }

    pub(in crate::gateway_demo) fn validate_result(&self, result: &ChatResult) -> Option<BTreeMap<String, ExtractedValue>> {
        valid_completion(result).then_some(())?;
        self.decode(&result.text)
    }

    pub(super) fn verify_evidence(&self, result: &ChatResult, source: &str) -> Option<evidence::Verified> {
        valid_completion(result).then_some(())?;
        self.verify_quotes(&result.text, source)
    }

    fn verify_quotes(&self, text: &str, source: &str) -> Option<evidence::Verified> {
        let mut quoted = self.parse_fields::<evidence::QuotedField<'_>>(text)?;
        let mut values = BTreeMap::new();
        let mut source_evidence = BTreeMap::new();
        for (name, spec) in &self.0 {
            let field = quoted.remove(name)?;
            let value = spec.value(field.value)?;
            source_evidence.insert(name.clone(), field.verify(source, &value)?);
            values.insert(name.clone(), value);
        }
        Some(evidence::Verified { values, source_evidence })
    }

    pub(super) fn decode_evidence(&self, result: &ChatResult) -> Option<evidence::Verified> {
        valid_completion(result).then_some(())?;
        let evidence::Retained { values, source_evidence } = serde_json::from_str(&result.text).ok()?;
        let values = self.decode(values.get())?;
        if values.len() != source_evidence.len()
            || values.iter().any(|(name, value)| !source_evidence.get(name).is_some_and(|proof| proof.matches(value)))
        {
            return None;
        }
        Some(evidence::Verified { values, source_evidence })
    }

    fn parse_fields<'a, T: Deserialize<'a>>(&self, text: &'a str) -> Option<BTreeMap<String, T>> {
        let mut deserializer = serde_json::Deserializer::from_str(text);
        let values = named_fields::<_, T>(&mut deserializer).ok()?;
        deserializer.end().ok()?;
        (values.len() == self.0.len()).then_some(values)
    }

    fn decode(&self, text: &str) -> Option<BTreeMap<String, ExtractedValue>> {
        let mut values = self.parse_fields::<&RawValue>(text)?;
        self.0.iter().map(|(name, field)| {
            Some((name.clone(), field.value(values.remove(name)?)?))
        }).collect()
    }
}

fn valid_completion(result: &ChatResult) -> bool {
    result.finish_reason.as_deref() == Some("stop") && result.tool_calls.is_empty()
        && result.images.is_empty() && result.audio.is_none()
}

#[derive(Debug, PartialEq, Serialize, ToSchema)]
#[serde(untagged)]
pub(in crate::gateway_demo) enum ExtractedValue {
    Scalar(ScalarValue),
    List(Vec<ScalarValue>),
    Null,
}

#[derive(Debug, PartialEq, Serialize)]
#[serde(untagged)]
pub(in crate::gateway_demo) enum ScalarValue {
    Text(String),
    Integer(i64),
    Number(Number),
    Boolean(bool),
}

impl utoipa::PartialSchema for ScalarValue {
    fn schema() -> utoipa::openapi::RefOr<utoipa::openapi::schema::Schema> {
        use utoipa::openapi::schema::{ObjectBuilder, OneOfBuilder, Type};
        OneOfBuilder::new()
            .item(ObjectBuilder::new().schema_type(Type::String))
            .item(ObjectBuilder::new().schema_type(Type::Number))
            .item(ObjectBuilder::new().schema_type(Type::Boolean))
            .into()
    }
}

impl ToSchema for ScalarValue {
    fn name() -> std::borrow::Cow<'static, str> {
        "ExtractionScalarValue".into()
    }
}

impl Scalar {
    fn json_schema(self) -> Value {
        match self {
            Self::Text => json!({"type":"string"}),
            Self::Integer => json!({"type":"integer","minimum":-MAX_INTEGER,"maximum":MAX_INTEGER}),
            Self::Number => json!({"type":"number"}),
            Self::Boolean => json!({"type":"boolean"}),
            Self::Date => json!({"type":"string","description":"Use an ISO calendar date in YYYY-MM-DD format."}),
        }
    }

    fn value(self, value: &str) -> Option<ScalarValue> {
        match self {
            Self::Text => {
                let text: String = serde_json::from_str(value).ok()?;
                (text.len() <= MAX_VALUE_BYTES && !text.contains('\0')).then_some(ScalarValue::Text(text))
            }
            Self::Date => {
                let text: String = serde_json::from_str(value).ok()?;
                if text.len() != 10 {
                    return None;
                }
                let date = NaiveDate::parse_from_str(&text, "%Y-%m-%d").ok()?;
                (date.to_string() == text).then_some(ScalarValue::Text(text))
            }
            Self::Integer => value.parse::<i64>().ok()
                .filter(|integer| (-MAX_INTEGER..=MAX_INTEGER).contains(integer)).map(ScalarValue::Integer),
            // Check the wire type before decoding an arbitrary-precision number.
            Self::Number if value.as_bytes().first().is_some_and(|byte| matches!(byte, b'-' | b'0'..=b'9')) => {
                let number: Number = serde_json::from_str(value).ok()?;
                number.as_f64().filter(|value| value.is_finite()).map(|_| ScalarValue::Number(number))
            }
            Self::Boolean => serde_json::from_str(value).ok().map(ScalarValue::Boolean),
            _ => None,
        }
    }
}

pub(in crate::gateway_demo) fn named_fields<'de, D: serde::Deserializer<'de>, V: Deserialize<'de>>(
    deserializer: D,
) -> Result<BTreeMap<String, V>, D::Error> {
    struct FieldsVisitor<V>(PhantomData<V>);

    impl<'de, V: Deserialize<'de>> Visitor<'de> for FieldsVisitor<V> {
        type Value = BTreeMap<String, V>;

        fn expecting(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
            write!(formatter, "an object with at most {MAX_FIELDS} distinct field names")
        }

        fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Self::Value, A::Error> {
            let mut fields = BTreeMap::new();
            while let Some(name) = map.next_key::<String>()? {
                if fields.len() >= MAX_FIELDS || fields.contains_key(&name) {
                    return Err(de::Error::custom("too many or duplicate extraction fields"));
                }
                fields.insert(name, map.next_value()?);
            }
            Ok(fields)
        }
    }

    deserializer.deserialize_map(FieldsVisitor(PhantomData))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_null_and_empty_lists_are_distinct_values() {
        let fields: ExtractionFields = serde_json::from_value(json!({
            "missing":{"type":"text"}, "items":{"type":"list","items":"integer"}, "flag":{"type":"boolean"},
        })).unwrap();
        let decoded = fields.decode(r#"{"missing":null,"items":[],"flag":false}"#).unwrap();
        assert_eq!(decoded["missing"], ExtractedValue::Null);
        assert_eq!(decoded["items"], ExtractedValue::List(Vec::new()));
        assert_eq!(decoded["flag"], ExtractedValue::Scalar(ScalarValue::Boolean(false)));
        for invalid in [
            r#"{"missing":null,"items":[]}"#,
            r#"{"missing":null,"items":[null],"flag":false}"#,
            r#"{"missing":null,"items":[9007199254740992],"flag":false}"#,
            r#"{"missing":null,"items":[0.0],"flag":false}"#,
            r#"{"missing":null,"items":[],"flag":"false"}"#,
            r#"{"missing":null,"items":[],"flag":false,"confidence":0.99}"#,
            r#"{"missing":null,"items":[],"flag":false,"flag":true}"#,
        ] {
            assert!(fields.decode(invalid).is_none(), "{invalid}");
        }
    }

    #[test]
    fn numbers_preserve_decimal_precision_and_require_numeric_wire_values() {
        let fields: ExtractionFields = serde_json::from_value(json!({"amount":{"type":"number"}})).unwrap();
        let source = r#"{"amount":123456789.123456789123456789}"#;
        assert_eq!(serde_json::to_string(&fields.decode(source).unwrap()).unwrap(), source);
        for invalid in [r#"{"amount":{"value":0}}"#, r#"{"amount":"0"}"#, r#"{"amount":1e400}"#] {
            assert!(fields.decode(invalid).is_none(), "{invalid}");
        }
    }

    #[test]
    fn evidence_requires_exact_field_keys_and_keeps_nulls_and_list_alignment() {
        let fields: ExtractionFields = serde_json::from_value(json!({
            "unknown":{"type":"text"}, "list":{"type":"list","items":"text"}, "price":{"type":"number"},
        })).unwrap();
        let source = "🔎 apple, exact 1.200";
        let verified = fields.verify_quotes(r#"{"unknown":{"value":null,"quote":null},
            "list":{"value":["apple","orange"],"quote":["apple",null]},"price":{"value":1.200,"quote":null}}"#, source).unwrap();
        let wire = serde_json::to_value(verified).unwrap();
        assert_eq!(wire["source_evidence"], json!({
            "unknown":null, "list":[{"start":2,"end":7,"excerpt":"apple"},null], "price":null,
        }));
        for invalid in [
            r#"{"unknown":{"value":null,"quote":"apple"},"list":{"value":[],"quote":[]},"price":{"value":1,"quote":null}}"#,
            r#"{"unknown":{"value":null,"quote":null},"list":{"value":["apple"],"quote":[]},"price":{"value":1,"quote":null}}"#,
            r#"{"unknown":{"value":null},"list":{"value":[],"quote":[]},"price":{"value":1,"quote":null}}"#,
            r#"{"unknown":{"value":null,"quote":null},"list":{"value":[],"quote":[]},"price":{"value":1,"quote":"wrong"}}"#,
        ] {
            assert!(fields.verify_quotes(invalid, source).is_none());
        }
    }
}
