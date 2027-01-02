//! Responses for unauthenticated discovery. Keep this boundary independent of
//! operator catalog files and the full quote used for admission and replay.
use std::collections::BTreeMap;

use chrono::{DateTime, Utc};
use serde::Serialize;
use utoipa::ToSchema;

use super::{
    capabilities::{OperationCapability, OutputOptions},
    catalog::{Adapter, Catalog, Offer, Pricing, Provider},
    chat::quantization::Quantization,
    chat_limits::ChatLimits,
    cost_reconciliation::rate_verification::CatalogRateStatus,
    data_handling::DataHandling,
    prompt_cache_cost::Rates,
    quote::{Candidate, ImageSize, ModelCommunityRating, Quote, QuoteInput, Reason},
    reasoning::OfferReasoning,
    routing_policy::Resolution,
    service_tier::ServiceTier,
};

#[derive(Serialize, ToSchema)]
pub(super) struct CatalogOffers<'a> {
    revision: &'a str,
    base_revision: &'a str,
    offers: Vec<PublicOffer<'a>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    cell_processing_regions: Option<&'a [String]>,
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    rate_valid_until: BTreeMap<&'a str, DateTime<Utc>>,
}

/// A customer-facing offer. Unit prices are configured quotes for this gateway.
#[derive(Serialize, ToSchema)]
struct PublicOffer<'a> {
    id: &'a str,
    provider: &'a Provider,
    model: &'a str,
    fixture: bool,
    pricing: &'a Pricing,
    #[serde(skip_serializing_if = "ServiceTier::is_default")]
    #[schema(required = false)]
    service_tier: ServiceTier,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning: Option<&'a OfferReasoning>,
    #[serde(skip_serializing_if = "Option::is_none")]
    quantization: Option<Quantization>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chat_limits: Option<ChatLimits>,
    #[serde(skip_serializing_if = "Option::is_none")]
    data_handling: Option<DataHandling>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    #[schema(required = false)]
    image_edit: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    prompt_cache_rates: Option<Rates>,
    #[serde(skip_serializing_if = "<[OperationCapability]>::is_empty")]
    #[schema(required = false)]
    capabilities: &'a [OperationCapability],
}

impl<'a> From<&'a Offer> for PublicOffer<'a> {
    fn from(offer: &'a Offer) -> Self {
        Self {
            id: &offer.id,
            provider: &offer.provider,
            model: &offer.model,
            fixture: offer.adapter == Adapter::Mock,
            pricing: &offer.pricing,
            service_tier: offer.service_tier,
            reasoning: offer.reasoning.as_ref(),
            quantization: offer.quantization,
            chat_limits: offer.chat_limits,
            data_handling: DataHandling::projection(offer.data_handling.as_ref(), false),
            image_edit: offer.image_edit,
            prompt_cache_rates: offer.prompt_cache_rates,
            capabilities: &offer.capabilities,
        }
    }
}

impl<'a> CatalogOffers<'a> {
    pub(super) fn new(current: &'a Catalog, base_revision: &'a str, now: DateTime<Utc>) -> Self {
        let mut rate_valid_until = BTreeMap::new();
        let mut offers = Vec::new();
        for offer in current.public_offers(now) {
            if let Some(rate) = current.rates.get(&offer.id) {
                rate_valid_until.insert(offer.id.as_str(), rate.valid_until);
            }
            offers.push(PublicOffer::from(offer));
        }
        Self {
            revision: &current.revision,
            base_revision,
            offers,
            cell_processing_regions: current.cell_processing_regions.as_deref(),
            rate_valid_until,
        }
    }
}

/// Public estimates retain the original ID. Submission still checks the full internal quote.
#[derive(Serialize, ToSchema)]
pub(super) struct PublicQuote {
    id: String,
    catalog_revision: String,
    currency: String,
    input: QuoteInput,
    #[serde(skip_serializing_if = "Option::is_none")]
    resolved_model: Option<String>,
    selected_offer_id: Option<String>,
    candidates: Vec<PublicQuoteCandidate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_rating: Option<ModelCommunityRating>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    other_supported_offers: Vec<PublicQuoteCandidate>,
    #[serde(skip_serializing_if = "Option::is_none")]
    routing: Option<Resolution>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    #[schema(required = false)]
    image_edit: bool,
}

#[derive(Serialize, ToSchema)]
struct PublicQuoteCandidate {
    offer_id: String,
    provider: Provider,
    #[serde(skip_serializing_if = "ServiceTier::is_default")]
    #[schema(required = false)]
    service_tier: ServiceTier,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    #[schema(required = false)]
    live: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    #[schema(required = false)]
    self_hosted: bool,
    reason: Reason,
    estimated_usd_nanos: Option<i64>,
    applied_aspect_ratio: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_size: Option<ImageSize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    data_handling: Option<DataHandling>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chat_limits: Option<ChatLimits>,
    #[serde(skip_serializing_if = "Option::is_none")]
    quantization: Option<Quantization>,
    #[serde(skip_serializing_if = "Option::is_none")]
    prompt_cache_rates: Option<Rates>,
    #[serde(skip_serializing_if = "Option::is_none")]
    catalog_rate_status: Option<CatalogRateStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rate_valid_until: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preference_rank: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_retire_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    capability: Option<OperationCapability>,
    #[serde(skip_serializing_if = "OutputOptions::is_empty")]
    #[schema(required = false)]
    applied_output: OutputOptions,
}

impl From<Candidate> for PublicQuoteCandidate {
    fn from(candidate: Candidate) -> Self {
        Self {
            offer_id: candidate.offer_id,
            provider: candidate.provider,
            service_tier: candidate.service_tier,
            live: candidate.live,
            self_hosted: candidate.self_hosted,
            reason: candidate.reason,
            estimated_usd_nanos: candidate.estimated_usd_nanos,
            applied_aspect_ratio: candidate.applied_aspect_ratio,
            output_size: candidate.output_size,
            data_handling: DataHandling::projection(candidate.data_handling.as_ref(), false),
            chat_limits: candidate.chat_limits,
            quantization: candidate.quantization,
            prompt_cache_rates: candidate.prompt_cache_rates,
            catalog_rate_status: candidate.catalog_rate_status,
            rate_valid_until: candidate.rate_evidence.map(|rate| rate.valid_until),
            preference_rank: candidate.preference_rank,
            model_retire_at: candidate.model_retire_at,
            capability: candidate.capability,
            applied_output: candidate.applied_output,
        }
    }
}

impl From<Quote> for PublicQuote {
    fn from(quote: Quote) -> Self {
        Self {
            id: quote.id,
            catalog_revision: quote.catalog_revision,
            currency: quote.currency,
            input: quote.input,
            resolved_model: quote.resolved_model,
            selected_offer_id: quote.selected_offer_id,
            candidates: quote.candidates.into_iter().map(Into::into).collect(),
            model_rating: quote.model_rating,
            other_supported_offers: quote.other_supported_offers.into_iter().map(Into::into).collect(),
            routing: quote.routing,
            image_edit: quote.image_edit,
        }
    }
}

#[cfg(test)]
mod public_offer_tests {
    use super::*;
    use crate::gateway_demo::{catalog::VerifiedRate, provider_access::CatalogAccess};
    use serde_json::json;

    fn example() -> Catalog {
        let offer = |id: &str| {
            json!({
                "id": id, "provider": "self_hosted", "model": id, "adapter": "mock", "mock_latency_ms": 100,
                "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": 0, "usd_nanos_per_1000_output_tokens": 0},
            })
        };
        Catalog::parse(
            &serde_json::to_vec(&json!({
                "version": 1, "offers": [offer("earlier"), offer("later")],
                "model_retirements": [{"model": "earlier", "retire_at": "2027-01-01T00:00:00Z"}],
            }))
            .unwrap(),
        )
        .unwrap()
    }

    #[test]
    fn public_offers_borrow_one_revision_and_filter_rates_at_the_same_deadline() {
        let mut catalog = example();
        let now = "2027-01-01T00:00:00Z".parse::<DateTime<Utc>>().unwrap();
        let before = now - chrono::Duration::seconds(1);
        let all = CatalogOffers::new(&catalog, "reviewed", before);
        assert!(all
            .offers
            .iter()
            .zip(&catalog.offers)
            .all(|(a, b)| std::ptr::eq(a.pricing, &b.pricing)));
        let value = serde_json::to_value(all).unwrap();
        assert_eq!(value["revision"], catalog.revision);
        assert_eq!(value["base_revision"], "reviewed");
        assert_eq!(
            value["offers"][0],
            json!({
                "id": "earlier", "provider": "self_hosted", "model": "earlier",
                "fixture": true, "pricing": catalog.offers[0].pricing,
            })
        );

        for offer in &catalog.offers {
            catalog.rates.insert(
                offer.id.clone(),
                VerifiedRate {
                    source_url: "https://rates.example.test".to_owned(),
                    observed_at: before,
                    valid_until: now,
                },
            );
        }
        let active = CatalogOffers::new(&catalog, "reviewed", now);
        assert_eq!(active.offers.len(), 1);
        assert_eq!(active.offers[0].id, "later");
        assert_eq!(active.rate_valid_until, BTreeMap::from([("later", now)]));

        let connection = catalog.offers[0].connection_id();
        catalog.connection_access.insert(
            connection,
            CatalogAccess {
                account: ids::AccountId::generate(),
                projects: None,
            },
        );
        let hidden = serde_json::to_value(CatalogOffers::new(&catalog, "reviewed", before)).unwrap();
        assert_eq!(hidden["offers"], json!([]));
        assert!(hidden.get("rate_valid_until").is_none());
        assert_eq!(catalog.rates.len(), 2);
    }

    #[test]
    fn private_fields_never_leave_discovery_or_public_quote_alternatives() {
        let mut catalog = example();
        let now = Utc::now();
        let deadline = now + chrono::Duration::hours(1);
        for offer in &mut catalog.offers {
            offer.model = "shared".into();
            offer.upstream_model = Some("internal/model".into());
            offer.local_binding = Some("internal_connector".into());
            offer.artcraft_reference = Some(
                serde_json::from_value(json!({
                    "offer_id": "internal_preset", "revision": "internal_revision", "sha256": "a".repeat(64)
                }))
                .unwrap(),
            );
            offer.data_handling = Some(
                serde_json::from_value(json!({
                    "retention_seconds": 0,
                    "assurance": {
                        "reviewed_on": "2026-01-01", "expires_on": "2026-12-01",
                        "reviewed_fields": ["retention"], "evidence_url": "https://internal.example/review"
                    }
                }))
                .unwrap(),
            );
            catalog.rates.insert(
                offer.id.clone(),
                VerifiedRate {
                    source_url: "https://internal.example/rates".into(),
                    observed_at: now,
                    valid_until: deadline,
                },
            );
        }
        let offers = serde_json::to_value(CatalogOffers::new(&catalog, "reviewed", now)).unwrap();
        assert_eq!(
            offers["offers"][0]["data_handling"],
            json!({"retention_seconds": 0})
        );
        let mut quote = catalog.quote(serde_json::from_value(json!({
            "model": "shared", "workload": {"kind": "text", "max_input_tokens": 128, "max_output_tokens": 16}
        })).unwrap()).unwrap();
        quote.include_alternatives();
        let id = quote.id.clone();
        assert!(quote.candidates[0].artcraft_reference.is_some());
        assert_eq!(quote.other_supported_offers.len(), 1);
        let response = serde_json::to_value(PublicQuote::from(quote)).unwrap();
        assert_eq!(response["id"], id);
        for field in ["candidates", "other_supported_offers"] {
            assert_eq!(response[field][0]["rate_valid_until"], json!(deadline));
            assert_eq!(response[field][0]["estimated_usd_nanos"], 0);
        }
        for value in [offers, response] {
            let text = value.to_string();
            for name in [
                "internal",
                "upstream_model",
                "local_binding",
                "adapter",
                "mock_latency_ms",
                "artcraft_reference",
                "source_url",
                "rate_evidence",
                "assurance",
            ] {
                assert!(!text.contains(name), "public response contained {name}");
            }
        }
        assert_eq!(
            catalog.offers[0].local_binding.as_deref(),
            Some("internal_connector")
        );
    }
}
