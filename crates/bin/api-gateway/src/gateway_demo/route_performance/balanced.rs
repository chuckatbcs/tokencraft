use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{Candidate, OfferPerformance, MINIMUM_SAMPLES};

const POINTS: u64 = 10_000;
const PRICE_WEIGHT: u64 = 40;
const LATENCY_WEIGHT: u64 = 20;
const THROUGHPUT_WEIGHT: u64 = 15;
const RELIABILITY_WEIGHT: u64 = 25;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ChatBalancedLatencyMetric)]
pub(in crate::gateway_demo) enum LatencyMetric {
    FirstOutputP90,
    CompletionP90,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, ToSchema)]
#[schema(as = ChatBalancedRouteScore)]
pub(in crate::gateway_demo) struct BalancedRouteScore {
    /// Weighted penalty from zero to 10,000 points. Lower scores rank first.
    pub score_bps: u16,
    pub price_penalty_bps: u16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_metric: Option<LatencyMetric>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latency_penalty_bps: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub throughput_penalty_bps: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reliability_penalty_bps: Option<u16>,
}

pub(super) fn rank(candidates: &[Candidate]) -> Option<Vec<(usize, Candidate)>> {
    let primary = candidates.first()?;
    u64::try_from(primary.estimated_usd_nanos?).ok()?;
    let comparable: Vec<_> = candidates.iter().enumerate().filter_map(|(index, candidate)| {
        let price = u64::try_from(candidate.estimated_usd_nanos?).ok()?;
        candidate.same_applied_output(primary).then_some((index, candidate, price))
    }).collect();
    if comparable.len() < 2 {
        return None;
    }
    let price_reference = positive_median(comparable.iter().map(|(_, _, price)| *price));
    let measured = |metric| observations(&comparable, |evidence| latency(evidence, metric));
    let latency = [LatencyMetric::FirstOutputP90, LatencyMetric::CompletionP90].into_iter().find_map(|metric| {
        let values = measured(metric)?;
        let reference = positive_median(values.iter().copied());
        Some((metric, values, reference))
    });
    let throughput = observations(&comparable, throughput).map(|values| {
        let reference = positive_median(values.iter().copied());
        (values, reference)
    });
    let reliability = observations(&comparable, reliability);
    if latency.is_none() && throughput.is_none() && reliability.is_none() {
        return None;
    }

    let mut ranked: Vec<_> = comparable.iter().enumerate().map(|(position, (_, candidate, price))| {
        let price_penalty_bps = relative_penalty(*price, price_reference);
        let latency_penalty_bps = latency.as_ref().map(|(_, values, reference)| relative_penalty(values[position], *reference));
        let throughput_penalty_bps = throughput.as_ref().map(|(values, reference)| relative_penalty(*reference, values[position]));
        let reliability_penalty_bps = reliability.as_ref().map(|values| values[position]);
        let mut total = u64::from(price_penalty_bps) * PRICE_WEIGHT;
        let mut weight = PRICE_WEIGHT;
        for (points, component_weight) in [
            (latency_penalty_bps, LATENCY_WEIGHT), (throughput_penalty_bps, THROUGHPUT_WEIGHT),
            (reliability_penalty_bps, RELIABILITY_WEIGHT),
        ] {
            if let Some(points) = points {
                total += u64::from(points) * component_weight;
                weight += component_weight;
            }
        }
        let score = BalancedRouteScore {
            score_bps: ((total + weight / 2) / weight) as u16,
            price_penalty_bps,
            latency_metric: latency.as_ref().map(|(metric, _, _)| *metric),
            latency_penalty_bps,
            throughput_penalty_bps,
            reliability_penalty_bps,
        };
        let mut result = (**candidate).clone();
        result.performance.as_mut()?.balanced = Some(score);
        Some((score.score_bps, *price, result))
    }).collect::<Option<_>>()?;
    ranked.sort_by(|(left_score, left_price, left), (right_score, right_price, right)| {
        (left_score, left_price, &left.offer_id).cmp(&(right_score, right_price, &right.offer_id))
    });
    Some(comparable.into_iter().zip(ranked).map(|((index, _, _), (_, _, candidate))| (index, candidate)).collect())
}

/// A metric participates only if it can compare every priced route in this group.
fn observations<T>(
    comparable: &[(usize, &Candidate, u64)],
    measure: impl Fn(&OfferPerformance) -> Option<T>,
) -> Option<Vec<T>> {
    comparable.iter().map(|(_, candidate, _)| measure(candidate.performance.as_ref()?)).collect()
}

fn latency(evidence: &OfferPerformance, metric: LatencyMetric) -> Option<u64> {
    let chat = evidence.chat.as_ref()?;
    let distribution = match metric {
        LatencyMetric::FirstOutputP90 => &chat.first_output,
        LatencyMetric::CompletionP90 => &chat.completion,
    };
    (distribution.samples >= MINIMUM_SAMPLES).then_some(())?;
    u64::try_from(distribution.p90_ms?).ok()
}

fn throughput(evidence: &OfferPerformance) -> Option<u64> {
    let distribution = &evidence.chat.as_ref()?.throughput;
    let rate = distribution.p10_tokens_per_second?;
    (distribution.samples >= MINIMUM_SAMPLES && rate.is_finite() && rate >= 0.0)
        .then_some((rate * 1000.0).round() as u64)
}

fn reliability(evidence: &OfferPerformance) -> Option<u16> {
    if evidence.samples < MINIMUM_SAMPLES || !(0..=evidence.samples).contains(&evidence.succeeded) {
        return None;
    }
    Some(fraction_points((evidence.samples - evidence.succeeded) as u64, evidence.samples as u128))
}

fn positive_median(values: impl Iterator<Item = u64>) -> u64 {
    let mut values: Vec<_> = values.filter(|&value| value > 0).collect();
    if values.is_empty() {
        return 0;
    }
    values.sort_unstable();
    values[values.len() / 2].midpoint(values[(values.len() - 1) / 2])
}

fn relative_penalty(value: u64, reference: u64) -> u16 {
    fraction_points(value, u128::from(value) + u128::from(reference))
}

fn fraction_points(value: u64, denominator: u128) -> u16 {
    if denominator == 0 {
        return 0;
    }
    ((u128::from(value) * u128::from(POINTS) + denominator / 2) / denominator) as u16
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn offer(id: &str, price: Option<i64>, first_ms: u64, completion_ms: u64, rate: u64, successes: u64) -> Candidate {
        serde_json::from_value(json!({
            "offer_id": id, "provider": "fixture", "reason": "eligible", "estimated_usd_nanos": price,
            "performance": { "samples": 40, "succeeded": successes * 2, "unconfirmed": 40 - successes * 2, "median_ms": null,
                "chat": {
                    "first_output": {"samples": 20, "p90_ms": first_ms},
                    "completion": {"samples": 20, "p90_ms": completion_ms},
                    "throughput": {"samples": 20, "p10_tokens_per_second": rate, "p50_tokens_per_second": rate},
                },
            },
        })).unwrap()
    }

    fn score(candidate: &Candidate) -> BalancedRouteScore {
        candidate.performance.as_ref().unwrap().balanced.unwrap()
    }

    #[test]
    fn balanced_can_choose_a_more_expensive_faster_reliable_offer() {
        let cheap = offer("cheap", Some(50), 900, 1500, 5, 10);
        let faster = offer("faster", Some(100), 100, 400, 55, 20);
        let ranked = rank(&[cheap, faster]).unwrap();
        assert_eq!(ranked[0].1.offer_id, "faster");
        let best = score(&ranked[0].1);
        let worse = score(&ranked[1].1);
        assert_eq!(best.latency_metric, Some(LatencyMetric::FirstOutputP90));
        assert_eq!(best.price_penalty_bps, 5714);
        assert_eq!(worse.reliability_penalty_bps, Some(5000));
        assert!(best.score_bps < worse.score_bps);
        assert!(best.price_penalty_bps > worse.price_penalty_bps);
        let unreliable = offer("unreliable", Some(90), 100, 400, 55, 10);
        let reliable = offer("reliable", Some(100), 100, 400, 55, 20);
        assert_eq!(rank(&[unreliable, reliable]).unwrap()[0].1.offer_id, "reliable");
    }

    #[test]
    fn balanced_uses_one_latency_clock_and_leaves_unpriced_and_other_models_in_place() {
        let mut cheap = offer("cheap", Some(100), 1000, 2000, 8, 18);
        let faster = offer("faster", Some(100), 100, 600, 45, 20);
        let observed = cheap.performance.as_mut().unwrap().chat.as_mut().unwrap();
        observed.first_output.samples = 19;
        observed.throughput.samples = 19;
        let unpriced = offer("unpriced", None, 30, 100, 200, 20);
        let mut other = offer("other-model", Some(0), 15, 40, 200, 20);
        other.model = Some("other".into());
        let ranked = rank(&[cheap, unpriced, other, faster]).unwrap();
        assert_eq!(ranked.iter().map(|(slot, row)| (*slot, row.offer_id.as_str())).collect::<Vec<_>>(),
            [(0, "faster"), (3, "cheap")]);
        for (_, row) in ranked {
            let score = score(&row);
            assert_eq!(score.latency_metric, Some(LatencyMetric::CompletionP90));
            assert_eq!(score.throughput_penalty_bps, None);
        }
    }

    #[test]
    fn balanced_preserves_sparse_price_order_and_breaks_measured_ties_deterministically() {
        let mut first = offer("a", Some(0), 100, 500, 30, 20);
        let second = offer("b", Some(0), 100, 500, 30, 20);
        let ranked = rank(&[second.clone(), first.clone()]).unwrap();
        assert_eq!(ranked[0].1.offer_id, "a");
        assert_eq!(score(&ranked[0].1).price_penalty_bps, 0);
        first.performance = None;
        assert!(rank(&[first, second]).is_none());
        assert_eq!(relative_penalty(u64::MAX, 0), 10_000);
    }
}
