use std::{cmp::Ordering, collections::BTreeMap};

use chrono::{DateTime, Utc};
use db_queries::gateway_requests::RequestScope;
use serde::Serialize;
use utoipa::ToSchema;

use super::{is_compatible_chat, ModelFilters, ModelSort};
use super::super::{
    availability::credential_pins,
    catalog::{Catalog, Pricing, Provider, VerifiedRate},
    consumer_funding,
    data_handling::DataHandling,
    providers::ProviderRuntime,
    routing_policy::Policies,
    service_tier::ServiceTier,
};
use crate::error::ApiResult;

/// Both component rates came from the one offer selected for catalog sorting.
#[derive(Clone, Serialize, ToSchema)]
pub(in crate::gateway_demo) struct ChatOfferPrice {
    pub(super) offer_id: String,
    provider: Provider,
    service_tier: ServiceTier,
    usd_nanos_per_1000_input_tokens: i64,
    usd_nanos_per_1000_output_tokens: i64,
    /// Omitted for static operator-reviewed catalog rates.
    #[serde(skip_serializing_if = "Option::is_none")]
    rate_evidence: Option<VerifiedRate>,
    /// Data handling declared by the same eligible offer that supplies both rates.
    #[serde(skip_serializing_if = "Option::is_none")]
    data_handling: Option<DataHandling>,
}

impl ChatOfferPrice {
    fn sum(&self) -> i64 {
        self.usd_nanos_per_1000_input_tokens + self.usd_nanos_per_1000_output_tokens
    }

    pub(in crate::gateway_demo) fn cheaper_than(&self, other: &Self) -> bool {
        (self.sum(), &self.offer_id) < (other.sum(), &other.offer_id)
    }

    pub(in crate::gateway_demo) fn sort_order(sort: ModelSort, left: Option<&Self>, right: Option<&Self>) -> Ordering {
        match (left, right) {
            (Some(left), Some(right)) if sort == ModelSort::PricingHighToLow => right.sum().cmp(&left.sum()),
            (Some(left), Some(right)) => left.sum().cmp(&right.sum()),
            (Some(_), None) => Ordering::Less,
            (None, Some(_)) => Ordering::Greater,
            (None, None) => Ordering::Equal,
        }
    }
}

pub(in crate::gateway_demo) struct Snapshot {
    pub observed_at: DateTime<Utc>,
    pub offers: BTreeMap<String, ChatOfferPrice>,
}

impl Snapshot {
    pub(in crate::gateway_demo) async fn load(
        pool: &db::PgPool,
        catalog: &Catalog,
        providers: Option<&ProviderRuntime>,
        scope: RequestScope<'_>,
        policies: &Policies,
        filters: &ModelFilters,
    ) -> ApiResult<Self> {
        let Some(providers) = providers else {
            return Ok(Self { observed_at: Utc::now(), offers: BTreeMap::new() });
        };
        let data = filters.data_requirements(Some(policies));
        let snapshot_started = Utc::now();
        let offers = catalog.offers.iter().filter(|offer| {
            !catalog.model_retired(&offer.model, snapshot_started)
                && policies.discoverable_offer(catalog, offer, scope)
                && filters.matches_offer(catalog, offer, &data)
                && !consumer_funding::is_reserved_offer(catalog, offer)
                && providers.chat_offer(offer).is_some()
                && providers.has_compute_route(offer, scope.account, policies)
                && offer.discoverable_capabilities().iter().any(|capability|
                    is_compatible_chat(offer, capability) && filters.matches_capability(offer, capability))
        });
        let pins = if offers.clone().any(|offer| offer.local_binding.as_deref().is_some_and(|name| providers.tenant_binding(name).is_some())) {
            credential_pins(&mut *pool.acquire().await?, scope, providers, offers.clone()).await?
        } else {
            BTreeMap::new()
        };
        let observed_at = Utc::now();
        let offers = offers.filter_map(|offer| {
            let Pricing::Text {
                usd_nanos_per_1000_input_tokens, usd_nanos_per_1000_output_tokens,
            } = offer.pricing else { return None };
            if catalog.expired_offer(&offer.id, observed_at)
                || pins.get(&offer.id).is_some_and(|pin| !matches!(pin, super::super::availability::CredentialPin::Usable(_)))
            {
                return None;
            }
            Some((offer.id.clone(), ChatOfferPrice {
                offer_id: offer.id.clone(), provider: offer.provider.clone(), service_tier: offer.service_tier,
                usd_nanos_per_1000_input_tokens, usd_nanos_per_1000_output_tokens,
                rate_evidence: catalog.rates.get(&offer.id).cloned(),
                data_handling: DataHandling::projection(offer.data_handling.as_ref(), false),
            }))
        }).collect();
        Ok(Self { observed_at, offers })
    }
}
