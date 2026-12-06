use std::cmp::Ordering;
use std::collections::BTreeMap;

use db_queries::gateway_requests::{route_performance, RequestScope};
use serde::{Deserialize, Serialize};

use super::{
    access::Access,
    catalog::{digest, Catalog},
    chat::provider_routing::{PerformanceTargets, ProviderRouting, Sort},
    providers::ProviderRuntime,
    quote::{Candidate, Quote, Reason, Workload},
    routing_policy::RouteRanking,
};
use crate::error::{ApiError, ApiResult};

mod balanced;
pub(super) mod effective_cost;
mod tool_quality;

const WINDOW_DAYS: i32 = 7;
const MINIMUM_SAMPLES: i64 = 20;
const MAXIMUM_SAMPLES: i64 = 100;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum LatencyBasis {
    ProviderSendToCompletion,
}

#[derive(Clone, Debug, Deserialize, Serialize, utoipa::ToSchema)]
pub(super) struct OfferPerformance {
    pub samples: i64,
    pub succeeded: i64,
    pub unconfirmed: i64,
    pub median_ms: Option<i64>,
    /// The direct chat clock. Queued media uses downstream acceptance to completion.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub latency_basis: Option<LatencyBasis>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<CostEvidence>,
    /// Additional timing evidence available on authorized chat comparisons.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat: Option<ChatPerformanceEvidence>,
    /// Relative score recorded when balanced routing used comparable observations.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub balanced: Option<balanced::BalancedRouteScore>,
}

#[derive(Clone, Debug, Deserialize, Serialize, utoipa::ToSchema)]
pub(super) struct ChatPerformanceEvidence {
    /// Time from the provider send boundary to successful completion.
    completion: ChatLatencyDistribution,
    /// Time from provider send to the first payload durably stored by the streaming gateway.
    first_output: ChatLatencyDistribution,
    /// Provider-reported completion tokens divided by send-to-completion seconds.
    throughput: ChatThroughputDistribution,
}

#[derive(Clone, Debug, Deserialize, Serialize, utoipa::ToSchema)]
pub(super) struct ChatLatencyDistribution {
    samples: i64,
    p90_ms: Option<i64>,
}

#[derive(Clone, Debug, Deserialize, Serialize, utoipa::ToSchema)]
pub(super) struct ChatThroughputDistribution {
    samples: i64,
    p10_tokens_per_second: Option<f64>,
    p50_tokens_per_second: Option<f64>,
}

fn chat_distributions(row: &route_performance::RouteOutcome) -> Option<ChatPerformanceEvidence> {
    let completion_samples = row.completion_samples?;
    let first_output_samples = row.first_output_samples?;
    let throughput_samples = row.throughput_samples?;
    let latency = |samples: i64, p90_ms: Option<i64>| ChatLatencyDistribution { samples,
        p90_ms: p90_ms.filter(|_| samples >= MINIMUM_SAMPLES) };
    Some(ChatPerformanceEvidence {
        completion: latency(completion_samples, row.completion_p90_ms),
        first_output: latency(first_output_samples, row.first_output_p90_ms),
        throughput: ChatThroughputDistribution {
            samples: throughput_samples,
            p10_tokens_per_second: row.throughput_p10.filter(|_| throughput_samples >= MINIMUM_SAMPLES),
            p50_tokens_per_second: row.throughput_p50.filter(|_| throughput_samples >= MINIMUM_SAMPLES),
        },
    })
}

#[derive(Clone, Debug, Deserialize, Serialize, utoipa::ToSchema)]
pub(super) struct CostEvidence {
    /// Comparable requests with a supplier settlement, including explicit zero amounts.
    pub settled: i64,
    /// Sum of the latest posted amounts in decimal nano-USD.
    pub settled_usd_nanos: Option<String>,
}

impl OfferPerformance {
    fn fully_settled(&self) -> bool {
        self.samples >= MINIMUM_SAMPLES
            && self
                .cost
                .as_ref()
                .is_some_and(|cost| cost.settled == self.samples)
    }

    fn cost_per_completion(&self) -> Option<(u128, u128)> {
        if self.succeeded <= 0 {
            return None;
        }
        let total = self
            .cost
            .as_ref()?
            .settled_usd_nanos
            .as_ref()?
            .parse()
            .ok()?;
        Some((total, self.succeeded as u128))
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct OfferThresholds {
    /// Minimum fraction of successful comparable submissions, in basis points.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(maximum = 10000)]
    min_success_rate_bps: Option<u16>,
    /// Maximum observed median time to successful completion using the offer's latency basis.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(minimum = 1)]
    max_median_latency_ms: Option<u32>,
}

impl OfferThresholds {
    pub(super) fn validate(self) -> ApiResult<()> {
        if self.min_success_rate_bps.is_some_and(|floor| floor > 10_000)
            || self.max_median_latency_ms == Some(0)
            || (self.min_success_rate_bps.is_none() && self.max_median_latency_ms.is_none())
        {
            return Err(ApiError::BadRequest("supply a valid success-rate floor or median latency cap".into()));
        }
        Ok(())
    }

    fn exclusion(self, evidence: Option<&OfferPerformance>) -> Option<Reason> {
        let Some(evidence) = evidence.filter(|row| row.samples >= MINIMUM_SAMPLES) else {
            return Some(Reason::InsufficientOfferEvidence);
        };
        if self.min_success_rate_bps.is_some_and(|floor|
            evidence.succeeded * 10_000 < evidence.samples * i64::from(floor))
        {
            return Some(Reason::BelowOfferSuccessRate);
        }
        match (self.max_median_latency_ms, evidence.median_ms) {
            (Some(_), None) => Some(Reason::InsufficientOfferEvidence),
            (Some(cap), Some(median)) if median > i64::from(cap) => Some(Reason::AboveOfferMedianLatency),
            _ => None,
        }
    }
}

pub(super) fn require_evidence_access(can_read_requests: bool) -> ApiResult<()> {
    if !can_read_requests {
        return Err(ApiError::Forbidden("offer thresholds require requests:read".into()));
    }
    Ok(())
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
pub(super) struct PerformanceWindow {
    pub window_days: i32,
    pub minimum_samples: i64,
    pub maximum_samples: i64,
    pub applied: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub targets_outcome: Option<PerformanceTargetsOutcome>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub effective_cost_fallback: Option<effective_cost::Fallback>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ChatPerformanceTargetsOutcome)]
pub(super) enum PerformanceTargetsOutcome {
    /// At least one eligible comparable offer met every requested target.
    Met,
    /// Every comparable offer missed a measured target. Keep ordinary routing order.
    NoMatch,
    /// No offer met every target and at least one offer had incomplete evidence.
    InsufficientEvidence,
}

impl PerformanceTargetsOutcome {
    pub(super) fn label(self) -> &'static str {
        match self {
            Self::Met => "Eligible route met the requested targets",
            Self::NoMatch => "No comparable route met the targets",
            Self::InsufficientEvidence => "Insufficient evidence to match the targets",
        }
    }
}

/// Attach recent outcomes and apply the configured ranking to the highest-priority eligible group.
pub(super) async fn rank<'e>(
    exec: impl sqlx::PgExecutor<'e>,
    scope: RequestScope<'_>,
    catalog: &Catalog,
    providers: Option<&ProviderRuntime>,
    quote: Quote,
) -> ApiResult<Quote> {
    observe_and_rank(exec, scope, catalog, providers, quote, false).await
}

pub(super) async fn rank_with_tool_quality(
    connection: &mut sqlx::PgConnection,
    scope: RequestScope<'_>,
    catalog: &Catalog,
    providers: Option<&ProviderRuntime>,
    mut quote: Quote,
    cohort: Option<&str>,
) -> ApiResult<Quote> {
    let sort = quote.performance_sort();
    let effective_cost_fallback = match sort {
        Some(Sort::ToolQuality) => {
            if let (Some(runtime), Some(cohort)) = (providers, cohort) {
                tool_quality::attach(connection, scope, catalog, runtime, &mut quote, cohort).await?;
            }
            None
        }
        Some(Sort::EffectiveCost) => effective_cost::attach(connection, scope, catalog, providers, &mut quote).await?,
        _ => None,
    };
    let mut quote = rank(connection, scope, catalog, providers, quote).await?;
    if let Some(window) = quote.performance_window.as_mut().filter(|window| sort == Some(Sort::EffectiveCost) && !window.applied) {
        window.effective_cost_fallback = effective_cost_fallback.or(Some(effective_cost::Fallback::InsufficientUsageEvidence));
    }
    Ok(quote)
}

pub(super) async fn for_comparison<'e>(
    exec: impl sqlx::PgExecutor<'e>,
    scope: RequestScope<'_>,
    catalog: &Catalog,
    providers: Option<&ProviderRuntime>,
    quote: Quote,
    can_read_requests: bool,
) -> ApiResult<Quote> {
    observe_and_rank(exec, scope, catalog, providers, quote, can_read_requests).await
}

async fn observe_and_rank<'e>(
    exec: impl sqlx::PgExecutor<'e>,
    scope: RequestScope<'_>,
    catalog: &Catalog,
    providers: Option<&ProviderRuntime>,
    mut quote: Quote,
    compare_by_price: bool,
) -> ApiResult<Quote> {
    let strategy = quote
        .routing
        .as_ref()
        .and_then(|policy| policy.route_ranking.as_ref())
        .map(|setting| setting.value)
        .unwrap_or(RouteRanking::Price);
    let chat = matches!(quote.input.workload, Workload::Text { .. });
    let include_cost = !chat && strategy == RouteRanking::CostPerCompletion && quote.pinned_offer_id.is_none();
    let rank_outcomes = quote.pinned_offer_id.is_none()
        && (strategy == RouteRanking::RecentReliability || include_cost);
    let provider_routing = quote.provider_routing.as_ref();
    let performance_sort = quote.performance_sort();
    let performance_targets = provider_routing.and_then(ProviderRouting::performance_targets);
    let effective_sort = performance_sort == Some(Sort::EffectiveCost);
    let measure_chat = performance_sort.is_some_and(|sort| !matches!(sort, Sort::ToolQuality | Sort::EffectiveCost)) || performance_targets.is_some();
    let performance_primary = measure_chat.then(|| quote.selected_candidate()).flatten();
    let thresholds = quote.input.offer_thresholds;
    if quote.selected_offer_id.is_none()
        || (!rank_outcomes && !compare_by_price && thresholds.is_none() && !measure_chat && !effective_sort
            && performance_sort != Some(Sort::ToolQuality))
    {
        return Ok(quote);
    }
    // A price comparison only needs the displayed rows. Hard thresholds need every eligible candidate.
    let comparison: Vec<_> = quote.selected_candidate().into_iter().chain(quote.alternatives())
        .map(|candidate| candidate.offer_id.as_str()).collect();
    let targets: Vec<_> = quote
        .candidates
        .iter()
        .filter(|candidate| candidate.reason == Reason::Eligible
            && (rank_outcomes || thresholds.is_some() || comparison.contains(&candidate.offer_id.as_str())
                || performance_primary.is_some_and(|primary| candidate.same_applied_output(primary))))
        .filter_map(|candidate| {
            let offer = catalog
                .offers
                .iter()
                .find(|offer| offer.id == candidate.offer_id)?;
            let runtime = providers?;
            let binding = if chat {
                runtime.chat_offer(offer).map(|(_, digest)| digest)
            } else {
                runtime.queue_offer_binding(offer)
            }?;
            Some(serde_json::json!({
                "id": candidate.offer_id,
                "provider": offer.provider,
                "service_tier": offer.service_tier,
                "reasoning_effort": quote.input.reasoning_effort,
                "reasoning_max_tokens": quote.input.reasoning_max_tokens,
                "binding_digest": binding,
                "upstream_model": offer.upstream_model,
                "applied_aspect_ratio": candidate.applied_aspect_ratio,
                "output_size": candidate.output_size,
                "applied_output": (!candidate.applied_output.is_empty()).then_some(&candidate.applied_output),
                "estimated_usd_nanos": candidate.estimated_usd_nanos,
            }))
        })
        .collect();
    if targets.is_empty() && thresholds.is_none() && !measure_chat && !effective_sort {
        return Ok(quote);
    }
    if !targets.is_empty() && (performance_sort.is_none() || targets.len() > 1 || compare_by_price || performance_targets.is_some())
        && (!effective_sort || measure_chat || compare_by_price || thresholds.is_some())
        && (performance_sort != Some(Sort::ToolQuality) || performance_targets.is_some() || compare_by_price || thresholds.is_some())
    {
        let workload = serde_json::to_value(&quote.input.workload)
            .map_err(|_| ApiError::Internal("could not encode performance workload".into()))?;
        let operation = quote.input.operation.as_ref().map(|operation| {
            let mut cohort = serde_json::json!({ "kind": operation.kind, "features": operation.features });
            if chat {
                let mut roles = BTreeMap::new();
                for asset in &operation.assets {
                    *roles.entry(asset.kind).or_insert(0) += 1;
                }
                cohort["asset_roles"] = serde_json::json!(roles);
            }
            cohort
        });
        let targets = serde_json::Value::Array(targets);
        let observed = if chat {
            route_performance::recent_chat_outcomes(
                exec, scope, &workload, operation.as_ref(), &targets, WINDOW_DAYS, MAXIMUM_SAMPLES,
                compare_by_price || measure_chat,
            ).await?
        } else {
            route_performance::recent_outcomes(
                exec, scope, &workload, operation.as_ref(), &targets, WINDOW_DAYS, MAXIMUM_SAMPLES, include_cost,
            ).await?
        };
        for row in observed {
            if let Some(candidate) = quote
                .candidates
                .iter_mut()
                .find(|candidate| candidate.offer_id == row.offer_id)
            {
                let enough_samples = row.samples >= MINIMUM_SAMPLES;
                candidate.performance = Some(OfferPerformance {
                    samples: row.samples,
                    succeeded: row.succeeded,
                    unconfirmed: row.unconfirmed,
                    median_ms: if rank_outcomes || enough_samples { row.median_ms } else { None },
                    latency_basis: chat.then_some(LatencyBasis::ProviderSendToCompletion),
                    chat: chat_distributions(&row),
                    balanced: None,
                    cost: include_cost.then(|| CostEvidence {
                        settled: row.settled_samples,
                        settled_usd_nanos: row.settled_usd_nanos,
                    }),
                });
            }
        }
    }
    if let Some(thresholds) = thresholds {
        apply_thresholds(&mut quote, scope, thresholds)?;
    }

    let priority = quote
        .candidates
        .first()
        .and_then(|candidate| candidate.preference_rank);
    let coding_primary = quote.input.is_auto_code().then(|| quote.selected_candidate()).flatten();
    let group = quote
        .candidates
        .iter()
        .take_while(|candidate| {
            candidate.reason == Reason::Eligible && candidate.preference_rank == priority
                && coding_primary.is_none_or(|primary| candidate.model == primary.model
                    && candidate.coding_priority == primary.coding_priority)
                && (quote.input.fallback_offer_ids.is_empty()
                    || (!quote.input.fallback_offer_ids.contains(&candidate.offer_id)
                        && quote.selected_candidate().is_some_and(|primary| candidate.same_applied_output(primary))))
        })
        .count();
    let ranked_chat = performance_sort.and_then(|sort| rank_chat_offers(&quote.candidates[..group], sort));
    let eligible_group = &mut quote.candidates[..group];
    let applied = ranked_chat.is_some() || performance_sort.is_none() && rank_outcomes && group > 1
        && if include_cost {
            ready_for_cost_ranking(eligible_group)
        } else {
            eligible_group.iter().all(|candidate| {
                candidate
                    .performance
                    .as_ref()
                    .is_some_and(|evidence| evidence.samples >= MINIMUM_SAMPLES)
            })
        };
    let prior = (applied || performance_targets.is_some())
        .then(|| eligible_group.iter().map(|c| c.offer_id.clone()).collect::<Vec<_>>());
    if applied {
        if let Some(ranked) = ranked_chat {
            for (index, candidate) in ranked {
                eligible_group[index] = candidate;
            }
        } else {
            // Equal-success rows can only break a tie by latency when the whole group shares a clock.
            let basis = |candidate: &Candidate| candidate.performance.as_ref().and_then(|evidence| evidence.latency_basis);
            let compare_latency = eligible_group.iter().all(|candidate| basis(candidate) == basis(&eligible_group[0]));
            // Stable sorting keeps estimated price and offer ID as the final tie breakers.
            eligible_group.sort_by(|a, b| match (&a.performance, &b.performance) {
                (Some(left), Some(right)) if include_cost => {
                    compare_cost(left, right).then_with(|| compare_performance(left, right, compare_latency))
                }
                (Some(left), Some(right)) => compare_performance(left, right, compare_latency),
                _ => Ordering::Equal,
            });
        }
    }
    let targets_outcome = performance_targets.map(|targets| prefer_chat_targets(eligible_group, targets));
    if let Some(prior) = prior {
        let ranked: Vec<_> = eligible_group.iter().map(|c| c.offer_id.as_str()).collect();
        if ranked != prior {
            // Bind changes to route order, while allowing fresh measurements of an unchanged order.
            let identity = serde_json::to_vec(&(&quote.id, scope.client_ref, &ranked))
                .map_err(|_| ApiError::Internal("could not encode observed route order".into()))?;
            quote.id = format!("quo_{}", digest(identity));
        }
        quote.selected_offer_id = eligible_group.first().map(|c| c.offer_id.clone());
    }
    if thresholds.is_some() && !quote.input.fallback_offer_ids.is_empty()
        && quote.selected_candidate().is_some_and(|primary|
            !catalog.valid_fallbacks(primary, &quote.candidates, &quote.input))
    {
        quote.selected_offer_id = None;
    }
    quote.performance_window = Some(PerformanceWindow {
        window_days: WINDOW_DAYS,
        minimum_samples: MINIMUM_SAMPLES,
        maximum_samples: MAXIMUM_SAMPLES,
        applied,
        targets_outcome,
        effective_cost_fallback: None,
    });
    Ok(quote)
}

fn prefer_chat_targets(candidates: &mut [Candidate], targets: PerformanceTargets) -> PerformanceTargetsOutcome {
    use PerformanceTargetsOutcome::{InsufficientEvidence, Met, NoMatch};
    let Some(primary) = candidates.first() else { return InsufficientEvidence };
    let mut comparable = Vec::new();
    let mut has_match = false;
    let mut incomplete = false;
    for (index, candidate) in candidates.iter().enumerate().filter(|(_, candidate)| candidate.same_applied_output(primary)) {
        let result = matches_targets(candidate.performance.as_ref().and_then(|evidence| evidence.chat.as_ref()), targets);
        has_match |= result == Some(true);
        incomplete |= result.is_none();
        comparable.push((index, result == Some(true)));
    }
    if !has_match {
        return if incomplete { InsufficientEvidence } else { NoMatch };
    }
    // Stable grouping preserves the price, configured ranking, and fallback order inside each tier.
    let ordered: Vec<_> = {
        let candidates = &*candidates;
        [true, false].into_iter().flat_map(|matched| {
            comparable.iter().filter(move |(_, hit)| *hit == matched).map(move |(index, _)| candidates[*index].clone())
        }).collect()
    };
    for ((index, _), candidate) in comparable.into_iter().zip(ordered) {
        candidates[index] = candidate;
    }
    Met
}

fn matches_targets(evidence: Option<&ChatPerformanceEvidence>, targets: PerformanceTargets) -> Option<bool> {
    let evidence = evidence?;
    let latency = targets.max_first_output_p90_ms.map_or(Some(true), |cap| {
        evidence.first_output.p90_ms.map(|ms| ms <= i64::from(cap))
    });
    let throughput = targets.min_throughput_p10_tokens_per_second.map_or(Some(true), |floor| {
        evidence.throughput.p10_tokens_per_second.map(|tps| tps >= f64::from(floor))
    });
    match (latency, throughput) {
        (Some(false), _) | (_, Some(false)) => Some(false),
        (Some(true), Some(true)) => Some(true),
        _ => None,
    }
}

fn rank_chat_offers(candidates: &[Candidate], sort: Sort) -> Option<Vec<(usize, Candidate)>> {
    if sort == Sort::Balanced {
        return balanced::rank(candidates);
    }
    if sort == Sort::ToolQuality {
        return tool_quality::rank(candidates);
    }
    if sort == Sort::EffectiveCost {
        return effective_cost::rank(candidates);
    }
    let primary = candidates.first()?;
    let comparable = candidates.iter().enumerate()
        .filter(|(_, candidate)| candidate.same_applied_output(primary));
    let mut ranked: Vec<_> = comparable.clone().map(|(_, candidate)| {
        let evidence = candidate.performance.as_ref()?.chat.as_ref()?;
        // Both scores sort ascending so the higher tokens-per-second observation comes first.
        let score = match sort {
            Sort::Latency => evidence.first_output.p90_ms.map(|value| value as f64),
            Sort::Throughput => evidence.throughput.p10_tokens_per_second.map(|value| -value),
            Sort::Price | Sort::Balanced | Sort::ToolQuality | Sort::EffectiveCost => None,
        }?;
        Some((score, candidate))
    }).collect::<Option<_>>()?;
    if ranked.len() < 2 {
        return None;
    }
    // Preserve price order for ties and keep incomparable output shapes in their original slots.
    ranked.sort_by(|(a, _), (b, _)| a.total_cmp(b));
    Some(comparable.zip(ranked).map(|((index, _), (_, candidate))| (index, candidate.clone())).collect())
}

fn apply_thresholds(quote: &mut Quote, scope: RequestScope<'_>, thresholds: OfferThresholds) -> ApiResult<()> {
    let mut excluded = Vec::new();
    for candidate in quote.candidates.iter_mut().filter(|candidate| candidate.reason == Reason::Eligible) {
        if let Some(reason) = thresholds.exclusion(candidate.performance.as_ref()) {
            candidate.reason = reason;
            excluded.push((candidate.offer_id.as_str(), reason));
        }
    }
    if excluded.is_empty() {
        return Ok(());
    }
    let identity = serde_json::to_vec(&(&quote.id, scope.client_ref, &excluded))
        .map_err(|_| ApiError::Internal("could not encode offer threshold decisions".into()))?;
    quote.id = format!("quo_{}", digest(identity));
    quote.candidates.sort_by_key(|candidate| (
        quote.pinned_offer_id.as_ref().is_some_and(|id| id != &candidate.offer_id),
        candidate.reason != Reason::Eligible,
    ));
    if quote.input.is_auto_code() {
        super::chat::auto_code::group_selected_model(&mut quote.candidates);
    }
    quote.selected_offer_id = quote.candidates.first()
        .filter(|candidate| candidate.reason == Reason::Eligible
            && !quote.input.fallback_offer_ids.contains(&candidate.offer_id))
        .map(|candidate| candidate.offer_id.clone());
    Ok(())
}

/// Historical measurements require the same permission as other request evidence.
pub(super) fn apply_visibility(access: &Access, quote: &mut Quote) {
    if !access.can_read_requests {
        for candidate in &mut quote.candidates {
            candidate.performance = None;
            candidate.tool_quality = None;
            candidate.effective_cost = None;
        }
        quote.performance_window = None;
    }
    quote.include_alternatives();
}

fn ready_for_cost_ranking(candidates: &[Candidate]) -> bool {
    let first = &candidates[0];
    candidates.iter().all(|candidate| {
        candidate.applied_aspect_ratio == first.applied_aspect_ratio
            && candidate.output_size == first.output_size
            && candidate.applied_output == first.applied_output
            && candidate
                .performance
                .as_ref()
                .is_some_and(OfferPerformance::fully_settled)
    }) && candidates.iter().any(|candidate| {
        candidate
            .performance
            .as_ref()
            .is_some_and(|evidence| evidence.succeeded > 0)
    })
}

fn compare_cost(left: &OfferPerformance, right: &OfferPerformance) -> Ordering {
    match (left.cost_per_completion(), right.cost_per_completion()) {
        // Compare exact fractions. Each total covers at most 100 nonnegative i64 amounts.
        (Some((left_total, left_successes)), Some((right_total, right_successes))) => {
            (left_total * right_successes).cmp(&(right_total * left_successes))
        }
        (Some(_), None) => Ordering::Less,
        (None, Some(_)) => Ordering::Greater,
        (None, None) => Ordering::Equal,
    }
}

fn compare_performance(left: &OfferPerformance, right: &OfferPerformance, compare_latency: bool) -> Ordering {
    (right.succeeded * left.samples)
        .cmp(&(left.succeeded * right.samples))
        .then_with(|| {
            if compare_latency {
                left.median_ms.unwrap_or(i64::MAX).cmp(&right.median_ms.unwrap_or(i64::MAX))
            } else {
                Ordering::Equal
            }
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn thresholds_require_sufficient_samples_and_keep_exact_boundaries() {
        let thresholds = OfferThresholds {
            min_success_rate_bps: Some(9_500),
            max_median_latency_ms: Some(500),
        };
        let evidence = OfferPerformance {
            samples: 20, succeeded: 19, unconfirmed: 1, median_ms: Some(500), latency_basis: None, cost: None, chat: None,
            balanced: None,
        };
        assert_eq!(thresholds.exclusion(None), Some(Reason::InsufficientOfferEvidence));
        assert_eq!(thresholds.exclusion(Some(&evidence)), None);
        assert_eq!(
            thresholds.exclusion(Some(&OfferPerformance { median_ms: Some(501), ..evidence.clone() })),
            Some(Reason::AboveOfferMedianLatency),
        );
        assert_eq!(
            thresholds.exclusion(Some(&OfferPerformance { succeeded: 18, ..evidence })),
            Some(Reason::BelowOfferSuccessRate),
        );
    }

    #[test]
    fn compares_completion_fraction_then_successful_latency() {
        let slow = OfferPerformance {
            samples: 40,
            succeeded: 30,
            unconfirmed: 5,
            median_ms: Some(1500),
            latency_basis: None,
            cost: None,
            chat: None,
            balanced: None,
        };
        let fast = OfferPerformance {
            samples: 20,
            succeeded: 15,
            unconfirmed: 2,
            median_ms: Some(750),
            latency_basis: None,
            cost: None,
            chat: None,
            balanced: None,
        };
        let less_reliable = OfferPerformance {
            succeeded: 14,
            median_ms: Some(250),
            ..fast.clone()
        };
        assert_eq!(compare_performance(&fast, &slow, true), Ordering::Less);
        assert_eq!(compare_performance(&slow, &less_reliable, true), Ordering::Less);
        assert_eq!(compare_performance(&fast, &fast, true), Ordering::Equal);
        let direct = OfferPerformance { latency_basis: Some(LatencyBasis::ProviderSendToCompletion), ..fast };
        assert_eq!(compare_performance(&direct, &slow, false), Ordering::Equal);
        assert_eq!(compare_performance(&direct, &less_reliable, false), Ordering::Less);
    }

    #[test]
    fn compares_exact_settled_costs_and_keeps_zero_cost_distinct_from_zero_success() {
        let cost = |total: &str, succeeded| OfferPerformance {
            samples: 20,
            succeeded,
            unconfirmed: 0,
            median_ms: None,
            latency_basis: None,
            chat: None,
            balanced: None,
            cost: Some(CostEvidence {
                settled: 20,
                settled_usd_nanos: Some(total.into()),
            }),
        };
        let first = cost("9007199254740995", 3);
        let mut second = cost("9007199254740994", 3);
        let no_completions = cost("0", 0);
        let fully_credited = cost("0", 20);
        assert_eq!(compare_cost(&second, &first), Ordering::Less);
        assert_eq!(compare_cost(&second, &no_completions), Ordering::Less);
        assert_eq!(compare_cost(&fully_credited, &second), Ordering::Less);
        assert_eq!(
            compare_cost(&second, &cost("18014398509481988", 6)),
            Ordering::Equal
        );
        assert!(second.fully_settled());
        second.cost.as_mut().unwrap().settled = 19;
        assert!(!second.fully_settled());
    }
}
