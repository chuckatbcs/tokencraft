use std::{collections::BTreeSet, sync::Arc};

use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    Extension, Json,
};
use chrono::{DateTime, Utc};
use db_queries::gateway_requests::RequestScope;
use serde::{
    de::{value::StrDeserializer, DeserializeOwned},
    Deserialize, Serialize,
};

use super::{
    access::{self, GatewayCaller, Permission, ScopeQuery},
    capabilities::{Feature, InputKind, OperationCapability, OperationKind},
    catalog::{public_model_id, valid_identifier, Adapter, Catalog, Offer, Pricing, Provider},
    catalog_refresh::CatalogStore,
    chat_limits::ChatLimits,
    data_handling::{DataHandling, DataRequirements, RetentionTier},
    routing_policy::Policies,
};
use crate::{
    error::{ApiError, ApiResult},
    state::AppState,
};

pub(super) mod pricing;

#[derive(Deserialize, utoipa::IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct ModelDiscoveryQuery {
    /// Account ID for session callers. A bearer key already carries its account.
    account_id: Option<String>,
    /// Project ID. Sessions without this value use their account's default project.
    project_id: Option<String>,
    /// Case-insensitive substring of the public model alias, up to 64 characters.
    q: Option<String>,
    /// Comma-separated input modalities required together: text, image, audio, video, file.
    input_modalities: Option<String>,
    /// At least one of text, image, audio, video, mesh, embeddings, rerank. Use all to include every modality.
    output_modalities: Option<String>,
    /// A named operation, such as chat, text_to_image, or image_edit.
    operation: Option<OperationKind>,
    /// Comma-separated capability features required together, such as tool_calls or structured_output.
    features: Option<String>,
    /// Exact gateway provider ID.
    provider: Option<Provider>,
    /// Match at least one of up to 16 distinct lowercase reviewed author IDs, separated by commas.
    model_authors: Option<String>,
    /// Match one exact lowercase reviewed model family ID.
    arch: Option<String>,
    /// Exact native region ID. All declared processing locations must be in that region.
    region: Option<String>,
    /// Require a declared bound of zero (true), or a declared positive retention bound (false).
    zdr: Option<bool>,
    /// Exact reviewed offer tier: zero, abuse_prevention_only, general_purpose, or unknown.
    retention_tier: Option<RetentionTier>,
    /// Minimum declared total context of one matching compatible chat offer.
    #[param(minimum = 1)]
    context: Option<u32>,
    /// Minimum declared completion-token capacity of the same matching offer.
    #[param(minimum = 1)]
    min_completion_tokens: Option<u32>,
    /// Comma-separated declared compatible parameters required on a single matching offer.
    supported_parameters: Option<String>,
    /// Comma-separated execution precisions. A matching chat offer must declare one of them.
    quantizations: Option<String>,
    /// Context order uses the largest declared context. Pricing orders use the lowest blended prompt/completion rate on one eligible matched chat offer. Unknown values sort last.
    sort: Option<ModelSort>,
    /// Maximum model rows to return. Omit limit and offset for all matching models.
    #[param(minimum = 1, maximum = 1000)]
    limit: Option<u16>,
    /// Skip this many sorted model rows.
    offset: Option<u32>,
}

impl ModelDiscoveryQuery {
    pub(super) fn parse(self) -> ApiResult<(ScopeQuery, ModelFilters)> {
        let q = self.q.as_deref().unwrap_or_default().trim();
        if q.chars().count() > 64 || q.chars().any(char::is_control) {
            return Err(ApiError::BadRequest(
                "q must contain at most 64 characters without controls".into(),
            ));
        }
        if self.context == Some(0) || self.min_completion_tokens == Some(0) {
            return Err(ApiError::BadRequest("context and min_completion_tokens must be positive".into()));
        }
        if self.limit.is_some_and(|limit| !(1..=1_000).contains(&limit)) {
            return Err(ApiError::BadRequest("limit must be between 1 and 1000".into()));
        }
        let outputs = self
            .output_modalities
            .as_deref()
            .filter(|value| value.trim() != "all");
        let mut data_requirements = DataRequirements {
            allowed_regions: self.region.map(|region| vec![region]),
            max_retention_seconds: (self.zdr == Some(true)).then_some(0),
            ..Default::default()
        };
        data_requirements.normalize().map_err(|message| ApiError::BadRequest(message.into()))?;
        let model_authors = parse_authors(self.model_authors.as_deref())?;
        if self.arch.as_deref().is_some_and(|id| !super::model_metadata::valid_id(id)) {
            return Err(ApiError::BadRequest("arch requires one lowercase model family ID".into()));
        }
        let filters = ModelFilters {
            video_api: false,
            image_api: false,
            search: (!q.is_empty()).then(|| q.to_ascii_lowercase()),
            inputs: parse_list(self.input_modalities.as_deref(), "input_modalities")?,
            outputs: parse_list(outputs, "output_modalities")?,
            operation: self.operation,
            features: parse_list(self.features.as_deref(), "features")?,
            provider: self.provider,
            model_authors,
            arch: self.arch,
            data_requirements,
            zdr: self.zdr,
            retention_tier: self.retention_tier,
            context: self.context,
            min_completion_tokens: self.min_completion_tokens,
            parameters: parse_list(self.supported_parameters.as_deref(), "supported_parameters")?,
            quantizations: parse_list(self.quantizations.as_deref(), "quantizations")?.into_iter().collect(),
            sort: self.sort.unwrap_or_default(),
            limit: self.limit,
            offset: self.offset,
        };
        Ok((
            ScopeQuery {
                account_id: self.account_id,
                project_id: self.project_id,
            },
            filters,
        ))
    }
}

fn parse_authors(value: Option<&str>) -> ApiResult<BTreeSet<String>> {
    let mut authors = BTreeSet::new();
    if let Some(value) = value {
        for author in value.split(',') {
            if authors.len() == 16 || !super::model_metadata::valid_id(author) || !authors.insert(author.to_owned()) {
                return Err(ApiError::BadRequest("model_authors requires one to sixteen distinct lowercase author IDs".into()));
            }
        }
    }
    Ok(authors)
}

fn parse_list<T: DeserializeOwned + Ord>(
    value: Option<&str>,
    field: &str,
) -> ApiResult<BTreeSet<T>> {
    let Some(value) = value else {
        return Ok(BTreeSet::new());
    };
    let invalid = || ApiError::BadRequest(format!("invalid comma-separated {field}"));
    if value.len() > 256 {
        return Err(invalid());
    }
    value
        .split(',')
        .map(|item| {
            let input = StrDeserializer::<serde::de::value::Error>::new(item.trim());
            T::deserialize(input).map_err(|_| invalid())
        })
        .collect()
}

#[derive(Clone, Copy, Deserialize, Serialize, Eq, Ord, PartialEq, PartialOrd, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
enum InputModality {
    Text,
    Image,
    Audio,
    Video,
    File,
}

impl InputModality {
    const ALL: [Self; 5] = [Self::Text, Self::Image, Self::Audio, Self::Video, Self::File];
}

#[derive(Clone, Copy, Deserialize, Serialize, Eq, Ord, PartialEq, PartialOrd, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
enum OutputModality {
    Text,
    Image,
    Audio,
    Video,
    Mesh,
    Embeddings,
    Rerank,
}

impl OutputModality {
    const ALL: [Self; 7] = [Self::Text, Self::Image, Self::Audio, Self::Video, Self::Mesh, Self::Embeddings, Self::Rerank];
}

#[derive(Clone, Copy, Default, Deserialize, Eq, PartialEq, utoipa::ToSchema)]
#[serde(rename_all = "kebab-case")]
pub(super) enum ModelSort {
    #[default]
    Id,
    ContextHighToLow,
    PricingLowToHigh,
    PricingHighToLow,
}

impl ModelSort {
    pub(super) fn is_price(self) -> bool {
        matches!(self, Self::PricingLowToHigh | Self::PricingHighToLow)
    }
}

#[derive(Clone, Copy, Deserialize, Serialize, Eq, Ord, PartialEq, PartialOrd, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
enum CompatibleParameter {
    Tools,
    ToolChoice,
    ParallelToolCalls,
    ResponseFormat,
    Reasoning,
    ReasoningEffort,
    ReasoningMaxTokens,
    Modalities,
    Audio,
    MaxTokens,
    MaxCompletionTokens,
    PromptCacheKey,
    FrequencyPenalty,
    PresencePenalty,
    Seed,
    Logprobs,
    TopLogprobs,
}

#[derive(Default)]
pub(super) struct ModelFilters {
    pub(super) image_api: bool,
    pub(super) video_api: bool,
    search: Option<String>,
    inputs: BTreeSet<InputModality>,
    outputs: BTreeSet<OutputModality>,
    operation: Option<OperationKind>,
    features: BTreeSet<Feature>,
    provider: Option<Provider>,
    model_authors: BTreeSet<String>,
    arch: Option<String>,
    data_requirements: DataRequirements,
    zdr: Option<bool>,
    retention_tier: Option<RetentionTier>,
    context: Option<u32>,
    min_completion_tokens: Option<u32>,
    parameters: BTreeSet<CompatibleParameter>,
    quantizations: Vec<super::chat::quantization::Quantization>,
    pub(super) sort: ModelSort,
    pub(super) limit: Option<u16>,
    pub(super) offset: Option<u32>,
}

impl ModelFilters {
    pub(super) fn for_image_api() -> Self {
        Self { image_api: true, ..Self::default() }
    }

    pub(super) fn for_video_api() -> Self {
        Self { video_api: true, ..Self::default() }
    }

    pub(super) fn for_operation(operation: OperationKind) -> Self {
        Self { operation: Some(operation), ..Self::default() }
    }

    pub(super) fn matches_model(&self, id: &str) -> bool {
        self.search.as_ref().is_none_or(|query| id.to_ascii_lowercase().contains(query))
    }

    pub(super) fn has_data_filters(&self) -> bool {
        self.zdr.is_some() || self.retention_tier.is_some() || !self.data_requirements.is_empty()
    }

    pub(super) fn has_model_metadata_filters(&self) -> bool {
        !self.model_authors.is_empty() || self.arch.is_some()
    }

    pub(super) fn data_requirements(&self, policies: Option<&Policies>) -> DataRequirements {
        policies.map_or_else(|| self.data_requirements.clone(), |policies| {
            policies.data_requirements(Some(&self.data_requirements))
        })
    }

    pub(super) fn matches_offer(&self, catalog: &Catalog, offer: &Offer, requirements: &DataRequirements) -> bool {
        let metadata = catalog.model_metadata.get(public_model_id(&offer.model));
        self.provider.as_ref().is_none_or(|provider| offer.provider == *provider)
            && (self.model_authors.is_empty() || metadata.and_then(|model| model.author.as_ref())
                .is_some_and(|author| self.model_authors.contains(author)))
            && self.arch.as_ref().is_none_or(|family| metadata.and_then(|model| model.family.as_ref()) == Some(family))
            && requirements.mismatch(offer.data_handling.as_ref()).is_none()
            && self.retention_tier.is_none_or(|tier| tier == RetentionTier::from_declaration(offer.data_handling.as_ref()))
            && (self.zdr != Some(false) || offer.data_handling.as_ref()
                .and_then(|declaration| declaration.retention_seconds).is_some_and(|seconds| seconds > 0))
    }

    pub(super) fn matches_capability(&self, offer: &Offer, capability: &OperationCapability) -> bool {
        self.operation.is_none_or(|kind| capability.kind == kind)
            && (!self.video_api || video_api_capability(capability))
            && self.features.is_subset(&capability.features)
            && self.inputs.iter().all(|&input| supports_input(capability, input))
            && (self.outputs.is_empty() || self.outputs.iter().any(|&output| supports_output(capability, output)))
            && self.matches_chat_controls(offer, capability)
    }

    fn matches_chat_controls(&self, offer: &Offer, capability: &OperationCapability) -> bool {
        if self.context.is_none() && self.min_completion_tokens.is_none()
            && self.parameters.is_empty() && self.quantizations.is_empty()
        {
            return true;
        }
        if !is_compatible_chat(offer, capability) {
            return false;
        }
        self.context.is_none_or(|minimum| offer.chat_limits.and_then(ChatLimits::context_length).is_some_and(|limit| limit >= minimum))
            && self.min_completion_tokens.is_none_or(|minimum| {
                offer.chat_limits.and_then(ChatLimits::max_completion_tokens).is_some_and(|limit| limit >= minimum)
            })
            && (self.parameters.is_empty() || self.parameters.is_subset(&compatible_parameters(offer, capability)))
            && (self.quantizations.is_empty() || super::chat::quantization::allows(&self.quantizations, offer.quantization))
    }
}

fn is_compatible_chat(offer: &Offer, capability: &OperationCapability) -> bool {
    offer.adapter == Adapter::OpenAiCompatibleChat && capability.kind == OperationKind::Chat
}

fn compatible_parameters(offer: &Offer, capability: &OperationCapability) -> BTreeSet<CompatibleParameter> {
    use CompatibleParameter as Parameter;

    let mut parameters = BTreeSet::new();
    let features = &capability.features;
    if features.contains(&Feature::ToolCalls) {
        parameters.extend([Parameter::Tools, Parameter::ToolChoice, Parameter::ParallelToolCalls]);
    }
    if features.contains(&Feature::StructuredOutput) {
        parameters.insert(Parameter::ResponseFormat);
    }
    if features.contains(&Feature::PromptCacheKey) {
        parameters.insert(Parameter::PromptCacheKey);
    }
    for (feature, parameter) in [
        (Feature::FrequencyPenalty, Parameter::FrequencyPenalty),
        (Feature::PresencePenalty, Parameter::PresencePenalty),
        (Feature::Seed, Parameter::Seed),
        (Feature::Logprobs, Parameter::Logprobs),
        (Feature::TopLogprobs, Parameter::TopLogprobs),
    ] {
        if features.contains(&feature) {
            parameters.insert(parameter);
        }
    }
    if features.contains(&Feature::ImageOutput) || features.contains(&Feature::AudioOutput) {
        parameters.insert(Parameter::Modalities);
    }
    if features.contains(&Feature::AudioOutput) {
        parameters.insert(Parameter::Audio);
    }
    if let Some(reasoning) = &offer.reasoning {
        parameters.insert(Parameter::Reasoning);
        if !reasoning.supported_efforts.is_empty() {
            parameters.insert(Parameter::ReasoningEffort);
        }
        if reasoning.budget.is_some() {
            parameters.insert(Parameter::ReasoningMaxTokens);
        }
    }
    if offer.chat_limits.and_then(ChatLimits::max_completion_tokens).is_some() {
        parameters.extend([Parameter::MaxTokens, Parameter::MaxCompletionTokens]);
    }
    parameters
}

fn supports_input(capability: &OperationCapability, input: InputModality) -> bool {
    match input {
        InputModality::Text => capability.kind != OperationKind::Transcription,
        InputModality::Image => capability.inputs.keys().any(|kind| {
            matches!(
                kind,
                InputKind::SourceImage
                    | InputKind::Mask
                    | InputKind::FirstFrame
                    | InputKind::LastFrame
                    | InputKind::ReferenceImage
            )
        }),
        InputModality::Audio => capability.inputs.contains_key(&InputKind::ReferenceAudio),
        InputModality::Video => capability.inputs.contains_key(&InputKind::ReferenceVideo),
        InputModality::File => capability.inputs.contains_key(&InputKind::Document),
    }
}

fn supports_output(capability: &OperationCapability, output: OutputModality) -> bool {
    use OperationKind as Kind;
    use OutputModality as Output;

    if capability.kind == Kind::Chat {
        let feature = match output {
            Output::Text => Feature::TextOutput,
            Output::Image => Feature::ImageOutput,
            Output::Audio => Feature::AudioOutput,
            _ => return false,
        };
        return capability.features.contains(&feature);
    }
    matches!(
        (capability.kind, output),
        (Kind::TextToImage | Kind::ImageEdit, Output::Image)
            | (Kind::TextToVideo | Kind::ImageToVideo, Output::Video)
            | (Kind::TextToAudio | Kind::SpeechSynthesis, Output::Audio)
            | (Kind::TextToMesh, Output::Mesh)
            | (Kind::Transcription, Output::Text)
            | (Kind::Embeddings, Output::Embeddings)
            | (Kind::Rerank, Output::Rerank)
    )
}

#[derive(Default, Serialize, utoipa::ToSchema)]
struct ModelArchitecture {
    input_modalities: BTreeSet<InputModality>,
    output_modalities: BTreeSet<OutputModality>,
}

impl ModelArchitecture {
    fn for_capability(capability: &OperationCapability) -> Self {
        Self {
            input_modalities: InputModality::ALL.into_iter()
                .filter(|&input| supports_input(capability, input)).collect(),
            output_modalities: OutputModality::ALL.into_iter()
                .filter(|&output| supports_output(capability, output)).collect(),
        }
    }
}

#[derive(Serialize, utoipa::ToSchema)]
struct CompatibleChatOffer {
    offer_id: String,
    provider: Provider,
    service_tier: super::service_tier::ServiceTier,
    architecture: ModelArchitecture,
    #[serde(skip_serializing_if = "Option::is_none")]
    chat_limits: Option<ChatLimits>,
    #[serde(skip_serializing_if = "Option::is_none")]
    quantization: Option<super::chat::quantization::Quantization>,
    #[serde(skip_serializing_if = "Option::is_none")]
    data_handling: Option<DataHandling>,
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    supported_parameters: BTreeSet<CompatibleParameter>,
}

#[derive(Serialize, utoipa::ToSchema)]
struct CompatibleModelLinks {
    /// Read the current project-visible offers and configured prices.
    offers: String,
}

#[derive(Serialize, utoipa::ToSchema)]
pub(super) struct CompatibleModel {
    id: String,
    /// Concrete model targeted by a configured release alias.
    #[serde(skip_serializing_if = "Option::is_none")]
    resolved_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_metadata: Option<super::model_metadata::ModelMetadata>,
    /// Scheduled UTC retirement of this concrete model or alias target.
    #[serde(skip_serializing_if = "Option::is_none")]
    expiration_date: Option<chrono::DateTime<Utc>>,
    object: &'static str,
    /// Zero when the operator has no model publication timestamp.
    created: u64,
    /// Unknown when the catalog does not declare a model owner.
    owned_by: &'static str,
    /// Modalities found across matching offers. Consult individual offers for input and output combinations.
    architecture: ModelArchitecture,
    operations: BTreeSet<OperationKind>,
    /// Declared total context when all matching compatible chat offers agree.
    #[serde(skip_serializing_if = "Option::is_none")]
    context_length: Option<u32>,
    /// Declared completion capacity when all matching compatible chat offers agree.
    #[serde(skip_serializing_if = "Option::is_none")]
    max_completion_tokens: Option<u32>,
    /// Parameters declared on every matching compatible chat offer.
    #[serde(skip_serializing_if = "BTreeSet::is_empty")]
    supported_parameters: BTreeSet<CompatibleParameter>,
    /// Provider-attributed declarations for matching compatible chat offers.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    chat_offers: Vec<CompatibleChatOffer>,
    /// Offer and rates used to place this model in a price-sorted result.
    #[serde(skip_serializing_if = "Option::is_none")]
    chat_price: Option<pricing::ChatOfferPrice>,
    links: CompatibleModelLinks,
}

#[derive(Default)]
pub(super) struct CompatibleEvidence {
    architecture: ModelArchitecture,
    operations: BTreeSet<OperationKind>,
    chat_offers: Vec<CompatibleChatOffer>,
}

impl CompatibleEvidence {
    pub(super) fn record(&mut self, offer: &Offer, capability: &OperationCapability) {
        let architecture = ModelArchitecture::for_capability(capability);
        self.architecture.input_modalities.extend(architecture.input_modalities.iter().copied());
        self.architecture.output_modalities.extend(architecture.output_modalities.iter().copied());
        self.operations.insert(capability.kind);
        if is_compatible_chat(offer, capability) {
            self.chat_offers.push(CompatibleChatOffer {
                offer_id: offer.id.clone(),
                provider: offer.provider.clone(),
                service_tier: offer.service_tier,
                architecture,
                chat_limits: offer.chat_limits,
                quantization: offer.quantization,
                data_handling: DataHandling::projection(offer.data_handling.as_ref(), false),
                supported_parameters: compatible_parameters(offer, capability),
            });
        }
    }

    pub(super) fn best_context(&self) -> Option<u32> {
        self.chat_offers.iter()
            .filter_map(|offer| offer.chat_limits.and_then(ChatLimits::context_length)).max()
    }

    fn common_limit(&self, limit: fn(ChatLimits) -> Option<u32>) -> Option<u32> {
        let first = self.chat_offers.first()?.chat_limits.and_then(limit)?;
        self.chat_offers.iter().all(|offer| offer.chat_limits.and_then(limit) == Some(first)).then_some(first)
    }

    pub(super) fn into_model(mut self, id: String, resolved_model: Option<String>, scope: RequestScope<'_>,
        chat_price: Option<pricing::ChatOfferPrice>,
        expiration_date: Option<chrono::DateTime<Utc>>,
        model_metadata: Option<super::model_metadata::ModelMetadata>,
    ) -> CompatibleModel {
        let context_length = self.common_limit(ChatLimits::context_length);
        let max_completion_tokens = self.common_limit(ChatLimits::max_completion_tokens);
        let supported_parameters = self.chat_offers.first().map(|offer| {
            offer.supported_parameters.iter().copied()
                .filter(|parameter| self.chat_offers.iter().all(|offer| offer.supported_parameters.contains(parameter)))
                .collect()
        }).unwrap_or_default();
        self.chat_offers.sort_by(|left, right| left.offer_id.cmp(&right.offer_id));
        let links = CompatibleModelLinks {
            offers: format!("/v1/catalog/models/{id}/offers?account_id={}&project_id={}", scope.account, scope.project),
        };
        CompatibleModel {
            id, resolved_model, model_metadata, expiration_date, object: "model", created: 0, owned_by: "unknown",
            architecture: self.architecture, operations: self.operations, context_length,
            max_completion_tokens, supported_parameters, chat_offers: self.chat_offers, chat_price, links,
        }
    }
}

#[derive(Serialize, utoipa::ToSchema)]
pub(super) struct ModelOffers {
    model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    resolved_model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model_metadata: Option<super::model_metadata::ModelMetadata>,
    catalog_revision: String,
    offers: Vec<ModelOffer>,
}

#[derive(Serialize, utoipa::ToSchema)]
struct ModelOffer {
    id: String,
    provider: Provider,
    /// Concrete model when listing a virtual chat route.
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
    /// Reviewed metadata for the concrete model when listing a virtual router.
    #[serde(skip_serializing_if = "Option::is_none")]
    model_metadata: Option<super::model_metadata::ModelMetadata>,
    service_tier: super::service_tier::ServiceTier,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning: Option<super::reasoning::OfferReasoning>,
    #[serde(skip_serializing_if = "Option::is_none")]
    chat_limits: Option<super::chat_limits::ChatLimits>,
    #[serde(skip_serializing_if = "Option::is_none")]
    quantization: Option<super::chat::quantization::Quantization>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    #[schema(required = false)]
    zero_rated: bool,
    /// Operator-reviewed Auto Code priority. Lower values are preferred.
    #[serde(skip_serializing_if = "Option::is_none")]
    coding_priority: Option<u16>,
    /// Fixture offers simulate provider execution.
    fixture: bool,
    /// These offers are reserved for the consumer funding flow.
    consumer_funding_required: bool,
    /// Configured unit rates. A scoped quote estimates the cost for a particular workload.
    pricing: Pricing,
    capabilities: Vec<OperationCapability>,
    #[serde(skip_serializing_if = "Option::is_none")]
    data_handling: Option<DataHandling>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rate_observed_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    rate_valid_until: Option<DateTime<Utc>>,
}

impl ModelOffer {
    fn from_offer(catalog: &Catalog, offer: &Offer) -> Self {
        let rate = catalog.rates.get(&offer.id);
        Self {
            id: offer.id.clone(),
            provider: offer.provider.clone(),
            model: None,
            model_metadata: None,
            service_tier: offer.service_tier,
            reasoning: offer.reasoning.clone(),
            chat_limits: offer.chat_limits,
            quantization: offer.quantization,
            zero_rated: super::chat::zero_rated::eligible(catalog, offer, Utc::now()),
            coding_priority: offer.coding_priority,
            fixture: offer.adapter == Adapter::Mock,
            consumer_funding_required: super::consumer_funding::is_reserved_offer(catalog, offer),
            pricing: offer.pricing.clone(),
            capabilities: offer.discoverable_capabilities().into_owned(),
            data_handling: DataHandling::projection(offer.data_handling.as_ref(), false),
            rate_observed_at: rate.map(|rate| rate.observed_at),
            rate_valid_until: rate.map(|rate| rate.valid_until),
        }
    }
}

#[utoipa::path(
    get, path = "/v1/catalog/models/{model}/offers", operation_id = "listProjectModelOffers", tag = "catalog",
    summary = "Inspect the offers available to a project for one model",
    description = "Lists configured rates and operation capabilities using the project catalog's visibility rules. Use a scoped quote to validate availability for a particular workload.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(("model" = String, Path, description = "Model alias from the scoped catalog."), ScopeQuery),
    responses(
        (status = 200, description = "Project-visible offers, capabilities, and configured rates.", body = ModelOffers),
        (status = 404, description = "The model is not visible in this project.", body = crate::error::GatewayError),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn offers(
    State(state): State<AppState>,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    caller: GatewayCaller,
    Path(model): Path<String>,
    Query(query): Query<ScopeQuery>,
    headers: HeaderMap,
) -> ApiResult<Json<ModelOffers>> {
    project_model_offers(&state, &catalog, caller, model, query, headers, None).await
}

#[derive(Clone, Copy)]
pub(super) enum MediaOfferFamily { Image, Video }

pub(super) async fn project_model_offers(
    state: &AppState,
    store: &CatalogStore,
    caller: GatewayCaller,
    model: String,
    query: ScopeQuery,
    headers: HeaderMap,
    media: Option<MediaOfferFamily>,
) -> ApiResult<Json<ModelOffers>> {
    let access = access::resolve(state, caller, query, Permission::SubmitRequests).await?;
    if !valid_identifier(&model) {
        return Err(ApiError::BadRequest("invalid model alias".into()));
    }
    let scope = access.scope();
    let policies = Policies::load_for(&state.pool, scope, &access).await?;
    let catalog = store.current();
    let model = public_model_id(&model);
    let concrete = catalog.resolve_model(model);
    let now = Utc::now();
    let virtual_chat = super::chat::is_chat_router(model);
    let data_requirements = policies.data_requirements(None);
    let offers = catalog
        .offers
        .iter()
        .filter(|offer| {
            !catalog.model_retired(&offer.model, now) && media.is_none_or(|family| match family {
                MediaOfferFamily::Image => image_api_offer(&catalog, &policies, offer),
                MediaOfferFamily::Video => video_api_offer(&catalog, &policies, offer),
            })
                && policies.discoverable_offer(&catalog, offer, scope)
                && (!virtual_chat || data_requirements.mismatch(offer.data_handling.as_ref()).is_none())
                && match model {
                    super::chat::zero_rated::MODEL => super::chat::zero_rated::eligible(&catalog, offer, now),
                    super::chat::auto_code::MODEL => super::chat::auto_code::eligible(&catalog, offer, now),
                    _ => public_model_id(&offer.model) == concrete,
                }
        })
        .map(|offer| {
            let mut view = ModelOffer::from_offer(&catalog, offer);
            view.model = virtual_chat.then(|| public_model_id(&offer.model).to_owned());
            view.model_metadata = view.model.as_deref().and_then(|model| catalog.model_metadata.get(model)).cloned();
            if matches!(media, Some(MediaOfferFamily::Video)) {
                view.capabilities.retain(video_api_capability);
            }
            view
        })
        .collect::<Vec<_>>();
    if offers.is_empty() {
        return Err(ApiError::NotFound("model not found".into()));
    }
    access::ReadRecheck {
        state,
        headers,
    }
    .confirm(scope, Permission::SubmitRequests)
    .await?;
    Ok(Json(ModelOffers {
        model: model.to_owned(),
        resolved_model: (model != concrete).then(|| concrete.to_owned()),
        model_metadata: (!virtual_chat).then(|| catalog.model_metadata.get(concrete).cloned()).flatten(),
        catalog_revision: catalog.revision.clone(),
        offers,
    }))
}

pub(super) fn image_api_offer(catalog: &Catalog, policies: &Policies, offer: &Offer) -> bool {
    matches!(offer.pricing, Pricing::Image { .. })
        && offer.adapter == Adapter::ConnectorQueue
        && !super::consumer_funding::is_reserved_offer(catalog, offer)
        && policies.data_requirements(None).mismatch(offer.data_handling.as_ref()).is_none()
}

pub(super) fn video_api_offer(catalog: &Catalog, policies: &Policies, offer: &Offer) -> bool {
    matches!(offer.pricing, Pricing::Video { .. }) && offer.adapter == Adapter::ConnectorQueue && !offer.image_edit
        && !super::consumer_funding::is_reserved_offer(catalog, offer)
        && policies.data_requirements(None).mismatch(offer.data_handling.as_ref()).is_none()
        && offer.discoverable_capabilities().iter().any(video_api_capability)
}

fn video_api_capability(capability: &OperationCapability) -> bool {
    use super::capabilities::{InputKind, OutputFormat};
    let feasible = |kind: &InputKind, minimum| minimum == 0 || match kind {
        InputKind::FirstFrame | InputKind::LastFrame => minimum == 1,
        InputKind::ReferenceImage | InputKind::ReferenceAudio | InputKind::ReferenceVideo => true,
        _ => false,
    };
    capability.output.formats.contains(&OutputFormat::Mp4) && match capability.kind {
        OperationKind::TextToVideo => capability.inputs.values().all(|input| input.min_count == 0),
        OperationKind::ImageToVideo => capability.inputs.contains_key(&InputKind::FirstFrame)
            && capability.inputs.iter().all(|(kind, input)| feasible(kind, input.min_count)),
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, to_value};

    fn fixture() -> Catalog {
        Catalog::parse(include_bytes!(
            "../../../../../examples/connector/catalog.json"
        ))
        .unwrap()
    }

    fn query(value: serde_json::Value) -> ApiResult<ModelFilters> {
        let (_, filters) = serde_json::from_value::<ModelDiscoveryQuery>(value)
            .unwrap()
            .parse()?;
        Ok(filters)
    }

    #[test]
    fn discovery_matches_legacy_capabilities_and_public_aliases() {
        let mut catalog = fixture();
        catalog.offers[0].model = "studio_fal_wire_demo".into();
        let filters = query(json!({"q": "  FLUX  ", "operation": "text_to_image",
            "input_modalities": "text", "output_modalities": "video, image"}))
        .unwrap();
        let native = to_value(catalog.model_catalog(None, &filters)).unwrap();
        assert_eq!(native["models"].as_array().unwrap().len(), 1);
        assert_eq!(native["models"][0]["id"], "studio_flux_image");
        assert_eq!(
            native["models"][0]["capabilities"][0]["kind"],
            "text_to_image"
        );
        let filters = query(json!({"q": "wire", "output_modalities": "all"})).unwrap();
        assert_eq!(
            catalog
                .model_catalog(None, &filters)
                .into_model_ids()
                .count(),
            0
        );
        assert_eq!(
            catalog
                .model_catalog(None, &ModelFilters::default())
                .into_model_ids()
                .count(),
            1
        );
    }

    #[test]
    fn discovery_requires_combined_features_on_one_visible_offer() {
        let mut catalog = fixture();
        let mut first = catalog.offers[0].clone();
        first.model = "chat".into();
        first.pricing = Pricing::Text {
            usd_nanos_per_1000_input_tokens: 1,
            usd_nanos_per_1000_output_tokens: 2,
        };
        let mut second = first.clone();
        let mut capability = first.legacy_capability();
        capability.features.insert(Feature::ToolCalls);
        first.capabilities = vec![capability];
        let mut capability = second.legacy_capability();
        capability.features.insert(Feature::StructuredOutput);
        second.capabilities = vec![capability];
        catalog.offers = vec![first, second];

        let both =
            query(json!({"features": "tool_calls,structured_output", "output_modalities": "text"}))
                .unwrap();
        assert_eq!(
            catalog.model_catalog(None, &both).into_model_ids().count(),
            0
        );
        let one = query(json!({"features": "tool_calls", "provider": "self_hosted"})).unwrap();
        let models = to_value(catalog.model_catalog(None, &one)).unwrap();
        assert_eq!(
            models["models"][0]["capabilities"][0]["features"],
            json!(["tool_calls", "text_output"])
        );
    }

    #[test]
    fn discovery_rejects_invalid_filter_lists() {
        for filters in [
            json!({"input_modalities": "text,none"}),
            json!({"output_modalities": ""}),
            json!({"output_modalities": "text,all"}),
            json!({"features": "tool_calls,"}),
            json!({"features": "*"}),
            json!({"q": "x".repeat(65)}),
        ] {
            assert!(matches!(query(filters), Err(ApiError::BadRequest(_))));
        }
    }

    #[test]
    fn endpoint_metadata_omits_binding_and_upstream_configuration() {
        let catalog = fixture();
        let mut offer = catalog.offers[0].clone();
        offer.local_binding = Some("private_binding".into());
        offer.upstream_model = Some("private/endpoint".into());
        let projected = to_value(ModelOffer::from_offer(&catalog, &offer)).unwrap();
        assert_eq!(projected["id"], offer.id);
        assert_eq!(projected["capabilities"][0]["kind"], "text_to_image");
        for field in [
            "local_binding",
            "upstream_model",
            "adapter",
            "mock_latency_ms",
            "rate_source_url",
        ] {
            assert!(projected.get(field).is_none());
        }
    }
}
