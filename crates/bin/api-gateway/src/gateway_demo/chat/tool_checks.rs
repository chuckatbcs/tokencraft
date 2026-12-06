use std::collections::{BTreeMap, BTreeSet};

use axum::{
    extract::{Query, State},
    http::{header::CACHE_CONTROL, HeaderMap, HeaderValue},
    Json,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use utoipa::ToSchema;

use super::{
    tool_quality::{check_arguments, parse_arguments, ArgumentCheck},
    CLIENT_REF,
};
use crate::{
    error::{ApiError, ApiResult, GatewayError},
    gateway_demo::{
        access::{self, GatewayCaller, Permission, ScopeQuery},
        chat_input::{
            valid_tool_label, ChatParameters, Tool, ToolCall, ToolChoice,
            MAX_TOOL_CALLS_PER_MESSAGE,
        },
    },
    state::AppState,
};

pub(in crate::gateway_demo) const MAX_BODY: usize = 128 * 1024;
const MAX_CASES: usize = 16;
const MAX_ASSERTIONS: usize = 16;

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ChatToolCheckSuite)]
pub(crate) struct Suite {
    #[schema(max_items = 32)]
    tools: Vec<Tool>,
    tool_choice: Option<ToolChoice>,
    parallel_tool_calls: Option<bool>,
    #[schema(min_items = 1, max_items = 16)]
    cases: Vec<Case>,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ChatToolCheckCase)]
struct Case {
    /// Completed assistant turn in Chat Completions tool_calls format. Use [] for a turn without calls.
    #[schema(max_items = 16)]
    tool_calls: Vec<ToolCall>,
    /// Optional expected sequence of declared function names, including [] to require no calls.
    #[schema(max_items = 16)]
    expected_tools: Option<Vec<String>>,
    /// Optional exact scalar assertions against parsed arguments in a selected call.
    #[serde(default)]
    #[schema(max_items = 16)]
    argument_checks: Vec<ScalarCheck>,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ChatToolCheckScalarAssertion)]
struct ScalarCheck {
    #[schema(maximum = 15)]
    call_index: usize,
    /// JSON Pointer into the arguments object, using ~0 for tilde and ~1 for slash.
    #[schema(max_length = 200)]
    pointer: String,
    #[schema(schema_with = scalar_value_schema)]
    equals: Value,
}

fn scalar_value_schema() -> utoipa::openapi::RefOr<utoipa::openapi::schema::Schema> {
    use utoipa::openapi::schema::{ObjectBuilder, OneOfBuilder, Type};
    OneOfBuilder::new()
        .item(ObjectBuilder::new().schema_type(Type::String))
        .item(ObjectBuilder::new().schema_type(Type::Number))
        .item(ObjectBuilder::new().schema_type(Type::Boolean))
        .item(ObjectBuilder::new().schema_type(Type::Null))
        .into()
}

impl ScalarCheck {
    fn valid(&self) -> bool {
        self.call_index < MAX_TOOL_CALLS_PER_MESSAGE
            && self.pointer.len() <= 200
            && (self.pointer.is_empty() || self.pointer.starts_with('/'))
            && self.pointer.match_indices('~').all(|(index, _)| {
                matches!(self.pointer.as_bytes().get(index + 1), Some(b'0' | b'1'))
            })
            && !self.equals.is_object()
            && !self.equals.is_array()
    }
}

#[derive(Serialize, ToSchema)]
#[schema(as = ChatToolCheckReport)]
pub(crate) struct Report {
    cases: Vec<CaseReport>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = ChatToolCheckCaseReport)]
struct CaseReport {
    status: CheckStatus,
    issues: Vec<Issue>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ChatToolCheckStatus)]
enum CheckStatus {
    Passed,
    Failed,
    Inconclusive,
}

#[derive(Serialize, ToSchema)]
#[schema(as = ChatToolCheckIssue)]
struct Issue {
    code: IssueCode,
    /// Zero-based index into tool_calls, omitted for turn-level issues.
    #[serde(skip_serializing_if = "Option::is_none")]
    call_index: Option<usize>,
    /// Zero-based index into argument_checks, when an assertion failed.
    #[serde(skip_serializing_if = "Option::is_none")]
    assertion_index: Option<usize>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ChatToolCheckIssueCode)]
enum IssueCode {
    RequiredToolMissing,
    ParallelCallsDisabled,
    UnexpectedToolSequence,
    DuplicateCallId,
    UnknownTool,
    DisallowedTool,
    MalformedArguments,
    DuplicateArgumentKey,
    ArgumentsMustBeObject,
    SchemaMismatch,
    ArgumentsUnrepresentable,
    SchemaUnverified,
    AssertionCallMissing,
    ArgumentPathMissing,
    ArgumentValueMismatch,
}

#[utoipa::path(
    post,
    path = "/v1/chat/tool-checks",
    operation_id = "checkChatToolCalls",
    tag = "chat",
    security(("project_api_key" = []), ("api_key" = []), ("session_cookie" = [])),
    params(ScopeQuery, ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Authorized client reference.")),
    request_body = Suite,
    responses(
        (status = 200, description = "One diagnostic per sample turn in the same order. Evaluates locally without inference or tool execution.", body = Report),
        (status = 400, description = "The suite exceeds a limit or contains an invalid declaration or call envelope.", body = GatewayError),
        (status = 401, description = "Authentication required.", body = GatewayError),
        (status = 403, description = "Submission permission required.", body = GatewayError),
        (status = 404, description = "Scope unavailable to this credential.", body = GatewayError),
        (status = 413, description = "Body exceeds 128 KiB."),
        (status = 415, description = "Expected application/json."),
        (status = 422, description = "Body does not match the typed suite.")
    )
)]
pub(crate) async fn check(
    State(state): State<AppState>,
    caller: GatewayCaller,
    Query(query): Query<ScopeQuery>,
    headers: HeaderMap,
    Json(suite): Json<Suite>,
) -> ApiResult<(HeaderMap, Json<Report>)> {
    let access = access::resolve(&state, caller, query, Permission::SubmitRequests).await?;
    let mut values = headers.get_all(CLIENT_REF).iter();
    let client = values
        .next()
        .map(|value| {
            value
                .to_str()
                .map_err(|_| ApiError::BadRequest("invalid client reference".into()))
        })
        .transpose()?;
    if values.next().is_some() {
        return Err(ApiError::BadRequest("expected one client reference".into()));
    }
    access.for_client(client)?;
    let report = suite.evaluate()?;
    Ok((
        HeaderMap::from_iter([(CACHE_CONTROL, HeaderValue::from_static("no-store"))]),
        Json(report),
    ))
}

impl Suite {
    fn evaluate(self) -> ApiResult<Report> {
        let parameters = ChatParameters {
            tools: self.tools,
            tool_choice: self.tool_choice,
            parallel_tool_calls: self.parallel_tool_calls,
            ..Default::default()
        };
        if let Some(name) = parameters.invalid_parameter() {
            return Err(ApiError::BadRequest(format!(
                "invalid tool check declaration: {name}"
            )));
        }
        if !(1..=MAX_CASES).contains(&self.cases.len()) {
            return Err(ApiError::BadRequest(
                "provide one through sixteen tool check cases".into(),
            ));
        }
        let declared = parameters
            .tools
            .iter()
            .map(|tool| {
                (
                    tool.function.name.as_str(),
                    tool.function.parameters.as_ref(),
                )
            })
            .collect::<BTreeMap<_, _>>();
        let cases = self.cases.into_iter().map(|case| {
            if case.tool_calls.len() > MAX_TOOL_CALLS_PER_MESSAGE || !case.tool_calls.iter().all(ToolCall::valid) {
                return Err(ApiError::BadRequest("invalid tool_calls envelope in check case".into()));
            }
            if case.expected_tools.as_ref().is_some_and(|expected| expected.len() > MAX_TOOL_CALLS_PER_MESSAGE
                || expected.iter().any(|name| !valid_tool_label(name) || !declared.contains_key(name.as_str())))
            {
                return Err(ApiError::BadRequest("expected_tools must list up to sixteen declared function names".into()));
            }
            if case.argument_checks.len() > MAX_ASSERTIONS || !case.argument_checks.iter().all(ScalarCheck::valid) {
                return Err(ApiError::BadRequest("argument_checks must contain up to sixteen valid JSON Pointer scalar assertions".into()));
            }
            Ok(evaluate_case(case, &parameters, &declared))
        }).collect::<ApiResult<_>>()?;
        Ok(Report { cases })
    }
}

fn evaluate_case(
    case: Case,
    contract: &ChatParameters,
    declared: &BTreeMap<&str, Option<&Value>>,
) -> CaseReport {
    let mut issues = Vec::new();
    let calls = &case.tool_calls;
    if calls.is_empty() && contract.requires_tool() {
        issues.push(Issue {
            code: IssueCode::RequiredToolMissing,
            call_index: None,
            assertion_index: None,
        });
    }
    if calls.len() > 1 && contract.parallel_tool_calls == Some(false) {
        issues.push(Issue {
            code: IssueCode::ParallelCallsDisabled,
            call_index: None,
            assertion_index: None,
        });
    }
    if case.expected_tools.is_some_and(|expected| {
        !expected
            .iter()
            .eq(calls.iter().map(|call| &call.function.name))
    }) {
        issues.push(Issue {
            code: IssueCode::UnexpectedToolSequence,
            call_index: None,
            assertion_index: None,
        });
    }
    let mut seen = BTreeSet::new();
    let mut arguments = vec![None; calls.len()];
    for (index, call) in calls.iter().enumerate() {
        let mut add = |code| {
            issues.push(Issue {
                code,
                call_index: Some(index),
                assertion_index: None,
            })
        };
        if !seen.insert(&call.id) {
            add(IssueCode::DuplicateCallId);
        }
        let Some(schema) = declared.get(call.function.name.as_str()) else {
            add(IssueCode::UnknownTool);
            continue;
        };
        if !contract.allows_tool(&call.function.name) {
            add(IssueCode::DisallowedTool);
        }
        let assessment = match parse_arguments(&call.function.arguments) {
            Ok(value) => {
                let assessment = check_arguments(&value, *schema);
                arguments[index] = Some(value);
                assessment
            }
            Err(failure) => failure,
        };
        let code = match assessment {
            ArgumentCheck::Valid => continue,
            ArgumentCheck::Malformed => IssueCode::MalformedArguments,
            ArgumentCheck::DuplicateKey => IssueCode::DuplicateArgumentKey,
            ArgumentCheck::NotObject => IssueCode::ArgumentsMustBeObject,
            ArgumentCheck::SchemaMismatch => IssueCode::SchemaMismatch,
            ArgumentCheck::Unrepresentable => IssueCode::ArgumentsUnrepresentable,
            ArgumentCheck::UnsupportedSchema => IssueCode::SchemaUnverified,
        };
        add(code);
    }
    for (index, assertion) in case.argument_checks.iter().enumerate() {
        let code = match arguments.get(assertion.call_index) {
            None => IssueCode::AssertionCallMissing,
            Some(None) => continue,
            Some(Some(value)) => match value.pointer(&assertion.pointer) {
                None => IssueCode::ArgumentPathMissing,
                Some(observed) if observed != &assertion.equals => IssueCode::ArgumentValueMismatch,
                Some(_) => continue,
            },
        };
        issues.push(Issue {
            code,
            call_index: Some(assertion.call_index),
            assertion_index: Some(index),
        });
    }
    let status = if issues.is_empty() {
        CheckStatus::Passed
    } else if issues.iter().all(|issue| {
        matches!(
            issue.code,
            IssueCode::ArgumentsUnrepresentable | IssueCode::SchemaUnverified
        )
    }) {
        CheckStatus::Inconclusive
    } else {
        CheckStatus::Failed
    };
    CaseReport { status, issues }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn call(id: &str, name: &str, arguments: &str) -> Value {
        json!({"id": id, "type": "function", "function": {"name": name, "arguments": arguments}})
    }

    fn tool(name: &str, schema: Value) -> Value {
        json!({"type": "function", "function": {"name": name, "parameters": schema}})
    }

    fn check(value: Value) -> Report {
        serde_json::from_value::<Suite>(value)
            .unwrap()
            .evaluate()
            .unwrap()
    }

    #[test]
    fn distinguishes_failures_from_unverified_schemas_and_no_call_turns() {
        let report = check(json!({
            "tools": [
                tool("known", json!({"type":"object","required":["value"],
                    "properties":{"value":{"type":"integer"}},"additionalProperties":false})),
                tool("unverified", json!({"type":"object","allOf":[{}]}))
            ],
            "cases": [
                {"tool_calls": [], "expected_tools": []},
                {"tool_calls": [call("x", "known", r#"{"value":8}"#)], "expected_tools": ["known"]},
                {"tool_calls": [call("x", "known", r#"{"value":"handle-private-value"}"#)]},
                {"tool_calls": [call("x", "known", r#"{"value":"broken""#)]},
                {"tool_calls": [call("x", "known", r#"{"value":8,"value":9}"#)]},
                {"tool_calls": [call("x", "known", "[]")]},
                {"tool_calls": [call("x", "unverified", "{}")]},
                {"tool_calls": [call("x", "unknown", "{}")]},
                {"tool_calls": [], "expected_tools": ["known"]}
            ]
        }));
        assert_eq!(
            report
                .cases
                .iter()
                .map(|case| case.status)
                .collect::<Vec<_>>(),
            [
                CheckStatus::Passed,
                CheckStatus::Passed,
                CheckStatus::Failed,
                CheckStatus::Failed,
                CheckStatus::Failed,
                CheckStatus::Failed,
                CheckStatus::Inconclusive,
                CheckStatus::Failed,
                CheckStatus::Failed,
            ]
        );
        use IssueCode::*;
        let issues = report
            .cases
            .iter()
            .flat_map(|case| &case.issues)
            .map(|issue| (issue.code, issue.call_index))
            .collect::<Vec<_>>();
        assert_eq!(
            issues,
            [
                (SchemaMismatch, Some(0)),
                (MalformedArguments, Some(0)),
                (DuplicateArgumentKey, Some(0)),
                (ArgumentsMustBeObject, Some(0)),
                (SchemaUnverified, Some(0)),
                (UnknownTool, Some(0)),
                (UnexpectedToolSequence, None)
            ]
        );
        assert!(!serde_json::to_string(&report)
            .unwrap()
            .contains("handle-private-value"));
    }

    #[test]
    fn reports_required_named_ordering_and_parallel_rules_at_their_positions() {
        let report = check(json!({
            "tools": [tool("first", json!({})), tool("second", json!({}))],
            "tool_choice": {"type": "function", "function": {"name": "first"}},
            "parallel_tool_calls": false,
            "cases": [
                {"tool_calls": []},
                {"tool_calls": [call("repeat", "second", "{}"), call("repeat", "first", "{}")],
                    "expected_tools": ["first", "second"]}
            ]
        }));
        use IssueCode::*;
        let issues = report
            .cases
            .iter()
            .flat_map(|case| &case.issues)
            .map(|issue| (issue.code, issue.call_index))
            .collect::<Vec<_>>();
        assert_eq!(
            issues,
            [
                (RequiredToolMissing, None),
                (ParallelCallsDisabled, None),
                (UnexpectedToolSequence, None),
                (DisallowedTool, Some(0)),
                (DuplicateCallId, Some(1))
            ]
        );
    }

    #[test]
    fn evaluates_exact_scalar_assertions_and_reports_missing_calls_and_paths() {
        let report = check(json!({
            "tools": [tool("lookup", json!({}))],
            "cases": [{
                "tool_calls": [call("first", "lookup", r#"{"a/b":{"~label":[7,null]}}"#)],
                "argument_checks": [
                    {"call_index": 0, "pointer": "/a~1b/~0label/0", "equals": 7},
                    {"call_index": 0, "pointer": "/a~1b/~0label/1", "equals": null},
                    {"call_index": 0, "pointer": "/a~1b/~0label/0", "equals": "7"},
                    {"call_index": 0, "pointer": "/a~1b/~0label/01", "equals": null},
                    {"call_index": 1, "pointer": "/id", "equals": "not-existing"}
                ]
            }]
        }));
        let result = &report.cases[0];
        assert_eq!(result.status, CheckStatus::Failed);
        assert_eq!(
            result
                .issues
                .iter()
                .map(|issue| (issue.code, issue.call_index, issue.assertion_index))
                .collect::<Vec<_>>(),
            [
                (IssueCode::ArgumentValueMismatch, Some(0), Some(2)),
                (IssueCode::ArgumentPathMissing, Some(0), Some(3)),
                (IssueCode::AssertionCallMissing, Some(1), Some(4)),
            ]
        );
    }

    #[test]
    fn rejects_out_of_range_cases_and_invalid_declarations() {
        for body in [
            json!({"tools": [], "cases": []}),
            json!({"tools": [], "cases": [{"tool_calls": [], "expected_tools": ["missing"]}]}),
            json!({"tools": [], "tool_choice": "required", "cases": [{"tool_calls": []}]}),
            json!({"tools": [], "cases": [{"tool_calls": [call("has spaces", "check", "{}")]}]}),
            json!({"tools": [], "cases": [{"tool_calls": [], "argument_checks": [
                {"call_index": 0, "pointer": "/~2invalid", "equals": 3}]}]}),
        ] {
            assert!(matches!(
                serde_json::from_value::<Suite>(body).unwrap().evaluate(),
                Err(ApiError::BadRequest(_))
            ));
        }
    }
}
