use chrono::{DateTime, Utc};
use db_queries::gateway_requests::{self, RequestScope};
use ids::GatewayRequestId;
use sqlx::PgConnection;

use super::{graph::{Binding, Node, Output, Value}, runner};
use crate::{
    error::{ApiError, ApiResult},
    gateway_demo::{
        capabilities::{Feature, OperationKind},
        catalog::{Adapter, Offer, Pricing},
        chat_input::{self, ChatResult},
        decisions::{self, Answer, AnswerSpec},
        providers::ProviderRuntime,
        quote::QuoteInput,
        requests::{decode_provider_result, AdmissionInput, NativeProviderResult},
    },
};

pub(super) fn eligible_offer(offer: &Offer) -> bool {
    offer.adapter.supports_chat() && matches!(offer.pricing, Pricing::Text { .. })
        && offer.capability(OperationKind::Chat).is_some_and(|capability| {
            capability.features.contains(&Feature::StructuredOutput)
                && capability.features.contains(&Feature::TextOutput)
        })
        && super::planner::media_roles_supported(offer, &[])
}

fn question(node: &Node) -> ApiResult<String> {
    match node.settings.get("question") {
        Some(Binding::Fixed { value: Value::Text(value) }) => Ok(value.clone()),
        _ => Err(ApiError::BadRequest("workflow decisions require a fixed question".into())),
    }
}

pub(super) fn admission(node: &Node, input: String) -> ApiResult<AdmissionInput> {
    let mut admission = decisions::workflow_admission(
        node.model.clone(), input, question(node)?, node.decision_spec().clone(), node.max_usd_nanos,
    )?;
    admission.pinned_offer_id.clone_from(&node.pinned_offer_id);
    Ok(admission)
}

fn quote_input(mut admission: AdmissionInput) -> ApiResult<QuoteInput> {
    chat_input::bind_operation(
        &mut admission.input.operation, admission.messages.as_deref().unwrap_or_default(),
        &admission.chat_parameters, admission.chat_options,
    )?;
    Ok(admission.input)
}

pub(super) fn preview(node: &Node) -> Result<QuoteInput, String> {
    let input = match node.settings.get("input") {
        Some(Binding::Fixed { value: Value::Text(value) }) => value.clone(),
        _ => "x".into(),
    };
    admission(node, input).and_then(quote_input).map_err(|_| format!(
        "{} needs a fixed question of at most {} UTF-8 bytes, a valid answer format, and input within the decision text limit.",
        node.title, decisions::MAX_QUESTION_BYTES,
    ))
}

pub(super) fn minimum_quote(model: String, cap: i64, answer: AnswerSpec) -> ApiResult<QuoteInput> {
    decisions::workflow_admission(model, "x".into(), "?".into(), answer, cap).and_then(quote_input)
}

pub(super) struct ResultEvidence {
    pub request_id: GatewayRequestId,
    pub answer: Answer,
    pub expires_at: DateTime<Utc>,
}

fn unavailable() -> ApiError {
    ApiError::NotFound("the workflow decision is unavailable or expired".into())
}

fn graph_value(answer: Answer) -> Value {
    match answer {
        Answer::Boolean { value } => Value::Boolean(value),
        Answer::Choice { value } => Value::Text(value),
        Answer::Score { value } => Value::Integer(value.into()),
    }
}

pub(super) fn retained_output(node: &Node, request: &GatewayRequestId, result: NativeProviderResult) -> ApiResult<Output> {
    let NativeProviderResult::Chat(result) = result else { return Err(unavailable()); };
    node.decision_spec().validate_result(&result.result).ok_or_else(unavailable)?;
    Ok(Output::Decision { request_id: request.clone(), answer: node.decision_answer.clone(), value: None })
}

pub(super) async fn read_on(
    connection: &mut PgConnection, runtime: Option<&ProviderRuntime>, scope: RequestScope<'_>, request: &GatewayRequestId,
    spec: &AnswerSpec,
) -> ApiResult<Option<ResultEvidence>> {
    let Some(runtime) = runtime else { return Ok(None); };
    let Some(stored) = gateway_requests::provider_result(&mut *connection, scope, request).await?
        .filter(|stored| stored.adapter == Adapter::OpenAiCompatibleChat.as_str()) else { return Ok(None); };
    let result: ChatResult = decode_provider_result(runtime, request, &stored.payload)?;
    let answer = spec.validate_result(&result).ok_or_else(unavailable)?;
    let current = gateway_requests::provider_result_is_current(connection, scope, request, stored.expires_at).await?;
    Ok(current.then(|| ResultEvidence { request_id: request.clone(), answer, expires_at: stored.expires_at }))
}

pub(super) async fn hydrate_inputs(
    runtime: &runner::Runtime, row: &db_queries::workflows::Run, node: &Node, state: &mut runner::State,
) -> ApiResult<()> {
    for step in node.dependencies() {
        let Some(Output::Decision { request_id, answer, value }) = state.outputs.get_mut(&step) else { continue; };
        let spec = answer.as_ref().unwrap_or(&AnswerSpec::Boolean);
        let result = crate::gateway_demo::read_capacity::result_read(&runtime.pool, async |connection| {
            read_on(connection, runtime.providers.as_deref(), runner::scope(row), request_id, spec).await
        }).await?;
        *value = result.map(|result| graph_value(result.answer));
    }
    Ok(())
}
