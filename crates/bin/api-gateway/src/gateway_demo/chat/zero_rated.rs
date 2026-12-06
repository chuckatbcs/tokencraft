use chrono::{DateTime, Utc};
use db_queries::gateway_requests::ClaimedProviderRun;

use super::super::{
    catalog::{Adapter, Catalog, Offer, Pricing},
    consumer_funding,
    providers::ProviderRuntime,
};

pub(in crate::gateway_demo) const MODEL: &str = "zero-rated";

pub(in crate::gateway_demo) fn has_zero_rates(offer: &Offer) -> bool {
    offer.adapter == Adapter::OpenAiCompatibleChat && matches!(offer.pricing, Pricing::Text {
        usd_nanos_per_1000_input_tokens: 0, usd_nanos_per_1000_output_tokens: 0,
    })
}

pub(in crate::gateway_demo) fn eligible(catalog: &Catalog, offer: &Offer, now: DateTime<Utc>) -> bool {
    offer.zero_rated && has_zero_rates(offer) && !catalog.expired_offer(&offer.id, now)
        && !consumer_funding::is_reserved_offer(catalog, offer)
}

pub(in crate::gateway_demo) fn eligible_binding<'a>(catalog: &Catalog, runtime: &'a ProviderRuntime, offer: &Offer) -> Option<&'a str> {
    if !eligible(catalog, offer, Utc::now()) || offer.local_binding.as_deref().is_some_and(|name| runtime.compute_stack(name).is_some()) {
        return None;
    }
    runtime.managed_offer_billing_binding(offer)
}

pub(in crate::gateway_demo) fn still_eligible(catalog: &Catalog, runtime: &ProviderRuntime, run: &ClaimedProviderRun) -> bool {
    catalog.offers.iter().any(|offer| {
        offer.id == run.offer_id && offer.provider.as_str() == run.provider && offer.adapter.as_str() == run.adapter
            && offer.upstream_model.as_deref() == Some(run.upstream_model.as_str())
            && super::super::catalog::public_model_id(&offer.model) == super::super::catalog::public_model_id(&run.model)
            && eligible_binding(catalog, runtime, offer) == Some(run.binding_digest.as_str())
    })
}
