use db_queries::gateway_requests::{RequestRow, RequestStatus};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    catalog::{Adapter, Offer, Pricing, MAX_RATE},
    quote::Quote,
};

/// Operator-reviewed input tariffs for the exact compatible chat offer.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = PromptCacheRates)]
pub struct Rates {
    /// Uncached input rate this review applies to.
    #[schema(minimum = 0, maximum = 1000000000)]
    pub usd_nanos_per_1000_input_tokens: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(minimum = 0, maximum = 1000000000)]
    pub usd_nanos_per_1000_cached_input_tokens: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(minimum = 0, maximum = 1000000000)]
    pub usd_nanos_per_1000_cache_write_tokens: Option<i64>,
}

impl Rates {
    pub(super) fn valid_for(self, offer: &Offer) -> bool {
        let fresh = self.usd_nanos_per_1000_input_tokens;
        let read = self.usd_nanos_per_1000_cached_input_tokens;
        let write = self.usd_nanos_per_1000_cache_write_tokens;
        offer.adapter == Adapter::OpenAiCompatibleChat
            && matches!(offer.pricing, Pricing::Text { .. })
            && (0..=MAX_RATE).contains(&fresh)
            && (read.is_some() || write.is_some())
            && read.is_none_or(|rate| (0..=fresh).contains(&rate))
            && write.is_none_or(|rate| (fresh..=MAX_RATE).contains(&rate) && (!offer.zero_rated || fresh != 0 || rate == 0))
    }

    pub(super) fn matches(self, offer: &Offer) -> bool {
        self.valid_for(offer) && matches!(offer.pricing, Pricing::Text { usd_nanos_per_1000_input_tokens, .. }
            if usd_nanos_per_1000_input_tokens == self.usd_nanos_per_1000_input_tokens)
    }
}

/// Comparison with charging every reported input token at the quoted uncached rate.
#[derive(Serialize, ToSchema)]
#[schema(as = PromptCacheCost)]
pub struct Effect {
    rates: Rates,
    #[serde(skip_serializing_if = "Option::is_none")]
    read_savings_usd_nanos: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    write_premium_usd_nanos: Option<String>,
    /// Savings less premiums, which can be negative. Requires both components.
    #[serde(skip_serializing_if = "Option::is_none")]
    net_savings_usd_nanos: Option<String>,
}

pub(super) fn recorded(row: &RequestRow, quote: &Quote) -> Option<Effect> {
    if row.adapter != "openai_compatible_chat" || row.status != RequestStatus::Succeeded {
        return None;
    }
    let offer_id = match row.fallback_estimate {
        Some(_) => row.fallback_offer_id.as_deref()?,
        None => quote.selected_offer_id.as_deref()?,
    };
    let offer = quote.candidates.iter().find(|offer| {
        offer.offer_id == offer_id && offer.provider.as_str() == row.provider
    })?;
    calculate(offer.prompt_cache_rates?, row.input_tokens?, row.cached_input_tokens, row.cache_write_input_tokens)
}

fn calculate(rates: Rates, input: i32, cached: Option<i32>, written: Option<i32>) -> Option<Effect> {
    if input < 0 || cached.is_some_and(|count| !(0..=input).contains(&count))
        || written.is_some_and(|count| !(0..=input).contains(&count))
        || i64::from(cached.unwrap_or(0)) + i64::from(written.unwrap_or(0)) > i64::from(input)
    {
        return None;
    }
    let fresh = i128::from(rates.usd_nanos_per_1000_input_tokens);
    let savings = cached.zip(rates.usd_nanos_per_1000_cached_input_tokens)
        .map(|(tokens, rate)| (fresh - i128::from(rate)) * i128::from(tokens));
    let premium = written.zip(rates.usd_nanos_per_1000_cache_write_tokens)
        .map(|(tokens, rate)| (i128::from(rate) - fresh) * i128::from(tokens));
    if savings.is_none() && premium.is_none() {
        return None;
    }
    Some(Effect {
        rates,
        read_savings_usd_nanos: savings.map(round_nanos),
        write_premium_usd_nanos: premium.map(round_nanos),
        net_savings_usd_nanos: savings.zip(premium).map(|(read, write)| round_nanos(read - write)),
    })
}

fn round_nanos(thousandths: i128) -> String {
    ((thousandths + 500 * thousandths.signum()) / 1000).to_string()
}

#[cfg(test)]
mod tests {
    use super::{calculate, Rates};

    const RATES: Rates = Rates {
        usd_nanos_per_1000_input_tokens: 10_000,
        usd_nanos_per_1000_cached_input_tokens: Some(2_000),
        usd_nanos_per_1000_cache_write_tokens: Some(15_000),
    };

    #[test]
    fn distinguishes_partial_observations_net_premiums_and_invalid_splits() {
        let zero = calculate(RATES, 24, Some(0), None).unwrap();
        assert_eq!(zero.read_savings_usd_nanos.as_deref(), Some("0"));
        assert_eq!(zero.net_savings_usd_nanos, None);
        let premium = calculate(RATES, 24, Some(1), Some(8)).unwrap();
        assert_eq!(premium.net_savings_usd_nanos.as_deref(), Some("-32"));
        assert!(calculate(RATES, 24, Some(20), Some(5)).is_none());
        assert!(calculate(RATES, 24, None, None).is_none());
    }

    #[test]
    fn rounds_net_once_at_nano_usd_precision() {
        let rates = Rates {
            usd_nanos_per_1000_input_tokens: 1_000,
            usd_nanos_per_1000_cached_input_tokens: Some(490),
            usd_nanos_per_1000_cache_write_tokens: Some(1_490),
        };
        let effect = calculate(rates, 2, Some(1), Some(1)).unwrap();
        assert_eq!(effect.read_savings_usd_nanos.as_deref(), Some("1"));
        assert_eq!(effect.write_premium_usd_nanos.as_deref(), Some("0"));
        assert_eq!(effect.net_savings_usd_nanos.as_deref(), Some("0"));
    }
}
