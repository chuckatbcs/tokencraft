use chrono::{DateTime, Utc};
use db_queries::gateway_requests::ClaimedProviderRun;
use serde::Deserialize;

use super::super::{
    capabilities::{Feature, OperationKind},
    catalog::{public_model_id, Adapter, Catalog, Offer, Pricing},
    catalog_benchmarks::{coding_score, CodingBenchmarkRequirement},
    chat_limits,
    consumer_funding,
    providers::ProviderRuntime,
    quote::{text_estimate, Candidate, Reason, Workload},
};

pub(in crate::gateway_demo) const MODEL: &str = "auto-code";

pub(in crate::gateway_demo) fn reviewed(offer: &Offer) -> bool {
    offer.coding_priority.is_some_and(|rank| (1..=100).contains(&rank))
        && offer.adapter == Adapter::OpenAiCompatibleChat
        && matches!(offer.pricing, Pricing::Text { .. })
        && offer.capability(OperationKind::Chat).is_some_and(|capability| {
            capability.features.contains(&Feature::TextOutput)
                && !capability.features.contains(&Feature::ImageOutput)
                && !capability.features.contains(&Feature::AudioOutput)
        })
}

pub(in crate::gateway_demo) fn eligible(catalog: &Catalog, offer: &Offer, now: DateTime<Utc>) -> bool {
    reviewed(offer) && !catalog.expired_offer(&offer.id, now) && !consumer_funding::is_reserved_offer(catalog, offer)
}

pub(in crate::gateway_demo) fn eligible_binding<'a>(catalog: &Catalog, runtime: &'a ProviderRuntime, offer: &Offer) -> Option<&'a str> {
    eligible(catalog, offer, Utc::now()).then_some(())?;
    runtime.chat_offer(offer).map(|(_, digest)| digest)
}

/// Keep the selected model's comparable bindings together for provider scoring.
pub(in crate::gateway_demo) fn group_selected_model(candidates: &mut [Candidate]) {
    let Some(selected) = candidates.first().filter(|candidate| candidate.reason == Reason::Eligible) else { return };
    let group = (selected.model.clone(), selected.preference_rank, selected.coding_priority);
    candidates.sort_by_key(|candidate| {
        candidate.reason != Reason::Eligible
            || (candidate.model.as_ref(), candidate.preference_rank, candidate.coding_priority)
                != (group.0.as_ref(), group.1, group.2)
    });
}

pub(in crate::gateway_demo) fn dispatch_rejection(catalog: &Catalog, runtime: &ProviderRuntime, run: &ClaimedProviderRun) -> Option<&'static str> {
    let limit = run.auto_code_max_estimate_usd_nanos?;
    let Some(offer) = catalog.offers.iter().find(|offer| {
        offer.id == run.offer_id && offer.provider.as_str() == run.provider && offer.adapter.as_str() == run.adapter
            && offer.upstream_model.as_deref() == Some(run.upstream_model.as_str())
            && public_model_id(&offer.model) == public_model_id(&run.model)
            && eligible_binding(catalog, runtime, offer) == Some(run.binding_digest.as_str())
    }) else { return Some("provider_auto_code_offer_unavailable") };
    if run.auto_code_coding_benchmark.as_ref().is_some_and(|value| {
        CodingBenchmarkRequirement::deserialize(value).ok().is_none_or(|floor| {
            !floor.valid() || !meets_coding_floor(catalog, offer, &floor)
        })
    }) {
        return Some("provider_auto_code_coding_benchmark_changed");
    }
    let workload = run.chat_workload.as_ref().and_then(|value| Workload::deserialize(value).ok());
    let Some(Workload::Text { max_input_tokens, max_output_tokens }) = workload else {
        return Some("provider_auto_code_estimate_unverified");
    };
    if !chat_limits::valid_bounds(max_input_tokens, max_output_tokens) {
        return Some("provider_auto_code_estimate_unverified");
    }
    let Pricing::Text { usd_nanos_per_1000_input_tokens, usd_nanos_per_1000_output_tokens } = offer.pricing else {
        return Some("provider_auto_code_estimate_unverified");
    };
    let current = text_estimate(max_input_tokens, max_output_tokens, usd_nanos_per_1000_input_tokens, usd_nanos_per_1000_output_tokens);
    (current > limit).then_some("provider_auto_code_estimate_changed")
}

pub(in crate::gateway_demo) fn meets_coding_floor(catalog: &Catalog, offer: &Offer, floor: &CodingBenchmarkRequirement) -> bool {
    coding_score(catalog, offer, floor, Utc::now().date_naive())
        .is_some_and(|score| score.score_bps >= floor.min_score_bps)
}
