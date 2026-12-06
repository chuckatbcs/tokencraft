use db_queries::gateway_requests::RequestScope;
use serde::{Deserialize, Serialize};
use serde_json::{value::RawValue, Value};

use super::super::{
    chat_input::{ChatParameters, ChatResult},
    providers::ProviderRuntime,
};

pub(in crate::gateway_demo) const MINIMUM_SAMPLES: i64 = 20;

#[derive(Clone, Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[schema(as = ToolQualityEvidence)]
pub(in crate::gateway_demo) struct Evidence {
    pub samples: i64,
    pub valid: i64,
    pub malformed_arguments: i64,
    pub unknown_tool: i64,
    pub contract_violation: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub valid_bps: Option<i64>,
}

impl Evidence {
    pub(in crate::gateway_demo) fn from_counts(
        valid: i64, malformed_arguments: i64, unknown_tool: i64, contract_violation: i64,
    ) -> Option<Self> {
        let samples = valid + malformed_arguments + unknown_tool + contract_violation;
        if samples == 0 {
            return None;
        }
        let valid_bps = (samples >= MINIMUM_SAMPLES).then(|| valid * 10_000 / samples);
        Some(Self { samples, valid, malformed_arguments, unknown_tool, contract_violation, valid_bps })
    }
}

/// One attributable terminal reply, independent of its delivery or billing outcome.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::gateway_demo) enum Outcome {
    Valid,
    MalformedArguments,
    UnknownTool,
    ContractViolation,
}

#[derive(Clone, Copy)]
pub(super) enum ArgumentCheck {
    Valid,
    Malformed,
    DuplicateKey,
    NotObject,
    SchemaMismatch,
    Unrepresentable,
    UnsupportedSchema,
}

pub(super) fn parse_arguments(text: &str) -> Result<Value, ArgumentCheck> {
    if serde_json::from_str::<Box<RawValue>>(text).is_err() {
        return Err(ArgumentCheck::Malformed);
    }
    let Ok(value) = serde_json::from_str::<Value>(text) else {
        return Err(ArgumentCheck::Unrepresentable);
    };
    if !super::response_healing::unique_object_keys(text) {
        return Err(ArgumentCheck::DuplicateKey);
    }
    if !value.is_object() {
        return Err(ArgumentCheck::NotObject);
    }
    Ok(value)
}

pub(super) fn check_arguments(value: &Value, schema: Option<&Value>) -> ArgumentCheck {
    match schema.map(|schema| super::response_healing::check_tool_schema(schema, value)) {
        None | Some(Some(true)) => ArgumentCheck::Valid,
        Some(Some(false)) => ArgumentCheck::SchemaMismatch,
        Some(None) => ArgumentCheck::UnsupportedSchema,
    }
}

impl Outcome {
    pub(in crate::gateway_demo) fn as_str(self) -> &'static str {
        match self {
            Self::Valid => "valid",
            Self::MalformedArguments => "malformed_arguments",
            Self::UnknownTool => "unknown_tool",
            Self::ContractViolation => "contract_violation",
        }
    }
}

/// Keep steering isolated to this caller's exact tool contract and tenancy.
pub(in crate::gateway_demo) fn cohort(
    runtime: &ProviderRuntime,
    scope: RequestScope<'_>,
    parameters: &ChatParameters,
) -> Option<String> {
    if parameters.tools.is_empty() {
        return None;
    }
    let bytes = serde_json::to_vec(&(
        "tool_quality_v1", scope.account, scope.project, scope.client_ref, parameters,
    )).ok()?;
    Some(runtime.payloads.fingerprint(&bytes))
}

pub(in crate::gateway_demo) fn classify(parameters: &ChatParameters, result: &ChatResult) -> Option<Outcome> {
    if parameters.tools.is_empty() {
        return None;
    }
    match result.finish_reason.as_deref() {
        Some("stop") if result.tool_calls.is_empty() => {
            return parameters.requires_tool().then_some(Outcome::ContractViolation);
        }
        Some("tool_calls") if !result.tool_calls.is_empty() => {}
        _ => return None,
    }
    let mut seen = std::collections::BTreeSet::new();
    if !result.tool_calls.iter().all(|call| seen.insert(&call.id)) {
        return None;
    }
    let mut definitions = Vec::with_capacity(result.tool_calls.len());
    for call in &result.tool_calls {
        let Some(tool) = parameters.tools.iter().find(|tool| tool.function.name == call.function.name) else {
            return Some(Outcome::UnknownTool);
        };
        definitions.push(&tool.function);
    }
    if (result.tool_calls.len() > 1 && parameters.parallel_tool_calls == Some(false))
        || !definitions.iter().all(|tool| parameters.allows_tool(&tool.name))
    {
        return Some(Outcome::ContractViolation);
    }
    let mut schema_unverified = false;
    for (call, tool) in result.tool_calls.iter().zip(definitions) {
        let arguments = parse_arguments(&call.function.arguments)
            .map(|value| check_arguments(&value, tool.parameters.as_ref()))
            .unwrap_or_else(|failure| failure);
        match arguments {
            ArgumentCheck::Valid => {}
            ArgumentCheck::Malformed => return Some(Outcome::MalformedArguments),
            ArgumentCheck::DuplicateKey | ArgumentCheck::Unrepresentable => return None,
            ArgumentCheck::UnsupportedSchema => schema_unverified = true,
            ArgumentCheck::NotObject | ArgumentCheck::SchemaMismatch => return Some(Outcome::ContractViolation),
        }
    }
    (!schema_unverified).then_some(Outcome::Valid)
}
