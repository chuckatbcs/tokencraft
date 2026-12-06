use std::borrow::Cow;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use std::io::Read;
use std::path::Path;
use std::sync::Arc;

use anyhow::{bail, ensure, Context};
use chrono::{DateTime, Utc};
use db_queries::gateway_requests::RequestScope;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::capabilities::{Feature, InputConstraint, InputKind, OperationCapability, OperationKind, OutputOptions};
use super::data_handling::DataHandling;
use super::discovery::ModelFilters;
use super::quote::{AspectRatio, Quote, QuoteInput, Reason};
use super::routing_policy::{Policies, Resolution};

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord, utoipa::ToSchema)]
#[serde(try_from = "String", into = "String")]
#[schema(value_type = String)]
pub struct Provider(String);

impl Provider {
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::str::FromStr for Provider {
    type Err = &'static str;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        if value.len() <= 64
            && value.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
            && value.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_' || b == b'-')
        {
            Ok(Self(value.to_owned()))
        } else {
            Err("use a lowercase provider ID of up to 64 letters, digits, underscores or hyphens")
        }
    }
}

impl TryFrom<String> for Provider {
    type Error = &'static str;

    fn try_from(value: String) -> Result<Self, Self::Error> {
        value.parse()
    }
}

impl From<Provider> for String {
    fn from(provider: Provider) -> Self {
        provider.0
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum Adapter {
    Mock,
    #[serde(rename = "openai_compatible_chat")]
    OpenAiCompatibleChat,
    ConnectorQueue,
}

impl Adapter {
    pub fn supports_chat(self) -> bool {
        self == Self::OpenAiCompatibleChat
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Mock => "mock",
            Self::OpenAiCompatibleChat => "openai_compatible_chat",
            Self::ConnectorQueue => "connector_queue",
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum Pricing {
    Image {
        usd_nanos_per_image: i64,
        aspect_ratios: Vec<String>,
    },
    Text {
        usd_nanos_per_1000_input_tokens: i64,
        usd_nanos_per_1000_output_tokens: i64,
    },
    Video {
        usd_nanos_per_second: i64,
        durations_seconds: Vec<u16>,
        aspect_ratios: Vec<String>,
        resolution: String,
    },
    Audio {
        usd_nanos_per_second: i64,
        durations_seconds: Vec<u16>,
        format: String,
    },
    Mesh {
        usd_nanos_per_mesh: i64,
        format: String,
    },
    Inference {
        operation: OperationKind,
        unit: super::plugin_inference::MeteringUnit,
        usd_nanos_per_unit: i64,
        max_units: u32,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct Offer {
    pub id: String,
    pub provider: Provider,
    pub model: String,
    pub adapter: Adapter,
    /// Operator-declared service tier of this priced chat binding.
    #[serde(default, skip_serializing_if = "super::service_tier::ServiceTier::is_default")]
    #[schema(required = false)]
    pub service_tier: super::service_tier::ServiceTier,
    /// Explicitly supported upstream compatible chat reasoning settings.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning: Option<super::reasoning::OfferReasoning>,
    /// Operator-declared precision for the exact compatible chat binding and upstream model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quantization: Option<super::chat::quantization::Quantization>,
    /// Operator-declared token limits for a text offer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub chat_limits: Option<super::chat_limits::ChatLimits>,
    /// Opt this operator-managed offer into the zero-rated chat router.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[schema(required = false)]
    pub zero_rated: bool,
    /// Operator-reviewed Auto Code priority. Lower values are preferred.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(minimum = 1, maximum = 100)]
    pub coding_priority: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mock_latency_ms: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub upstream_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub local_binding: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_handling: Option<DataHandling>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub artcraft_reference: Option<ArtCraftReference>,
    /// This offer requires a private source image and serves the image edit endpoint.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub image_edit: bool,
    pub pricing: Pricing,
    /// Reviewed cache tariffs measured against this offer's uncached input rate.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub prompt_cache_rates: Option<super::prompt_cache_cost::Rates>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub capabilities: Vec<OperationCapability>,
}

/// ArtCraft preset used at import. The gateway operator supplies the routing price.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ArtCraftReference {
    pub offer_id: String,
    pub revision: String,
    pub sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub public_key_sha256: Option<String>,
}

impl ArtCraftReference {
    fn normalize(&mut self) -> anyhow::Result<()> {
        ensure!(valid_identifier(&self.offer_id)
            && !self.revision.trim().is_empty() && self.revision.len() <= 128
            && !self.revision.chars().any(char::is_control),
            "invalid ArtCraft reference offer ID or revision");
        for hash in std::iter::once(&mut self.sha256).chain(&mut self.public_key_sha256) {
            ensure!(hash.len() == 64 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()),
                "invalid ArtCraft reference SHA-256");
            hash.make_ascii_lowercase();
        }
        Ok(())
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CatalogFile {
    pub(super) version: u32,
    pub(super) offers: Vec<Offer>,
    #[serde(default, skip_serializing_if = "Option::is_none", deserialize_with = "cell_regions")]
    pub(super) cell_processing_regions: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "super::release_aliases::ModelAliases::is_empty")]
    pub(super) model_aliases: super::release_aliases::ModelAliases,
    #[serde(default, skip_serializing_if = "super::model_metadata::ModelMetadataMap::is_empty")]
    pub(super) model_metadata: super::model_metadata::ModelMetadataMap,
    #[serde(default, skip_serializing_if = "super::model_lifecycle::Schedule::is_empty")]
    pub(super) model_retirements: super::model_lifecycle::Schedule,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) public_release: Option<super::catalog_releases::Declaration>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) benchmark_snapshot: Option<super::catalog_benchmarks::Snapshot>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub(super) connection_access: BTreeMap<String, super::provider_access::CatalogAccess>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) rate_feed_offers: Option<Vec<String>>,
}

fn cell_regions<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<Option<Vec<String>>, D::Error> {
    Vec::<String>::deserialize(deserializer).map(Some)
}

#[derive(Clone, Serialize, utoipa::ToSchema)]
pub struct Catalog {
    pub revision: String,
    #[serde(skip)]
    pub(super) file_revision: String,
    pub offers: Vec<Offer>,
    /// Operator-reviewed processing regions for this gateway cell.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) cell_processing_regions: Option<Vec<String>>,
    #[serde(skip)]
    pub(super) model_aliases: super::release_aliases::ModelAliases,
    #[serde(skip)]
    pub(super) model_metadata: super::model_metadata::ModelMetadataMap,
    #[serde(skip)]
    pub(super) model_retirements: super::model_lifecycle::Schedule,
    #[serde(skip)]
    pub(super) public_release: Option<super::catalog_releases::Declaration>,
    #[serde(skip)]
    pub(super) benchmark_snapshot: Option<Arc<super::catalog_benchmarks::Snapshot>>,
    #[serde(skip)]
    pub(super) connection_access: BTreeMap<String, super::provider_access::CatalogAccess>,
    #[serde(skip)]
    pub(super) rates: BTreeMap<String, VerifiedRate>,
    #[serde(skip)]
    pub(super) rate_feed_offers: Option<Vec<String>>,
    #[serde(skip)]
    pub(super) provider_connections: BTreeMap<String, super::consumer_funding::ProviderConnection>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, utoipa::ToSchema)]
pub(super) struct VerifiedRate {
    pub source_url: String,
    pub observed_at: DateTime<Utc>,
    pub valid_until: DateTime<Utc>,
}

#[derive(Serialize, utoipa::ToSchema)]
pub(super) struct ModelCatalog {
    revision: String,
    models: Vec<PublicModel>,
    /// Catalog read clock used to exclude expired price evidence.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) price_sort_at: Option<DateTime<Utc>>,
    /// Count of matching model rows before pagination, when pagination is requested.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) total_count: Option<usize>,
    /// Provider IDs of offers shared with the project and allowed by its routing policies.
    #[serde(skip_serializing_if = "Option::is_none")]
    providers: Option<BTreeSet<Provider>>,
}

impl ModelCatalog {
    pub(super) fn into_compatible(self, scope: RequestScope<'_>) -> Vec<super::discovery::CompatibleModel> {
        self.models.into_iter().map(|model| {
            model.compatible.into_model(model.id, model.resolved_model, scope, model.chat_price, model.retire_at, model.model_metadata)
        }).collect()
    }

    #[cfg(test)]
    pub(super) fn into_model_ids(self) -> impl Iterator<Item = String> {
        self.models.into_iter().map(|model| model.id)
    }
}

#[derive(Serialize, Default, utoipa::ToSchema)]
struct PublicModel {
    id: String,
    /// Concrete catalog model currently selected by this release alias.
    #[serde(skip_serializing_if = "Option::is_none")]
    resolved_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_metadata: Option<super::model_metadata::ModelMetadata>,
    /// Scheduled UTC retirement of this concrete model or alias target.
    #[serde(skip_serializing_if = "Option::is_none")]
    retire_at: Option<DateTime<Utc>>,
    image: bool,
    text: bool,
    aspect_ratios: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    image_edit_aspect_ratios: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    video: Vec<VideoCapability>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    audio: Vec<AudioCapability>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    mesh_formats: Vec<String>,
    capabilities: Vec<OperationCapability>,
    /// Workload presets contributed only by offers for the named operation.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    operation_workloads: BTreeMap<OperationKind, Vec<OperationWorkload>>,
    /// Input constraints, output settings, and workload presets that one offer supports together.
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    operation_profiles: BTreeMap<OperationKind, Vec<OperationProfile>>,
    /// Offer and rates used to place this model in a price-sorted result.
    #[serde(skip_serializing_if = "Option::is_none")]
    chat_price: Option<super::discovery::pricing::ChatOfferPrice>,
    #[serde(skip)]
    compatible: super::discovery::CompatibleEvidence,
}

impl PublicModel {
    fn record_offer(&mut self, offer: &Offer, capabilities: &[OperationCapability]) {
        let workload = match &offer.pricing {
            Pricing::Image { aspect_ratios, .. } => {
                if offer.image_edit {
                    self.image_edit_aspect_ratios.extend(aspect_ratios.iter().cloned());
                } else {
                    self.image = true;
                    self.aspect_ratios.extend(aspect_ratios.iter().cloned());
                }
                Some(OperationWorkload::Image { aspect_ratios: aspect_ratios.clone() })
            }
            Pricing::Text { .. } => {
                self.text = true;
                None
            }
            Pricing::Video { durations_seconds, aspect_ratios, resolution, .. } => {
                let preset = VideoCapability {
                    durations_seconds: durations_seconds.clone(),
                    aspect_ratios: aspect_ratios.clone(),
                    resolution: resolution.clone(),
                };
                if !self.video.contains(&preset) {
                    self.video.push(preset.clone());
                }
                Some(OperationWorkload::Video(preset))
            }
            Pricing::Audio { durations_seconds, format, .. } => {
                let capability = AudioCapability {
                    durations_seconds: durations_seconds.clone(),
                    format: format.clone(),
                };
                if !self.audio.contains(&capability) {
                    self.audio.push(capability);
                }
                None
            }
            Pricing::Mesh { format, .. } => {
                self.mesh_formats.push(format.clone());
                None
            }
            Pricing::Inference { .. } => None,
        };
        for capability in capabilities {
            if !self.capabilities.contains(capability) {
                self.capabilities.push(capability.clone());
            }
            if let Some(workload) = &workload {
                self.record_workload(capability, workload.clone());
            }
        }
    }

    fn record_workload(&mut self, capability: &OperationCapability, workload: OperationWorkload) {
        let workloads = self.operation_workloads.entry(capability.kind).or_default();
        if !workloads.contains(&workload) {
            workloads.push(workload.clone());
        }
        let profile = OperationProfile { capability: capability.clone(), workload };
        let profiles = self.operation_profiles.entry(capability.kind).or_default();
        if !profiles.contains(&profile) {
            profiles.push(profile);
        }
    }
}

#[derive(Serialize, PartialEq, utoipa::ToSchema)]
struct OperationProfile {
    capability: OperationCapability,
    workload: OperationWorkload,
}

#[derive(Clone, Serialize, PartialEq, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
enum OperationWorkload {
    Image { aspect_ratios: Vec<String> },
    Video(VideoCapability),
}

#[derive(Clone, Serialize, PartialEq, utoipa::ToSchema)]
struct VideoCapability {
    durations_seconds: Vec<u16>,
    aspect_ratios: Vec<String>,
    resolution: String,
}

#[derive(Serialize, PartialEq, utoipa::ToSchema)]
struct AudioCapability {
    durations_seconds: Vec<u16>,
    format: String,
}

#[derive(Serialize, utoipa::ToSchema)]
pub(super) struct ModelQuote {
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    expires_at: Option<DateTime<Utc>>,
    catalog_revision: String,
    currency: String,
    input: QuoteInput,
    #[serde(skip_serializing_if = "Option::is_none")]
    resolved_model: Option<String>,
    max_total_usd_nanos: Option<i64>,
    candidates: Vec<ModelCandidate>,
    /// Public community rating for the quoted model.
    #[serde(skip_serializing_if = "Option::is_none")]
    model_rating: Option<super::quote::ModelCommunityRating>,
    /// Comparable eligible offers with supplier identity withheld from the model-only view.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    other_supported_offers: Vec<ModelCandidate>,
    prompt_mode: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    funding: Option<super::consumer_funding::Funding>,
    routing: Option<Resolution>,
    #[serde(skip_serializing_if = "Option::is_none")]
    advisor: Option<super::adaptive::AdvisorDecision>,
    #[serde(skip_serializing_if = "Option::is_none")]
    performance_window: Option<super::route_performance::PerformanceWindow>,
}

#[derive(Serialize, utoipa::ToSchema)]
struct ModelCandidate {
    selected: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    live: bool,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    self_hosted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    output_size: Option<super::quote::ImageSize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    data_handling: Option<DataHandling>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chat_limits: Option<super::chat_limits::ChatLimits>,
    reason: Reason,
    #[serde(skip_serializing_if = "super::service_tier::ServiceTier::is_default")]
    #[schema(required = false)]
    service_tier: super::service_tier::ServiceTier,
    estimated_usd_nanos: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    catalog_rate_status: Option<super::cost_reconciliation::rate_verification::CatalogRateStatus>,
    applied_aspect_ratio: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    preference_rank: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    coding_priority: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    coding_benchmark: Option<super::catalog_benchmarks::CodingBenchmarkEvidence>,
    #[serde(skip_serializing_if = "Option::is_none")]
    available_after: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_retire_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rate_valid_until: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    performance: Option<super::route_performance::OfferPerformance>,
    #[serde(skip_serializing_if = "Option::is_none")]
    capability: Option<OperationCapability>,
    #[serde(skip_serializing_if = "OutputOptions::is_empty")]
    applied_output: OutputOptions,
}

impl ModelCandidate {
    fn from_candidate(candidate: super::quote::Candidate, selected: bool) -> Self {
        Self {
            selected,
            live: candidate.live,
            self_hosted: candidate.self_hosted,
            output_size: candidate.output_size,
            data_handling: candidate.data_handling,
            chat_limits: candidate.chat_limits,
            reason: candidate.reason,
            service_tier: candidate.service_tier,
            estimated_usd_nanos: candidate.estimated_usd_nanos,
            catalog_rate_status: candidate.catalog_rate_status,
            applied_aspect_ratio: candidate.applied_aspect_ratio,
            preference_rank: candidate.preference_rank,
            coding_priority: candidate.coding_priority,
            coding_benchmark: candidate.coding_benchmark,
            available_after: candidate.available_after,
            model_retire_at: candidate.model_retire_at,
            rate_valid_until: candidate.rate_evidence.map(|rate| rate.valid_until),
            performance: candidate.performance,
            capability: candidate.capability,
            applied_output: candidate.applied_output,
        }
    }
}

impl Offer {
    pub(super) fn supports_reasoning(&self, effort: Option<super::reasoning::ReasoningEffort>) -> bool {
        effort.is_none_or(|effort| self.reasoning.as_ref().is_some_and(|support| support.supported_efforts.contains(&effort)))
    }

    pub(super) fn reasoning_budget(&self, tokens: u32) -> Option<super::reasoning::Budget> {
        self.reasoning.as_ref()?.budget.as_ref()?.approve(tokens)
    }

    pub(super) fn connection_id(&self) -> String {
        super::provider_access::connection_id(self.provider.as_str(), self.adapter.as_str(), self.local_binding.as_deref())
    }

    pub(super) fn capability(&self, kind: OperationKind) -> Option<OperationCapability> {
        if self.capabilities.is_empty() {
            let legacy = self.legacy_capability();
            return (legacy.kind == kind).then_some(legacy);
        }
        self.capabilities.iter().find(|capability| capability.kind == kind).cloned()
    }

    pub(super) fn discoverable_capabilities(&self) -> Cow<'_, [OperationCapability]> {
        if self.capabilities.is_empty() {
            Cow::Owned(vec![self.legacy_capability()])
        } else {
            Cow::Borrowed(&self.capabilities)
        }
    }

    pub(super) fn legacy_capability(&self) -> OperationCapability {
        let mut legacy = OperationCapability::legacy(&self.pricing);
        if self.image_edit {
            legacy.kind = OperationKind::ImageEdit;
            legacy.inputs.insert(InputKind::SourceImage, InputConstraint {
                media_types: BTreeSet::from([super::artifacts::PNG.into()]),
                min_count: 1,
                max_count: 1,
                max_bytes: super::artifacts::MAX_BYTES as u32,
                dimensions: Vec::new(),
            });
        }
        legacy
    }
}

impl Catalog {
    pub(super) fn inside_cell(&self, offer: &Offer) -> bool {
        self.cell_processing_regions.as_ref().is_none_or(|allowed| {
            super::data_handling::processing_within(allowed, offer.data_handling.as_ref())
        })
    }

    pub(super) fn resolve_model<'a>(&'a self, name: &'a str) -> &'a str {
        self.model_aliases.target(name).unwrap_or_else(|| public_model_id(name))
    }

    pub(super) fn visible_to(&self, offer: &Offer, account: Option<&ids::AccountId>) -> bool {
        self.connection_access.get(&offer.connection_id())
            .is_none_or(|access| account == Some(&access.account))
    }

    pub(super) fn contains_public_model(&self, model: &str) -> bool {
        self.offers.iter().any(|offer| public_model_id(&offer.model) == model
            && self.inside_cell(offer) && self.visible_to(offer, None))
    }

    pub(super) fn public_view(&self) -> Self {
        let mut catalog = self.clone();
        let now = Utc::now();
        catalog.offers.retain(|offer| self.inside_cell(offer) && self.visible_to(offer, None) && !self.model_retired(&offer.model, now));
        catalog.rates.retain(|id, _| catalog.offers.iter().any(|offer| &offer.id == id));
        catalog
    }

    pub(super) fn model_offer_visible(&self, offer: &Offer, scope: Option<(&Policies, RequestScope<'_>)>) -> bool {
        match scope {
            Some((policies, scope)) => policies.discoverable_offer(self, offer, scope),
            None => self.inside_cell(offer) && self.visible_to(offer, None),
        }
    }

    pub(super) fn model_catalog(&self, scope: Option<(&Policies, RequestScope<'_>)>, filters: &ModelFilters) -> ModelCatalog {
        self.model_catalog_with_prices(scope, filters, None, |_| true)
    }

    pub(super) fn model_catalog_with_prices(
        &self,
        scope: Option<(&Policies, RequestScope<'_>)>,
        filters: &ModelFilters,
        prices: Option<&super::discovery::pricing::Snapshot>,
        include: impl Fn(&Offer) -> bool,
    ) -> ModelCatalog {
        let mut models = BTreeMap::new();
        let mut providers = scope.map(|_| BTreeSet::new());
        let now = Utc::now();
        let privacy_filtered = filters.has_data_filters();
        let data = filters.data_requirements(scope.filter(|_| privacy_filtered).map(|(policies, _)| policies));
        for offer in &self.offers {
            let retire_at = self.model_expiration(&offer.model);
            if retire_at.is_some_and(|deadline| now >= deadline) {
                continue;
            }
            let visible = match scope {
                Some((policies, _)) if filters.image_api && !super::discovery::image_api_offer(self, policies, offer) => false,
                Some((policies, _)) if filters.video_api && !super::discovery::video_api_offer(self, policies, offer) => false,
                _ => self.model_offer_visible(offer, scope),
            };
            if !visible || !include(offer) || !filters.matches_offer(self, offer, &data) {
                continue;
            }
            let concrete = public_model_id(&offer.model);
            let capabilities = offer.discoverable_capabilities();
            let matched = |capability: &&OperationCapability| filters.matches_capability(offer, capability);
            if !capabilities.iter().any(|capability| filters.matches_capability(offer, capability)) {
                continue;
            }
            let satisfies_data = !filters.has_model_metadata_filters() && scope.is_some_and(|(policies, _)| {
                policies.data_requirements(None).mismatch(offer.data_handling.as_ref()).is_none()
            });
            let zero_rated = (satisfies_data && super::chat::zero_rated::eligible(self, offer, now))
                .then_some((super::chat::zero_rated::MODEL, None));
            let auto_code = (satisfies_data && super::chat::auto_code::eligible(self, offer, now))
                .then_some((super::chat::auto_code::MODEL, None));
            for (id, resolved_model) in std::iter::once((concrete, None)).chain(
                self.model_aliases.for_model(concrete).map(|alias| (alias, Some(concrete))),
            ).chain(zero_rated).chain(auto_code) {
                if !filters.matches_model(id) {
                    continue;
                }
                if let Some(providers) = &mut providers {
                    providers.insert(offer.provider.clone());
                }
                let virtual_model = super::chat::is_chat_router(id);
                let model = models.entry(id).or_insert_with(|| PublicModel {
                    id: id.to_owned(),
                    resolved_model: resolved_model.map(str::to_owned),
                    model_metadata: (!virtual_model).then(|| self.model_metadata.get(concrete).cloned()).flatten(),
                    retire_at: (!virtual_model).then_some(retire_at).flatten(),
                    ..Default::default()
                });
                let price = prices.and_then(|snapshot| snapshot.offers.get(&offer.id));
                if !virtual_model {
                    if let Some(price) = price.filter(|price| model.chat_price.as_ref().is_none_or(|best| price.cheaper_than(best))) {
                        model.chat_price = Some(price.clone());
                    }
                }
                if filters.video_api || privacy_filtered {
                    let supported: Vec<_> = capabilities.iter().filter(matched).cloned().collect();
                    model.record_offer(offer, &supported);
                } else {
                    model.record_offer(offer, &capabilities);
                }
                for capability in capabilities.iter().filter(matched) {
                    model.compatible.record(offer, capability);
                }
            }
        }
        let mut models: Vec<_> = models
            .into_values()
            .map(|mut model| {
                model.aspect_ratios.sort_unstable();
                model.aspect_ratios.dedup();
                model.image_edit_aspect_ratios.sort_unstable();
                model.image_edit_aspect_ratios.dedup();
                model.mesh_formats.sort_unstable();
                model.mesh_formats.dedup();
                model
            })
            .collect();
        if filters.sort == super::discovery::ModelSort::ContextHighToLow {
            // The stable sort preserves ID order for equal and unknown contexts.
            models.sort_by_cached_key(|model| std::cmp::Reverse(model.compatible.best_context()));
        } else if filters.sort.is_price() {
            // Preserve model ID order for ties, including unknown values in both directions.
            models.sort_by(|left, right| super::discovery::pricing::ChatOfferPrice::sort_order(
                filters.sort, left.chat_price.as_ref(), right.chat_price.as_ref(),
            ));
        }
        let total_count = (filters.limit.is_some() || filters.offset.is_some()).then_some(models.len());
        let models = models.into_iter().skip(filters.offset.unwrap_or_default() as usize)
            .take(filters.limit.map(usize::from).unwrap_or(usize::MAX)).collect();
        ModelCatalog {
            revision: self.revision.clone(),
            models,
            price_sort_at: prices.map(|snapshot| snapshot.observed_at),
            providers,
            total_count,
        }
    }

    pub(super) fn model_quote(&self, quote: Quote) -> ModelQuote {
        let other_supported_offers = quote.alternatives().cloned()
            .map(|candidate| ModelCandidate::from_candidate(candidate, false))
            .collect();
        let prompt_mode = quote.selected_offer_id.as_deref().and_then(|id| {
            self.offers
                .iter()
                .find(|offer| offer.id == id)
                .map(|offer| match offer.adapter {
                    Adapter::Mock => "fixture",
                    Adapter::OpenAiCompatibleChat => "chat",
                    Adapter::ConnectorQueue => match &offer.pricing {
                        Pricing::Image { .. } => "image",
                        Pricing::Video { .. } => "video",
                        Pricing::Audio { .. } => "audio",
                        Pricing::Mesh { .. } => "mesh",
                        Pricing::Inference { .. } => "inference",
                        Pricing::Text { .. } => unreachable!("validated connector media offer"),
                    },
                })
        });
        ModelQuote {
            id: quote.id,
            expires_at: quote.expires_at,
            catalog_revision: quote.catalog_revision,
            currency: quote.currency,
            max_total_usd_nanos: quote
                .routing
                .as_ref()
                .and_then(|routing| routing.cost_cap.map(|cap| cap.value))
                .or(quote.input.max_total_usd_nanos),
            input: quote.input,
            resolved_model: quote.resolved_model,
            candidates: quote
                .candidates
                .into_iter()
                .map(|candidate| {
                    let selected = quote.selected_offer_id.as_deref() == Some(candidate.offer_id.as_str());
                    ModelCandidate::from_candidate(candidate, selected)
                })
                .collect(),
            other_supported_offers,
            model_rating: quote.model_rating,
            prompt_mode,
            funding: quote.funding,
            routing: quote.routing,
            advisor: quote.advisor,
            performance_window: quote.performance_window,
        }
    }

    pub(super) fn expired_offer(&self, id: &str, now: DateTime<Utc>) -> bool {
        self.rates
            .get(id)
            .is_some_and(|rate| rate.valid_until <= now)
    }
}

const MODEL_ALIASES: [(&str, &str); 2] = [
    ("studio_fal_wire_demo", "studio_flux_image"),
    ("studio_chat_wire_demo", "studio_text_chat"),
];

pub(super) fn public_model_id(model: &str) -> &str {
    MODEL_ALIASES.iter()
        .find_map(|&(stored, public)| (model == stored).then_some(public))
        .unwrap_or(model)
}

pub(super) fn alternate_model_id(model: &str) -> Option<&'static str> {
    MODEL_ALIASES.iter().find_map(|&(stored, public)| match model {
        value if value == stored => Some(public),
        value if value == public => Some(stored),
        _ => None,
    })
}

pub(super) const MAX_CONFIG_BYTES: u64 = 65_536;
pub(super) const MAX_OFFERS: usize = 64;
pub(super) const MAX_RATE: i64 = 1_000_000_000;

pub fn digest(bytes: impl AsRef<[u8]>) -> String {
    hex::encode(Sha256::digest(bytes))
}

pub fn valid_identifier(value: &str) -> bool {
    let Some(first) = value.as_bytes().first() else {
        return false;
    };
    value.len() <= 64
        && first.is_ascii_alphanumeric()
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
}

pub(super) fn reserved_model_id(value: &str) -> bool {
    matches!(value, "auto" | "advise") || super::chat::is_chat_router(value)
}

impl Catalog {
    pub fn load(path: &Path) -> anyhow::Result<Self> {
        Self::load_file(path, false)
    }

    pub(super) fn load_gateway(path: &Path) -> anyhow::Result<Self> {
        Self::load_file(path, true)
    }

    fn load_file(path: &Path, allow_empty: bool) -> anyhow::Result<Self> {
        let mut bytes = Vec::new();
        std::fs::File::open(path)
            .context("open TokenCraft demo catalog")?
            .take(MAX_CONFIG_BYTES + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() as u64 > MAX_CONFIG_BYTES {
            bail!("demo catalog exceeds 64 KiB");
        }
        Self::parse_file(&bytes, allow_empty)
    }

    pub(crate) fn parse(bytes: &[u8]) -> anyhow::Result<Self> {
        Self::parse_file(bytes, false)
    }

    fn parse_file(bytes: &[u8], allow_empty: bool) -> anyhow::Result<Self> {
        if bytes.len() as u64 > MAX_CONFIG_BYTES {
            bail!("demo catalog exceeds 64 KiB");
        }
        let mut config: CatalogFile = serde_json::from_slice(bytes).map_err(|e| {
            anyhow::anyhow!(
                "invalid demo catalog at line {}, column {}",
                e.line(),
                e.column()
            )
        })?;
        if config.version != 1 || (!allow_empty && config.offers.is_empty()) || config.offers.len() > MAX_OFFERS {
            bail!("demo catalog requires version 1 and one to 64 offers");
        }
        super::data_handling::normalize_regions(config.cell_processing_regions.as_mut())
            .map_err(anyhow::Error::msg).context("invalid cell_processing_regions")?;
        if let Some(release) = &config.public_release {
            release.validate()?;
        }
        let mut seen = HashSet::new();
        let mut tiers_by_binding = BTreeMap::new();
        let mut precision_by_target = BTreeMap::new();
        config.offers.sort_by(|a, b| a.id.cmp(&b.id));
        for offer in &mut config.offers {
            if let Some(reference) = &mut offer.artcraft_reference {
                reference.normalize()?;
            }
            if let Some(data) = &mut offer.data_handling {
                data.normalize().map_err(anyhow::Error::msg)?;
            }
            if !valid_identifier(&offer.id)
                || !valid_identifier(&offer.model)
                || reserved_model_id(&offer.model)
                || !seen.insert(offer.id.clone())
            {
                bail!("invalid or repeated offer ID or model in demo catalog");
            }
            let mut operations = BTreeSet::new();
            if !offer.capabilities.iter().all(|capability| {
                operations.insert(capability.kind) && capability.validate(&offer.pricing)
                    && (capability.kind == OperationKind::ImageEdit) == offer.image_edit
                    && (offer.adapter == Adapter::ConnectorQueue
                        || (capability.speech_voices.is_none() && capability.transcription_language_hints.is_none()))
                    && (!capability.features.iter().any(|feature| matches!(feature,
                        Feature::PromptCacheKey | Feature::FrequencyPenalty | Feature::PresencePenalty | Feature::Seed
                        | Feature::Logprobs | Feature::TopLogprobs))
                        || (offer.adapter == Adapter::OpenAiCompatibleChat && capability.kind == OperationKind::Chat))
                    && (!capability.features.contains(&Feature::TopLogprobs) || capability.features.contains(&Feature::Logprobs))
                    && (!(capability.features.contains(&Feature::TranscriptionSegmentTimestamps)
                        || capability.features.contains(&Feature::TranscriptionWordTimestamps))
                        || (offer.adapter == Adapter::ConnectorQueue && capability.kind == OperationKind::Transcription
                            && capability.output.formats.contains(&super::capabilities::OutputFormat::Json)
                            && capability.inputs.contains_key(&super::capabilities::InputKind::ReferenceAudio)))
            }) {
                bail!("invalid or duplicate operation capability for offer {}", offer.id);
            }
            let uses_binding = matches!(offer.adapter, Adapter::OpenAiCompatibleChat | Adapter::ConnectorQueue);
            ensure!(offer.service_tier.is_default() || offer.adapter == Adapter::OpenAiCompatibleChat,
                "a non-default service tier requires a compatible chat binding on offer {}", offer.id);
            ensure!(offer.reasoning.as_ref().is_none_or(|support| {
                offer.adapter == Adapter::OpenAiCompatibleChat && support.valid()
            }), "reasoning support requires a compatible chat binding and valid explicit effort or budget on offer {}", offer.id);
            ensure!(offer.quantization.is_none() || offer.adapter == Adapter::OpenAiCompatibleChat,
                "quantization requires a compatible chat binding on offer {}", offer.id);
            ensure!(offer.chat_limits.is_none_or(|limits| matches!(offer.pricing, Pricing::Text { .. }) && limits.valid()),
                "chat_limits require text pricing and positive token limits on offer {}", offer.id);
            ensure!(offer.prompt_cache_rates.is_none_or(|rates| rates.valid_for(offer)),
                "invalid reviewed prompt-cache rates for offer {}", offer.id);
            ensure!(!offer.zero_rated || (super::chat::zero_rated::has_zero_rates(offer)
                && offer.capability(OperationKind::Chat).is_some_and(|capability| {
                    capability.features.contains(&Feature::TextOutput) && !capability.features.contains(&Feature::ImageOutput)
                        && !capability.features.contains(&Feature::AudioOutput)
                })), "zero_rated requires text output and zero input and output rates on chat offer {}", offer.id);
            ensure!(offer.coding_priority.is_none() || super::chat::auto_code::reviewed(offer),
                "coding_priority requires a text-output chat offer and a priority from 1 to 100 on offer {}", offer.id);
            if let Some(binding) = offer.local_binding.as_deref().filter(|_| offer.adapter == Adapter::OpenAiCompatibleChat) {
                if let Some(previous) = tiers_by_binding.insert(binding.to_owned(), offer.service_tier) {
                    ensure!(previous == offer.service_tier, "chat binding {binding} must use one service tier");
                }
                if let (Some(model), Some(quantization)) = (&offer.upstream_model, offer.quantization) {
                    let previous = precision_by_target.insert((binding.to_owned(), model.clone()), quantization);
                    ensure!(previous.is_none_or(|level| level == quantization),
                        "chat binding {binding} and upstream model {model} must declare the same quantization across offers");
                }
            }
            ensure!(!offer.image_edit || (offer.adapter == Adapter::ConnectorQueue
                && matches!(offer.pricing, Pricing::Image { .. })),
                "image edits require an image connector offer");
            if offer.local_binding.is_some() != uses_binding {
                bail!("connector and chat offers require one local_binding");
            }
            match offer.adapter {
                Adapter::Mock
                    if offer
                        .mock_latency_ms
                        .is_some_and(|ms| (100..=30_000).contains(&ms))
                        && offer.upstream_model.is_none()
                        && !matches!(offer.pricing, Pricing::Inference { .. }) => {}
                Adapter::OpenAiCompatibleChat
                    if offer.mock_latency_ms.is_none()
                        && matches!(offer.pricing, Pricing::Text { .. })
                        && offer.local_binding.as_deref().is_some_and(valid_identifier)
                        && offer.upstream_model.as_deref().is_some_and(valid_local_model) => {}
                Adapter::ConnectorQueue
                    if offer.mock_latency_ms.is_none()
                        && !matches!(offer.pricing, Pricing::Text { .. })
                        && offer.local_binding.as_deref().is_some_and(valid_identifier)
                        && offer.upstream_model.as_deref().is_some_and(valid_local_model) => {}
                _ => bail!("offer settings do not match the selected adapter"),
            }
            super::providers::connector::validate_fal_asset_capability(offer)?;
            super::providers::connector::validate_compressed_image_capability(offer)?;
            super::providers::animated_gif::validate_capability(offer)?;
            super::providers::video::validate_seed_capability(offer)?;
            super::providers::openai_image_edit::validate_capability(offer)?;
            match &mut offer.pricing {
                Pricing::Image {
                    usd_nanos_per_image,
                    aspect_ratios,
                } => {
                    if !(0..=MAX_RATE).contains(usd_nanos_per_image)
                        || !(1..=24).contains(&aspect_ratios.len())
                    {
                        bail!("invalid image price or ratio count");
                    }
                    for ratio in aspect_ratios.iter_mut() {
                        *ratio = ratio
                            .parse::<AspectRatio>()
                            .map_err(anyhow::Error::msg)?
                            .to_string();
                    }
                    aspect_ratios.sort();
                    aspect_ratios.dedup();
                }
                Pricing::Text {
                    usd_nanos_per_1000_input_tokens,
                    usd_nanos_per_1000_output_tokens,
                } => {
                    if !(0..=MAX_RATE).contains(usd_nanos_per_1000_input_tokens)
                        || !(0..=MAX_RATE).contains(usd_nanos_per_1000_output_tokens)
                    {
                        bail!("invalid token price");
                    }
                }
                Pricing::Video {
                    usd_nanos_per_second,
                    durations_seconds,
                    aspect_ratios,
                    resolution,
                } => {
                    if !(0..=MAX_RATE).contains(usd_nanos_per_second)
                        || !(1..=24).contains(&aspect_ratios.len())
                        || !(1..=24).contains(&durations_seconds.len())
                        || durations_seconds
                            .iter()
                            .any(|value| !(1..=120).contains(value))
                        || !valid_identifier(resolution)
                    {
                        bail!("invalid video price or capability");
                    }
                    for ratio in aspect_ratios.iter_mut() {
                        *ratio = ratio
                            .parse::<AspectRatio>()
                            .map_err(anyhow::Error::msg)?
                            .to_string();
                    }
                    aspect_ratios.sort();
                    aspect_ratios.dedup();
                    durations_seconds.sort();
                    durations_seconds.dedup();
                    if offer.adapter == Adapter::ConnectorQueue {
                        let output_sizes = aspect_ratios.iter()
                            .map(|ratio| super::providers::connector::video_dimensions(ratio, resolution))
                            .collect::<Option<BTreeSet<_>>>()
                            .context("connector video requires bounded dimensions and a supported resolution")?;
                        if offer.capabilities.iter().any(|capability| {
                            capability.output.dimensions.iter()
                                .any(|size| !output_sizes.contains(&(size.width, size.height)))
                        }) {
                            bail!("offer {} declares video dimensions outside its resolution and aspect ratios", offer.id);
                        }
                    }
                }
                Pricing::Audio {
                    usd_nanos_per_second,
                    durations_seconds,
                    format,
                } => {
                    if !(0..=MAX_RATE).contains(usd_nanos_per_second)
                        || !(1..=24).contains(&durations_seconds.len())
                        || durations_seconds
                            .iter()
                            .any(|value| !(1..=120).contains(value))
                        || !valid_identifier(format)
                    {
                        bail!("invalid audio price or capability");
                    }
                    durations_seconds.sort();
                    durations_seconds.dedup();
                    if offer.adapter == Adapter::ConnectorQueue && format != "wav" {
                        bail!("connector audio requires WAV output");
                    }
                }
                Pricing::Mesh {
                    usd_nanos_per_mesh,
                    format,
                } => {
                    if !(0..=MAX_RATE).contains(usd_nanos_per_mesh) || !valid_identifier(format) {
                        bail!("invalid mesh price or format");
                    }
                    if offer.adapter == Adapter::ConnectorQueue && format != "glb" {
                        bail!("connector mesh requires GLB output");
                    }
                }
                Pricing::Inference { operation, unit, usd_nanos_per_unit, max_units } => {
                    if super::plugin_inference::unit(*operation) != Some(*unit)
                        || !(0..=MAX_RATE).contains(usd_nanos_per_unit)
                        || !(1..=super::plugin_inference::MAX_AUDIO_INPUT as u32).contains(max_units)
                        || offer.capabilities.is_empty()
                    {
                        bail!("invalid inference price, limit, or missing capability");
                    }
                }
            }
        }
        ensure!(
            config.connection_access.iter().all(|(id, access)| {
                access.projects.as_ref().is_none_or(|projects| !projects.is_empty())
                    && config.offers.iter().any(|offer| offer.connection_id() == *id)
            }),
            "catalog connection access must name a configured connection and a valid scope"
        );
        if let Some(ids) = &mut config.rate_feed_offers {
            ids.sort_unstable();
            ensure!(
                !ids.is_empty() && ids.iter().all(|id| seen.contains(id))
                    && ids.windows(2).all(|pair| pair[0] != pair[1]),
                "rate_feed_offers must name distinct configured offers"
            );
        }
        config.model_aliases.normalize(&config.offers)?;
        config.model_metadata.validate(&config.offers)?;
        config.model_retirements.validate(&config.offers)?;
        if let Some(snapshot) = &mut config.benchmark_snapshot {
            snapshot.normalize(&config.offers)?;
        }
        let revision = format!("demo_{}", digest(serde_json::to_vec(&config)?));
        Ok(Self {
            file_revision: revision.clone(),
            revision,
            offers: config.offers,
            cell_processing_regions: config.cell_processing_regions,
            model_aliases: config.model_aliases,
            model_metadata: config.model_metadata,
            model_retirements: config.model_retirements,
            public_release: config.public_release,
            benchmark_snapshot: config.benchmark_snapshot.map(Arc::new),
            connection_access: config.connection_access,
            rates: BTreeMap::new(),
            rate_feed_offers: config.rate_feed_offers,
            provider_connections: BTreeMap::new(),
        })
    }

    pub(super) fn into_file(self) -> CatalogFile {
        CatalogFile {
            version: 1, offers: self.offers, connection_access: self.connection_access,
            cell_processing_regions: self.cell_processing_regions,
            model_aliases: self.model_aliases,
            model_metadata: self.model_metadata,
            model_retirements: self.model_retirements,
            public_release: self.public_release,
            benchmark_snapshot: self.benchmark_snapshot.map(Arc::unwrap_or_clone),
            rate_feed_offers: self.rate_feed_offers,
        }
    }
}

#[cfg(test)]
mod empty_catalog_tests {
    use super::Catalog;

    #[test]
    fn an_empty_catalog_is_valid_for_gateway_startup_only() {
        let bytes = br#"{"version":1,"offers":[]}"#;
        let catalog = Catalog::parse_file(bytes, true).unwrap();
        assert!(catalog.offers.is_empty());
        assert!(Catalog::parse(bytes).is_err());
        assert!(Catalog::parse_file(br#"{"version":2,"offers":[]}"#, true).is_err());
        assert!(Catalog::parse_file(br#"{"version":1,"offers":[],"rate_feed_offers":["unknown"]}"#, true).is_err());
    }
}

fn valid_local_model(model: &str) -> bool {
    !model.is_empty()
        && model.len() <= 160
        && model.bytes().all(|byte| {
            byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-' | b'.' | b':' | b'/')
        })
}
