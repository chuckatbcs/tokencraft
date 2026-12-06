use std::time::Duration;

use db_queries::gateway_requests::RequestTraceRow;
use serde::Serialize;
use utoipa::ToSchema;

const MAX_DURATION_US: i64 = 120_000_000;

#[derive(Clone, Copy, Serialize, ToSchema)]
pub(super) struct RoutingDecisionTiming {
    /// Elapsed gateway admission routing time in microseconds.
    #[schema(minimum = 0, maximum = 120000000)]
    pub(super) duration_us: i64,
    source: TimingSource,
}

#[derive(Clone, Copy, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = RoutingDecisionTimingSource)]
enum TimingSource {
    GatewayAdmissionMonotonic,
}

pub(super) fn observe(quote: Duration, selection: Duration) -> Option<i64> {
    let elapsed = quote.checked_add(selection)?;
    let duration_us = i64::try_from(elapsed.as_micros()).ok()?;
    (duration_us <= MAX_DURATION_US).then_some(duration_us)
}

impl RoutingDecisionTiming {
    pub(super) fn recorded(row: &RequestTraceRow) -> Option<Self> {
        let duration_us = row.routing_decision_us.filter(|elapsed| (0..=MAX_DURATION_US).contains(elapsed))?;
        match row.routing_decision_source.as_deref() {
            Some("gateway_admission_monotonic") => Some(Self { duration_us, source: TimingSource::GatewayAdmissionMonotonic }),
            _ => None,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn measured_segments_keep_submillisecond_precision_and_omit_outliers() {
        assert_eq!(observe(Duration::from_micros(900), Duration::from_micros(350)), Some(1250));
        assert_eq!(observe(Duration::from_nanos(600), Duration::from_nanos(600)), Some(1));
        assert_eq!(observe(Duration::ZERO, Duration::ZERO), Some(0));
        assert_eq!(observe(Duration::from_secs(120), Duration::from_micros(1)), None);
    }
}
