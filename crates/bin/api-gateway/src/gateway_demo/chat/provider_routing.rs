use chrono::{TimeDelta, Utc};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    super::{
        catalog::{valid_identifier, Catalog, Provider},
        data_handling::DataRequirements,
        providers::ProviderRuntime,
        quote::{Quote, Reason, MAX_QUOTE_ALTERNATIVES},
        quote_seals::TTL_SECONDS,
        routing_policy::validate_provider_order,
    },
    max_price::{self, MaxPrice},
    quantization::{self, Quantization},
    ChatError,
};

const MAX_PROVIDERS: usize = 32;
const MAX_OFFERS: usize = 32;

pub(in crate::gateway_demo) mod project;

#[derive(Clone, Debug, Default, PartialEq, Eq, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ChatProviderRouting)]
pub(in crate::gateway_demo) struct ProviderRouting {
    /// Ordered TokenCraft catalog providers to prefer.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(min_items = 1, max_items = 32)]
    order: Option<Vec<Provider>>,
    /// Restrict selection to these providers.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(min_items = 1, max_items = 32)]
    only: Option<Vec<Provider>>,
    /// Exclude these providers from every attempt.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[schema(max_items = 32)]
    ignore: Vec<Provider>,
    /// Prefer exact scoped catalog offers in this order within each model.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(min_items = 1, max_items = 32)]
    order_offers: Option<Vec<String>>,
    /// Restrict every attempt to these exact scoped catalog offers.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(min_items = 1, max_items = 32)]
    only_offers: Option<Vec<String>>,
    /// Exclude these exact catalog offers from every attempt.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[schema(max_items = 32)]
    ignore_offers: Vec<String>,
    /// Enable same-model fallback before any output. Defaults to true with a nonempty provider configuration.
    #[serde(skip_serializing_if = "Option::is_none")]
    allow_fallbacks: Option<bool>,
    /// Require a zero retention declaration covering the full upstream route.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    zdr: bool,
    /// Require declared zero retention or retention exclusively for abuse prevention.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    require_abuse_prevention_only: bool,
    /// Require dated operator review of the applicable declared data handling.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    require_current_assurance: bool,
    /// Require one of these operator-declared execution precisions.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(min_items = 1, max_items = 11)]
    quantizations: Option<Vec<Quantization>>,
    /// Hard prompt or completion unit ceilings in USD per million tokens. Estimated total cost is checked separately.
    #[serde(default, deserialize_with = "max_price::present", skip_serializing_if = "Option::is_none")]
    max_price: Option<MaxPrice>,
    /// Rank eligible offers by price, cache-aware estimated cost, or recent performance. Conflicts with either order field.
    #[serde(skip_serializing_if = "Option::is_none")]
    sort: Option<Sort>,
    /// Prefer offers with measured performance that meets these soft targets.
    #[serde(skip_serializing_if = "Option::is_none")]
    performance_targets: Option<PerformanceTargets>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ChatPerformanceTargets)]
pub(in crate::gateway_demo) struct PerformanceTargets {
    /// Maximum measured p90 time to the first durably stored stream output, in milliseconds.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(minimum = 1)]
    pub(in crate::gateway_demo) max_first_output_p90_ms: Option<u32>,
    /// Minimum measured p10 output tokens per send-to-completion second.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(minimum = 1)]
    pub(in crate::gateway_demo) min_throughput_p10_tokens_per_second: Option<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ChatProviderSort)]
pub(in crate::gateway_demo) enum Sort {
    Price,
    /// Lowest 90th-percentile time from provider send to the first durably stored output.
    Latency,
    /// Highest 10th-percentile provider-reported output tokens per send-to-completion second.
    Throughput,
    /// Trade off estimated price, recent latency, throughput, and completion reliability.
    Balanced,
    /// Prefer higher observed tool-contract validity for the same tool-bearing workload.
    ToolQuality,
    /// Prefer the conservative cache-aware estimate derived from recent complete usage reports.
    EffectiveCost,
}

impl Sort {
    pub(in crate::gateway_demo) fn label(self) -> &'static str {
        match self {
            Self::Price => "Estimated cost",
            Self::Latency => "Recent first-output latency (p90)",
            Self::Throughput => "Recent output throughput (p10)",
            Self::Balanced => "Balanced price and performance",
            Self::ToolQuality => "Observed tool-call validity",
            Self::EffectiveCost => "Effective cache cost (p90 estimate)",
        }
    }
}

impl ProviderRouting {
    pub(super) fn with_shortcut(mut self, sort: Sort) -> crate::error::ApiResult<Self> {
        if self.order.is_some() || self.order_offers.is_some() || self.sort.is_some_and(|explicit| explicit != sort) {
            return Err(crate::error::ApiError::BadRequest(
                "the model routing suffix conflicts with provider.sort, provider.order, or provider.order_offers".into(),
            ));
        }
        self.sort = Some(sort);
        self.allow_fallbacks.get_or_insert(true);
        Ok(self)
    }

    pub(super) fn preset(
        only: Option<Vec<Provider>>,
        ignore: Vec<Provider>,
        order: Option<Vec<Provider>>,
        sort: Option<Sort>,
        quantizations: Option<Vec<Quantization>>,
        max_price: Option<MaxPrice>,
    ) -> Self {
        Self { only, ignore, order, sort, quantizations, max_price, ..Self::default() }
    }

    pub(super) fn normalize(mut self) -> Result<Option<Self>, ChatError> {
        if let Some(levels) = &mut self.quantizations {
            levels.sort_unstable();
            if levels.is_empty() || levels.len() > quantization::MAX_LEVELS
                || levels.windows(2).any(|pair| pair[0] == pair[1])
            {
                return Err(ChatError::parameter("invalid_value",
                    "Supply one through eleven distinct quantization levels.", "provider.quantizations"));
            }
        }
        for (field, list, nonempty) in [
            ("provider.order", self.order.as_deref(), true),
            ("provider.only", self.only.as_deref(), true),
            ("provider.ignore", Some(self.ignore.as_slice()), false),
        ] {
            if list.is_some_and(|values| {
                values.len() > MAX_PROVIDERS || (nonempty && values.is_empty())
            }) || validate_provider_order(list).is_err()
            {
                return Err(ChatError::parameter(
                    "invalid_value",
                    "Supply up to 32 distinct provider IDs, with at least one for order and only.",
                    field,
                ));
            }
        }
        if self.sort.is_some() && self.order.is_some() {
            return Err(ChatError::parameter(
                "conflicting_parameters",
                "Supply either provider.sort or provider.order.",
                "provider.sort",
            ));
        }
        if self.performance_targets.is_some_and(|targets| {
            let latency = targets.max_first_output_p90_ms;
            let throughput = targets.min_throughput_p10_tokens_per_second;
            (latency.is_none() && throughput.is_none()) || latency == Some(0) || throughput == Some(0)
        }) {
            return Err(ChatError::parameter(
                "invalid_value",
                "Supply one or both performance targets as positive integers.",
                "provider.performance_targets",
            ));
        }
        if self
            .only
            .as_ref()
            .is_some_and(|only| only.iter().any(|provider| self.ignore.contains(provider)))
        {
            return Err(ChatError::parameter(
                "conflicting_parameters",
                "Remove providers shared by provider.only and provider.ignore.",
                "provider.ignore",
            ));
        }
        if self.order.as_ref().is_some_and(|order| {
            order.iter().any(|provider| {
                self.ignore.contains(provider)
                    || self
                        .only
                        .as_ref()
                        .is_some_and(|only| !only.contains(provider))
            })
        }) {
            return Err(ChatError::parameter(
                "conflicting_parameters",
                "Use provider.order entries allowed by provider.only and provider.ignore.",
                "provider.order",
            ));
        }
        for (field, list, nonempty) in [
            ("provider.order_offers", self.order_offers.as_deref(), true),
            ("provider.only_offers", self.only_offers.as_deref(), true),
            ("provider.ignore_offers", Some(self.ignore_offers.as_slice()), false),
        ] {
            if list.is_some_and(|values| values.len() > MAX_OFFERS || (nonempty && values.is_empty())
                || values.iter().enumerate().any(|(index, id)| !valid_identifier(id) || values[..index].contains(id)))
            {
                return Err(ChatError::parameter("invalid_value",
                    "Supply up to 32 distinct catalog offer IDs, with at least one for order_offers and only_offers.", field));
            }
        }
        if self.only_offers.as_ref().is_some_and(|only| only.iter().any(|id| self.ignore_offers.contains(id))) {
            return Err(ChatError::parameter("conflicting_parameters",
                "Remove offer IDs shared by provider.only_offers and provider.ignore_offers.", "provider.ignore_offers"));
        }
        if let Some(order) = &self.order_offers {
            if self.order.is_some() || self.sort.is_some() || self.performance_targets.is_some() {
                return Err(ChatError::parameter("conflicting_parameters",
                    "Use provider.order_offers without provider.order, provider.sort, or provider.performance_targets.", "provider.order_offers"));
            }
            if order.iter().any(|id| !self.offer_passes_filters(id)) {
                return Err(ChatError::parameter("conflicting_parameters",
                    "Use provider.order_offers entries allowed by provider.only_offers and provider.ignore_offers.", "provider.order_offers"));
            }
        }
        if self.order.is_none()
            && self.only.is_none()
            && self.ignore.is_empty()
            && self.order_offers.is_none()
            && self.only_offers.is_none()
            && self.ignore_offers.is_empty()
            && self.allow_fallbacks.is_none()
            && !self.zdr
            && !self.require_abuse_prevention_only
            && !self.require_current_assurance
            && self.quantizations.is_none()
            && self.max_price.is_none()
            && self.sort.is_none()
            && self.performance_targets.is_none()
        {
            return Ok(None);
        }
        if let Some(only) = &mut self.only {
            only.sort_unstable();
        }
        self.ignore.sort_unstable();
        if let Some(only) = &mut self.only_offers {
            only.sort_unstable();
        }
        self.ignore_offers.sort_unstable();
        self.allow_fallbacks.get_or_insert(true);
        Ok(Some(self))
    }

    pub(super) fn preferred_providers(&self) -> Option<Vec<Provider>> {
        self.order.clone().or_else(|| self.sort.map(|_| Vec::new()))
    }

    pub(in crate::gateway_demo) fn has_explicit_preference(&self) -> bool {
        self.order.is_some() || self.order_offers.is_some() || self.sort.is_some() || self.performance_targets.is_some()
    }

    pub(in crate::gateway_demo) fn performance_sort(&self) -> Option<Sort> {
        self.sort.filter(|sort| *sort != Sort::Price)
    }

    pub(in crate::gateway_demo) fn replace_effective_cost_for_preview(&mut self) {
        if self.sort == Some(Sort::EffectiveCost) {
            self.sort = Some(Sort::Price);
        }
    }

    pub(in crate::gateway_demo) fn performance_targets(&self) -> Option<PerformanceTargets> {
        self.performance_targets
    }

    pub(super) fn data_requirements(&self) -> Option<DataRequirements> {
        (self.zdr || self.require_abuse_prevention_only || self.require_current_assurance).then_some(DataRequirements {
            max_retention_seconds: self.zdr.then_some(0),
            require_abuse_prevention_only: self.require_abuse_prevention_only.then_some(true),
            require_current_assurance: self.require_current_assurance.then_some(true),
            ..Default::default()
        })
    }

    pub(super) fn fallbacks_allowed(&self) -> bool {
        self.allow_fallbacks != Some(false)
    }

    pub(in crate::gateway_demo) fn quantizations(&self) -> Option<&[Quantization]> {
        self.quantizations.as_deref()
    }

    pub(in crate::gateway_demo) fn max_price(&self) -> Option<MaxPrice> {
        self.max_price
    }

    pub(in crate::gateway_demo) fn allows_quantization(&self, declared: Option<Quantization>) -> bool {
        self.quantizations().is_none_or(|levels| quantization::allows(levels, declared))
    }

    pub(in crate::gateway_demo) fn allows(&self, provider: &Provider) -> bool {
        self.only
            .as_ref()
            .is_none_or(|only| only.contains(provider))
            && !self.ignore.contains(provider)
            && (self.allow_fallbacks != Some(false)
                || self
                    .order
                    .as_ref()
                    .is_none_or(|order| order.contains(provider)))
    }

    pub(in crate::gateway_demo) fn allows_offer(&self, id: &str) -> bool {
        self.offer_passes_filters(id) && (self.fallbacks_allowed()
            || self.order_offers.as_ref().is_none_or(|order| order.iter().any(|entry| entry == id)))
    }

    fn offer_passes_filters(&self, id: &str) -> bool {
        self.only_offers.as_ref().is_none_or(|only| only.iter().any(|entry| entry == id))
            && !self.ignore_offers.iter().any(|entry| entry == id)
    }

    pub(in crate::gateway_demo) fn ordered_offers(&self) -> Option<&[String]> {
        self.order_offers.as_deref()
    }

    pub(in crate::gateway_demo) fn has_offer_filters(&self) -> bool {
        self.only_offers.is_some() || !self.ignore_offers.is_empty()
            || self.order_offers.is_some() && !self.fallbacks_allowed()
    }
}

pub(in crate::gateway_demo) fn approve_fallbacks(quote: &mut Quote, catalog: &Catalog, runtime: Option<&ProviderRuntime>) {
    let by_model = quote.can_switch_models();
    let routing = quote.provider_routing.as_ref();
    if routing.is_some_and(|routing| !routing.fallbacks_allowed())
        || !by_model && !routing.is_some_and(ProviderRouting::fallbacks_allowed)
    {
        return;
    }
    let (Some(primary), Some(runtime)) = (quote.selected_candidate(), runtime) else { return };
    let target = |id: &str| {
        let offer = catalog.offers.iter().find(|offer| offer.id == id)?;
        let (_, digest) = runtime.chat_offer(offer)?;
        Some((digest, offer.upstream_model.as_deref().filter(|_| by_model)))
    };
    let Some(primary_target) = target(&primary.offer_id) else { return };
    let mut used_targets = vec![primary_target];
    let mut used_models = vec![primary.model.as_deref()];
    let now = Utc::now();
    let mut expires = now + TimeDelta::seconds(TTL_SECONDS);
    if let Some(rate) = &primary.rate_evidence {
        expires = expires.min(rate.valid_until);
    }
    let alternatives = quote.candidates.iter().filter(|candidate| {
        let matches = if by_model { candidate.same_output_shape(primary) } else { candidate.comparable_to(primary) };
        matches && candidate.service_tier == primary.service_tier
            && candidate.reason == Reason::Eligible && candidate.estimated_usd_nanos.is_some()
            && (!quote.input.is_zero_rated() || candidate.estimated_usd_nanos == Some(0))
            && routing.is_none_or(|routing| routing.allows(&candidate.provider) && routing.allows_offer(&candidate.offer_id))
    }).filter_map(|candidate| {
        let target = target(&candidate.offer_id)?;
        let model = candidate.model.as_deref();
        if used_targets.contains(&target) || (!quote.model_order.is_empty() && used_models.contains(&model)) {
            return None;
        }
        if let Some(rate) = &candidate.rate_evidence {
            if rate.valid_until <= now { return None; }
            expires = expires.min(rate.valid_until);
        }
        used_targets.push(target);
        used_models.push(model);
        Some(candidate.offer_id.clone())
    }).take(MAX_QUOTE_ALTERNATIVES).collect::<Vec<_>>();
    if !alternatives.is_empty() {
        quote.input.fallback_offer_ids = alternatives;
        quote.expires_at = Some(expires);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn normalize(value: Value) -> Result<Option<ProviderRouting>, ChatError> {
        serde_json::from_value::<ProviderRouting>(value)
            .expect("fixture controls deserialize")
            .normalize()
    }

    #[test]
    fn provider_controls_normalize_unordered_filters_and_keep_ordered_preference() {
        let first = normalize(json!({
            "order": ["vendor_b", "vendor_a"], "only": ["vendor_b", "vendor_a"], "ignore": ["vendor_d", "vendor_c"],
        })).ok().flatten().unwrap();
        let explicit = normalize(json!({
            "order": ["vendor_b", "vendor_a"], "only": ["vendor_a", "vendor_b"], "ignore": ["vendor_c", "vendor_d"],
            "allow_fallbacks": true,
        })).ok().flatten().unwrap();
        assert_eq!(first, explicit);
        assert_eq!(first.preferred_providers().unwrap()[0].as_str(), "vendor_b");
        assert!(first.allows(&"vendor_a".parse().unwrap()));
        assert!(!first.allows(&"vendor_c".parse().unwrap()));
        assert!(matches!(normalize(json!({})), Ok(None)));
    }

    #[test]
    fn disabling_fallbacks_closes_order_to_unlisted_providers() {
        let closed = normalize(json!({"order":["vendor_b"], "allow_fallbacks":false}))
            .ok()
            .flatten()
            .unwrap();
        let open = normalize(json!({"order":["vendor_b"]}))
            .ok()
            .flatten()
            .unwrap();
        assert!(closed.allows(&"vendor_b".parse().unwrap()));
        assert!(!closed.allows(&"vendor_a".parse().unwrap()));
        assert!(open.allows(&"vendor_a".parse().unwrap()));
    }

    #[test]
    fn rejects_conflicting_or_empty_controls() {
        for value in [
            json!({"only":[]}),
            json!({"order":["vendor_a", "vendor_a"]}),
            json!({"only":["vendor_a"], "ignore":["vendor_a"]}),
            json!({"only":["vendor_b"], "order":["vendor_a"]}),
            json!({"order":["vendor_a"], "sort":"price"}),
            json!({"performance_targets":{}}),
            json!({"performance_targets":{"max_first_output_p90_ms":0}}),
            json!({"performance_targets":{"min_throughput_p10_tokens_per_second":0}}),
            json!({"only_offers":[]}),
            json!({"order_offers":["catalog:second", "catalog:second"]}),
            json!({"ignore_offers":["provider/private"]}),
            json!({"only_offers":["offer-a"], "ignore_offers":["offer-a"]}),
            json!({"only_offers":["offer-a"], "order_offers":["offer-b"]}),
            json!({"order_offers":["offer-a"], "ignore_offers":["offer-a"]}),
            json!({"order_offers":["offer-a"], "order":["vendor_a"]}),
            json!({"order_offers":["offer-a"], "sort":"price"}),
            json!({"order_offers":["offer-a"], "performance_targets":{"max_first_output_p90_ms":1}}),
        ] {
            assert!(normalize(value.clone()).is_err(), "{value}");
        }
    }

    #[test]
    fn exact_offer_filters_conjoin_and_order_stays_significant() {
        let first = normalize(json!({
            "only_offers":["catalog:second", "catalog:first"], "ignore_offers":["retired", "hidden"],
            "order_offers":["catalog:second", "catalog:first"], "only":["vendor_a"],
        })).ok().flatten().unwrap();
        let equivalent = normalize(json!({
            "only_offers":["catalog:first", "catalog:second"], "ignore_offers":["hidden", "retired"],
            "order_offers":["catalog:second", "catalog:first"], "only":["vendor_a"], "allow_fallbacks":true,
        })).ok().flatten().unwrap();
        assert_eq!(first, equivalent);
        assert!(first.has_explicit_preference());
        assert_eq!(first.ordered_offers().unwrap(), ["catalog:second", "catalog:first"]);
        assert!(first.allows_offer("catalog:second"));
        assert!(!first.allows_offer("catalog:seconds"));
        assert!(!first.allows(&"vendor_b".parse().unwrap()));
        let closed = normalize(json!({"order_offers":["catalog:second"], "allow_fallbacks":false})).ok().flatten().unwrap();
        assert!(!closed.allows_offer("catalog:first"));
        assert!(closed.allows_offer("catalog:second"));
    }

    #[test]
    fn empty_body_controls_leave_legacy_header_selection_available() {
        let body = |provider| {
            serde_json::from_value::<super::super::ChatRequest>(json!({
            "model":"fixture", "messages":[{"role":"user", "content":"hello"}], "provider":provider,
        })).unwrap()
        };
        let mut headers = axum::http::HeaderMap::new();
        headers.insert(
            super::super::PROVIDER_HEADER,
            axum::http::HeaderValue::from_static("vendor_a"),
        );
        let admission = body(json!({})).into_admission(&headers, None).ok().unwrap();
        assert_eq!(admission.input.provider.unwrap().as_str(), "vendor_a");
        assert!(body(json!({"only":["vendor_a"]}))
            .into_admission(&headers, None)
            .is_err());
    }
}
