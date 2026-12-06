use std::cmp::Ordering;
use std::fmt;
use std::str::FromStr;

use db_queries::gateway_requests::RequestScope;

use super::data_handling::{DataHandling, DataMismatch, DataRequirements};
use super::availability::RouteAvailability;
use super::capabilities::{Feature, OperationCapability, OperationInput, OperationKind, OutputOptions, MAX_IMAGE_COUNT};
use super::route_performance::{OfferPerformance, OfferThresholds, PerformanceWindow};
use serde::{Deserialize, Serialize};

use super::catalog::{digest, public_model_id, valid_identifier, Adapter, Catalog, Offer, Pricing, Provider};
use super::chat::{self, auto_code, presets::PresetReference, provider_routing::{ProviderRouting, Sort}, session_affinity, zero_rated};
use super::chat_input::ChatOptions;
use super::routing_policy::{
    validate_model_floors, validate_provider_order, Policies, Resolution, Setting, Source, MAX_COST_NANOS, MAX_TOLERANCE_BPS,
};
use crate::error::{ApiError, ApiResult};

pub(super) const MAX_QUOTE_ALTERNATIVES: usize = 3;

pub(super) fn text_estimate(max_input_tokens: u32, max_output_tokens: u32, input_rate: i64, output_rate: i64) -> i64 {
    let input = i64::from(max_input_tokens) * input_rate;
    let output = i64::from(max_output_tokens) * output_rate;
    (input + output + 999) / 1000
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct AspectRatio(u32, u32);

impl FromStr for AspectRatio {
    type Err = &'static str;

    fn from_str(value: &str) -> Result<Self, Self::Err> {
        const ERROR: &str = "aspect ratio must have two integers from 1 to 100";
        let (w, h) = value.split_once(':').ok_or(ERROR)?;
        let parse = |part: &str| {
            if part.is_empty() || part.len() > 3 || !part.bytes().all(|b| b.is_ascii_digit()) {
                return Err(ERROR);
            }
            part.parse::<u32>()
                .ok()
                .filter(|n| (1..=100).contains(n))
                .ok_or(ERROR)
        };
        let (w, h) = (parse(w)?, parse(h)?);
        let (mut a, mut b) = (w, h);
        while b != 0 {
            (a, b) = (b, a % b);
        }
        Ok(Self(w / a, h / a))
    }
}

impl fmt::Display for AspectRatio {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{}:{}", self.0, self.1)
    }
}

impl AspectRatio {
    fn orientation(self) -> Ordering {
        self.0.cmp(&self.1)
    }

    fn distance(self, candidate: Self) -> (u64, u64) {
        let requested = u64::from(self.0 * candidate.1);
        let applied = u64::from(candidate.0 * self.1);
        (requested.abs_diff(applied) * 10_000, requested)
    }

    fn nearest(self, ratios: &[String], tolerance: u16) -> Option<AspectRatio> {
        ratios
            .iter()
            .filter_map(|ratio| ratio.parse::<Self>().ok())
            .filter(|ratio| ratio.orientation() == self.orientation())
            .filter(|ratio| {
                let (delta, denominator) = self.distance(*ratio);
                delta <= u64::from(tolerance) * denominator
            })
            .min_by(|a, b| {
                let (an, ad) = self.distance(*a);
                let (bn, bd) = self.distance(*b);
                (an * bd).cmp(&(bn * ad))
            })
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = GatewayQuoteInput)]
pub struct QuoteInput {
    /// A catalog model ID, or "auto", "auto-code", or "zero-rated" on the scoped gateway.
    pub model: String,
    /// Restrict quotes and execution to one operator-declared tier. Defaults to default. `fast` means priority.
    #[serde(default, skip_serializing_if = "super::service_tier::ServiceTier::is_default")]
    #[schema(value_type = super::service_tier::RequestedServiceTier, required = false)]
    pub service_tier: super::service_tier::ServiceTier,
    /// Restrict a text workload to offers declaring this native upstream effort.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reasoning_effort: Option<super::reasoning::ReasoningEffort>,
    /// Require a native reasoning token budget below the total text completion limit.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(minimum = 1, maximum = 63999)]
    pub reasoning_max_tokens: Option<u32>,
    /// Require an operator-reviewed coding benchmark score for Auto Code.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coding_benchmark: Option<super::catalog_benchmarks::CodingBenchmarkRequirement>,
    /// Minimum community average. Applies to automatic model selection only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(minimum = 1, maximum = 10)]
    pub min_quality: Option<u8>,
    /// Minimum distinct organizations with a successful gateway request over the last 30 days.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(minimum = 5, maximum = 10000)]
    pub min_usage_accounts: Option<u32>,
    pub workload: Workload,
    pub provider: Option<Provider>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preferred_providers: Option<Vec<Provider>>,
    /// Ordered same-model alternatives approved for this scoped native quote.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub fallback_offer_ids: Vec<String>,
    /// Required recent delivery measurements for comparable accepted jobs.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) offer_thresholds: Option<OfferThresholds>,
    pub max_total_usd_nanos: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_requirements: Option<DataRequirements>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub operation: Option<OperationInput>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, utoipa::ToSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
#[schema(as = QuoteWorkload)]
pub enum Workload {
    Image {
        count: u16,
        aspect_ratio: String,
        max_relative_error_bps: Option<u16>,
    },
    Text {
        max_input_tokens: u32,
        max_output_tokens: u32,
    },
    Video {
        duration_seconds: u16,
        aspect_ratio: String,
        resolution: String,
        /// Allow the closest ratio with the same orientation, within this tolerance.
        #[schema(maximum = 5000)]
        #[serde(skip_serializing_if = "Option::is_none")]
        max_relative_error_bps: Option<u16>,
    },
    Audio {
        duration_seconds: u16,
        format: String,
    },
    Mesh {
        format: String,
    },
    Inference {
        operation: OperationKind,
        units: u32,
        #[serde(skip_serializing_if = "Option::is_none")]
        results: Option<u16>,
        #[serde(skip_serializing_if = "Option::is_none")]
        dimensions: Option<u16>,
        /// Required provider-reported timestamps. Supported for transcription only.
        #[serde(skip_serializing_if = "Option::is_none")]
        timestamp_granularities: Option<super::transcript::TimestampGranularities>,
        /// SHA-256 of the ordered, length-prefixed provider batch row IDs.
        #[serde(skip_serializing_if = "Option::is_none")]
        batch_order_sha256: Option<String>,
    },
}

impl QuoteInput {
    pub(super) fn is_auto(&self) -> bool {
        self.model == "auto"
    }

    pub(super) fn is_zero_rated(&self) -> bool {
        self.model == zero_rated::MODEL
    }

    pub(super) fn is_auto_code(&self) -> bool {
        self.model == auto_code::MODEL
    }

    pub(super) fn is_chat_router(&self) -> bool {
        chat::is_chat_router(&self.model)
    }

    pub(super) fn selects_model(&self) -> bool {
        self.is_auto() || self.is_chat_router()
    }

    pub(super) fn validate_model_selection(&self) -> ApiResult<()> {
        validate_model_floors(self.min_quality, self.min_usage_accounts)?;
        if self.coding_benchmark.as_ref().is_some_and(|floor| !self.is_auto_code() || !floor.valid()) {
            return Err(ApiError::BadRequest("coding_benchmark requires auto-code, a valid series_id, and min_score_bps from 0 to 10000".into()));
        }
        if !self.selects_model() && (self.min_quality.is_some() || self.min_usage_accounts.is_some()) {
            return Err(ApiError::BadRequest("model thresholds require automatic model selection".into()));
        }
        if self.is_zero_rated() && (!matches!(self.workload, Workload::Text { .. })
            || self.operation.as_ref().is_some_and(|operation| {
                operation.kind != OperationKind::Chat || operation.features.contains(&Feature::ImageOutput)
                    || operation.features.contains(&Feature::AudioOutput)
            }))
        {
            return Err(ApiError::BadRequest("zero-rated requires a chat workload with text output".into()));
        }
        if self.is_auto_code() {
            if self.max_total_usd_nanos.is_none() {
                return Err(ApiError::BadRequest("auto-code requires an explicit estimated cost cap".into()));
            }
            if !matches!(self.workload, Workload::Text { .. }) || self.operation.as_ref().is_some_and(|operation| {
                operation.kind != OperationKind::Chat || operation.features.contains(&Feature::ImageOutput)
                    || operation.features.contains(&Feature::AudioOutput)
            }) {
                return Err(ApiError::BadRequest("auto-code requires a chat workload with text output".into()));
            }
        }
        if !self.service_tier.is_default() && !matches!(self.workload, Workload::Text { .. }) {
            return Err(ApiError::BadRequest("a non-default service tier requires a chat workload".into()));
        }
        Ok(())
    }

    pub(super) fn considers(&self, catalog: &Catalog, offer: &Offer) -> bool {
        if self.is_zero_rated() {
            return offer.zero_rated && zero_rated::has_zero_rates(offer);
        }
        if self.is_auto_code() {
            return auto_code::reviewed(offer);
        }
        if self.is_auto() {
            if let (Workload::Inference { operation, .. }, Pricing::Inference { operation: offered, .. }) =
                (&self.workload, &offer.pricing)
            {
                return operation == offered;
            }
            matches!(
                (&self.workload, &offer.pricing),
                (Workload::Image { .. }, Pricing::Image { .. })
                    | (Workload::Text { .. }, Pricing::Text { .. })
                    | (Workload::Video { .. }, Pricing::Video { .. })
                    | (Workload::Audio { .. }, Pricing::Audio { .. })
                    | (Workload::Mesh { .. }, Pricing::Mesh { .. })
            )
        } else {
            public_model_id(&offer.model) == catalog.resolve_model(&self.model)
        }
    }

    pub(super) fn normalize(&mut self) -> ApiResult<()> {
        self.validate_model_selection()?;
        if self.reasoning_effort.is_some() && !matches!(self.workload, Workload::Text { .. }) {
            return Err(ApiError::BadRequest("reasoning_effort requires a text workload".into()));
        }
        if let Some(budget) = self.reasoning_max_tokens {
            if self.reasoning_effort.is_some() || !(1..=super::reasoning::MAX_BUDGET).contains(&budget)
                || !matches!(self.workload, Workload::Text { max_output_tokens, .. } if budget < max_output_tokens)
            {
                return Err(ApiError::BadRequest(
                    "reasoning_max_tokens requires a positive budget below the text completion limit without an effort setting".into(),
                ));
            }
        }
        if let Some(operation) = &self.operation {
            operation.validate()?;
            if operation.output.format == Some(super::capabilities::OutputFormat::Gif)
                && (!operation.assets.is_empty() || !operation.features.is_empty()
                    || !matches!(self.workload, Workload::Image { count: 1, .. }))
            {
                return Err(ApiError::BadRequest("GIF requires one text-to-image output without references or previews".into()));
            }
        }
        if let Some(data) = &mut self.data_requirements {
            data.normalize().map_err(|message| ApiError::BadRequest(message.into()))?;
            if data.is_empty() {
                self.data_requirements = None;
            }
        }
        validate_provider_order(self.preferred_providers.as_deref())?;
        if let Some(thresholds) = self.offer_thresholds {
            thresholds.validate()?;
        }
        if self.fallback_offer_ids.len() > MAX_QUOTE_ALTERNATIVES
            || self.fallback_offer_ids.iter().enumerate().any(|(index, id)| {
                !valid_identifier(id) || self.fallback_offer_ids[..index].contains(id)
            })
        {
            return Err(ApiError::BadRequest("supply up to three distinct fallback offer IDs".into()));
        }
        if !valid_identifier(&self.model)
            || self
                .max_total_usd_nanos
                .is_some_and(|cap| !(0..=MAX_COST_NANOS).contains(&cap))
        {
            return Err(ApiError::BadRequest("invalid model or cost cap".into()));
        }
        if self.is_zero_rated() {
            self.max_total_usd_nanos = Some(0);
        }
        let selects_model = self.selects_model();
        if self.operation.as_ref().is_some_and(|operation| operation.output.format
            .is_some_and(|format| format == super::capabilities::OutputFormat::Svg || format.compressed())
            && (!operation.assets.is_empty() || operation.features.contains(&super::capabilities::Feature::ImagePreviews)
                || !matches!(self.workload, Workload::Image { count: 1, .. })))
        {
            return Err(ApiError::BadRequest("SVG, JPEG, and WebP require one image with no input references or live previews".into()));
        }
        if self.operation.as_ref().is_some_and(|operation| operation.features.contains(&super::capabilities::Feature::ImagePreviews)
            && (operation.kind != OperationKind::TextToImage || !operation.assets.is_empty()
                || !matches!(self.workload, Workload::Image { count: 1, .. })))
        {
            return Err(ApiError::BadRequest("image previews require one text-to-image result with no input references".into()));
        }
        match &mut self.workload {
            Workload::Image {
                count,
                aspect_ratio,
                max_relative_error_bps,
            } => {
                if !(1..=u16::from(MAX_IMAGE_COUNT)).contains(count)
                    || max_relative_error_bps.is_some_and(|limit| limit > MAX_TOLERANCE_BPS)
                {
                    return Err(ApiError::BadRequest(
                        "invalid image count or ratio tolerance".into(),
                    ));
                }
                *aspect_ratio = aspect_ratio
                    .parse::<AspectRatio>()
                    .map_err(|e| ApiError::BadRequest(e.into()))?
                    .to_string();
            }
            Workload::Text {
                max_input_tokens,
                max_output_tokens,
            } => {
                if !super::chat_limits::valid_bounds(*max_input_tokens, *max_output_tokens) {
                    return Err(ApiError::BadRequest("invalid token bounds".into()));
                }
            }
            Workload::Video {
                duration_seconds,
                aspect_ratio,
                resolution,
                max_relative_error_bps,
            } => {
                if !(1..=120).contains(duration_seconds)
                    || !valid_identifier(resolution)
                    || max_relative_error_bps.is_some_and(|limit| limit > MAX_TOLERANCE_BPS)
                {
                    return Err(ApiError::BadRequest(
                        "invalid video duration, resolution, or ratio tolerance".into(),
                    ));
                }
                *aspect_ratio = aspect_ratio
                    .parse::<AspectRatio>()
                    .map_err(|e| ApiError::BadRequest(e.into()))?
                    .to_string();
            }
            Workload::Audio {
                duration_seconds,
                format,
            } => {
                if !(1..=120).contains(duration_seconds) || !valid_identifier(format) {
                    return Err(ApiError::BadRequest(
                        "invalid audio duration or format".into(),
                    ));
                }
            }
            Workload::Mesh { format } => {
                if !valid_identifier(format) {
                    return Err(ApiError::BadRequest("invalid mesh format".into()));
                }
            }
            Workload::Inference { operation, units, results, dimensions, timestamp_granularities, batch_order_sha256 } => {
                if super::plugin_inference::unit(*operation).is_none()
                    || !(1..=super::plugin_inference::MAX_AUDIO_INPUT as u32).contains(units)
                    || results.is_some_and(|count| !(1..=64).contains(&count))
                    || dimensions.is_some_and(|size| !(1..=4096).contains(&size))
                    || (timestamp_granularities.is_some() && *operation != OperationKind::Transcription)
                    || self.operation.as_ref().is_none_or(|required| required.kind != *operation)
                {
                    return Err(ApiError::BadRequest("invalid connector inference terms".into()));
                }
                if *operation == OperationKind::ChatBatch {
                    use super::provider_chat_batch as batch;
                    if selects_model || self.max_total_usd_nanos.is_none() || !self.fallback_offer_ids.is_empty()
                        || *units > batch::MAX_UNITS || dimensions.is_some()
                        || !results.is_some_and(|count| (1..=batch::MAX_ROWS).contains(&usize::from(count)))
                        || !batch_order_sha256.as_deref().is_some_and(batch::valid_digest)
                    {
                        return Err(ApiError::BadRequest("provider chat batches require one model, an explicit cap, and valid ordered row terms without fallback offers".into()));
                    }
                } else if batch_order_sha256.is_some() {
                    return Err(ApiError::BadRequest("batch_order_sha256 requires a provider chat batch workload".into()));
                }
                if *operation == OperationKind::WebSearch && (selects_model || *units != 1 || dimensions.is_some()
                    || !results.is_some_and(|count| (1..=super::web_search::MAX_RESULTS).contains(&count))
                    || !self.fallback_offer_ids.is_empty())
                {
                    return Err(ApiError::BadRequest("web search requires one search on one exact reviewed offer".into()));
                }
                if *operation == OperationKind::WebFetch && (selects_model || *units != 1 || *results != Some(1)
                    || dimensions.is_some() || !self.fallback_offer_ids.is_empty())
                {
                    return Err(ApiError::BadRequest("web fetch requires one page on one exact reviewed offer".into()));
                }
            }
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = QuoteCandidateReason)]
pub enum Reason {
    Eligible,
    ProviderExcluded,
    ProviderPolicyExcluded,
    ModelRetired,
    ServiceTierExcluded,
    ReasoningEffortUnsupported,
    ReasoningBudgetUnsupported,
    QuantizationUnsupported,
    ProviderUnitPriceExceeded,
    ContextLengthExceeded,
    MaxCompletionTokensExceeded,
    ProviderRegionUnmet,
    ProviderRetentionUnmet,
    ProviderRetentionPurposeUnmet,
    ProviderTrainingUnmet,
    ProviderAssuranceUnmet,
    WorkloadUnsupported,
    OperationUnsupported,
    AspectRatioUnsupported,
    AboveCostCap,
    PriceStale,
    QueueCoolingDown,
    OfferDispatchHeld,
    ProviderCredentialUnavailable,
    ProviderCredentialModelExcluded,
    InsufficientModelRatings,
    BelowModelQuality,
    BelowModelUsage,
    CodingBenchmarkUnavailable,
    BelowCodingScore,
    InsufficientOfferEvidence,
    BelowOfferSuccessRate,
    AboveOfferMedianLatency,
}

impl Reason {
    pub(super) fn chat_limit_error(self) -> Option<ApiError> {
        match self {
            Self::ContextLengthExceeded => Some(ApiError::ContextLengthExceeded),
            Self::MaxCompletionTokensExceeded => Some(ApiError::MaxCompletionTokensExceeded),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, utoipa::ToSchema)]
pub struct ImageSize {
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[schema(as = QuoteCandidate)]
pub struct Candidate {
    pub offer_id: String,
    /// Canonical model ID when comparing models automatically.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    pub provider: Provider,
    /// Declared priority considered by the Auto Code model router.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coding_priority: Option<u16>,
    /// Measured score from the requested reviewed coding benchmark series.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coding_benchmark: Option<super::catalog_benchmarks::CodingBenchmarkEvidence>,
    /// Cache rates recorded with the offer at quote time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_rates: Option<super::prompt_cache_cost::Rates>,
    /// List-price estimate and scoped cache evidence when effective cost sorting was requested.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) effective_cost: Option<super::route_performance::effective_cost::Evidence>,
    #[serde(default, skip_serializing_if = "super::service_tier::ServiceTier::is_default")]
    #[schema(required = false)]
    pub service_tier: super::service_tier::ServiceTier,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[schema(required = false)]
    pub live: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    #[schema(required = false)]
    pub self_hosted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub output_size: Option<ImageSize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub data_handling: Option<DataHandling>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub chat_limits: Option<super::chat_limits::ChatLimits>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quantization: Option<super::chat::quantization::Quantization>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub artcraft_reference: Option<super::catalog::ArtCraftReference>,
    pub reason: Reason,
    pub estimated_usd_nanos: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) catalog_rate_status: Option<super::cost_reconciliation::rate_verification::CatalogRateStatus>,
    pub applied_aspect_ratio: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub offer_tolerance: Option<Setting<u16>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) rate_evidence: Option<super::catalog::VerifiedRate>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preference_rank: Option<u8>,
    /// Earliest retry time for an offer with a cooldown or an active dispatch hold.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub available_after: Option<chrono::DateTime<chrono::Utc>>,
    /// Scheduled UTC retirement of the concrete model behind this offer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) model_retire_at: Option<chrono::DateTime<chrono::Utc>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) performance: Option<OfferPerformance>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) tool_quality: Option<super::chat::tool_quality::Evidence>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) capability: Option<OperationCapability>,
    #[serde(default, skip_serializing_if = "OutputOptions::is_empty")]
    pub(super) applied_output: OutputOptions,
}

impl Candidate {
    pub(super) fn same_applied_output(&self, other: &Self) -> bool {
        self.model == other.model && self.same_output_shape(other)
    }

    pub(super) fn same_output_shape(&self, other: &Self) -> bool {
        self.applied_aspect_ratio == other.applied_aspect_ratio
            && self.output_size == other.output_size
            && self.applied_output == other.applied_output
    }

    pub(super) fn comparable_to(&self, selected: &Self) -> bool {
        self.offer_id != selected.offer_id
            && self.reason == Reason::Eligible
            && self.service_tier == selected.service_tier
            && self.same_applied_output(selected)
    }
}

#[derive(Clone, Copy, Debug, Default, Deserialize, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum QuoteProfile {
    #[default]
    Native,
    QueueMedia,
    Chat,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
pub(super) struct ModelCommunityRating {
    pub model: String,
    pub average_rating: f64,
    pub rating_count: i64,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[schema(as = GatewayQuote)]
pub struct Quote {
    pub id: String,
    /// Last instant before which this scoped quote can admit a new request.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<chrono::DateTime<chrono::Utc>>,
    pub catalog_revision: String,
    pub currency: String,
    pub input: QuoteInput,
    /// Concrete catalog model when the quoted input uses a configured release alias.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) resolved_model: Option<String>,
    pub selected_offer_id: Option<String>,
    /// Exact offer pin to preserve when submitting this quote.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pinned_offer_id: Option<String>,
    /// Offer eligibility profile recorded when the request was admitted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<QuoteProfile>,
    /// Provider controls supplied on the compatible chat request.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) provider_routing: Option<ProviderRouting>,
    /// Routing preference selected from the caller's model reference.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) chat_routing_shortcut: Option<chat::shortcuts::Shortcut>,
    /// Exact scoped chat preset revision used on admission.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) chat_preset: Option<PresetReference>,
    /// How conversation routing affinity affected the admitted route.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) session_affinity: Option<session_affinity::Outcome>,
    /// How opt-in compression changed the messages sent to the provider.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) context_compression: Option<super::chat::compression::AppliedCompression>,
    /// Scope-safe evidence from an opted-in per-result tool text limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) tool_result_clipping: Option<super::chat::tool_result_limit::Applied>,
    /// Ordered model aliases requested for compatible chat fallback.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) model_order: Vec<String>,
    /// Visible concrete models considered in order when a fallback list uses release aliases.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) resolved_model_order: Vec<String>,
    /// Bounded answer shape for a native decision. The input and question stay in the encrypted payload.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) decision: Option<super::decisions::AnswerSpec>,
    /// Bounded extraction field shape. Source text and field instructions stay encrypted.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) extraction: Option<super::extractions::ExtractionFields>,
    /// The extraction requested verified excerpts from its literal inline source.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(super) extraction_source_evidence: bool,
    /// Provenance for an administrator-approved derived request.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) classification: Option<super::classifiers::Provenance>,
    /// Exact retained chat-batch replies used by a synthesis.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) synthesis: Option<super::chat_synthesis::Provenance>,
    /// Durable provenance for a background Responses receipt.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub(super) responses_background: bool,
    /// The recorded request used a source-image route.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub image_edit: bool,
    pub candidates: Vec<Candidate>,
    /// Public community rating for the quoted model.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) model_rating: Option<ModelCommunityRating>,
    /// Other eligible offers for the same model and applied output shape, in quote order.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) other_supported_offers: Vec<Candidate>,
    /// Monthly budget reservation for the selected offer and approved alternatives.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) fallback_max_estimated_usd_nanos: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routing: Option<Resolution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(inline)]
    pub advisor: Option<super::adaptive::AdvisorDecision>,
    #[serde(default, skip_serializing_if = "ChatOptions::is_empty")]
    #[schema(required = false)]
    pub chat_options: ChatOptions,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) funding: Option<super::consumer_funding::Funding>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) performance_window: Option<PerformanceWindow>,
}

impl Quote {
    pub(super) fn performance_sort(&self) -> Option<Sort> {
        if let Some(sort) = self.routing.as_ref().and_then(|routing| routing.chat_provider_sort).and_then(|decision| decision.applied()) {
            return (sort != Sort::Price).then_some(sort);
        }
        self.provider_routing.as_ref().and_then(ProviderRouting::performance_sort)
    }

    pub(super) fn selected_candidate(&self) -> Option<&Candidate> {
        let offer = self.selected_offer_id.as_deref()?;
        self.candidates.iter().find(|candidate| candidate.offer_id == offer)
    }

    pub(super) fn selected_model(&self) -> &str {
        self.selected_candidate()
            .and_then(|candidate| candidate.model.as_deref())
            .or(self.resolved_model.as_deref())
            .unwrap_or_else(|| public_model_id(&self.input.model))
    }

    pub(super) fn approved_model_order(&self) -> &[String] {
        if self.resolved_model_order.is_empty() { &self.model_order } else { &self.resolved_model_order }
    }

    pub(super) fn can_switch_models(&self) -> bool {
        self.is_virtual_chat_route() || !self.model_order.is_empty()
    }

    pub(super) fn is_virtual_chat_route(&self) -> bool {
        self.input.is_chat_router() || (self.input.is_auto() && self.profile == Some(QuoteProfile::Chat))
    }

    pub(super) fn pinned_model_input(&self) -> QuoteInput {
        let mut input = self.input.clone();
        if let Some(model) = &self.resolved_model {
            input.model.clone_from(model);
        }
        input
    }

    pub(super) async fn include_model_rating(&mut self, pool: &db::PgPool, catalog: &Catalog) {
        let model = self.selected_model();
        if !catalog.contains_public_model(model) {
            return;
        }
        let models = [model.to_owned()];
        // Review aggregation is optional display data. A slow read must leave the route estimate usable.
        let ratings = super::community_read(pool, async |connection| {
            db_queries::model_reviews::model_ratings(connection, &models).await
        }).await;
        if let Ok(Some(mut rows)) = ratings {
            self.model_rating = rows.pop().map(|row| ModelCommunityRating {
                average_rating: crate::model_reviews::average(&row),
                model: row.model,
                rating_count: row.rating_count,
            });
        }
    }

    pub(super) fn alternatives(&self) -> impl Iterator<Item = &Candidate> {
        let selected = self.selected_candidate();
        self.candidates.iter()
            .filter(move |candidate| selected.is_some_and(|selected| candidate.comparable_to(selected)))
            .take(MAX_QUOTE_ALTERNATIVES)
    }

    pub(super) fn include_alternatives(&mut self) {
        self.other_supported_offers = self.alternatives().cloned().collect();
        self.fallback_max_estimated_usd_nanos = self.fallback_reservation();
    }

    pub(super) fn fallback_reservation(&self) -> Option<i64> {
        let primary = self.selected_candidate()?;
        if self.input.fallback_offer_ids.is_empty() {
            return None;
        }
        self.candidates.iter()
            .filter(|candidate| candidate.offer_id == primary.offer_id
                || self.input.fallback_offer_ids.contains(&candidate.offer_id))
            .filter_map(|candidate| candidate.estimated_usd_nanos)
            .max()
    }

    pub(super) fn into_preview(mut self) -> Self {
        self.id.replace_range(..4, "preview_");
        self
    }
}

#[derive(Clone, Copy)]
pub(super) enum QuoteTarget<'a> {
    Any,
    Chat,
    RoutedChat(&'a ProviderRouting),
    CompressedChat { routing: Option<&'a ProviderRouting>, offers: &'a std::collections::BTreeSet<&'a str> },
    Offer(&'a str),
    Consumer(&'a str),
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum QuoteUse<'a> {
    Standard,
    Consumer,
    RoutedChat(&'a ProviderRouting),
    WorkflowFrame,
}

impl Catalog {
    pub fn quote(&self, input: QuoteInput) -> ApiResult<Quote> {
        self.quote_matching(input, None, None, None, QuoteUse::Standard, |offer| !offer.image_edit)
    }

    pub(super) fn scoped_quote(
        &self,
        input: QuoteInput,
        scope: RequestScope<'_>,
        policies: &Policies,
        availability: &RouteAvailability,
        target: QuoteTarget<'_>,
    ) -> ApiResult<Quote> {
        let chat = matches!(target, QuoteTarget::Chat | QuoteTarget::RoutedChat(_) | QuoteTarget::CompressedChat { .. });
        let compatible_auto = chat && input.is_auto();
        if compatible_auto && (!matches!(input.workload, Workload::Text { .. })
            || input.operation.as_ref().is_some_and(|operation| {
                operation.kind != OperationKind::Chat || operation.features.contains(&Feature::ImageOutput)
                    || operation.features.contains(&Feature::AudioOutput)
            }))
        {
            return Err(ApiError::BadRequest("auto requires a compatible chat workload with text output".into()));
        }
        let pinned_offer = match target {
            QuoteTarget::Offer(id) | QuoteTarget::Consumer(id) => Some(id),
            _ => None,
        };
        let editing = input.operation.as_ref().is_some_and(|operation| operation.kind == OperationKind::ImageEdit);
        let quote_use = match target {
            QuoteTarget::Consumer(_) => QuoteUse::Consumer,
            QuoteTarget::RoutedChat(routing) | QuoteTarget::CompressedChat { routing: Some(routing), .. } => QuoteUse::RoutedChat(routing),
            _ => QuoteUse::Standard,
        };
        self.quote_matching(input, Some((scope, policies)), Some((scope, availability)), pinned_offer, quote_use, |offer| {
            editing == offer.image_edit && (!chat || offer.adapter.supports_chat())
                && (!compatible_auto || availability.chat_router_ready(&offer.id))
                && match target {
                    QuoteTarget::CompressedChat { offers, .. } => offers.contains(offer.id.as_str()),
                    _ => true,
                }
        })
    }

    pub(super) fn scoped_media_quote(
        &self,
        input: QuoteInput,
        scope: RequestScope<'_>,
        policies: &Policies,
        availability: &RouteAvailability,
        eligible: impl Fn(&Offer) -> bool,
    ) -> ApiResult<Quote> {
        self.quote_matching(input, Some((scope, policies)), Some((scope, availability)), None, QuoteUse::Standard, eligible)
    }

    pub(super) fn scoped_workflow_frame_quote(
        &self,
        input: QuoteInput,
        scope: RequestScope<'_>,
        policies: &Policies,
        availability: &RouteAvailability,
        eligible: impl Fn(&Offer) -> bool,
    ) -> ApiResult<Quote> {
        self.quote_matching(input, Some((scope, policies)), Some((scope, availability)), None, QuoteUse::WorkflowFrame, eligible)
    }

    fn quote_matching(
        &self,
        mut input: QuoteInput,
        policies: Option<(RequestScope<'_>, &Policies)>,
        availability: Option<(RequestScope<'_>, &RouteAvailability)>,
        pinned_offer: Option<&str>,
        quote_use: QuoteUse<'_>,
        eligible: impl Fn(&Offer) -> bool,
    ) -> ApiResult<Quote> {
        input.normalize()?;
        let consumer = quote_use == QuoteUse::Consumer;
        let provider_routing = match quote_use {
            QuoteUse::RoutedChat(routing) => Some(routing),
            _ => None,
        };
        let exact_order = provider_routing.and_then(ProviderRouting::ordered_offers);
        let effective_cost = provider_routing.and_then(ProviderRouting::performance_sort) == Some(Sort::EffectiveCost);
        let editing = input.operation.as_ref().is_some_and(|operation| operation.kind == OperationKind::ImageEdit);
        if input.offer_thresholds.is_some() && policies.is_none() {
            return Err(ApiError::BadRequest("offer thresholds require /v1/quotes/scoped".into()));
        }
        if !input.fallback_offer_ids.is_empty() && (policies.is_none() || input.selects_model()) {
            return Err(ApiError::BadRequest("fallback offers require a scoped quote for a named model".into()));
        }
        if consumer && !input.fallback_offer_ids.is_empty() {
            return Err(ApiError::BadRequest("consumer funding requires one pinned offer".into()));
        }
        if input.selects_model() && (availability.is_none() || pinned_offer.is_some()) {
            return Err(ApiError::BadRequest("automatic model selection requires a scoped quote without an offer pin".into()));
        }
        if pinned_offer.is_some_and(|id| !valid_identifier(id)) {
            return Err(ApiError::BadRequest("invalid pinned_offer_id".into()));
        }
        if matches!(input.workload, Workload::Inference { operation: OperationKind::WebSearch, .. }) && pinned_offer.is_none() {
            return Err(ApiError::BadRequest("web search requires an exact reviewed offer pin".into()));
        }
        if matches!(input.workload, Workload::Inference { operation: OperationKind::WebFetch, .. }) && pinned_offer.is_none() {
            return Err(ApiError::BadRequest("web fetch requires an exact reviewed offer pin".into()));
        }
        let policy = policies.and_then(|(scope, policies)| {
            policies.resolution(self, &input)
                .filter(|_| input.selects_model() || policies.has_revisions()
                    || input.data_requirements.is_some() || self.cell_processing_regions.is_some())
                .map(|resolution| (scope, policies, resolution))
        });
        let public_resolution = policy.is_none().then(|| Policies::default().resolution(self, &input)).flatten();
        let order = policy.as_ref().map(|(_, _, resolution)| resolution).or(public_resolution.as_ref())
            .and_then(|resolution| resolution.provider_preference.as_ref())
            .map_or(&[][..], |preference| preference.value.as_slice());
        let data_requirements = policy.as_ref().map(|(_, _, resolution)| resolution).or(public_resolution.as_ref())
            .and_then(|resolution| resolution.data_requirements.as_ref());
        let resolved_model = self.model_aliases.target(&input.model);
        let now = chrono::Utc::now();
        let mut candidates = self
            .offers
            .iter()
            .filter(|offer| {
                let visible = match policies {
                    Some((scope, rules)) => if resolved_model.is_some() {
                        rules.allows_offer(self, offer, scope)
                    } else {
                        rules.shares_connection(self, &offer.connection_id(), scope)
                    },
                    None => self.inside_cell(offer) && self.visible_to(offer, None),
                };
                visible && policies.is_none_or(|(_, rules)| rules.allows_principal_offer(offer))
                    && input.considers(self, offer)
                    && provider_routing.is_none_or(|routing| routing.allows_offer(&offer.id))
                    && (!input.is_chat_router() || availability.is_some_and(|(_, limits)| limits.chat_router_ready(&offer.id)))
                    && pinned_offer.is_none_or(|id| id == offer.id || input.fallback_offer_ids.contains(&offer.id))
                    && super::consumer_funding::is_reserved_offer(self, offer) == consumer
                    && eligible(offer)
                    && (input.operation.is_some() || offer.image_edit || offer.capabilities.is_empty()
                        || offer.capabilities.iter().any(|operation| operation.kind == OperationKind::legacy(&offer.pricing)))
            })
            .map(|offer| {
                let (tolerance, cap) = match &policy {
                    Some((_, policies, resolved)) => (
                        policies.for_offer(&offer.id, resolved.aspect_ratio_tolerance),
                        resolved.cost_cap.map(|setting| setting.value),
                    ),
                    None => (None, input.max_total_usd_nanos),
                };
                let allowed = policies.is_none_or(|(scope, rules)| rules.allows_offer(self, offer, scope));
                let allowed = allowed && availability.is_none_or(|(_, limits)| !limits.compute_unavailable(&offer.id));
                let requested = input.provider.as_ref().is_none_or(|provider| provider == &offer.provider)
                    && provider_routing.is_none_or(|routing| routing.allows(&offer.provider));
                let model_retire_at = self.model_expiration(&offer.model);
                let exclusion = if !allowed { Some(Reason::ProviderPolicyExcluded) }
                    else if model_retire_at.is_some_and(|deadline| now >= deadline) { Some(Reason::ModelRetired) }
                    else if offer.service_tier != input.service_tier { Some(Reason::ServiceTierExcluded) }
                    else if !requested { Some(Reason::ProviderExcluded) }
                    else if !offer.supports_reasoning(input.reasoning_effort) { Some(Reason::ReasoningEffortUnsupported) }
                    else if input.reasoning_max_tokens.is_some_and(|budget| offer.reasoning_budget(budget).is_none()) {
                        Some(Reason::ReasoningBudgetUnsupported)
                    }
                    else if provider_routing.is_some_and(|routing| !routing.allows_quantization(offer.quantization)) {
                        Some(Reason::QuantizationUnsupported)
                    }
                    else { None };
                let mut candidate = compare(
                    offer, &input, tolerance, cap, exclusion, policies.map(|(_, rules)| rules),
                    quote_use == QuoteUse::WorkflowFrame,
                );
                if effective_cost && matches!(candidate.reason, Reason::Eligible | Reason::AboveCostCap) {
                    if let (Some(list), Some(exposure)) = (candidate.estimated_usd_nanos,
                        super::route_performance::effective_cost::worst_case(offer, &input.workload))
                    {
                        candidate.effective_cost = Some(super::route_performance::effective_cost::Evidence {
                            list_estimate_usd_nanos: list, samples: None, p90_estimated_usd_nanos: None,
                        });
                        candidate.estimated_usd_nanos = Some(exposure);
                        if cap.is_some_and(|cap| exposure > cap) {
                            candidate.reason = Reason::AboveCostCap;
                        }
                    }
                }
                if !allowed {
                    if let Some(declaration) = &mut candidate.data_handling {
                        declaration.assurance = None;
                    }
                }
                candidate.model_retire_at = model_retire_at.filter(|_| allowed);
                if candidate.reason == Reason::Eligible {
                    match data_requirements.and_then(|rules| rules.mismatch_at(offer.data_handling.as_ref(), now.date_naive())) {
                        Some(DataMismatch::Region) => candidate.reason = Reason::ProviderRegionUnmet,
                        Some(DataMismatch::Retention) => candidate.reason = Reason::ProviderRetentionUnmet,
                        Some(DataMismatch::RetentionPurpose) => candidate.reason = Reason::ProviderRetentionPurposeUnmet,
                        Some(DataMismatch::Training) => candidate.reason = Reason::ProviderTrainingUnmet,
                        Some(DataMismatch::Assurance) => candidate.reason = Reason::ProviderAssuranceUnmet,
                        None => {}
                    }
                }
                if input.selects_model() {
                    candidate.model = Some(public_model_id(&offer.model).to_owned());
                }
                if input.is_auto_code() {
                    candidate.coding_priority = offer.coding_priority;
                }
                if self.expired_offer(&offer.id, now) {
                    if matches!(candidate.reason, Reason::Eligible | Reason::AboveCostCap) {
                        candidate.reason = Reason::PriceStale;
                    }
                    candidate.estimated_usd_nanos = None;
                }
                if matches!(candidate.reason, Reason::Eligible | Reason::AboveCostCap)
                    && provider_routing.and_then(ProviderRouting::max_price).is_some_and(|limits| {
                        !limits.allows(&offer.pricing) || effective_cost && super::route_performance::effective_cost::worst_case_pricing(offer)
                            .is_some_and(|pricing| !limits.allows(&pricing))
                    })
                {
                    candidate.reason = Reason::ProviderUnitPriceExceeded;
                }
                candidate.rate_evidence = self.rates.get(&offer.id).cloned();
                if candidate.reason == Reason::Eligible {
                    if let Some(reason) = availability.and_then(|(_, limits)| limits.credential_exclusion(&offer.id)) {
                        candidate.reason = reason;
                    } else if let Some(deadline) = availability.and_then(|(_, limits)| limits.held_until(&offer.id, now)) {
                        candidate.reason = Reason::OfferDispatchHeld;
                        candidate.available_after = Some(deadline);
                    } else if let Some(deadline) = availability.and_then(|(_, limits)| limits.available_after(&offer.id, now)) {
                        candidate.reason = Reason::QueueCoolingDown;
                        candidate.available_after = Some(deadline);
                    } else if let Some(reason) = availability
                        .and_then(|(_, limits)| limits.model_exclusion(public_model_id(&offer.model)))
                    {
                        candidate.reason = reason;
                    } else {
                        let position = match exact_order {
                            Some(ids) => ids.iter().position(|id| id == &offer.id),
                            None => order.iter().position(|provider| provider == &offer.provider),
                        };
                        candidate.preference_rank = position.map(|index| index as u8 + 1);
                    }
                }
                if let Some(floor) = &input.coding_benchmark {
                    candidate.coding_benchmark = super::catalog_benchmarks::coding_score(self, offer, floor, now.date_naive());
                    if candidate.reason == Reason::Eligible {
                        match &candidate.coding_benchmark {
                            None => candidate.reason = Reason::CodingBenchmarkUnavailable,
                            Some(score) if score.score_bps < floor.min_score_bps => candidate.reason = Reason::BelowCodingScore,
                            Some(_) => {}
                        }
                    }
                }
                candidate
            })
            .collect::<Vec<_>>();
        if candidates.is_empty() {
            let message = if pinned_offer.is_some() {
                "offer not found for this model"
            } else if provider_routing.is_some_and(ProviderRouting::has_offer_filters) {
                "no matching chat offer is available in this scope"
            } else if input.is_zero_rated() {
                "no zero-rated chat offer is available in this scope"
            } else if input.is_auto_code() {
                "no reviewed coding offer is available in this scope"
            } else {
                "model not found in demo catalog"
            };
            return Err(ApiError::NotFound(message.into()));
        }
        candidates.sort_by(|a, b| {
            let coding_key = |candidate: &Candidate| {
                let priority = candidate.coding_priority.unwrap_or(u16::MAX);
                let estimate = candidate.effective_cost.as_ref().map(|evidence| evidence.list_estimate_usd_nanos)
                    .or(candidate.estimated_usd_nanos).unwrap_or(i64::MAX);
                if input.coding_benchmark.is_some() {
                    (0, estimate, std::cmp::Reverse(candidate.coding_benchmark.as_ref().map(|score| score.score_bps)), priority)
                } else {
                    (priority, estimate, std::cmp::Reverse(None), 0)
                }
            };
            (
                pinned_offer.is_some_and(|id| id != a.offer_id),
                a.reason != Reason::Eligible,
                input.fallback_offer_ids.contains(&a.offer_id),
                a.preference_rank.unwrap_or(u8::MAX),
                coding_key(a),
                &a.offer_id,
            )
                .cmp(&(
                    pinned_offer.is_some_and(|id| id != b.offer_id),
                    b.reason != Reason::Eligible,
                    input.fallback_offer_ids.contains(&b.offer_id),
                    b.preference_rank.unwrap_or(u8::MAX),
                    coding_key(b),
                    &b.offer_id,
                ))
        });
        if input.is_auto_code() {
            auto_code::group_selected_model(&mut candidates);
        }
        let selected_offer_id = candidates
            .first()
            .filter(|c| c.reason == Reason::Eligible && !input.fallback_offer_ids.contains(&c.offer_id))
            .map(|c| c.offer_id.clone());
        if !input.fallback_offer_ids.is_empty() {
            let primary = candidates.first()
                .filter(|candidate| Some(&candidate.offer_id) == selected_offer_id.as_ref());
            let eligible = primary.is_some_and(|primary| self.valid_fallbacks(primary, &candidates, &input));
            if !eligible {
                if let Some(error) = candidates.iter().filter(|candidate| {
                    primary.is_none() || input.fallback_offer_ids.contains(&candidate.offer_id)
                }).find_map(|candidate| candidate.reason.chat_limit_error()) {
                    return Err(error);
                }
                return Err(ApiError::BadRequest(
                    "fallbacks require distinct bindings with the same model, adapter, service tier and output shape".into(),
                ));
            }
        }
        let identity = match (pinned_offer, &policy, availability) {
            (Some(id), policy, Some((scope, _))) => serde_json::to_vec(&(
                "pinned_offer_v1",
                id,
                &self.revision,
                &input,
                &candidates,
                scope.account,
                scope.project,
                policy.as_ref().map(|(_, _, resolution)| resolution),
            )),
            (_, Some((scope, _, resolution)), _) => serde_json::to_vec(&(
                &self.revision,
                &input,
                &candidates,
                scope.account,
                scope.project,
                resolution,
            )),
            (_, None, Some((scope, _))) if candidates.iter().any(|candidate| matches!(
                candidate.reason, Reason::ProviderCredentialUnavailable | Reason::QueueCoolingDown | Reason::OfferDispatchHeld
            )) => {
                serde_json::to_vec(&(&self.revision, &input, &candidates, scope.account, scope.project))
            }
            (_, None, _) => serde_json::to_vec(&(&self.revision, &input, &candidates)),
        }
        .map_err(|_| ApiError::Internal("could not encode demo quote".into()))?;
        let identity = digest(identity);
        let identity = match provider_routing {
            Some(routing) => serde_json::to_vec(&("compatible_chat_route_v1", identity, routing)).map(digest)
                .map_err(|_| ApiError::Internal("could not encode chat provider controls".into()))?,
            None => identity,
        };
        Ok(Quote {
            id: format!("quo_{identity}"),
            expires_at: None,
            catalog_revision: self.revision.clone(),
            currency: "USD".into(),
            input,
            resolved_model: resolved_model.map(str::to_owned),
            selected_offer_id,
            pinned_offer_id: pinned_offer.map(str::to_owned),
            profile: None,
            provider_routing: provider_routing.cloned(),
            chat_routing_shortcut: None,
            chat_preset: None,
            responses_background: false,
            session_affinity: None,
            context_compression: None,
            tool_result_clipping: None,
            model_order: Vec::new(),
            resolved_model_order: Vec::new(),
            decision: None,
            extraction: None,
            extraction_source_evidence: false,
            classification: None,
            synthesis: None,
            image_edit: editing,
            candidates,
            model_rating: None,
            other_supported_offers: Vec::new(),
            fallback_max_estimated_usd_nanos: None,
            advisor: None,
            routing: policy.map(|(_, _, resolution)| resolution).or(public_resolution),
            chat_options: ChatOptions::default(),
            funding: None,
            performance_window: None,
        })
    }

    pub(super) fn valid_fallbacks(&self, primary: &Candidate, candidates: &[Candidate], input: &QuoteInput) -> bool {
        let Some(offer) = self.offers.iter().find(|offer| offer.id == primary.offer_id
            && offer.adapter != super::catalog::Adapter::Mock) else { return false };
        let Some(binding) = offer.local_binding.as_deref() else { return false };
        let masked_edit = input.operation.as_ref().is_some_and(|operation| operation.kind == OperationKind::ImageEdit
            && operation.assets.iter().any(|asset| asset.kind == super::capabilities::InputKind::Mask));
        let mut bindings = vec![binding];
        input.fallback_offer_ids.iter().all(|id| {
            let next_binding = self.offers.iter().find(|next| &next.id == id && next.adapter == offer.adapter
                && (!masked_edit || super::providers::openai_image_edit::reviewed(offer)
                    == super::providers::openai_image_edit::reviewed(next)))
                .and_then(|next| next.local_binding.as_deref());
            let Some(next) = next_binding.filter(|next| !bindings.contains(next)) else { return false };
            bindings.push(next);
            candidates.iter().any(|candidate| &candidate.offer_id == id && candidate.comparable_to(primary))
        })
    }
}

fn compare(
    offer: &Offer,
    input: &QuoteInput,
    tolerance: Option<Setting<u16>>,
    cap: Option<i64>,
    exclusion: Option<Reason>,
    policies: Option<&Policies>,
    workflow_frame: bool,
) -> Candidate {
    let mut result = Candidate {
        offer_id: offer.id.clone(),
        model: None,
        provider: offer.provider.clone(),
        coding_priority: None,
        coding_benchmark: None,
        prompt_cache_rates: offer.prompt_cache_rates.filter(|rates| rates.matches(offer)),
        effective_cost: None,
        service_tier: offer.service_tier,
        live: false,
        output_size: None,
        self_hosted: offer.provider.as_str() == "self_hosted",
        data_handling: DataHandling::projection(offer.data_handling.as_ref(), policies.is_some()),
        chat_limits: None,
        quantization: offer.quantization,
        artcraft_reference: offer.artcraft_reference.clone(),
        reason: Reason::Eligible,
        estimated_usd_nanos: None,
        catalog_rate_status: None,
        applied_aspect_ratio: None,
        offer_tolerance: None,
        rate_evidence: None,
        preference_rank: None,
        available_after: None,
        model_retire_at: None,
        performance: None,
        tool_quality: None,
        capability: None,
        applied_output: OutputOptions::default(),
    };
    if let Some(reason) = exclusion {
        result.reason = reason;
        return result;
    }
    let legacy_edit = offer.image_edit && input.operation.is_none();
    let openai_edit = super::providers::openai_image_edit::reviewed(offer);
    let kind = input.operation.as_ref().map_or_else(|| {
        if legacy_edit { OperationKind::ImageEdit } else { OperationKind::legacy(&offer.pricing) }
    }, |operation| operation.kind);
    let inherited;
    let operation = if let Some(operation) = &input.operation {
        operation
    } else {
        inherited = OperationInput::new(kind);
        &inherited
    };
    let mut effective_output = policies.map_or_else(
        || operation.output.clone(),
        |rules| rules.output_options(kind, &operation.output),
    );
    let capability = offer.capability(kind).or_else(|| {
        if workflow_frame && offer.capabilities.is_empty() && kind == OperationKind::ImageToVideo {
            OperationCapability::legacy_frame(&offer.pricing)
        } else {
            None
        }
    });
    if !capability.as_ref().is_some_and(|value| {
        use super::capabilities::OutputFormat::{Gif, Png, Svg};
        let explicit_format = |format| matches!(format, Gif | Svg) || super::capabilities::OutputFormat::compressed(format);
        // Alternate image formats require explicit opt-in, including when project defaults supply a format.
        if !operation.output.format.is_some_and(explicit_format)
            && (effective_output.format.is_some_and(explicit_format)
                || (!value.output.formats.contains(&Png) && value.output.formats.iter().copied().any(explicit_format)))
        {
            return false;
        }
        if operation.features.contains(&super::capabilities::Feature::ImagePreviews)
            && effective_output.format.is_some_and(|format| format != Png)
        {
            return false;
        }
        let supports_count = match &input.workload {
            Workload::Image { count, .. } => value.max_output_count.is_none_or(|max| *count <= u16::from(max)),
            _ => true,
        };
        supports_count && if legacy_edit {
            value.supports_legacy_edit(&effective_output)
        } else {
            value.supports(operation, &effective_output)
                && (!openai_edit || super::providers::openai_image_edit::input_geometry(&operation.verified_inputs))
        }
    }) || matches!(&input.workload, Workload::Inference { timestamp_granularities: Some(required), .. }
        if !required.supported_by(offer))
    {
        result.reason = Reason::OperationUnsupported;
        return result;
    }
    if input.operation.is_some() || !effective_output.is_empty() || openai_edit {
        if effective_output.format.is_none() {
            effective_output.format = capability.as_ref().and_then(|capability| {
                let [format] = capability.output.formats.as_slice() else { return None; };
                Some(*format)
            });
        }
        result.capability = capability;
        result.applied_output = effective_output;
    }
    let amount = match (&input.workload, &offer.pricing) {
        (
            Workload::Image {
                count,
                aspect_ratio,
                max_relative_error_bps,
            },
            Pricing::Image {
                usd_nanos_per_image,
                aspect_ratios,
            },
        ) => {
            if !apply_aspect_ratio(
                &mut result,
                aspect_ratio,
                aspect_ratios,
                tolerance,
                *max_relative_error_bps,
            ) {
                return result;
            }
            if openai_edit {
                let size = result.applied_aspect_ratio.as_deref().and_then(super::providers::openai_image_edit::dimensions);
                if size.is_none() || result.applied_output.dimensions.is_some_and(|requested| Some(requested) != size) {
                    result.reason = Reason::OperationUnsupported;
                    return result;
                }
                result.applied_output.dimensions = size;
            }
            if let Some(size) = result.applied_output.dimensions {
                if !result.applied_aspect_ratio.as_deref().and_then(|ratio| ratio.parse::<AspectRatio>().ok())
                    .is_some_and(|ratio| size.width * ratio.1 == size.height * ratio.0)
                {
                    result.reason = Reason::OperationUnsupported;
                    return result;
                }
                result.output_size = Some(ImageSize { width: size.width, height: size.height });
            }
            i64::from(*count) * usd_nanos_per_image
        }
        (
            Workload::Text {
                max_input_tokens,
                max_output_tokens,
            },
            Pricing::Text {
                usd_nanos_per_1000_input_tokens,
                usd_nanos_per_1000_output_tokens,
            },
        ) => {
            result.chat_limits = offer.chat_limits;
            if let Some(reason) = offer.chat_limits.and_then(|limits| limits.exclusion(*max_input_tokens, *max_output_tokens)) {
                result.reason = reason;
                return result;
            }
            text_estimate(*max_input_tokens, *max_output_tokens, *usd_nanos_per_1000_input_tokens, *usd_nanos_per_1000_output_tokens)
        }
        (
            Workload::Video {
                duration_seconds,
                aspect_ratio,
                resolution,
                max_relative_error_bps,
            },
            Pricing::Video {
                usd_nanos_per_second,
                durations_seconds,
                aspect_ratios,
                resolution: offered_resolution,
            },
        ) => {
            if !durations_seconds.contains(duration_seconds) || offered_resolution != resolution {
                result.reason = Reason::WorkloadUnsupported;
                return result;
            }
            if !apply_aspect_ratio(
                &mut result,
                aspect_ratio,
                aspect_ratios,
                tolerance,
                *max_relative_error_bps,
            ) {
                return result;
            }
            if let Some(size) = result.applied_output.dimensions
                .filter(|_| offer.adapter == Adapter::ConnectorQueue)
            {
                let actual = result.applied_aspect_ratio.as_deref().and_then(|ratio| {
                    super::providers::connector::video_dimensions(ratio, resolution)
                });
                if actual != Some((size.width, size.height)) {
                    result.reason = Reason::OperationUnsupported;
                    result.applied_output = OutputOptions::default();
                    return result;
                }
            }
            i64::from(*duration_seconds) * usd_nanos_per_second
        }
        (
            Workload::Audio {
                duration_seconds,
                format,
            },
            Pricing::Audio {
                usd_nanos_per_second,
                durations_seconds,
                format: offered_format,
            },
        ) if durations_seconds.contains(duration_seconds) && offered_format == format => {
            i64::from(*duration_seconds) * usd_nanos_per_second
        }
        (
            Workload::Mesh { format },
            Pricing::Mesh {
                usd_nanos_per_mesh,
                format: offered_format,
            },
        ) if offered_format == format => *usd_nanos_per_mesh,
        (
            Workload::Inference { operation, units, .. },
            Pricing::Inference { operation: offered, usd_nanos_per_unit, max_units, .. },
        ) if operation == offered && units <= max_units => i64::from(*units) * usd_nanos_per_unit,
        _ => {
            result.reason = Reason::WorkloadUnsupported;
            return result;
        }
    };
    result.estimated_usd_nanos = Some(amount);
    if cap.is_some_and(|cap| amount > cap) {
        result.reason = Reason::AboveCostCap;
    }
    result
}

fn apply_aspect_ratio(
    candidate: &mut Candidate,
    requested_ratio: &str,
    offered_ratios: &[String],
    resolved: Option<Setting<u16>>,
    requested_tolerance: Option<u16>,
) -> bool {
    candidate.offer_tolerance = resolved.filter(|setting| {
        matches!(setting.source, Source::OrganizationOffer | Source::ProjectOffer)
    });
    let limit = resolved
        .map(|setting| setting.value)
        .or(requested_tolerance)
        .unwrap_or(0);
    candidate.applied_aspect_ratio = requested_ratio
        .parse::<AspectRatio>()
        .ok()
        .and_then(|ratio| ratio.nearest(offered_ratios, limit))
        .map(|ratio| ratio.to_string());
    if candidate.applied_aspect_ratio.is_none() {
        candidate.reason = Reason::AspectRatioUnsupported;
        return false;
    }
    true
}
