//! Connector operations reuse the admitted request, provider queue, and result records.

use std::sync::Arc;

use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use db_queries::gateway_requests::RequestScope;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::access::{self, Access, GatewayCaller, Permission, ScopeQuery};
use super::capabilities::{
    AssetReference, AssetSource, InputKind, InputMetadata, OperationInput, OperationKind, OutputFormat,
};
use super::catalog::{Provider, digest, valid_identifier};
use super::catalog_refresh::CatalogStore;
use super::data_handling::DataRequirements;
use super::handlers::{idempotency_key, receipt, single_header};
use super::operation_assets::WorkflowAsset;
use super::providers::ProviderRuntime;
use super::quote::{QuoteInput, Workload};
use super::quote_seals::QuoteSeals;
use super::rerank::documents::{self as rerank, Document as RerankDocument, QueueDocument};
use super::provider_chat_batch as batch;
use super::requests::{self, AdmissionInput, QuoteSelection};
use super::transcript::{TimestampGranularities, Transcript};
use super::webhooks::WebhookConfig;
use super::web_search::{self, WebSearchHit, WebSearchQuery};
use super::web_fetch::{WebFetchInput, WebFetchPage};
use super::{CLIENT_REF, WEBHOOK_SUBSCRIPTION_ID};
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;

const MAX_TEXT_BYTES: usize = 128 * 1024;
pub(super) const MAX_AUDIO_INPUT: usize = 3 * 1024 * 1024;

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum PluginInput {
    SpeechSynthesis {
        text: String,
        voice: String,
    },
    Transcription {
        audio: AssetSource,
        byte_length: u32,
        language: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        timestamp_granularities: Option<TimestampGranularities>,
    },
    Embeddings {
        input: Vec<String>,
        dimensions: Option<u16>,
    },
    Rerank {
        query: String,
        documents: Vec<RerankDocument>,
        top_n: Option<u16>,
    },
    WebSearch(WebSearchQuery),
    WebFetch(WebFetchInput),
    /// Submit one asynchronous batch to the selected native supplier route.
    ChatBatch {
        #[schema(min_items = 1, max_items = 32)]
        rows: Vec<batch::Row>,
    },
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum MeteringUnit {
    Characters,
    AudioBytes,
    TextBytes,
    Documents,
    TokenBudget,
    SearchRequests,
    FetchRequests,
}

pub(super) fn unit(operation: OperationKind) -> Option<MeteringUnit> {
    Some(match operation {
        OperationKind::SpeechSynthesis => MeteringUnit::Characters,
        OperationKind::Transcription => MeteringUnit::AudioBytes,
        OperationKind::Embeddings => MeteringUnit::TextBytes,
        OperationKind::Rerank => MeteringUnit::Documents,
        OperationKind::WebSearch => MeteringUnit::SearchRequests,
        OperationKind::WebFetch => MeteringUnit::FetchRequests,
        OperationKind::ChatBatch => MeteringUnit::TokenBudget,
        _ => return None,
    })
}

pub(super) struct Terms {
    pub(super) operation: OperationInput,
    pub(super) workload: Workload,
}

pub(super) enum AdmissionInference {
    Native(PluginInput),
    WorkflowTranscription { asset: WorkflowAsset, language: Option<String> },
    InlineTranscription { audio: InlineAudio, language: Option<String>, timestamps: Option<TimestampGranularities> },
}

pub(super) struct InlineAudio {
    bytes: Vec<u8>,
    media_type: &'static str,
    sha256: String,
}

impl From<PluginInput> for AdmissionInference {
    fn from(input: PluginInput) -> Self {
        Self::Native(input)
    }
}

impl AdmissionInference {
    pub(super) fn speech_voice(&self) -> Option<&str> {
        match self {
            Self::Native(PluginInput::SpeechSynthesis { voice, .. }) => Some(voice),
            _ => None,
        }
    }

    pub(super) fn inline_transcription(
        bytes: Vec<u8>, media_type: &'static str, language: Option<String>,
        timestamps: Option<TimestampGranularities>,
    ) -> ApiResult<Self> {
        let size = u32::try_from(bytes.len()).map_err(|_| invalid_input())?;
        transcription_units(size, language.as_deref())?;
        if !InputKind::ReferenceAudio.accepts(media_type) || !super::workflows::asset_matches_type(media_type, &bytes) {
            return Err(ApiError::BadRequest("audio bytes do not match the declared input format".into()));
        }
        let audio = InlineAudio { sha256: digest(&bytes), bytes, media_type };
        Ok(Self::InlineTranscription { audio, language, timestamps })
    }

    pub(super) fn terms(&self) -> ApiResult<Terms> {
        let (role, bytes, media_type, language, timestamps) = match self {
            Self::Native(input) => return input.terms(),
            Self::WorkflowTranscription { asset, language } => (asset.role, &asset.bytes, asset.media_type.as_str(), language, None),
            Self::InlineTranscription { audio, language, timestamps } => (InputKind::ReferenceAudio, &audio.bytes, audio.media_type, language, timestamps.clone()),
        };
        let byte_length = u32::try_from(bytes.len()).map_err(|_| invalid_input())?;
        let units = transcription_units(byte_length, language.as_deref())?;
        if role != InputKind::ReferenceAudio || !role.accepts(media_type) {
            return Err(invalid_input());
        }
        let mut operation = OperationInput::new(OperationKind::Transcription);
        operation.output.format = Some(OutputFormat::Json);
        operation.verified_inputs.push(InputMetadata {
            kind: InputKind::ReferenceAudio,
            media_type: media_type.into(),
            byte_length,
            dimensions: None,
        });
        Ok(Terms {
            operation,
            workload: Workload::Inference {
                operation: OperationKind::Transcription,
                units: units as u32,
                results: None,
                dimensions: None,
                timestamp_granularities: timestamps,
                batch_order_sha256: None,
            },
        })
    }

    pub(super) fn intent(&self) -> serde_json::Result<Vec<u8>> {
        match self {
            Self::Native(input) => serde_json::to_vec(&("plugin_inference_v1", input)),
            Self::WorkflowTranscription { asset, language } => serde_json::to_vec(&(
                "workflow_transcription_v1", &asset.origin, &asset.media_type, &asset.sha256, language,
            )),
            Self::InlineTranscription { audio, language, timestamps: None } => serde_json::to_vec(&(
                "inline_transcription_v1", audio.media_type, &audio.sha256, language,
            )),
            Self::InlineTranscription { audio, language, timestamps: Some(timestamps) } => serde_json::to_vec(&(
                "inline_transcription_verbose_v1", audio.media_type, &audio.sha256, language, timestamps,
            )),
        }
    }

    pub(super) fn retained_reference(&self) -> serde_json::Result<Option<Vec<u8>>> {
        match self {
            Self::Native(input @ PluginInput::Transcription { .. }) => serde_json::to_vec(input).map(Some),
            Self::Native(PluginInput::Rerank { documents, .. }) if documents.iter().any(RerankDocument::is_image) => {
                let assets: Vec<_> = documents.iter().enumerate().filter_map(|(index, document)| {
                    Some(serde_json::json!({ "index": index, "asset": document.asset()? }))
                }).collect();
                serde_json::to_vec(&serde_json::json!({ "type": "rerank", "documents": assets })).map(Some)
            }
            Self::Native(_) => Ok(None),
            Self::WorkflowTranscription { asset, language } => serde_json::to_vec(&serde_json::json!({
                "type": "transcription",
                "audio": asset.origin,
                "byte_length": asset.bytes.len(),
                "language": language,
            })).map(Some),
            Self::InlineTranscription { audio, language, timestamps } => {
                let mut reference = serde_json::json!({
                    "type": "transcription",
                    "media_type": audio.media_type,
                    "byte_length": audio.bytes.len(),
                    "sha256": audio.sha256,
                    "language": language,
                });
                if let Some(timestamps) = timestamps {
                    reference["timestamp_granularities"] = serde_json::to_value(timestamps)?;
                }
                serde_json::to_vec(&reference).map(Some)
            }
        }
    }

    pub(super) async fn materialize(
        &self,
        pool: &db::PgPool,
        scope: RequestScope<'_>,
        access: &Access,
        providers: Option<&ProviderRuntime>,
    ) -> ApiResult<Payload> {
        match self {
            Self::Native(input) => input.materialize(pool, scope, access, providers).await,
            Self::WorkflowTranscription { asset, language } => Ok(transcription_payload(
                asset.media_type.clone(), &asset.bytes, language.clone(), None,
            )),
            Self::InlineTranscription { audio, language, timestamps } => Ok(transcription_payload(
                audio.media_type.into(), &audio.bytes, language.clone(), timestamps.clone(),
            )),
        }
    }
}

fn invalid_input() -> ApiError {
    ApiError::BadRequest("invalid connector inference input".into())
}

fn transcription_units(byte_length: u32, language: Option<&str>) -> ApiResult<usize> {
    if language.is_some_and(|lang| !valid_identifier(lang) || lang.len() > 24)
        || !(1..=MAX_AUDIO_INPUT).contains(&(byte_length as usize))
    {
        return Err(invalid_input());
    }
    Ok(byte_length as usize)
}

fn transcription_payload(
    media_type: String, bytes: &[u8], language: Option<String>, timestamp_granularities: Option<TimestampGranularities>,
) -> Payload {
    Payload::Transcription {
        audio: AudioAsset { media_type, data_base64: STANDARD.encode(bytes) },
        language,
        timestamp_granularities,
    }
}

impl PluginInput {
    fn operation(&self) -> OperationKind {
        match self {
            Self::SpeechSynthesis { .. } => OperationKind::SpeechSynthesis,
            Self::Transcription { .. } => OperationKind::Transcription,
            Self::Embeddings { .. } => OperationKind::Embeddings,
            Self::Rerank { .. } => OperationKind::Rerank,
            Self::WebSearch(_) => OperationKind::WebSearch,
            Self::WebFetch(_) => OperationKind::WebFetch,
            Self::ChatBatch { .. } => OperationKind::ChatBatch,
        }
    }

    pub(super) fn terms(&self) -> ApiResult<Terms> {
        let kind = self.operation();
        let mut operation = OperationInput::new(kind);
        operation.output.format = Some(if kind == OperationKind::SpeechSynthesis {
            OutputFormat::Wav
        } else {
            OutputFormat::Json
        });
        let mut batch_order_sha256 = None;
        let invalid = invalid_input;
        let (units, results, dimensions) = match self {
            Self::SpeechSynthesis { text, voice } => {
                if !valid_text(text) || text.chars().count() > 10_000 || !valid_identifier(voice) {
                    return Err(invalid());
                }
                (text.chars().count(), None, None)
            }
            Self::Transcription {
                audio,
                byte_length,
                language,
                ..
            } => {
                let units = transcription_units(*byte_length, language.as_deref())?;
                operation.assets.push(AssetReference {
                    kind: InputKind::ReferenceAudio,
                    source: audio.clone(),
                });
                (units, None, None)
            }
            Self::Embeddings { input, dimensions } => {
                if !(1..=64).contains(&input.len())
                    || input.iter().any(|text| !valid_text(text))
                    || dimensions.is_some_and(|value| !(1..=4096).contains(&value))
                {
                    return Err(invalid());
                }
                (
                    input.iter().map(String::len).sum::<usize>(),
                    Some(input.len() as u16),
                    *dimensions,
                )
            }
            Self::Rerank {
                query,
                documents,
                top_n,
            } => {
                if !(1..=64).contains(&documents.len())
                    || !valid_text(query)
                    || documents.iter().filter_map(RerankDocument::text).any(|text| !valid_text(text))
                    || documents.iter().filter_map(RerankDocument::text).map(str::len).sum::<usize>() + query.len()
                        > MAX_TEXT_BYTES
                {
                    return Err(invalid());
                }
                let top_n = top_n.unwrap_or(documents.len().min(10) as u16);
                if !(1..=documents.len() as u16).contains(&top_n) {
                    return Err(invalid());
                }
                rerank::add_assets(&mut operation, documents)?;
                (documents.len(), Some(top_n), None)
            }
            Self::WebSearch(query) => (1, Some(query.clone().normalize()?), None),
            Self::WebFetch(input) => {
                input.clone().normalize()?;
                (1, Some(1), None)
            }
            Self::ChatBatch { rows } => {
                let (units, count, digest) = batch::terms(rows)?;
                batch_order_sha256 = Some(digest);
                (units as usize, Some(count), None)
            }
        };
        if units == 0 || (kind != OperationKind::Transcription && units > MAX_TEXT_BYTES) {
            return Err(invalid());
        }
        Ok(Terms {
            operation,
            workload: Workload::Inference {
                operation: kind,
                units: units as u32,
                results,
                dimensions,
                timestamp_granularities: match self {
                    Self::Transcription { timestamp_granularities, .. } => timestamp_granularities.clone(),
                    _ => None,
                },
                batch_order_sha256,
            },
        })
    }

    pub(super) async fn materialize(
        &self,
        pool: &db::PgPool,
        scope: RequestScope<'_>,
        access: &Access,
        providers: Option<&ProviderRuntime>,
    ) -> ApiResult<Payload> {
        Ok(match self.clone() {
            Self::SpeechSynthesis { text, voice } => Payload::SpeechSynthesis { text, voice },
            Self::Transcription {
                audio,
                byte_length,
                language,
                timestamp_granularities,
            } => {
                let (bytes, media_type, _) = super::operation_assets::read_asset(
                    pool,
                    scope,
                    access,
                    providers,
                    &AssetReference {
                        kind: InputKind::ReferenceAudio,
                        source: audio,
                    },
                )
                .await?;
                if bytes.len() != byte_length as usize
                    || !InputKind::ReferenceAudio.accepts(&media_type)
                {
                    return Err(ApiError::BadRequest(
                        "audio asset type or size does not match the inference quote".into(),
                    ));
                }
                transcription_payload(media_type, &bytes, language, timestamp_granularities)
            }
            Self::Embeddings { input, dimensions } => Payload::Embeddings { input, dimensions },
            Self::Rerank {
                query,
                documents,
                top_n,
            } => {
                let top_n = top_n.unwrap_or(documents.len().min(10) as u16);
                if documents.iter().any(RerankDocument::is_image) {
                    Payload::RerankReferences { query, documents, top_n }
                } else {
                    let documents = documents.iter().filter_map(RerankDocument::text)
                        .map(|text| QueueDocument::Text(text.to_owned())).collect();
                    Payload::Rerank { query, documents, top_n }
                }
            }
            Self::ChatBatch { rows } => Payload::ChatBatch { rows },
            Self::WebSearch(query) => Payload::WebSearch(query),
            Self::WebFetch(input) => Payload::WebFetch(input),
        })
    }
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(super) enum Payload {
    SpeechSynthesis {
        text: String,
        voice: String,
    },
    Transcription {
        audio: AudioAsset,
        language: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        timestamp_granularities: Option<TimestampGranularities>,
    },
    Embeddings {
        input: Vec<String>,
        dimensions: Option<u16>,
    },
    Rerank {
        query: String,
        documents: Vec<QueueDocument>,
        top_n: u16,
    },
    /// Gateway-only sealed input. The connector receives Rerank after scoped resolution.
    RerankReferences {
        query: String,
        documents: Vec<RerankDocument>,
        top_n: u16,
    },
    ChatBatch { rows: Vec<batch::Row> },
    WebSearch(WebSearchQuery),
    WebFetch(WebFetchInput),
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct AudioAsset {
    media_type: String,
    data_base64: String,
}

fn valid_text(text: &str) -> bool {
    !text.trim().is_empty() && text.len() <= MAX_TEXT_BYTES && !text.contains('\0')
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum StructuredResult {
    Transcription(Transcript),
    Embeddings {
        #[serde(deserialize_with = "embedding_vectors")]
        embeddings: Vec<Vec<f32>>,
        #[serde(default, deserialize_with = "embedding_usage", skip_serializing_if = "Option::is_none")]
        usage: Option<EmbeddingUsage>,
    },
    Rerank {
        ranking: Vec<Ranking>,
    },
    ChatBatch { rows: Vec<batch::RowResult> },
    WebSearch { results: Vec<WebSearchHit> },
    WebFetch { #[schema(required = true)] page: Option<WebFetchPage> },
}

#[derive(Deserialize, Serialize, ToSchema)]
pub(crate) struct EmbeddingUsage {
    /// Input tokens explicitly reported by the connector.
    prompt_tokens: i32,
    total_tokens: i32,
}

fn embedding_usage<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<Option<EmbeddingUsage>, D::Error> {
    let value = serde_json::Value::deserialize(decoder)?;
    Ok(serde_json::from_value::<EmbeddingUsage>(value).ok().filter(|usage| {
        usage.prompt_tokens >= 0 && usage.prompt_tokens == usage.total_tokens
    }))
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct Ranking {
    pub(super) index: u16,
    #[serde(deserialize_with = "ranking_score")]
    pub(super) score: f64,
}

// The JSON precision feature buffers decimal tokens as numbers in tagged results.
fn embedding_vectors<'de, D: serde::Deserializer<'de>>(
    decoder: D,
) -> Result<Vec<Vec<f32>>, D::Error> {
    Vec::<Vec<serde_json::Number>>::deserialize(decoder)?
        .into_iter()
        .map(|row| {
            row.into_iter()
                .map(|number| {
                    number
                        .as_f64()
                        .map(|value| value as f32)
                        .ok_or_else(|| serde::de::Error::custom("invalid embedding element"))
                })
                .collect()
        })
        .collect()
}

fn ranking_score<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<f64, D::Error> {
    serde_json::Number::deserialize(decoder)?
        .as_f64()
        .ok_or_else(|| serde::de::Error::custom("invalid ranking score"))
}

impl StructuredResult {
    pub(super) fn reported_input_tokens(&self) -> Option<i32> {
        match self {
            Self::Embeddings { usage: Some(usage), .. } => Some(usage.prompt_tokens),
            _ => None,
        }
    }

    pub(super) fn validate(&mut self, terms: &Workload) -> bool {
        match (self, terms) {
            (
                Self::Transcription(transcript),
                Workload::Inference {
                    operation: OperationKind::Transcription,
                    timestamp_granularities,
                    ..
                },
            ) => transcript.validate(timestamp_granularities.as_ref()),
            (
                Self::Embeddings { embeddings, .. },
                Workload::Inference {
                    operation: OperationKind::Embeddings,
                    results: Some(count),
                    dimensions,
                    ..
                },
            ) => {
                let size = embeddings.first().map(Vec::len).unwrap_or_default();
                embeddings.len() == usize::from(*count)
                    && (1..=4096).contains(&size)
                    && dimensions.is_none_or(|expected| size == usize::from(expected))
                    && embeddings
                        .iter()
                        .all(|row| row.len() == size && row.iter().all(|item| item.is_finite()))
            }
            (
                Self::Rerank { ranking },
                Workload::Inference {
                    operation: OperationKind::Rerank,
                    units,
                    results: Some(count),
                    ..
                },
            ) => {
                let mut seen = std::collections::BTreeSet::new();
                ranking.len() == usize::from(*count)
                    && ranking
                        .windows(2)
                        .all(|items| items[0].score >= items[1].score)
                    && ranking.iter().all(|item| {
                        u32::from(item.index) < *units
                            && item.score.is_finite()
                            && seen.insert(item.index)
                    })
            }
            (
                Self::ChatBatch { rows },
                Workload::Inference {
                    operation: OperationKind::ChatBatch, results: Some(count),
                    batch_order_sha256: Some(digest), ..
                },
            ) => batch::valid_results(rows, *count, digest),
            (
                Self::WebSearch { results },
                Workload::Inference { operation: OperationKind::WebSearch, units: 1, results: Some(count), .. },
            ) => web_search::valid_hits(results, *count),
            (Self::WebFetch { page }, Workload::Inference { operation: OperationKind::WebFetch, units: 1, results: Some(1), .. }) =>
                page.as_ref().is_none_or(WebFetchPage::valid),
            _ => false,
        }
    }
}

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct InferenceRequest {
    model: String,
    input: PluginInput,
    #[serde(skip)]
    provider: Option<Provider>,
    quote_id: Option<String>,
    pinned_offer_id: Option<String>,
    max_total_usd_nanos: Option<i64>,
    preferred_providers: Option<Vec<Provider>>,
    /// Ordered alternatives approved by the same signed native quote.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    fallback_offer_ids: Vec<String>,
    data_requirements: Option<DataRequirements>,
}

pub(super) struct InferenceAdmission {
    model: String,
    input: AdmissionInference,
    provider: Option<Provider>,
    quote_id: Option<String>,
    pinned_offer_id: Option<String>,
    max_total_usd_nanos: Option<i64>,
    preferred_providers: Option<Vec<Provider>>,
    fallback_offer_ids: Vec<String>,
    data_requirements: Option<DataRequirements>,
}

impl From<InferenceRequest> for InferenceAdmission {
    fn from(request: InferenceRequest) -> Self {
        Self {
            model: request.model, input: request.input.into(), provider: request.provider,
            quote_id: request.quote_id, pinned_offer_id: request.pinned_offer_id,
            max_total_usd_nanos: request.max_total_usd_nanos, preferred_providers: request.preferred_providers,
            fallback_offer_ids: request.fallback_offer_ids,
            data_requirements: request.data_requirements,
        }
    }
}

impl InferenceAdmission {
    pub(super) fn pinned_web(
        model: String, offer: String, input: PluginInput, quote_id: Option<String>, max_total_usd_nanos: Option<i64>,
        data_requirements: Option<DataRequirements>,
    ) -> Self {
        Self {
            model, input: input.into(), provider: None, preferred_providers: None,
            max_total_usd_nanos, quote_id, pinned_offer_id: Some(offer), fallback_offer_ids: Vec::new(), data_requirements,
        }
    }

    pub(super) fn compatible(
        model: String,
        input: AdmissionInference,
        provider: Option<Provider>,
        preferred_providers: Option<Vec<Provider>>,
        max_total_usd_nanos: Option<i64>,
    ) -> Self {
        Self {
            model, input, provider, preferred_providers, max_total_usd_nanos,
            quote_id: None, pinned_offer_id: None, fallback_offer_ids: Vec::new(), data_requirements: None,
        }
    }
}

pub(super) struct Gateway<'a> {
    pub(super) state: &'a AppState,
    pub(super) catalog: &'a CatalogStore,
    pub(super) providers: Option<&'a ProviderRuntime>,
    pub(super) webhooks: Option<&'a WebhookConfig>,
    pub(super) seals: &'a QuoteSeals,
}

impl Gateway<'_> {
    pub(super) async fn enqueue(
        &self,
        body: impl Into<InferenceAdmission>,
        access: &Access,
        headers: &HeaderMap,
        key: &str,
    ) -> ApiResult<(requests::AcceptedRequest, bool)> {
        let mut body = body.into();
        match &mut body.input {
            AdmissionInference::Native(PluginInput::WebSearch(input)) => { input.normalize()?; }
            AdmissionInference::Native(PluginInput::WebFetch(input)) => input.normalize()?,
            _ => {},
        }
        let client = single_header(headers, CLIENT_REF)?;
        let terms = body.input.terms()?;
        let selection = body
            .quote_id
            .map_or(QuoteSelection::Automatic, QuoteSelection::Declared);
        let admission = AdmissionInput {
            selection,
            pinned_offer_id: body.pinned_offer_id,
            input: QuoteInput {
                service_tier: Default::default(),
                reasoning_effort: None,
                reasoning_max_tokens: None,
                coding_benchmark: None,
                model: body.model,
                workload: terms.workload,
                provider: body.provider,
                preferred_providers: body.preferred_providers,
                fallback_offer_ids: body.fallback_offer_ids,
                offer_thresholds: None,
                max_total_usd_nanos: body.max_total_usd_nanos,
                data_requirements: body.data_requirements,
                operation: Some(terms.operation),
                min_quality: None,
                min_usage_accounts: None,
            },
            client_ref: client.map(str::to_owned),
            app_ref: single_header(headers, requests::APP_REF)?.map(str::to_owned),
            webhook_subscription_id: single_header(headers, WEBHOOK_SUBSCRIPTION_ID)?
                .map(str::to_owned),
            messages: None,
            chat_options: Default::default(),
            chat_parameters: Default::default(),
            image_prompt: None,
            video_prompt: None,
            audio_prompt: None,
            mesh_prompt: None,
            inference: Some(body.input),
            stream: false,
        };
        requests::submit(
            &self.state.pool,
            self.catalog,
            self.webhooks,
            self.providers,
            Some(self.seals),
            access,
            key,
            admission,
        )
        .await
    }
}

/// Enqueue connector inference, including embeddings, reranking, speech, and governed web retrieval.
#[utoipa::path(
    post, path = "/v1/inference", operation_id = "createConnectorInference",
    tag = "native", request_body = InferenceRequest,
    security(("api_key" = []), ("project_api_key" = []), ("session_cookie" = [])),
    params(ScopeQuery, ("Idempotency-Key" = String, Header, description = "Stable key for the request intent.")),
    responses(
        (status = 202, description = "The inference job was admitted.", body = requests::AcceptedRequest),
        (status = 200, description = "The original admitted job.", body = requests::AcceptedRequest),
        (status = 503, description = "Input asset storage is busy or admission is temporarily unavailable.", body = crate::error::GatewayError,
            headers(("Retry-After" = u32, description = "Wait before retrying the same intent and idempotency key, in seconds."))),
        (status = "default", response = super::RequestErrorResponse),
    )
)]
pub(in crate::gateway_demo) async fn create(
    State(state): State<AppState>,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    Extension(providers): Extension<Option<Arc<ProviderRuntime>>>,
    Extension(webhooks): Extension<Option<Arc<WebhookConfig>>>,
    Extension(seals): Extension<Arc<QuoteSeals>>,
    caller: GatewayCaller,
    Query(query): Query<ScopeQuery>,
    headers: HeaderMap,
    Json(body): Json<InferenceRequest>,
) -> ApiResult<Response> {
    let access = access::resolve(&state, caller, query, Permission::SubmitRequests).await?;
    let gateway = Gateway {
        state: &state,
        catalog: &catalog,
        providers: providers.as_deref(),
        webhooks: webhooks.as_deref(),
        seals: &seals,
    };
    let (accepted, replay) = gateway
        .enqueue(body, &access, &headers, idempotency_key(&headers)?)
        .await?;
    Ok(receipt(accepted, replay)?.into_response())
}
