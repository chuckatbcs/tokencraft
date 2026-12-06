use std::collections::BTreeMap;

use db_queries::gateway_requests::{effective_cost::{self, CacheUsageSample}, RequestScope};
use serde::{Deserialize, Serialize};
use sqlx::PgConnection;

use crate::{error::{ApiError, ApiResult}, gateway_demo::{
    capabilities::{Feature, OperationKind}, catalog::{Catalog, Offer, Pricing},
    prompt_cache_cost::Rates, providers::ProviderRuntime,
    quote::{text_estimate, Candidate, Quote, Reason, Workload},
}};

use super::{MAXIMUM_SAMPLES, MINIMUM_SAMPLES, WINDOW_DAYS};

const MAX_COMPARABLE_OFFERS: usize = 32;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = EffectiveCostFallback)]
pub(in crate::gateway_demo) enum Fallback {
    IncomparableWorkload,
    TooFewComparableOffers,
    TooManyComparableOffers,
    UnverifiedBinding,
    MissingReviewedCacheRates,
    InsufficientUsageEvidence,
}

impl Fallback {
    pub(in crate::gateway_demo) fn label(self) -> &'static str {
        match self {
            Self::IncomparableWorkload => "Effective cost requires a comparable text workload",
            Self::TooFewComparableOffers => "Only one eligible comparable offer",
            Self::TooManyComparableOffers => "The comparable offer set exceeds the observation limit",
            Self::UnverifiedBinding => "At least one offer has no comparable direct managed binding",
            Self::MissingReviewedCacheRates => "At least one offer lacks complete reviewed cache tariffs",
            Self::InsufficientUsageEvidence => "At least one offer has fewer than 20 complete recent usage reports",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[schema(as = EffectiveCostEvidence)]
pub(in crate::gateway_demo) struct Evidence {
    pub list_estimate_usd_nanos: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub samples: Option<usize>,
    /// Upper-tail forecast from complete scoped provider usage. Separate from the admitted estimate and supplier charge.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub p90_estimated_usd_nanos: Option<i64>,
}

pub(in crate::gateway_demo) fn worst_case(offer: &Offer, workload: &Workload) -> Option<i64> {
    let Workload::Text { max_input_tokens, max_output_tokens } = workload else { return None; };
    let Pricing::Text { usd_nanos_per_1000_input_tokens: input, usd_nanos_per_1000_output_tokens: output } = worst_case_pricing(offer)? else { return None; };
    Some(text_estimate(*max_input_tokens, *max_output_tokens, input, output))
}

pub(in crate::gateway_demo) fn worst_case_pricing(offer: &Offer) -> Option<Pricing> {
    let Pricing::Text { usd_nanos_per_1000_input_tokens: fresh, usd_nanos_per_1000_output_tokens } = offer.pricing else { return None; };
    let highest_input_rate = fresh.max(offer.prompt_cache_rates.and_then(|rates| rates.usd_nanos_per_1000_cache_write_tokens).unwrap_or(fresh));
    Some(Pricing::Text { usd_nanos_per_1000_input_tokens: highest_input_rate, usd_nanos_per_1000_output_tokens })
}

fn score(sample: CacheUsageSample, workload: &Workload, rates: Rates, output_rate: i64) -> Option<i64> {
    let Workload::Text { max_input_tokens, max_output_tokens } = workload else { return None; };
    if !(1..=i64::from(*max_input_tokens)).contains(&i64::from(sample.input_tokens))
        || !(0..=i64::from(*max_output_tokens)).contains(&i64::from(sample.output_tokens))
        || sample.cached_tokens < 0 || sample.written_tokens < 0
    {
        return None;
    }
    let (input, cached, written) = (i128::from(sample.input_tokens), i128::from(sample.cached_tokens), i128::from(sample.written_tokens));
    let uncached = input - cached - written;
    if uncached < 0 { return None; }
    let weighted = uncached * i128::from(rates.usd_nanos_per_1000_input_tokens)
        + cached * i128::from(rates.usd_nanos_per_1000_cached_input_tokens?)
        + written * i128::from(rates.usd_nanos_per_1000_cache_write_tokens?);
    let costs = i128::from(*max_input_tokens) * weighted + i128::from(sample.output_tokens) * i128::from(output_rate) * input;
    let divisor = input * 1000;
    i64::try_from((costs + divisor - 1) / divisor).ok()
}

fn comparable(candidate: &Candidate, primary: &Candidate) -> bool {
    candidate.same_applied_output(primary) && candidate.preference_rank == primary.preference_rank
        && candidate.service_tier == primary.service_tier
}

pub(super) async fn attach(
    connection: &mut PgConnection, scope: RequestScope<'_>, catalog: &Catalog,
    runtime: Option<&ProviderRuntime>, quote: &mut Quote,
) -> ApiResult<Option<Fallback>> {
    if !matches!(quote.input.workload, Workload::Text { .. }) || quote.input.selects_model() || quote.input.operation.as_ref().is_some_and(|operation| {
        operation.kind != OperationKind::Chat || !operation.assets.is_empty() || !operation.verified_inputs.is_empty()
            || operation.features.contains(&Feature::ImageOutput) || operation.features.contains(&Feature::AudioOutput)
    }) {
        return Ok(Some(Fallback::IncomparableWorkload));
    }
    let Some(primary) = quote.selected_candidate() else { return Ok(Some(Fallback::TooFewComparableOffers)); };
    let candidates: Vec<_> = quote.candidates.iter().filter(|candidate| candidate.reason == Reason::Eligible && comparable(candidate, primary)).collect();
    if candidates.len() < 2 { return Ok(Some(Fallback::TooFewComparableOffers)); }
    if candidates.len() > MAX_COMPARABLE_OFFERS { return Ok(Some(Fallback::TooManyComparableOffers)); }
    let mut tariffs = BTreeMap::new();
    let mut targets = Vec::new();
    for candidate in candidates {
        let Some(offer) = catalog.offers.iter().find(|offer| offer.id == candidate.offer_id) else { return Ok(Some(Fallback::UnverifiedBinding)); };
        let Some(binding) = runtime.and_then(|runtime| runtime.managed_direct_chat_binding(offer)) else {
            return Ok(Some(Fallback::UnverifiedBinding));
        };
        let Some(rates) = candidate.prompt_cache_rates.filter(|rate| {
            rate.usd_nanos_per_1000_cached_input_tokens.is_some() && rate.usd_nanos_per_1000_cache_write_tokens.is_some()
        }) else { return Ok(Some(Fallback::MissingReviewedCacheRates)); };
        let Pricing::Text { usd_nanos_per_1000_output_tokens: output_rate, .. } = offer.pricing else {
            return Ok(Some(Fallback::IncomparableWorkload));
        };
        let Some(price) = candidate.effective_cost.as_ref() else { return Ok(Some(Fallback::MissingReviewedCacheRates)); };
        tariffs.insert(candidate.offer_id.clone(), (rates, output_rate));
        targets.push(serde_json::json!({
            "id": candidate.offer_id, "provider": offer.provider, "model": quote.selected_model(),
            "binding_digest": binding, "upstream_model": offer.upstream_model, "service_tier": offer.service_tier,
            "reasoning_effort": quote.input.reasoning_effort, "reasoning_max_tokens": quote.input.reasoning_max_tokens,
            "applied_output": (!candidate.applied_output.is_empty()).then_some(&candidate.applied_output),
            "cache_rates": rates, "list_estimate": price.list_estimate_usd_nanos,
            "exposure_estimate": candidate.estimated_usd_nanos,
        }));
    }
    let workload = serde_json::to_value(&quote.input.workload).map_err(|_| ApiError::Internal("could not encode cache-cost workload".into()))?;
    let operation = quote.input.operation.as_ref().map(serde_json::to_value).transpose()
        .map_err(|_| ApiError::Internal("could not encode cache-cost operation".into()))?;
    let samples = effective_cost::recent(connection, scope, &workload, operation.as_ref(), &serde_json::Value::Array(targets), WINDOW_DAYS, MAXIMUM_SAMPLES).await?;
    let mut scores = BTreeMap::<String, Vec<i64>>::new();
    for sample in samples {
        let Some(&(rates, output_rate)) = tariffs.get(&sample.offer_id) else { continue; };
        let offer = sample.offer_id.clone();
        if let Some(score) = score(sample, &quote.input.workload, rates, output_rate) {
            scores.entry(offer).or_default().push(score);
        }
    }
    let mut insufficient = false;
    for candidate in quote.candidates.iter_mut().filter(|candidate| tariffs.contains_key(&candidate.offer_id)) {
        let Some(evidence) = candidate.effective_cost.as_mut() else { continue; };
        let mut values = scores.remove(&candidate.offer_id).unwrap_or_default();
        evidence.samples = Some(values.len());
        if values.len() >= MINIMUM_SAMPLES as usize {
            values.sort_unstable();
            evidence.p90_estimated_usd_nanos = Some(values[(values.len() * 9).div_ceil(10) - 1]);
        } else {
            insufficient = true;
        }
    }
    Ok(insufficient.then_some(Fallback::InsufficientUsageEvidence))
}

pub(super) fn rank(candidates: &[Candidate]) -> Option<Vec<(usize, Candidate)>> {
    let primary = candidates.first()?;
    let comparable = candidates.iter().enumerate().filter(|(_, candidate)| comparable(candidate, primary));
    let mut ranked = comparable.clone().map(|(_, candidate)| {
        Some((candidate.effective_cost.as_ref()?.p90_estimated_usd_nanos?, candidate))
    }).collect::<Option<Vec<_>>>()?;
    if ranked.len() < 2 { return None; }
    ranked.sort_by_key(|(score, _)| *score);
    Some(comparable.zip(ranked).map(|((index, _), (_, candidate))| (index, candidate.clone())).collect())
}
