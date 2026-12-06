use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::error::{ApiError, ApiResult};

pub(super) const MAX_CASE_BYTES: usize = 64 * 1024;
const MAX_CASES: usize = 8;

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = EvaluationSuiteCase)]
pub(super) struct Case {
    /// Unique case name. Up to 80 UTF-8 bytes.
    name: String,
    /// User-entered input text. Up to 5,000 UTF-8 bytes.
    prompt: String,
    check: Check,
}

impl Case {
    pub(super) fn into_prompt(self) -> String {
        self.prompt
    }
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(untagged)]
#[schema(as = EvaluationSuiteCheck)]
enum Check {
    Exact(Exact),
    Contains(Contains),
    Pointer(Pointer),
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = EvaluationSuiteExactCheck)]
struct Exact {
    /// Compare after trimming leading and trailing whitespace.
    exact: String,
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = EvaluationSuiteContainsCheck)]
struct Contains {
    /// Require a literal, case-sensitive substring.
    contains: String,
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = EvaluationSuitePointerCheck)]
struct Pointer {
    /// RFC 6901 JSON Pointer, including the empty pointer for the root value.
    pointer: String,
    equals: Scalar,
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(untagged)]
#[schema(as = EvaluationSuiteScalar)]
enum Scalar {
    String(String),
    Bool(bool),
    Number(f64),
    Null(()),
}

fn text_within(value: &str, max: usize) -> bool {
    value.len() <= max && !value.trim().is_empty() && !value.contains('\0')
}

fn valid_pointer(value: &str) -> bool {
    if value.is_empty() {
        return true;
    }
    if value.encode_utf16().count() > 200 || !value.starts_with('/') {
        return false;
    }
    let mut tokens = 0;
    for token in value[1..].split('/') {
        tokens += 1;
        let mut bytes = token.bytes();
        while let Some(byte) = bytes.next() {
            if byte == b'~' && !matches!(bytes.next(), Some(b'0' | b'1')) {
                return false;
            }
        }
    }
    tokens <= 16
}

pub(super) fn checked_bytes(cases: &mut [Case]) -> ApiResult<Vec<u8>> {
    if !(1..=MAX_CASES).contains(&cases.len()) {
        return Err(ApiError::BadRequest("evaluation suite needs 1 to 8 cases".into()));
    }
    let mut names = HashSet::with_capacity(cases.len());
    for (index, case) in cases.iter_mut().enumerate() {
        let valid_check = match &case.check {
            Check::Exact(value) => text_within(&value.exact, 2000),
            Check::Contains(value) => text_within(&value.contains, 2000),
            Check::Pointer(value) => valid_pointer(&value.pointer) && match &value.equals {
                Scalar::String(expected) => expected.len() <= 2000,
                Scalar::Number(expected) => expected.is_finite(),
                _ => true,
            },
        };
        if !text_within(&case.name, 80) || !text_within(&case.prompt, 5000) || !valid_check {
            return Err(ApiError::BadRequest(format!("invalid evaluation case {}", index + 1)));
        }
        case.name = case.name.trim().to_owned();
        if !names.insert(case.name.as_str()) {
            return Err(ApiError::BadRequest("evaluation suite case names must be unique".into()));
        }
    }
    let encoded = serde_json::to_vec(cases)
        .map_err(|_| ApiError::Internal("could not encode evaluation suite cases".into()))?;
    if encoded.len() > MAX_CASE_BYTES {
        return Err(ApiError::BadRequest("evaluation suite cases exceed 64 KiB".into()));
    }
    Ok(encoded)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn check_contract_keeps_a_scalar_and_validates_escapes() {
        let cases = r#"[{"name":" Match ","prompt":"Question","check":{"pointer":"/a~1b/~0/0","equals":null}}]"#;
        let mut cases: Vec<Case> = serde_json::from_str(cases).unwrap();
        let encoded = String::from_utf8(checked_bytes(&mut cases).unwrap()).unwrap();
        assert!(encoded.contains(r#""name":"Match""#));
        assert!(encoded.contains(r#""equals":null"#));
        assert!(!valid_pointer("/x~2y"));
        assert!(!valid_pointer("/x~"));
        assert!(!valid_pointer(&"/x".repeat(17)));
        assert!(serde_json::from_str::<Check>(r#"{"pointer":"/x","equals":[1]}"#).is_err());
        assert!(serde_json::from_str::<Check>(r#"{"exact":"yes","contains":"yes"}"#).is_err());
    }
}
