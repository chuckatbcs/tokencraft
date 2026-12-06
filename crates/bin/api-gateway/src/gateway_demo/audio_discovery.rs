use std::{collections::BTreeMap, sync::Arc};

use axum::{Extension, Json, extract::{Path, Query, State}, http::HeaderMap};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use crate::{error::{ApiError, ApiResult}, state::AppState};

use super::{
    access::{self, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
    capabilities::{InputKind, OperationKind, OutputFormat},
    catalog::{Adapter, Offer, Pricing, Provider, public_model_id, valid_identifier},
    catalog_refresh::CatalogStore,
    compatible_audio::RecordingFormat,
    plugin_inference::MAX_AUDIO_INPUT,
    read_capacity::scope_read,
    routing_policy::Policies,
    transcript::TimestampGranularity,
};

#[derive(Clone, Copy, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum AudioOperation { SpeechSynthesis, Transcription }

impl AudioOperation {
    fn kind(self) -> OperationKind {
        match self {
            Self::SpeechSynthesis => OperationKind::SpeechSynthesis,
            Self::Transcription => OperationKind::Transcription,
        }
    }
}

#[derive(Clone, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum AudioResponseFormat { Wav, Json, VerboseJson }

#[derive(Clone, Serialize, ToSchema)]
struct AudioInputFormats {
    media_types: Vec<&'static str>,
    max_bytes: u32,
}

#[derive(Clone, Serialize, ToSchema)]
struct AudioModelOffer {
    id: String,
    provider: Provider,
    response_formats: Vec<AudioResponseFormat>,
    /// Exact reviewed voice IDs when this speech offer declares an allowlist.
    #[serde(skip_serializing_if = "Option::is_none")]
    voices: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    input_audio: Option<AudioInputFormats>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    timestamp_granularities: Vec<TimestampGranularity>,
    /// Operator-documented language hints. An omitted list means no declaration is available.
    #[serde(skip_serializing_if = "Option::is_none")]
    language_hints: Option<Vec<String>>,
}

impl AudioModelOffer {
    fn from_offer(offer: &Offer, operation: AudioOperation) -> Option<Self> {
        let kind = operation.kind();
        let Pricing::Inference { operation: offered, max_units, .. } = &offer.pricing else { return None };
        if *offered != kind || offer.adapter != Adapter::ConnectorQueue { return None; }
        let capability = offer.capability(kind)?;
        if capability.inputs.iter().any(|(input, limits)| {
            (*input != InputKind::ReferenceAudio || kind == OperationKind::SpeechSynthesis) && limits.min_count > 0
        }) {
            return None;
        }
        let mut profile = Self {
            id: offer.id.clone(), provider: offer.provider.clone(), response_formats: Vec::new(),
            voices: capability.speech_voices, input_audio: None, timestamp_granularities: Vec::new(),
            language_hints: capability.transcription_language_hints,
        };
        match operation {
            AudioOperation::SpeechSynthesis => {
                if !capability.output.formats.contains(&OutputFormat::Wav) { return None; }
                profile.response_formats.push(AudioResponseFormat::Wav);
            }
            AudioOperation::Transcription => {
                if !capability.output.formats.contains(&OutputFormat::Json) { return None; }
                let constraint = capability.inputs.get(&InputKind::ReferenceAudio)?;
                if !(constraint.min_count..=constraint.max_count).contains(&1) { return None; }
                let media_types: Vec<_> = RecordingFormat::ALL.iter().map(RecordingFormat::content_type)
                    .filter(|mime| constraint.media_types.contains(*mime)).collect();
                if media_types.is_empty() { return None; }
                profile.input_audio = Some(AudioInputFormats {
                    media_types, max_bytes: constraint.max_bytes.min(MAX_AUDIO_INPUT as u32).min(*max_units),
                });
                profile.timestamp_granularities = [TimestampGranularity::Segment, TimestampGranularity::Word]
                    .into_iter().filter(|value| capability.features.contains(&value.feature())).collect();
                profile.response_formats.push(AudioResponseFormat::Json);
                if !profile.timestamp_granularities.is_empty() { profile.response_formats.push(AudioResponseFormat::VerboseJson); }
            }
        }
        Some(profile)
    }
}

#[derive(Serialize, ToSchema)]
pub(super) struct AudioModel {
    object: &'static str,
    id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    resolved_model: Option<String>,
    operation: AudioOperation,
    offers: Vec<AudioModelOffer>,
}

#[derive(Serialize, ToSchema)]
pub(super) struct AudioModels {
    object: &'static str,
    data: Vec<AudioModel>,
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct AudioCatalogScope {
    account_id: Option<String>,
    project_id: Option<String>,
    client_ref: Option<String>,
}

type AudioContext = (State<AppState>, Extension<Arc<CatalogStore>>, GatewayCaller, HeaderMap, Query<AudioCatalogScope>);

#[utoipa::path(
    get, path = "/v1/audio/speech/models", operation_id = "listSpeechModels", tag = "catalog",
    summary = "List project speech models and their reviewed voice IDs",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])), params(AudioCatalogScope),
    responses((status = 200, description = "Visible speech model offers.", body = AudioModels),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn list_speech(context: AudioContext) -> ApiResult<Json<AudioModels>> {
    list(context, AudioOperation::SpeechSynthesis).await
}

#[utoipa::path(
    get, path = "/v1/audio/transcriptions/models", operation_id = "listTranscriptionModels", tag = "catalog",
    summary = "List project transcription models and their audio capabilities",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])), params(AudioCatalogScope),
    responses((status = 200, description = "Visible transcription model offers.", body = AudioModels),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn list_transcription(context: AudioContext) -> ApiResult<Json<AudioModels>> {
    list(context, AudioOperation::Transcription).await
}

#[utoipa::path(
    get, path = "/v1/audio/speech/models/{model}", operation_id = "getSpeechModel", tag = "catalog",
    summary = "Read the visible speech offers for a model",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(AudioCatalogScope, ("model" = String, Path, description = "Catalog model from the list route.")),
    responses((status = 200, description = "Visible speech model offers.", body = AudioModel),
        (status = 404, description = "No visible speech offer for this model.", body = crate::error::GatewayError),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn speech(context: AudioContext, Path(model): Path<String>) -> ApiResult<Json<AudioModel>> {
    detail(context, AudioOperation::SpeechSynthesis, model).await
}

#[utoipa::path(
    get, path = "/v1/audio/transcriptions/models/{model}", operation_id = "getTranscriptionModel", tag = "catalog",
    summary = "Read the visible transcription offers for a model",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(AudioCatalogScope, ("model" = String, Path, description = "Catalog model from the list route.")),
    responses((status = 200, description = "Visible transcription model offers.", body = AudioModel),
        (status = 404, description = "No visible transcription offer for this model.", body = crate::error::GatewayError),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn transcription(context: AudioContext, Path(model): Path<String>) -> ApiResult<Json<AudioModel>> {
    detail(context, AudioOperation::Transcription, model).await
}

async fn list(context: AudioContext, operation: AudioOperation) -> ApiResult<Json<AudioModels>> {
    let data = models(context, operation, None).await?;
    Ok(Json(AudioModels { object: "list", data }))
}

async fn detail(context: AudioContext, operation: AudioOperation, model: String) -> ApiResult<Json<AudioModel>> {
    let mut data = models(context, operation, Some(&model)).await?;
    data.pop().map(Json).ok_or_else(|| ApiError::NotFound("audio model not found".into()))
}

async fn models(
    (State(state), Extension(store), caller, headers, Query(query)): AudioContext,
    operation: AudioOperation,
    requested: Option<&str>,
) -> ApiResult<Vec<AudioModel>> {
    let access = access::resolve(&state, caller, ScopeQuery { account_id: query.account_id, project_id: query.project_id },
        Permission::SubmitRequests).await?;
    let scope = access.for_client(query.client_ref.as_deref())?;
    if requested.is_some_and(|model| !valid_identifier(model)) {
        return Err(ApiError::BadRequest("invalid model alias".into()));
    }
    let data = scope_read(&state.pool, async |connection| {
        let policies = Policies::load_for(connection, scope, &access).await?;
        let requirements = policies.data_requirements(None);
        let catalog = store.current();
        let now = chrono::Utc::now();
        let mut models = BTreeMap::<_, AudioModel>::new();
        for offer in &catalog.offers {
            if catalog.model_retired(&offer.model, now) || !catalog.model_offer_visible(offer, Some((&policies, scope)))
                || super::consumer_funding::is_reserved_offer(&catalog, offer)
                || requirements.mismatch(offer.data_handling.as_ref()).is_some()
            {
                continue;
            }
            let Some(profile) = AudioModelOffer::from_offer(offer, operation) else { continue };
            let concrete = public_model_id(&offer.model);
            for id in std::iter::once(concrete).chain(catalog.model_aliases.for_model(concrete)) {
                if requested.is_some_and(|model| model != id) { continue; }
                models.entry(id).or_insert_with(|| AudioModel {
                    object: "model", id: id.into(), resolved_model: (id != concrete).then(|| concrete.to_owned()),
                    operation, offers: Vec::new(),
                }).offers.push(profile.clone());
            }
        }
        Ok(models.into_values().collect())
    }).await?;
    ReadRecheck { state: &state, headers }.confirm(scope, Permission::SubmitRequests).await?;
    Ok(data)
}
