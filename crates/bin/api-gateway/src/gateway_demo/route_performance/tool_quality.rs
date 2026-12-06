use db_queries::gateway_requests::{tool_quality, RequestScope};
use sqlx::PgConnection;

use super::{
    super::{
        catalog::{alternate_model_id, public_model_id, Catalog},
        chat::tool_quality::{Evidence, MINIMUM_SAMPLES},
        providers::ProviderRuntime,
        quote::{Candidate, Quote, Reason},
    },
    MAXIMUM_SAMPLES, WINDOW_DAYS,
};
use crate::error::{ApiError, ApiResult};

pub(super) async fn attach(
    connection: &mut PgConnection,
    scope: RequestScope<'_>,
    catalog: &Catalog,
    runtime: &ProviderRuntime,
    quote: &mut Quote,
    cohort: &str,
) -> ApiResult<()> {
    let Some(primary) = quote.selected_candidate() else { return Ok(()) };
    let targets = quote.candidates.iter()
        .filter(|candidate| candidate.reason == Reason::Eligible && comparable(candidate, primary))
        .filter_map(|candidate| {
            let offer = catalog.offers.iter().find(|offer| offer.id == candidate.offer_id)?;
            let (_, binding) = runtime.chat_offer(offer)?;
            let model = public_model_id(&offer.model);
            Some(serde_json::json!({
                "id": candidate.offer_id, "provider": offer.provider, "model": model,
                "alternate_model": alternate_model_id(model),
                "binding_digest": binding, "upstream_model": offer.upstream_model,
                "service_tier": offer.service_tier, "reasoning_effort": quote.input.reasoning_effort,
                "reasoning_max_tokens": quote.input.reasoning_max_tokens,
                "applied_output": (!candidate.applied_output.is_empty()).then_some(&candidate.applied_output),
            }))
        })
        .collect::<Vec<_>>();
    if targets.len() < 2 {
        return Ok(());
    }
    let workload = serde_json::to_value(&quote.input.workload)
        .map_err(|_| ApiError::Internal("could not encode tool quality workload".into()))?;
    let targets = serde_json::Value::Array(targets);
    let rows = tool_quality::recent(connection, scope, cohort, &workload, &targets, WINDOW_DAYS, MAXIMUM_SAMPLES).await?;
    for row in rows {
        if let Some(candidate) = quote.candidates.iter_mut().find(|candidate| candidate.offer_id == row.offer_id) {
            candidate.tool_quality = Evidence::from_counts(row.valid, row.malformed_arguments, row.unknown_tool, row.contract_violation);
        }
    }
    Ok(())
}

fn comparable(candidate: &Candidate, primary: &Candidate) -> bool {
    candidate.model == primary.model && candidate.preference_rank == primary.preference_rank
        && candidate.same_applied_output(primary)
}

pub(super) fn rank(candidates: &[Candidate]) -> Option<Vec<(usize, Candidate)>> {
    let primary = candidates.first()?;
    let comparable = candidates.iter().enumerate().filter(|(_, candidate)| comparable(candidate, primary));
    let mut ranked: Vec<_> = comparable.clone().map(|(_, candidate)| {
        let quality = candidate.tool_quality.as_ref().filter(|quality| quality.samples >= MINIMUM_SAMPLES)?;
        Some((quality, candidate))
    }).collect::<Option<_>>()?;
    if ranked.len() < 2 {
        return None;
    }
    ranked.sort_by(|(left, _), (right, _)| (right.valid * left.samples).cmp(&(left.valid * right.samples)));
    Some(comparable.zip(ranked).map(|((index, _), (_, candidate))| (index, candidate.clone())).collect())
}
