use db_queries::gateway_requests::{response_context, RequestScope};
use ids::GatewayRequestId;
use serde::{Deserialize, Serialize};
use serde_json::value::RawValue;

use crate::{
    error::{ApiError, ApiResult},
    gateway_demo::{
        access::Access,
        chat::ChatError,
        chat_input::{ChatInput, ChatResult, Message, Role},
        providers::ProviderRuntime,
        requests::decode_provider_result,
    },
};

const INPUT_FIELD: &str = "response-context-input-v1";

#[derive(Clone, Default)]
pub(in crate::gateway_demo) struct Context {
    pub(in crate::gateway_demo) store: bool,
    pub(in crate::gateway_demo) parent: Option<GatewayRequestId>,
}

impl Context {
    pub(in crate::gateway_demo) fn normalize(store: bool, previous: Option<String>) -> Result<Self, ChatError> {
        let parent = previous.map(|raw| {
            raw.strip_prefix("resp_").and_then(|suffix| format!("req_{suffix}").parse().ok())
                .ok_or_else(|| ChatError::parameter("invalid_value", "Use a TokenCraft resp_ identifier.", "previous_response_id"))
        }).transpose()?;
        Ok(Self { store, parent })
    }

    pub(in crate::gateway_demo) fn active(&self) -> bool { self.store || self.parent.is_some() }

    pub(in crate::gateway_demo) fn previous_id(&self) -> Option<String> {
        self.parent.as_ref().map(|id| format!("resp_{}", &id.as_str()[4..]))
    }

    pub(in crate::gateway_demo) fn bind_intent(&self, intent: String, credential: Option<&str>) -> String {
        if !self.active() { return intent; }
        let previous = self.parent.as_ref().map(GatewayRequestId::as_str).unwrap_or_default();
        super::super::super::catalog::digest(format!(
            "{intent}:response-context-v1:{}:{previous}:{}", self.store, credential.unwrap_or_default(),
        ))
    }
}

pub(in crate::gateway_demo) async fn for_admission(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    runtime: &ProviderRuntime,
    scope: RequestScope<'_>,
    access: &Access,
    parent: &GatewayRequestId,
) -> ApiResult<Vec<Message>> {
    let owner = response_context::Owner::Admission {
        scope, actor: &access.actor_id, credential: access.admitting_key_id.as_deref(),
    };
    let turns = response_context::load(&mut **tx, owner, parent, true).await?;
    turns.and_then(|turns| decode_turns(runtime, turns))
        .ok_or_else(|| ApiError::NotFound("previous response context is unavailable".into()))
}

pub(in crate::gateway_demo) async fn enroll(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    runtime: &ProviderRuntime,
    request: &GatewayRequestId,
    context: &Context,
    input: String,
) -> ApiResult<()> {
    let sealed = runtime.payloads.seal(request.as_str(), INPUT_FIELD, input.into_bytes())
        .ok_or_else(|| ApiError::Internal("could not seal response context".into()))?;
    response_context::insert(tx, request, context.parent.as_ref(), &sealed).await?;
    Ok(())
}

fn decode_turns(runtime: &ProviderRuntime, turns: Vec<response_context::RetainedTurn>) -> Option<Vec<Message>> {
    let mut history = Vec::with_capacity(turns.len() * 2);
    for turn in turns {
        let id = turn.request_id.parse().ok()?;
        let input = runtime.payloads.open(&turn.request_id, INPUT_FIELD, &turn.input_payload?)?;
        let input = String::from_utf8(input).ok()?;
        let result: ChatResult = decode_provider_result(runtime, &id, &turn.result_payload?).ok()?;
        if result.text.trim().is_empty() || !result.tool_calls.is_empty() || !result.images.is_empty()
            || result.audio.is_some() || result.finish_reason.as_deref() != Some("stop")
        {
            return None;
        }
        history.push(Message::plain(Role::User, input));
        history.push(Message::plain(Role::Assistant, result.text));
    }
    Some(history)
}

pub(in crate::gateway_demo) fn prepend_history(current: &mut Vec<Message>, history: Vec<Message>) {
    // Current instructions are intentionally independent of the prior turns.
    let index = current.len().saturating_sub(1);
    current.splice(index..index, history);
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(in crate::gateway_demo) struct Dispatch<'a> {
    pub(in crate::gateway_demo) previous_response_context: GatewayRequestId,
    pub(in crate::gateway_demo) max_input_tokens: u32,
    #[serde(borrow)]
    pub(in crate::gateway_demo) payload: &'a RawValue,
}

impl Dispatch<'_> {
    pub(in crate::gateway_demo) fn wrap(parent: &GatewayRequestId, max_input_tokens: u32, bytes: &[u8]) -> ApiResult<Vec<u8>> {
        let invalid = |_| ApiError::Internal("could not encode response context reference".into());
        let payload = serde_json::from_slice::<&RawValue>(bytes).map_err(invalid)?;
        serde_json::to_vec(&Dispatch { previous_response_context: parent.clone(), max_input_tokens, payload })
            .map_err(invalid)
    }

    pub(in crate::gateway_demo) async fn hydrate(
        &self, pool: &db::PgPool, runtime: &ProviderRuntime, child: &str, input: &mut ChatInput,
    ) -> sqlx::Result<bool> {
        let turns = response_context::load(pool, response_context::Owner::AdmittedChild(child), &self.previous_response_context, true).await?;
        let Some(history) = turns.and_then(|turns| decode_turns(runtime, turns)) else { return Ok(false) };
        prepend_history(&mut input.messages, history);
        Ok(true)
    }
}
