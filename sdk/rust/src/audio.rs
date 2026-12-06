use reqwest::{Response, StatusCode, header::CONTENT_TYPE, multipart::{Form, Part}};
use serde::{Deserialize, Serialize};

use crate::{AssetSource, CompatibleInferenceReceipt, Error, InferenceProviderSelection, Provider, VerifiedArtifact};

pub(super) const MAX_SPEECH_BYTES: usize = 8 * 1024 * 1024;
const MAX_RECORDING_BYTES: usize = 3 * 1024 * 1024;
const MAX_TRANSCRIPT_BYTES: usize = 128 * 1024;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AudioCatalogOperation { SpeechSynthesis, Transcription }

impl AudioCatalogOperation {
    pub(super) fn model_path(self) -> &'static str {
        match self {
            Self::SpeechSynthesis => "v1/audio/speech/models",
            Self::Transcription => "v1/audio/transcriptions/models",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum AudioModelResponseFormat { Wav, Json, VerboseJson }

#[derive(Clone, Debug, Deserialize)]
pub struct AudioModelInputFormats {
    pub media_types: Vec<String>,
    pub max_bytes: u32,
}

#[derive(Clone, Debug, Deserialize)]
pub struct AudioModelOffer {
    pub id: String,
    pub provider: Provider,
    pub response_formats: Vec<AudioModelResponseFormat>,
    pub voices: Option<Vec<String>>,
    pub input_audio: Option<AudioModelInputFormats>,
    #[serde(default)]
    pub timestamp_granularities: Vec<TranscriptionTimestampGranularity>,
    pub language_hints: Option<Vec<String>>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct AudioModel {
    pub object: String,
    pub id: String,
    pub resolved_model: Option<String>,
    pub operation: AudioCatalogOperation,
    pub offers: Vec<AudioModelOffer>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct AudioModelList {
    pub object: String,
    pub data: Vec<AudioModel>,
}

#[derive(Clone, Debug, Serialize)]
pub struct SpeechRequest {
    pub model: String,
    pub input: String,
    pub voice: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<InferenceProviderSelection>,
}

pub struct SpeechResult {
    /// The verified `audio/wav` output.
    pub audio: VerifiedArtifact,
    pub receipt: CompatibleInferenceReceipt,
}

#[derive(Clone, Copy, Debug, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RecordingFormat {
    Wav,
    Mp3,
    Flac,
    Ogg,
}

impl RecordingFormat {
    fn mime(self) -> &'static str {
        match self {
            Self::Wav => "audio/wav",
            Self::Mp3 => "audio/mpeg",
            Self::Flac => "audio/flac",
            Self::Ogg => "audio/ogg",
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct InlineRecording {
    /// Standard base64 of the original audio bytes.
    pub data: String,
    pub format: RecordingFormat,
}

#[derive(Clone, Debug, Serialize)]
#[serde(untagged)]
pub enum TranscriptionSource {
    Inline { input_audio: InlineRecording },
    Scoped { audio: AssetSource, byte_length: u32 },
}

#[derive(Clone, Debug, Serialize)]
pub struct TranscriptionRequest {
    pub model: String,
    #[serde(flatten)]
    pub source: TranscriptionSource,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<InferenceProviderSelection>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum TranscriptionTimestampGranularity { Segment, Word }

impl TranscriptionTimestampGranularity {
    fn as_str(self) -> &'static str {
        match self { Self::Segment => "segment", Self::Word => "word" }
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub enum TranscriptionFormat<'a> {
    #[default]
    Json,
    /// Omit granularities to receive segment timestamps.
    VerboseJson { timestamp_granularities: Option<&'a [TranscriptionTimestampGranularity]> },
}

impl<'a> TranscriptionFormat<'a> {
    pub(super) fn granularities(self) -> Result<&'a [TranscriptionTimestampGranularity], Error> {
        match self {
            Self::Json => Ok(&[]),
            Self::VerboseJson { timestamp_granularities: None } => Ok(&[TranscriptionTimestampGranularity::Segment]),
            Self::VerboseJson { timestamp_granularities: Some(values) }
                if matches!(values, [_]) || matches!(values, [first, last] if first != last) => Ok(values),
            _ => Err(Error::InvalidInput("supply one or two distinct timestamp granularities")),
        }
    }
}

#[derive(Serialize)]
pub(super) struct FormattedTranscription<'a> {
    #[serde(flatten)]
    pub input: &'a TranscriptionRequest,
    pub response_format: &'static str,
    pub timestamp_granularities: &'a [TranscriptionTimestampGranularity],
}

#[derive(Clone, Copy, Debug)]
pub struct TranscriptionUpload<'a> {
    pub model: &'a str,
    pub file: &'a [u8],
    pub format: RecordingFormat,
    pub language: Option<&'a str>,
}

impl TranscriptionUpload<'_> {
    pub(super) fn multipart(self, timestamps: &[TranscriptionTimestampGranularity]) -> Result<Form, Error> {
        if !(1..=MAX_RECORDING_BYTES).contains(&self.file.len()) {
            return Err(Error::InvalidInput("the audio file must be 1 byte to 3 MiB"));
        }
        let part = Part::bytes(self.file.to_vec()).file_name("recording")
            .mime_str(self.format.mime()).map_err(|error| Error::from_http(error, None))?;
        let mut form = Form::new().text("model", self.model.to_owned()).part("file", part);
        if let Some(language) = self.language {
            form = form.text("language", language.to_owned());
        }
        if !timestamps.is_empty() {
            form = form.text("response_format", "verbose_json");
            for granularity in timestamps {
                form = form.text("timestamp_granularities[]", granularity.as_str());
            }
        }
        Ok(form)
    }
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Transcript {
    pub text: String,
    pub language: Option<String>,
    /// Provider-reported seconds, when present.
    #[serde(default, deserialize_with = "optional_seconds")]
    pub duration: Option<f64>,
    pub segments: Option<Vec<TranscriptSegment>>,
    pub words: Option<Vec<TranscriptWord>>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct TranscriptSegment {
    #[serde(deserialize_with = "seconds")]
    pub start: f64,
    #[serde(deserialize_with = "seconds")]
    pub end: f64,
    pub text: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct TranscriptWord {
    #[serde(deserialize_with = "seconds")]
    pub start: f64,
    #[serde(deserialize_with = "seconds")]
    pub end: f64,
    pub word: String,
}

fn seconds<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<f64, D::Error> {
    decode_seconds(serde_json::Number::deserialize(decoder)?)
}

pub(super) fn optional_seconds<'de, D: serde::Deserializer<'de>>(decoder: D) -> Result<Option<f64>, D::Error> {
    Option::<serde_json::Number>::deserialize(decoder)?.map(decode_seconds).transpose()
}

fn decode_seconds<E: serde::de::Error>(number: serde_json::Number) -> Result<f64, E> {
    number.as_f64().filter(|value| (0.0..=86_400.0).contains(value))
        .ok_or_else(|| E::custom("invalid transcription time"))
}

#[derive(Clone, Debug)]
pub struct TranscriptionResult {
    pub transcript: Transcript,
    pub receipt: CompatibleInferenceReceipt,
}

pub(super) async fn read_transcript(
    mut response: Response, receipt: CompatibleInferenceReceipt, timestamps: &[TranscriptionTimestampGranularity],
) -> Result<TranscriptionResult, Error> {
    let limit = if timestamps.is_empty() { 6 * MAX_TRANSCRIPT_BYTES + 64 } else { 3 * 1024 * 1024 };
    let status = response.status();
    let invalid = || invalid_audio(status, &receipt, "the gateway did not return a valid transcript");
    let media_type = response.headers().get(CONTENT_TYPE).and_then(|value| value.to_str().ok())
        .and_then(|value| value.split(';').next());
    if status != StatusCode::OK || media_type != Some("application/json")
        || response.content_length().is_some_and(|length| length > limit as u64)
    {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|error| Error::from_http(error, Some(receipt.request_id.clone())))? {
        if chunk.len() > limit - bytes.len() {
            return Err(invalid());
        }
        bytes.extend_from_slice(&chunk);
    }
    let mut transcript: Transcript = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
    if transcript.text.len() > MAX_TRANSCRIPT_BYTES || transcript.text.contains('\0') {
        return Err(invalid());
    }
    if !transcript.verify_timestamps(timestamps) { return Err(invalid()); }
    Ok(TranscriptionResult { transcript, receipt })
}

impl Transcript {
    fn verify_timestamps(&mut self, requested: &[TranscriptionTimestampGranularity]) -> bool {
        use TranscriptionTimestampGranularity::{Segment, Word};
        if requested.is_empty() {
            self.language = None;
            self.duration = None;
        } else if self.language.as_ref().is_some_and(|language| language.len() > 35
            || !language.bytes().next().is_some_and(|first| first.is_ascii_alphabetic())
            || !language.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'-'))
        {
            return false;
        }
        let spoken = !self.text.trim().is_empty();
        let mut budget = MAX_TRANSCRIPT_BYTES;
        if requested.contains(&Segment) {
            let Some(segments) = &self.segments else { return false };
            if segments.len() > 1024 || (spoken && segments.is_empty()) || !valid_spans(segments.iter().map(|row| (row.start, row.end, row.text.as_str())),
                self.duration, &mut budget, 4096) { return false; }
        } else { self.segments = None; }
        if requested.contains(&Word) {
            let Some(words) = &self.words else { return false };
            if words.len() > 4096 || (spoken && words.is_empty()) || !valid_spans(words.iter().map(|row| (row.start, row.end, row.word.as_str())),
                self.duration, &mut budget, 256) { return false; }
        } else { self.words = None; }
        true
    }
}

fn valid_spans<'a>(spans: impl Iterator<Item = (f64, f64, &'a str)>, duration: Option<f64>, budget: &mut usize, limit: usize) -> bool {
    let mut last = 0.0;
    for (start, end, text) in spans {
        if start < last || end < start || duration.is_some_and(|duration| end > duration + 0.05)
            || text.trim().is_empty() || text.len() > limit || text.contains('\0') || text.len() > *budget
        {
            return false;
        }
        *budget -= text.len();
        last = start;
    }
    true
}

pub(super) fn invalid_audio(status: StatusCode, receipt: &CompatibleInferenceReceipt, message: &str) -> Error {
    Error::Gateway { status, code: "invalid_response".into(), message: message.into(), request_id: Some(receipt.request_id.clone()) }
}
