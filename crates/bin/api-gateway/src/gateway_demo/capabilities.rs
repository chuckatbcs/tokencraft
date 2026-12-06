use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::catalog::{Pricing, valid_identifier};
use crate::error::{ApiError, ApiResult};

pub(super) const MAX_IMAGE_COUNT: u8 = 8;

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum OperationKind {
    TextToImage,
    ImageEdit,
    TextToVideo,
    ImageToVideo,
    TextToAudio,
    TextToMesh,
    Chat,
    SpeechSynthesis,
    Transcription,
    Embeddings,
    Rerank,
    WebSearch,
    WebFetch,
    ChatBatch,
}

impl OperationKind {
    pub(super) fn legacy(pricing: &Pricing) -> Self {
        match pricing {
            Pricing::Image { .. } => Self::TextToImage,
            Pricing::Video { .. } => Self::TextToVideo,
            Pricing::Audio { .. } => Self::TextToAudio,
            Pricing::Mesh { .. } => Self::TextToMesh,
            Pricing::Text { .. } => Self::Chat,
            Pricing::Inference { operation, .. } => *operation,
        }
    }

    fn accepts_pricing(self, pricing: &Pricing) -> bool {
        self == Self::legacy(pricing)
            || matches!(
                (self, pricing),
                (Self::ImageEdit, Pricing::Image { .. })
                    | (Self::ImageToVideo, Pricing::Video { .. })
            )
    }

    fn required_source(self) -> Option<InputKind> {
        match self {
            Self::ImageEdit => Some(InputKind::SourceImage),
            Self::ImageToVideo => Some(InputKind::FirstFrame),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum InputKind {
    Text,
    SourceImage,
    Mask,
    FirstFrame,
    LastFrame,
    ReferenceImage,
    ReferenceAudio,
    ReferenceVideo,
    Document,
}

impl InputKind {
    pub(super) fn accepts(self, media_type: &str) -> bool {
        match self {
            Self::Text => media_type == "text/plain",
            Self::SourceImage | Self::Mask | Self::FirstFrame | Self::LastFrame | Self::ReferenceImage => {
                matches!(media_type, "image/png" | "image/jpeg" | "image/webp" | "image/gif")
            }
            Self::ReferenceAudio => matches!(media_type, "audio/wav" | "audio/mpeg" | "audio/ogg" | "audio/flac" | "audio/pcm"),
            Self::ReferenceVideo => matches!(media_type, "video/mp4" | "video/webm"),
            Self::Document => matches!(media_type, "application/pdf" | "text/plain"),
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum Feature {
    ToolCalls,
    StructuredOutput,
    TextOutput,
    ImageOutput,
    AudioOutput,
    /// The reviewed chat binding accepts an upstream prompt_cache_key.
    PromptCacheKey,
    FrequencyPenalty,
    PresencePenalty,
    Seed,
    Logprobs,
    TopLogprobs,
    /// A reviewed transcription binding returns real segment time ranges.
    TranscriptionSegmentTimestamps,
    /// A reviewed transcription binding returns real word time ranges.
    TranscriptionWordTimestamps,
    /// The queue binding exposes verified-progress PNG frames while creating a text-to-image result.
    ImagePreviews,
    /// A reviewed reranker accepts scoped PNG or JPEG documents.
    RerankImages,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum OutputFormat {
    Json,
    Png,
    Svg,
    Jpeg,
    Webp,
    Gif,
    Mp4,
    Webm,
    Wav,
    Mp3,
    Glb,
}

impl OutputFormat {
    pub(super) fn compressed(self) -> bool {
        matches!(self, Self::Jpeg | Self::Webp)
    }

    fn supports_background(self, background: ImageBackground) -> bool {
        matches!(self, Self::Png | Self::Webp) || (self == Self::Jpeg && background == ImageBackground::Opaque)
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum OutputQuality {
    Low,
    Standard,
    High,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(crate) enum ImageBackground {
    Transparent,
    Opaque,
}

impl ImageBackground {
    pub(super) fn recorded(value: &str) -> Option<Self> {
        match value {
            "transparent" => Some(Self::Transparent),
            "opaque" => Some(Self::Opaque),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct Dimensions {
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct Animation {
    #[schema(minimum = 2, maximum = 16)]
    pub frame_count: u8,
    #[schema(minimum = 20, maximum = 2000, multiple_of = 10)]
    pub frame_duration_ms: u16,
}

impl Animation {
    pub(super) fn within(self, size: Dimensions) -> bool {
        (2..=16).contains(&self.frame_count) && (20..=2000).contains(&self.frame_duration_ms)
            && self.frame_duration_ms % 10 == 0
            && (16..=2048).contains(&size.width) && (16..=2048).contains(&size.height)
            && size.width % 16 == 0 && size.height % 16 == 0
            && size.width * size.height * u32::from(self.frame_count) <= 16 * 1024 * 1024
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct AnimationLimits {
    #[schema(minimum = 2, maximum = 16)]
    pub max_frame_count: u8,
    #[schema(minimum = 20, maximum = 2000, multiple_of = 10)]
    pub max_frame_duration_ms: u16,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq, ToSchema)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct OutputOptions {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub format: Option<OutputFormat>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quality: Option<OutputQuality>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dimensions: Option<Dimensions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub style: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub background: Option<ImageBackground>,
    /// Supplier compression from 0 through 100 for explicit JPEG or WebP output.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(maximum = 100)]
    pub output_compression: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub animation: Option<Animation>,
    /// Explicit random seed for a reviewed text-to-video offer.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seed: Option<u32>,
}

impl OutputOptions {
    pub(crate) fn is_empty(&self) -> bool {
        self.format.is_none() && self.quality.is_none() && self.dimensions.is_none() && self.style.is_none()
            && self.background.is_none() && self.output_compression.is_none() && self.animation.is_none()
            && self.seed.is_none()
    }

    pub(super) fn inherit(&mut self, defaults: &Self) {
        self.format = self.format.or(defaults.format);
        self.quality = self.quality.or(defaults.quality);
        self.dimensions = self.dimensions.or(defaults.dimensions);
        self.background = self.background.or(defaults.background);
        if self.format == defaults.format {
            self.output_compression = self.output_compression.or(defaults.output_compression);
        }
        if self.style.is_none() {
            self.style.clone_from(&defaults.style);
        }
    }

    pub(super) fn validate(&self) -> ApiResult<()> {
        if self.dimensions.is_some_and(|dimensions| !valid_dimensions(dimensions))
            || self.style.as_deref().is_some_and(|style| !valid_style(style))
        {
            return Err(ApiError::BadRequest("invalid output dimensions or style".into()));
        }
        if self.background.is_some_and(|background|
            self.format.is_some_and(|format| !format.supports_background(background)))
        {
            return Err(ApiError::BadRequest("the requested format cannot deliver this background".into()));
        }
        if self.output_compression.is_some_and(|compression| compression > 100
            || !self.format.is_some_and(OutputFormat::compressed))
        {
            return Err(ApiError::BadRequest("output_compression requires explicit JPEG or WebP output and a value from 0 to 100".into()));
        }
        if self.format == Some(OutputFormat::Gif) || self.animation.is_some() {
            if self.format != Some(OutputFormat::Gif) || self.style.is_some()
                || !self.animation.zip(self.dimensions).is_some_and(|(animation, size)| animation.within(size))
            {
                return Err(ApiError::BadRequest("GIF requires explicit dimensions, 2–16 frames, and a delay of 20–2000 ms in 10 ms steps within the animation pixel limit".into()));
            }
        }
        Ok(())
    }

    pub(super) fn validate_for(&self, kind: OperationKind) -> ApiResult<()> {
        self.validate()?;
        if self.background.is_some() && !matches!(kind, OperationKind::TextToImage | OperationKind::ImageEdit) {
            return Err(ApiError::BadRequest("output.background requires an image operation".into()));
        }
        if self.format == Some(OutputFormat::Svg) && kind != OperationKind::TextToImage {
            return Err(ApiError::BadRequest("SVG output requires text-to-image".into()));
        }
        if self.format.is_some_and(OutputFormat::compressed) && kind != OperationKind::TextToImage {
            return Err(ApiError::BadRequest("JPEG and WebP output require text-to-image".into()));
        }
        if self.format == Some(OutputFormat::Gif) && kind != OperationKind::TextToImage {
            return Err(ApiError::BadRequest("GIF output requires text-to-image".into()));
        }
        if self.seed.is_some() && kind != OperationKind::TextToVideo {
            return Err(ApiError::BadRequest("output.seed requires a reviewed text-to-video offer".into()));
        }
        Ok(())
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct InputConstraint {
    pub media_types: BTreeSet<String>,
    pub min_count: u8,
    pub max_count: u8,
    pub max_bytes: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dimensions: Vec<Dimensions>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq, ToSchema)]
#[serde(default, deny_unknown_fields)]
pub(crate) struct OutputConstraint {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub formats: Vec<OutputFormat>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub qualities: Vec<OutputQuality>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub dimensions: Vec<Dimensions>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub styles: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    #[schema(max_items = 2)]
    pub backgrounds: Vec<ImageBackground>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    #[schema(max_items = 2)]
    pub compression_formats: Vec<OutputFormat>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub animation: Option<AnimationLimits>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub seed: bool,
}

impl OutputConstraint {
    pub(super) fn supports(&self, output: &OutputOptions) -> bool {
        output.format.is_none_or(|format| self.formats.contains(&format))
            && output.quality.is_none_or(|quality| self.qualities.contains(&quality))
            && output.dimensions.is_none_or(|dimensions| self.dimensions.contains(&dimensions))
            && output.style.as_ref().is_none_or(|style| self.styles.contains(style))
            && output.output_compression.is_none_or(|compression| compression <= 100
                && output.format.is_some_and(|format| self.compression_formats.contains(&format)))
            && output.animation.is_none_or(|animation| self.animation.is_some_and(|limits| {
                output.dimensions.is_some_and(|size| animation.within(size))
                    && animation.frame_count <= limits.max_frame_count
                    && animation.frame_duration_ms <= limits.max_frame_duration_ms
            }))
            && (output.seed.is_none() || self.seed)
            && output.background.is_none_or(|background| {
                let format = output.format.unwrap_or(OutputFormat::Png);
                self.formats.contains(&format) && format.supports_background(background)
                    && self.backgrounds.contains(&background)
            })
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct OperationCapability {
    pub kind: OperationKind,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub inputs: BTreeMap<InputKind, InputConstraint>,
    #[serde(default)]
    pub output: OutputConstraint,
    /// Maximum image output count for one request. Omitted when no offer limit is declared.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(minimum = 1, maximum = 8)]
    pub max_output_count: Option<u8>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub features: BTreeSet<Feature>,
    /// Reviewed voice IDs. When declared, speech accepts only these exact values.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(min_items = 1, max_items = 32)]
    pub speech_voices: Option<Vec<String>>,
    /// Operator-documented transcription language hints.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(min_items = 1, max_items = 32)]
    pub transcription_language_hints: Option<Vec<String>>,
}

impl OperationCapability {
    pub(super) fn legacy(pricing: &Pricing) -> Self {
        let format = match pricing {
            Pricing::Image { .. } => OutputFormat::Png,
            Pricing::Video { .. } => OutputFormat::Mp4,
            Pricing::Audio { .. } => OutputFormat::Wav,
            Pricing::Mesh { .. } => OutputFormat::Glb,
            Pricing::Text { .. } => OutputFormat::Json,
            Pricing::Inference { operation: OperationKind::SpeechSynthesis, .. } => OutputFormat::Wav,
            Pricing::Inference { .. } => OutputFormat::Json,
        };
        Self {
            kind: OperationKind::legacy(pricing),
            inputs: BTreeMap::new(),
            output: OutputConstraint { formats: vec![format], ..Default::default() },
            max_output_count: None,
            speech_voices: None,
            transcription_language_hints: None,
            features: if matches!(pricing, Pricing::Text { .. }) {
                BTreeSet::from([Feature::TextOutput])
            } else {
                BTreeSet::new()
            },
        }
    }

    pub(super) fn legacy_frame(pricing: &Pricing) -> Option<Self> {
        if !matches!(pricing, Pricing::Video { .. }) {
            return None;
        }
        let mut capability = Self::legacy(pricing);
        capability.kind = OperationKind::ImageToVideo;
        capability.inputs.insert(InputKind::FirstFrame, InputConstraint {
            media_types: BTreeSet::from([super::artifacts::PNG.to_owned()]),
            min_count: 1,
            max_count: 1,
            max_bytes: super::artifacts::MAX_BYTES as u32,
            dimensions: Vec::new(),
        });
        Some(capability)
    }

    pub(super) fn validate(&self, pricing: &Pricing) -> bool {
        let output = &self.output;
        // Only the image and video dispatch payloads carry these controls.
        let supports_output_controls = matches!(pricing, Pricing::Image { .. } | Pricing::Video { .. });
        self.kind.accepts_pricing(pricing)
            && (!self.features.contains(&Feature::RerankImages) || (self.kind == OperationKind::Rerank
                && self.inputs.len() == 1 && self.inputs.get(&InputKind::ReferenceImage)
                    .is_some_and(super::rerank::documents::supported_limits)
                && output.formats.contains(&OutputFormat::Json)))
            && (!self.features.contains(&Feature::ImagePreviews)
                || (self.kind == OperationKind::TextToImage && self.inputs.is_empty()
                    && output.formats.contains(&OutputFormat::Png)))
            && self.speech_voices.as_ref().is_none_or(|voices| {
                self.kind == OperationKind::SpeechSynthesis && output.formats.contains(&OutputFormat::Wav)
                    && valid_audio_labels(voices, 64)
            })
            && self.transcription_language_hints.as_ref().is_none_or(|languages| {
                self.kind == OperationKind::Transcription && output.formats.contains(&OutputFormat::Json)
                    && self.inputs.contains_key(&InputKind::ReferenceAudio) && valid_audio_labels(languages, 24)
            })
            && self.max_output_count.is_none_or(|count| {
                matches!(pricing, Pricing::Image { .. }) && (1..=MAX_IMAGE_COUNT).contains(&count)
            })
            && self.kind.required_source().is_none_or(|kind| {
                self.inputs.get(&kind).is_some_and(|input| input.min_count > 0)
            })
            && self.inputs.iter().all(|(kind, constraint)| {
                constraint.min_count <= constraint.max_count
                    && (1..=16).contains(&constraint.max_count)
                    && (1..=16 * 1024 * 1024).contains(&constraint.max_bytes)
                    && constraint.dimensions.iter().copied().all(valid_dimensions)
                    && (constraint.dimensions.is_empty() || constraint.media_types.iter().all(|mime| mime.starts_with("image/")))
                    && !constraint.media_types.is_empty()
                    && constraint.media_types.iter().all(|media_type| kind.accepts(media_type))
            })
            && (supports_output_controls
                || (output.qualities.is_empty() && output.dimensions.is_empty() && output.styles.is_empty()))
            && output.formats.iter().all(|format| Self::legacy(pricing).output.formats.contains(format)
                || ((matches!(format, OutputFormat::Svg | OutputFormat::Gif) || format.compressed())
                    && self.kind == OperationKind::TextToImage))
            && (output.formats.contains(&OutputFormat::Gif) == output.animation.is_some())
            && (!output.seed || self.kind == OperationKind::TextToVideo)
            && output.animation.is_none_or(|limits| !output.dimensions.is_empty()
                && output.dimensions.iter().all(|&size| Animation {
                    frame_count: limits.max_frame_count, frame_duration_ms: limits.max_frame_duration_ms,
                }.within(size)))
            && output.dimensions.iter().copied().all(|size| valid_dimensions(size) &&
                (!matches!(pricing, Pricing::Image { .. }) || (size.width <= 2048 && size.height <= 2048)))
            && output.styles.iter().all(|style| valid_style(style))
            && (output.backgrounds.is_empty() || (
                matches!(pricing, Pricing::Image { .. })
                    && output.backgrounds.len() <= 2
                    && output.backgrounds.iter().enumerate().all(|(i, background)| !output.backgrounds[..i].contains(background)
                        && output.formats.iter().any(|format| format.supports_background(*background)))
            ))
            && output.compression_formats.iter().enumerate().all(|(i, format)| {
                self.kind == OperationKind::TextToImage && format.compressed() && output.formats.contains(format)
                    && !output.compression_formats[..i].contains(format)
            })
    }

    pub(super) fn supports(&self, request: &OperationInput, output: &OutputOptions) -> bool {
        self.kind == request.kind
            && request.features.is_subset(&self.features)
            && self.output.supports(output)
            && request.speech_voice.as_deref().is_none_or(|voice| self.allows_speech_voice(voice))
            && request.verified_inputs.iter().all(|input| {
                self.inputs.get(&input.kind).is_some_and(|limits| {
                    input.byte_length <= limits.max_bytes
                        && limits.media_types.contains(&input.media_type)
                        && (limits.dimensions.is_empty()
                            || input.dimensions.is_some_and(|size| limits.dimensions.contains(&size)))
                })
            })
            && self.inputs.iter().all(|(kind, limits)| {
                let count = request.verified_inputs.iter().filter(|input| input.kind == *kind).count();
                (usize::from(limits.min_count)..=usize::from(limits.max_count)).contains(&count)
            })
    }

    pub(super) fn allows_speech_voice(&self, voice: &str) -> bool {
        self.speech_voices.as_ref().is_none_or(|voices| voices.iter().any(|allowed| allowed == voice))
    }

    pub(super) fn supports_legacy_edit(&self, output: &OutputOptions) -> bool {
        self.output.supports(output) && self.inputs.iter().all(|(kind, limits)| {
            if *kind == InputKind::SourceImage {
                limits.min_count <= 1 && limits.dimensions.is_empty()
                    && limits.media_types.contains(super::artifacts::PNG)
            } else {
                limits.min_count == 0
            }
        })
    }
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct AssetReference {
    pub kind: InputKind,
    pub source: AssetSource,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub(crate) enum AssetSource {
    Upload { id: String },
    /// Read text from a private PDF upload with the gateway's local extractor.
    PdfText { id: String },
    /// Read text from a scanned private PDF upload with local optical character recognition.
    PdfOcr { id: String },
    Artifact { request_id: String, slot: i16 },
}

impl AssetSource {
    pub(super) fn is_local_pdf(&self) -> bool {
        matches!(self, Self::PdfText { .. } | Self::PdfOcr { .. })
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct InputMetadata {
    pub kind: InputKind,
    pub media_type: String,
    pub byte_length: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dimensions: Option<Dimensions>,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct OperationInput {
    pub kind: OperationKind,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub assets: Vec<AssetReference>,
    #[serde(default, skip_serializing_if = "OutputOptions::is_empty")]
    pub output: OutputOptions,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub features: BTreeSet<Feature>,
    /// Quote the exact voice that will be sent to a speech synthesis connector.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speech_voice: Option<String>,
    #[serde(skip)]
    #[schema(ignore)]
    pub verified_inputs: Vec<InputMetadata>,
}

impl OperationInput {
    pub(crate) fn new(kind: OperationKind) -> Self {
        Self {
            kind,
            assets: Vec::new(),
            output: OutputOptions::default(),
            features: BTreeSet::new(),
            speech_voice: None,
            verified_inputs: Vec::new(),
        }
    }

    pub(super) fn validate(&self) -> ApiResult<()> {
        self.output.validate_for(self.kind)?;
        if self.speech_voice.as_ref().is_some_and(|voice| self.kind != OperationKind::SpeechSynthesis || !valid_identifier(voice)) {
            return Err(ApiError::BadRequest("speech_voice requires speech synthesis and a valid voice ID".into()));
        }
        if self.assets.len() > 16 {
            return Err(ApiError::BadRequest("supply at most 16 operation assets".into()));
        }
        let rerank_images = self.features.contains(&Feature::RerankImages);
        if (rerank_images && (self.kind != OperationKind::Rerank || self.assets.is_empty()))
            || (self.kind == OperationKind::Rerank && self.assets.iter().any(|asset| {
                !rerank_images || asset.kind != InputKind::ReferenceImage || !matches!(asset.source, AssetSource::Upload { .. })
            }))
        {
            return Err(ApiError::BadRequest("rerank image documents require rerank_images and scoped reference image uploads".into()));
        }
        let mut local_pdfs = self.assets.iter().filter(|asset| asset.source.is_local_pdf());
        if let Some(asset) = local_pdfs.next() {
            if self.kind != OperationKind::Chat || asset.kind != InputKind::Document || local_pdfs.next().is_some() {
                return Err(ApiError::BadRequest("attach at most one local PDF text or OCR source in the document role for chat".into()));
            }
        }
        Ok(())
    }
}

fn valid_audio_labels(values: &[String], max_bytes: usize) -> bool {
    (1..=32).contains(&values.len()) && values.iter().enumerate().all(|(index, value)| {
        value.len() <= max_bytes && valid_identifier(value) && !values[..index].contains(value)
    })
}

fn valid_dimensions(dimensions: Dimensions) -> bool {
    (1..=8192).contains(&dimensions.width) && (1..=8192).contains(&dimensions.height)
}

fn valid_style(style: &str) -> bool {
    !style.is_empty() && style.len() <= 64
        && style.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || matches!(byte, b'_' | b'-'))
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    use super::*;
    use crate::gateway_demo::{catalog::Catalog, quote::{QuoteInput, Reason}};

    #[test]
    fn format_only_operations_reject_undeliverable_controls() {
        use crate::gateway_demo::plugin_inference::unit;

        let inference = [
            OperationKind::SpeechSynthesis,
            OperationKind::Transcription,
            OperationKind::Embeddings,
            OperationKind::Rerank,
        ].into_iter().map(|operation| Pricing::Inference {
            operation, unit: unit(operation).unwrap(), usd_nanos_per_unit: 10, max_units: 1024,
        });
        let format_only = [
            Pricing::Audio { usd_nanos_per_second: 10, durations_seconds: vec![5], format: "wav".into() },
            Pricing::Mesh { usd_nanos_per_mesh: 10, format: "glb".into() },
            Pricing::Text { usd_nanos_per_1000_input_tokens: 10, usd_nanos_per_1000_output_tokens: 10 },
        ].into_iter().chain(inference);

        for pricing in format_only {
            let capability = OperationCapability::legacy(&pricing);
            assert!(capability.validate(&pricing));
            let mut with_quality = capability.clone();
            with_quality.output.qualities.push(OutputQuality::High);
            assert!(!with_quality.validate(&pricing), "{:?}", capability.kind);
            let mut with_dimensions = capability.clone();
            with_dimensions.output.dimensions.push(Dimensions { width: 1024, height: 1024 });
            assert!(!with_dimensions.validate(&pricing), "{:?}", capability.kind);
            let mut with_style = capability.clone();
            with_style.output.styles.push("cinematic".into());
            assert!(!with_style.validate(&pricing), "{:?}", capability.kind);
        }
    }

    #[test]
    fn bundled_catalogs_import_but_fal_audio_cannot_claim_a_style_it_never_receives() {
        let fal = include_bytes!("../../../../../plugins/providers/inference/fal/catalog.example.json");
        for example in [
            fal.as_slice(),
            include_bytes!("../../../../../plugins/providers/inference/kinovi/catalog.example.json"),
            include_bytes!("../../../../../plugins/providers/inference/openrouter/catalog.example.json"),
        ] {
            assert!(Catalog::parse(example).is_ok());
        }

        let catalog = Catalog::parse(fal).unwrap();
        let model = "stable_audio_25";
        let mut input: QuoteInput = serde_json::from_value(json!({
            "model": model,
            "workload": {"kind": "audio", "duration_seconds": 5, "format": "wav"},
            "operation": {"kind": "text_to_audio", "output": {"format": "wav"}},
        })).unwrap();
        let quote = catalog.quote(input.clone()).unwrap();
        assert_eq!(quote.selected_offer_id.as_deref(), Some("fal_stable_audio_25"));
        assert_eq!(quote.candidates[0].applied_output.format, Some(OutputFormat::Wav));

        input.operation.as_mut().unwrap().output.style = Some("cinematic".into());
        let quote = catalog.quote(input).unwrap();
        assert!(quote.selected_offer_id.is_none());
        assert_eq!(quote.candidates[0].reason, Reason::OperationUnsupported);

        let mut configured: serde_json::Value = serde_json::from_slice(fal).unwrap();
        let audio = configured["offers"].as_array_mut().unwrap().iter_mut()
            .find(|offer| offer["model"] == model).unwrap();
        audio["capabilities"] = json!([{
            "kind": "text_to_audio",
            "output": {"formats": ["wav"], "styles": ["cinematic"]},
        }]);
        let error = Catalog::parse(&serde_json::to_vec(&configured).unwrap()).err().unwrap();
        assert!(error.to_string().contains("operation capability for offer fal_stable_audio_25"));
    }

    #[test]
    fn quotes_only_an_offer_supporting_verified_inputs_and_required_output() {
        let with_frame = |id, rate, styles: &[&str]| json!({
            "id": id, "provider": "fal", "model": "video",
            "adapter": "connector_queue", "upstream_model": "fal-ai/pixverse",
            "local_binding": "fal",
            "pricing": {"kind": "video", "usd_nanos_per_second": rate,
                "durations_seconds": [5], "aspect_ratios": ["16:9"], "resolution": "720p"},
            "capabilities": [{"kind": "image_to_video", "inputs": {
                "first_frame": {"media_types": ["image/png"], "min_count": 1, "max_count": 1, "max_bytes": 100}
            }, "output": {"formats": ["mp4"], "styles": styles}}]
        });
        let catalog = json!({"version": 1, "offers": [
            with_frame("cheap", 1, &["clay"]), with_frame("anime", 2, &["anime"])
        ]});
        let catalog = Catalog::parse(&serde_json::to_vec(&catalog).unwrap()).unwrap();
        let mut input: QuoteInput = serde_json::from_value(json!({
            "model": "video",
            "workload": {"kind": "video", "duration_seconds": 5, "aspect_ratio": "16:9", "resolution": "720p"},
            "operation": {"kind": "image_to_video", "output": {"style": "anime"}}
        })).unwrap();
        assert!(catalog.quote(input.clone()).unwrap().selected_offer_id.is_none());
        input.operation.as_mut().unwrap().verified_inputs.push(InputMetadata {
            kind: InputKind::FirstFrame, media_type: "image/png".into(), byte_length: 100, dimensions: None,
        });
        let quote = catalog.quote(input.clone()).unwrap();
        assert_eq!(quote.selected_offer_id.as_deref(), Some("anime"));
        assert_eq!(quote.candidates[1].reason, Reason::OperationUnsupported);
        assert_eq!(quote.candidates[0].applied_output.style.as_deref(), Some("anime"));
        input.operation.as_mut().unwrap().verified_inputs[0].byte_length += 1;
        assert!(catalog.quote(input).unwrap().selected_offer_id.is_none());
    }

    #[test]
    fn video_quote_matches_requested_or_inherited_dimensions_to_its_applied_geometry() {
        use crate::gateway_demo::{
            availability::RouteAvailability, quote::{QuoteTarget, Workload}, routing_policy::Policies,
        };
        use db_queries::gateway_requests::RequestScope;

        let mut definition = json!({"version": 1, "offers": [{
            "id": "fixture_video", "provider": "generic_connector", "model": "video",
            "adapter": "connector_queue", "local_binding": "fixture", "upstream_model": "video",
            "pricing": {"kind": "video", "usd_nanos_per_second": 1, "durations_seconds": [5],
                "aspect_ratios": ["16:9", "9:16"], "resolution": "720p"},
            "capabilities": [{"kind": "text_to_video", "output": {"formats": ["mp4"], "dimensions": [
                {"width": 1280, "height": 720}, {"width": 720, "height": 1280}
            ]}}],
        }]});
        let catalog = Catalog::parse(&serde_json::to_vec(&definition).unwrap()).unwrap();
        definition["offers"][0]["capabilities"][0]["output"]["dimensions"][1] = json!({"width": 640, "height": 360});
        let invalid = Catalog::parse(&serde_json::to_vec(&definition).unwrap())
            .err().expect("impossible video dimensions should fail catalog validation");
        assert!(invalid.to_string().contains("declares video dimensions outside its resolution and aspect ratios"));
        let mut input: QuoteInput = serde_json::from_value(json!({
            "model": "video",
            "workload": {"kind": "video", "duration_seconds": 5, "aspect_ratio": "7:4", "resolution": "720p",
                "max_relative_error_bps": 200},
            "operation": {"kind": "text_to_video", "output": {"dimensions": {"width": 1280, "height": 720}}},
        })).unwrap();
        let correct = Dimensions { width: 1280, height: 720 };
        let quote = catalog.quote(input.clone()).unwrap();
        let selected = quote.selected_candidate().unwrap();
        assert_eq!(selected.applied_aspect_ratio.as_deref(), Some("16:9"));
        assert_eq!(selected.applied_output.dimensions, Some(correct));

        for dimensions in [Dimensions { width: 640, height: 360 }, Dimensions { width: 720, height: 1280 }] {
            input.operation.as_mut().unwrap().output.dimensions = Some(dimensions);
            let quote = catalog.quote(input.clone()).unwrap();
            assert!(quote.selected_offer_id.is_none());
            assert_eq!(quote.candidates[0].reason, Reason::OperationUnsupported);
            assert!(quote.candidates[0].applied_output.is_empty());
        }

        let Workload::Video { aspect_ratio, .. } = &mut input.workload else { unreachable!() };
        *aspect_ratio = "16:9".into();
        let account = ids::AccountId::generate();
        let project = ids::GatewayProjectId::generate();
        let scope = RequestScope { account: &account, project: &project, client_ref: None };
        let mut policies = Policies::default();
        policies.project.policy = serde_json::from_value(json!({
            "output_defaults": {"text_to_video": {"dimensions": {"width": 640, "height": 360}}},
        })).unwrap();
        let availability = RouteAvailability::default();
        let quote = |input| catalog.scoped_quote(input, scope, &policies, &availability, QuoteTarget::Any).unwrap();
        input.operation.as_mut().unwrap().output.dimensions = None;
        let inherited = quote(input.clone());
        assert!(inherited.selected_offer_id.is_none());
        assert_eq!(inherited.candidates[0].reason, Reason::OperationUnsupported);
        input.operation.as_mut().unwrap().output.dimensions = Some(correct);
        assert_eq!(quote(input).selected_candidate().unwrap().applied_output.dimensions, Some(correct));
    }
}
