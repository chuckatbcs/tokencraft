use std::time::Duration;

use axum::{
    extract::{FromRequest, Multipart, Request, multipart::{Field, MultipartError}, rejection::JsonRejection},
    http::StatusCode,
    response::Response,
    Extension, Json,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::Deserialize;
use tokio::sync::Semaphore;
use utoipa::ToSchema;

use crate::error::ApiError;

use super::{
    artifacts::{self, ArtifactBytes, DownloadCapacity, MediaResult, ScopedDownload},
    capabilities::AssetSource,
    compatible_inference::{self, ChatError, ChatErrorResponse, Context, ProviderSelection},
    plugin_inference::{AdmissionInference, MAX_AUDIO_INPUT, PluginInput, StructuredResult},
    requests::NativeProviderResult,
    transcript::{TimestampGranularities, TimestampGranularity, Transcript},
};

pub(super) const MAX_SPEECH_BODY: usize = 128 * 1024;
pub(super) const MAX_TRANSCRIPTION_BODY: usize = MAX_AUDIO_INPUT * 4 / 3 + 16 * 1024;
const INPUT_TIMEOUT: Duration = Duration::from_secs(20);
static TRANSCRIPTION_INPUTS: Semaphore = Semaphore::const_new(4);

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
enum SpeechFormat {
    Wav,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct SpeechRequest {
    /// Catalog speech-synthesis model.
    model: String,
    /// Text to speak, up to 10,000 Unicode characters.
    #[schema(max_length = 10000)]
    input: String,
    /// Voice identifier supported by the selected connector.
    voice: String,
    /// Output format. Defaults to WAV.
    response_format: Option<SpeechFormat>,
    provider: Option<ProviderSelection>,
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "lowercase")]
pub(super) enum RecordingFormat {
    Wav,
    Mp3,
    Flac,
    Ogg,
}

impl RecordingFormat {
    pub(super) const ALL: [Self; 4] = [Self::Wav, Self::Mp3, Self::Flac, Self::Ogg];

    pub(super) fn content_type(&self) -> &'static str {
        match self {
            Self::Wav => "audio/wav",
            Self::Mp3 => "audio/mpeg",
            Self::Flac => "audio/flac",
            Self::Ogg => "audio/ogg",
        }
    }
}

#[derive(Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum TranscriptFormat {
    Json,
    VerboseJson,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct InlineRecording {
    /// Standard base64 of up to 3 MiB of original audio.
    data: String,
    format: RecordingFormat,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct InlineTranscriptRequest {
    model: String,
    input_audio: InlineRecording,
    language: Option<String>,
    response_format: Option<TranscriptFormat>,
    timestamp_granularities: Option<TimestampGranularities>,
    provider: Option<ProviderSelection>,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct ScopedTranscriptRequest {
    model: String,
    /// A scoped audio upload or verified prior artifact.
    audio: AssetSource,
    /// Exact stored byte length.
    #[schema(minimum = 1, maximum = 3145728)]
    byte_length: u32,
    language: Option<String>,
    response_format: Option<TranscriptFormat>,
    timestamp_granularities: Option<TimestampGranularities>,
    provider: Option<ProviderSelection>,
}

#[derive(Deserialize, ToSchema)]
#[serde(untagged)]
enum TranscriptRequest {
    Inline(InlineTranscriptRequest),
    Scoped(ScopedTranscriptRequest),
}

/// OpenAI-style multipart submission. Text parts use UTF-8.
#[allow(dead_code)]
#[derive(ToSchema)]
struct TranscriptForm {
    model: String,
    /// WAV, MP3, FLAC, or OGG file up to 3 MiB.
    file: ArtifactBytes,
    language: Option<String>,
    response_format: Option<TranscriptFormat>,
    /// Repeat this part for each requested granularity. Requires verbose_json.
    #[serde(rename = "timestamp_granularities[]")]
    timestamp_granularities: Option<TimestampGranularities>,
}

#[utoipa::path(
    post, path = "/v1/audio/speech", operation_id = "createSpeech", tag = "compatibility",
    summary = "Synthesize speech as verified WAV bytes",
    security(("api_key" = []), ("project_api_key" = [])), request_body = SpeechRequest,
    params(("Idempotency-Key" = Option<String>, Header, description = "Reuse with the same input to recover the original result."),
           ("X-TokenCraft-Max-Cost-Nanos" = Option<i64>, Header, description = "Maximum estimated nano-USD.")),
    responses(
        (status = 200, description = "Verified WAV artifact.", body = ArtifactBytes, content_type = "audio/wav",
            headers(("Location" = String, description = "Durable request status URL."), ("TokenCraft-Request-Id" = String),
                ("X-TokenCraft-Content-Sha256" = String, description = "SHA-256 of the returned bytes."))),
        (status = 504, description = "The admitted request is still pending. Follow Location or replay with the same Idempotency-Key.",
            body = ChatErrorResponse, headers(("Location" = String), ("TokenCraft-Request-Id" = String))),
        (status = "default", description = "Compatible audio error.", body = ChatErrorResponse),
    ),
)]
pub(super) async fn speech(
    context: Context, Extension(capacity): Extension<DownloadCapacity>, body: Result<Json<SpeechRequest>, JsonRejection>,
) -> Result<Response, ChatError> {
    let SpeechRequest { model, input, voice, response_format: _format, provider } = compatible_inference::json_body(body)?;
    let input = PluginInput::SpeechSynthesis { text: input, voice };
    context.execute_response(model, input.into(), provider, async move |result| {
        let NativeProviderResult::Media { result: MediaResult::Audio { audio }, .. } = result.stored else {
            return Err(ApiError::Internal("speech has an unexpected result type".into()).into());
        };
        artifacts::download_speech(ScopedDownload {
            pool: result.pool, scope: result.scope, runtime: result.providers, request: result.id, slot: 0,
        }, &audio, &capacity, result.access).await.map_err(compatible_inference::expired_result)
    }).await
}

#[utoipa::path(
    post, path = "/v1/audio/transcriptions", operation_id = "createTranscription", tag = "compatibility",
    summary = "Transcribe a scoped or uploaded audio input",
    security(("api_key" = []), ("project_api_key" = [])),
    request_body(content((TranscriptRequest = "application/json"), (TranscriptForm = "multipart/form-data"))),
    params(("Idempotency-Key" = Option<String>, Header, description = "Reuse with the same input to recover the original result."),
           ("X-TokenCraft-Max-Cost-Nanos" = Option<i64>, Header, description = "Maximum estimated nano-USD.")),
    responses(
        (status = 200, description = "Provider transcript with timestamp arrays only when requested.", body = Transcript,
            headers(("Location" = String, description = "Durable request status URL."), ("TokenCraft-Request-Id" = String))),
        (status = 504, description = "The admitted request is still pending. Follow Location or replay with the same Idempotency-Key.",
            body = ChatErrorResponse, headers(("Location" = String), ("TokenCraft-Request-Id" = String))),
        (status = "default", description = "Compatible audio error.", body = ChatErrorResponse),
    ),
)]
pub(super) async fn transcription(context: Context, request: Request) -> Result<Response, ChatError> {
    let _input_permit = TRANSCRIPTION_INPUTS.try_acquire().map_err(|_| ApiError::StatusReadBusy)?;
    let (model, input, provider) = tokio::time::timeout(INPUT_TIMEOUT, parse_transcription(request)).await
        .map_err(|_| ChatError::new(StatusCode::REQUEST_TIMEOUT, "audio_input_timeout", "The audio input was not received in time."))??;
    context.execute_structured(model, input, provider, |_, _, result| match result {
        StructuredResult::Transcription(transcript) => Ok(transcript),
        _ => Err(ApiError::Internal("transcription has an unexpected result type".into()).into()),
    }).await
}

async fn parse_transcription(request: Request) -> Result<(String, AdmissionInference, Option<ProviderSelection>), ChatError> {
    let content_type = super::handlers::single_header(request.headers(), "content-type")?;
    match content_type.map(|value| value.split(';').next().unwrap_or_default().trim()) {
        Some(value) if value.eq_ignore_ascii_case("multipart/form-data") => {
            let form = Multipart::from_request(request, &()).await.map_err(|_| invalid_form())?;
            parse_form(form).await
        }
        Some(value) if value.eq_ignore_ascii_case("application/json") => {
            let request = compatible_inference::json_body(Json::<TranscriptRequest>::from_request(request, &()).await)?;
            match request {
                TranscriptRequest::Inline(InlineTranscriptRequest { model, input_audio, language, response_format, timestamp_granularities, provider }) => {
                    let timestamps = transcript_timestamps(response_format, timestamp_granularities)?;
                    let media_type = input_audio.format.content_type();
                    if input_audio.data.len() > MAX_AUDIO_INPUT * 4 / 3 {
                        return Err(input_too_large());
                    }
                    let bytes = STANDARD.decode(input_audio.data).map_err(|_| ChatError::parameter(
                        "invalid_audio", "Supply standard base64 audio data.", "input_audio",
                    ))?;
                    let input = AdmissionInference::inline_transcription(bytes, media_type, language, timestamps)?;
                    Ok((model, input, provider))
                }
                TranscriptRequest::Scoped(ScopedTranscriptRequest { model, audio, byte_length, language, response_format, timestamp_granularities, provider }) => {
                    let timestamp_granularities = transcript_timestamps(response_format, timestamp_granularities)?;
                    Ok((model, PluginInput::Transcription { audio, byte_length, language, timestamp_granularities }.into(), provider))
                }
            }
        }
        _ => Err(ChatError::new(StatusCode::UNSUPPORTED_MEDIA_TYPE, "unsupported_content_type",
            "Supply application/json or multipart/form-data.")),
    }
}

async fn parse_form(mut form: Multipart) -> Result<(String, AdmissionInference, Option<ProviderSelection>), ChatError> {
    let (mut model, mut language, mut audio, mut format) = (None, None, None, None);
    let mut timestamps = Vec::new();
    while let Some(field) = form.next_field().await.map_err(multipart_error)? {
        match field.name() {
            Some("model") if model.is_none() => model = Some(text_field(field, 64).await?),
            Some("language") if language.is_none() => language = Some(text_field(field, 24).await?),
            Some("response_format") if format.is_none() => {
                format = Some(match text_field(field, 12).await?.as_str() {
                    "json" => TranscriptFormat::Json,
                    "verbose_json" => TranscriptFormat::VerboseJson,
                    _ => return Err(ChatError::parameter("invalid_format", "Use json or verbose_json.", "response_format")),
                });
            }
            Some("timestamp_granularities" | "timestamp_granularities[]") => {
                if timestamps.len() == 2 { return Err(invalid_granularities()); }
                timestamps.push(match text_field(field, 7).await?.as_str() {
                    "segment" => TimestampGranularity::Segment,
                    "word" => TimestampGranularity::Word,
                    _ => return Err(invalid_granularities()),
                });
            }
            Some("file") if audio.is_none() => {
                let declared_type = field.content_type().map(|content_type| content_type.split(';').next()
                    .unwrap_or_default().trim().to_ascii_lowercase());
                let bytes = field_bytes(field, MAX_AUDIO_INPUT).await?;
                let media_type = recording_type(declared_type.as_deref(), &bytes)?;
                audio = Some((bytes, media_type));
            }
            _ => return Err(invalid_form()),
        }
    }
    let model = model.ok_or_else(invalid_form)?;
    let (bytes, media_type) = audio.ok_or_else(invalid_form)?;
    let timestamps = if timestamps.is_empty() { None } else {
        Some(TimestampGranularities::try_from(timestamps).map_err(|_| invalid_granularities())?)
    };
    let timestamps = transcript_timestamps(format, timestamps)?;
    let input = AdmissionInference::inline_transcription(bytes, media_type, language, timestamps)?;
    Ok((model, input, None))
}

fn transcript_timestamps(
    format: Option<TranscriptFormat>, timestamps: Option<TimestampGranularities>,
) -> Result<Option<TimestampGranularities>, ChatError> {
    match (format, timestamps) {
        (Some(TranscriptFormat::VerboseJson), timestamps) => Ok(Some(timestamps.unwrap_or_else(TimestampGranularities::segment))),
        (_, None) => Ok(None),
        (_, Some(_)) => Err(ChatError::parameter(
            "invalid_timestamp_granularities", "Timestamp granularities require verbose_json.", "timestamp_granularities",
        )),
    }
}

fn invalid_granularities() -> ChatError {
    ChatError::parameter("invalid_timestamp_granularities", "Supply one or two distinct values: segment and word.", "timestamp_granularities")
}

async fn field_bytes(mut field: Field<'_>, limit: usize) -> Result<Vec<u8>, ChatError> {
    let mut bytes = Vec::new();
    while let Some(chunk) = field.chunk().await.map_err(multipart_error)? {
        if chunk.len() > limit - bytes.len() {
            return Err(input_too_large());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn text_field(field: Field<'_>, limit: usize) -> Result<String, ChatError> {
    if field.file_name().is_some() {
        return Err(invalid_form());
    }
    String::from_utf8(field_bytes(field, limit).await?).map_err(|_| invalid_form())
}

fn recording_type(declared: Option<&str>, bytes: &[u8]) -> Result<&'static str, ChatError> {
    let invalid = || ChatError::parameter("invalid_audio", "Supply matching WAV, MP3, FLAC, or OGG audio bytes.", "file");
    match declared {
        None | Some("application/octet-stream") => RecordingFormat::ALL
            .iter().map(RecordingFormat::content_type)
            .find(|media_type| super::workflows::asset_matches_type(media_type, bytes)).ok_or_else(invalid),
        Some("audio/wav" | "audio/x-wav") => Ok("audio/wav"),
        Some("audio/mpeg" | "audio/mp3") => Ok("audio/mpeg"),
        Some("audio/flac" | "audio/x-flac") => Ok("audio/flac"),
        Some("audio/ogg" | "application/ogg") => Ok("audio/ogg"),
        _ => Err(invalid()),
    }
}

fn multipart_error(error: MultipartError) -> ChatError {
    if error.status() == StatusCode::PAYLOAD_TOO_LARGE { input_too_large() } else { invalid_form() }
}

fn invalid_form() -> ChatError {
    ChatError::new(StatusCode::BAD_REQUEST, "invalid_multipart", "Supply one audio file and one model, with optional language, response_format, and timestamp_granularities fields.")
}

fn input_too_large() -> ChatError {
    ChatError::new(StatusCode::PAYLOAD_TOO_LARGE, "request_too_large", "The audio or form field exceeds its size limit.")
}
