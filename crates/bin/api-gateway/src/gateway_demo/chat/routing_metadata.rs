use std::time::Duration;

use axum::http::HeaderMap;
use db_queries::gateway_requests::{inline_routing, RequestScope};
use ids::GatewayRequestId;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{header, provider_routing::Sort, response_healing, ChatError};
use crate::{
    error::ApiError,
    gateway_demo::{access::{Permission, ReadRecheck}, read_capacity, service_tier::ServiceTier},
    state::AppState,
};

pub(crate) const HEADER: &str = "x-tokencraft-routing-metadata";
const DEADLINE: Duration = Duration::from_millis(250);

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[allow(dead_code)]
pub(crate) enum RoutingMetadataOptIn {
    Disabled,
    Enabled,
}

pub(super) fn enabled(headers: &HeaderMap) -> Result<bool, ChatError> {
    match header(headers, HEADER)? {
        None | Some("disabled") => Ok(false),
        Some("enabled") => Ok(true),
        Some(_) => Err(ChatError::parameter(
            "invalid_header", "Routing metadata must be enabled or disabled.", HEADER,
        )),
    }
}

#[derive(Clone, Copy, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum ModelSelection { Explicit, Automatic, ModelChain }

#[derive(Clone, Copy, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum Stage { Admission, Current, Terminal }

#[derive(Clone, Copy, Serialize, ToSchema)]
struct GuardrailEvidence {
    principal_guardrail: bool,
    credential_guardrail: bool,
    data_requirements: bool,
    estimate_cap: bool,
}

#[derive(Clone, Copy, Serialize, ToSchema)]
pub(super) struct InlineRoutingMetadata {
    stage: Stage,
    model_selection: ModelSelection,
    service_tier: ServiceTier,
    #[serde(skip_serializing_if = "Option::is_none")]
    guardrails: Option<GuardrailEvidence>,
    #[serde(skip_serializing_if = "Option::is_none")]
    requested_provider_sort: Option<Sort>,
    #[serde(skip_serializing_if = "Option::is_none")]
    performance_sort_applied: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    context_messages_dropped: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    offer_switches: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    same_offer_retries: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    response_healing: Option<response_healing::Outcome>,
}

impl InlineRoutingMetadata {
    fn from_row(row: inline_routing::InlineRouting, stage: Stage) -> Option<Self> {
        let execution = !matches!(stage, Stage::Admission);
        let service_tier = ServiceTier::recorded(row.service_tier.as_deref())?;
        let model_selection = if row.model_chain { ModelSelection::ModelChain }
            else if row.automatic_model { ModelSelection::Automatic } else { ModelSelection::Explicit };
        let sort = row.requested_sort
            .and_then(|sort| serde_json::from_value(serde_json::Value::String(sort)).ok());
        Some(Self {
            stage, model_selection, service_tier,
            guardrails: row.policy_recorded.then_some(GuardrailEvidence {
                principal_guardrail: row.principal_guardrail, credential_guardrail: row.credential_guardrail,
                data_requirements: row.data_requirements, estimate_cap: row.estimate_cap,
            }),
            requested_provider_sort: sort,
            performance_sort_applied: row.performance_sort_applied,
            context_messages_dropped: row.context_messages_dropped.and_then(|value| value.parse().ok()),
            offer_switches: execution.then(|| u32::try_from(row.offer_switches).ok()).flatten(),
            same_offer_retries: execution.then(|| u32::try_from(row.same_offer_retries).ok()).flatten(),
            response_healing: row.response_healing.as_deref().filter(|_| execution).and_then(response_healing::Outcome::parse),
        })
    }
}

pub(super) async fn load(
    enabled: bool, state: &AppState, scope: RequestScope<'_>, id: &GatewayRequestId, stage: Stage,
) -> Option<InlineRoutingMetadata> {
    if !enabled { return None; }
    let row = tokio::time::timeout(DEADLINE, read_capacity::scope_read(&state.pool, async |conn| {
        Ok(inline_routing::read(conn, scope, id).await?)
    })).await.ok()?.ok()??;
    InlineRoutingMetadata::from_row(row, stage)
}

pub(super) async fn admission<T>(
    result: Result<T, ApiError>, enabled: bool, state: &AppState, headers: &HeaderMap, scope: RequestScope<'_>,
) -> Result<T, ChatError> {
    let error = match result { Ok(result) => return Ok(result), Err(error) => error };
    let reason = error.admission_rejection().filter(|_| enabled);
    let mut error = ChatError::from(error);
    if let Some(reason) = reason {
        let recheck = ReadRecheck { state, headers: headers.clone() };
        if tokio::time::timeout(DEADLINE, recheck.confirm(scope, Permission::SubmitRequests)).await.is_ok_and(|result| result.is_ok()) {
            error = error.with_admission_rejection(reason);
        }
    }
    Err(error)
}
