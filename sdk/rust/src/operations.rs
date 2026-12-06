use std::collections::{BTreeMap, BTreeSet};

use reqwest::{header::{CACHE_CONTROL, CONTENT_TYPE}, Method, StatusCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::content::{valid_content_type, SHA256_HEADER};
use crate::{valid_id, Error, TokenCraftClient};

/// The model operation the gateway must match when evaluating offers.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum OperationKind {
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

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum InputKind {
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

/// Reference existing media without sending the bytes in the generation request.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct AssetReference {
    pub kind: InputKind,
    pub source: AssetSource,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AssetSource {
    Upload { id: String },
    /// Extract text locally from an application/pdf upload in the chat document role.
    PdfText { id: String },
    /// Recognize text in a scanned PDF through the gateway's local OCR engine.
    PdfOcr { id: String },
    Artifact { request_id: String, slot: i16 },
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub enum OperationFeature {
    ToolCalls,
    StructuredOutput,
    TextOutput,
    ImageOutput,
    AudioOutput,
    PromptCacheKey,
    FrequencyPenalty,
    PresencePenalty,
    Seed,
    Logprobs,
    TopLogprobs,
    TranscriptionSegmentTimestamps,
    TranscriptionWordTimestamps,
    ImagePreviews,
    RerankImages,
}

impl OperationFeature {
    pub(crate) fn as_str(&self) -> &'static str {
        match self {
            Self::ToolCalls => "tool_calls",
            Self::StructuredOutput => "structured_output",
            Self::TextOutput => "text_output",
            Self::ImageOutput => "image_output",
            Self::AudioOutput => "audio_output",
            Self::PromptCacheKey => "prompt_cache_key",
            Self::FrequencyPenalty => "frequency_penalty",
            Self::PresencePenalty => "presence_penalty",
            Self::Seed => "seed",
            Self::Logprobs => "logprobs",
            Self::TopLogprobs => "top_logprobs",
            Self::TranscriptionSegmentTimestamps => "transcription_segment_timestamps",
            Self::TranscriptionWordTimestamps => "transcription_word_timestamps",
            Self::ImagePreviews => "image_previews",
            Self::RerankImages => "rerank_images",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum OutputFormat {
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

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum OutputQuality {
    Low,
    Standard,
    High,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Dimensions {
    pub width: u32,
    pub height: u32,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct Animation {
    pub frame_count: u8,
    pub frame_duration_ms: u16,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct AnimationLimits {
    pub max_frame_count: u8,
    pub max_frame_duration_ms: u16,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct InputConstraint {
    pub media_types: BTreeSet<String>,
    pub min_count: u8,
    pub max_count: u8,
    pub max_bytes: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dimensions: Vec<Dimensions>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
#[serde(default)]
pub struct OutputConstraint {
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub formats: Vec<OutputFormat>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub qualities: Vec<OutputQuality>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub dimensions: Vec<Dimensions>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub styles: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub backgrounds: Vec<ImageBackground>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub compression_formats: Vec<OutputFormat>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub animation: Option<AnimationLimits>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub seed: bool,
}

/// Requirements and limits for an advertised model operation.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct OperationCapability {
    pub kind: OperationKind,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub inputs: BTreeMap<InputKind, InputConstraint>,
    #[serde(default)]
    pub output: OutputConstraint,
    /// Maximum image output count for one request, if declared by the offer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_output_count: Option<u8>,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub features: BTreeSet<OperationFeature>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speech_voices: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transcription_language_hints: Option<Vec<String>>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
pub struct OutputOptions {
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
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_compression: Option<u8>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub animation: Option<Animation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seed: Option<u32>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ImageBackground {
    Transparent,
    Opaque,
}

impl OutputOptions {
    fn is_empty(&self) -> bool {
        self.format.is_none()
            && self.quality.is_none()
            && self.dimensions.is_none()
            && self.style.is_none()
            && self.background.is_none()
            && self.output_compression.is_none()
            && self.animation.is_none()
            && self.seed.is_none()
    }
}

#[cfg(test)]
mod output_tests {
    use super::{Animation, Dimensions, OutputFormat, OutputOptions};

    #[test]
    fn jpeg_and_webp_output_preserve_explicit_zero_compression() {
        for (format, name) in [(OutputFormat::Jpeg, "jpeg"), (OutputFormat::Webp, "webp")] {
            let options = OutputOptions { format: Some(format), output_compression: Some(0), ..Default::default() };
            assert_eq!(serde_json::to_value(options).unwrap(), serde_json::json!({
                "format": name, "output_compression": 0,
            }));
        }
    }

    #[test]
    fn gif_output_preserves_exact_canvas_and_timing() {
        let options = OutputOptions {
            format: Some(OutputFormat::Gif), dimensions: Some(Dimensions { width: 1024, height: 1024 }),
            animation: Some(Animation { frame_count: 3, frame_duration_ms: 120 }), ..Default::default()
        };
        assert_eq!(serde_json::to_value(options).unwrap(), serde_json::json!({
            "format": "gif", "dimensions": { "width": 1024, "height": 1024 },
            "animation": { "frame_count": 3, "frame_duration_ms": 120 },
        }));
    }
}

/// Requirements preserved by the gateway in the normalized quote and in every retry.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct OperationInput {
    pub kind: OperationKind,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub assets: Vec<AssetReference>,
    #[serde(default, skip_serializing_if = "OutputOptions::is_empty")]
    pub output: OutputOptions,
    #[serde(default, skip_serializing_if = "BTreeSet::is_empty")]
    pub features: BTreeSet<OperationFeature>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub speech_voice: Option<String>,
}

impl OperationInput {
    pub fn new(kind: OperationKind) -> Self {
        Self {
            kind,
            assets: Vec::new(),
            output: OutputOptions::default(),
            features: BTreeSet::new(),
            speech_voice: None,
        }
    }
}

/// Staged input in the project and client scope of the upload key.
#[derive(Clone, Debug, Deserialize)]
pub struct AssetUpload {
    pub id: String,
    pub content_type: String,
    pub byte_length: u64,
    pub sha256: String,
    pub expires_at: String,
    pub retained_at: Option<String>,
    pub image_width: Option<u32>,
    pub image_height: Option<u32>,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct AssetInventoryOptions<'a> {
    #[serde(skip)]
    pub client_ref: Option<&'a str>,
    pub before: Option<&'a str>,
    pub limit: Option<u16>,
    pub include_retired: Option<bool>,
    pub retained_only: Option<bool>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct AssetInventoryEntry {
    pub id: String,
    pub content_type: String,
    pub byte_length: u64,
    pub expires_at: String,
    pub retired_at: Option<String>,
    pub retained_at: Option<String>,
    pub image_width: Option<u32>,
    pub image_height: Option<u32>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct AssetInventoryPage {
    pub client_ref: Option<String>,
    pub items: Vec<AssetInventoryEntry>,
    pub next_before: Option<String>,
}

impl TokenCraftClient {
    /// List unexpired asset metadata in the key's exact project and client scope.
    pub async fn list_assets(&self, options: AssetInventoryOptions<'_>) -> Result<AssetInventoryPage, Error> {
        if options.before.is_some_and(|id| !valid_id(id, "asset_")) || options.limit.is_some_and(|limit| !(1..=32).contains(&limit)) {
            return Err(Error::InvalidInput("supply an asset cursor and a limit of 1 to 32"));
        }
        let mut request = self.request(Method::GET, "v1/assets", true)?
            .header(CACHE_CONTROL, "no-store").query(&options);
        if let Some(client) = options.client_ref {
            request = request.header("X-TokenCraft-Client-Ref", client);
        }
        let response = request.send().await.map_err(|source| Error::from_http(source, None))?;
        let (response, request_id) = Self::checked_response(response, None).await?;
        let status = response.status();
        let page: AssetInventoryPage = response.json().await.map_err(|source| Error::from_http(source, request_id.clone()))?;
        if page.items.len() > usize::from(options.limit.unwrap_or(16))
            || options.client_ref.is_some_and(|client| page.client_ref.as_deref() != Some(client))
            || page.next_before.as_deref().is_some_and(|id| !valid_id(id, "asset_"))
            || page.items.iter().any(|item| !valid_id(&item.id, "asset_")
                || (options.retained_only == Some(true) && item.retained_at.is_none()))
        {
            return Err(Error::Gateway { status, code: "invalid_response".into(),
                message: "the gateway returned an invalid asset inventory".into(), request_id });
        }
        Ok(page)
    }

    /// Keep an active asset for 30 days from first retention, using the exact upload scope.
    pub async fn retain_asset(&self, id: &str, client_ref: Option<&str>) -> Result<AssetUpload, Error> {
        if !valid_id(id, "asset_") {
            return Err(Error::InvalidInput("supply a valid asset ID"));
        }
        let mut request = self.request(Method::POST, &format!("v1/assets/{id}/retain"), true)?
            .header(CACHE_CONTROL, "no-store");
        if let Some(client) = client_ref {
            request = request.header("X-TokenCraft-Client-Ref", client);
        }
        let response = request.send().await.map_err(|source| Error::from_http(source, None))?;
        let (response, request_id) = Self::checked_response(response, None).await?;
        let status = response.status();
        let asset: AssetUpload = response.json().await.map_err(|source| Error::from_http(source, request_id.clone()))?;
        if status != StatusCode::OK || asset.id != id || asset.retained_at.as_ref().is_none_or(String::is_empty) {
            return Err(Error::Gateway { status, code: "invalid_response".into(),
                message: "the gateway did not acknowledge asset retention".into(), request_id });
        }
        Ok(asset)
    }

    /// Prevent new requests from using an asset. Accepted requests keep their staged inputs.
    pub async fn retire_asset(&self, id: &str, client_ref: Option<&str>) -> Result<(), Error> {
        if !valid_id(id, "asset_") {
            return Err(Error::InvalidInput("supply a valid asset ID"));
        }
        let mut request = self.request(Method::DELETE, &format!("v1/assets/{id}"), true)?
            .header(CACHE_CONTROL, "no-store");
        if let Some(client) = client_ref {
            request = request.header("X-TokenCraft-Client-Ref", client);
        }
        let response = request.send().await.map_err(|source| Error::from_http(source, None))?;
        let (response, request_id) = Self::checked_response(response, None).await?;
        if response.status() != StatusCode::NO_CONTENT {
            return Err(Error::Gateway { status: response.status(), code: "invalid_response".into(),
                message: "the gateway did not acknowledge asset retirement".into(), request_id });
        }
        Ok(())
    }

    /// Upload an asset once and reference its ID in later quotes and submissions.
    ///
    /// Use the same client reference when quoting and submitting the operation.
    pub async fn upload_asset(
        &self,
        content_type: &str,
        bytes: Vec<u8>,
        client_ref: Option<&str>,
    ) -> Result<AssetUpload, Error> {
        if !valid_content_type(content_type) || bytes.is_empty() {
            return Err(Error::InvalidInput(
                "supply a media type and non-empty asset",
            ));
        }
        let byte_length = bytes.len() as u64;
        let checksum = format!("{:x}", Sha256::digest(&bytes));
        let mut request = self
            .request(Method::POST, "v1/assets", true)?
            .header(CONTENT_TYPE, content_type)
            .header(SHA256_HEADER, checksum.as_str())
            .body(bytes);
        if let Some(value) = client_ref {
            request = request.header("X-TokenCraft-Client-Ref", value);
        }
        let response = request
            .send()
            .await
            .map_err(|source| Error::from_http(source, None))?;
        let (response, request_id) = Self::checked_response(response, None).await?;
        let status = response.status();
        let uploaded: AssetUpload = response
            .json()
            .await
            .map_err(|source| Error::from_http(source, request_id.clone()))?;
        if !matches!(status, StatusCode::CREATED | StatusCode::OK)
            || !valid_id(&uploaded.id, "asset_")
            || uploaded.content_type != content_type
            || uploaded.byte_length != byte_length
            || uploaded.sha256 != checksum
        {
            return Err(Error::Gateway {
                status,
                code: "invalid_response".into(),
                message: "the gateway asset receipt did not match the upload".into(),
                request_id,
            });
        }
        Ok(uploaded)
    }
}
