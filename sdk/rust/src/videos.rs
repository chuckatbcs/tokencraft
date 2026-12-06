use serde::{Deserialize, Serialize};

use crate::{
    AssetReference, CostState, DataRequirements, ImageGenerationQuote, OutputOptions, Provider,
    ProviderCharge, Receipt, RequestStatus, SupplierSettlement, VideoFile,
};

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum VideoOperation {
    TextToVideo,
    ImageToVideo,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct VideoGenerationInput {
    pub model: String,
    pub prompt: String,
    pub duration_seconds: u16,
    pub aspect_ratio: String,
    pub resolution: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation: Option<VideoOperation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_relative_error_bps: Option<u16>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub input_references: Vec<AssetReference>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<OutputOptions>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub seed: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provider: Option<Provider>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub preferred_providers: Option<Vec<Provider>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data_requirements: Option<DataRequirements>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_total_usd_nanos: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub quote_id: Option<String>,
}

#[derive(Serialize)]
pub(crate) struct VideoPreview<'a> {
    #[serde(flatten)]
    pub input: &'a VideoGenerationInput,
    pub dry_run: bool,
}

/// The media preview exposes scoped candidate estimates and output options.
pub type VideoGenerationQuote = ImageGenerationQuote;

#[derive(Clone, Debug, Deserialize)]
pub struct VideoGenerationReceipt {
    #[serde(flatten)]
    pub receipt: Receipt,
    pub video_url: String,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum VideoContentStatus {
    Available,
    Unavailable,
    #[serde(other)]
    Unknown,
}

#[derive(Clone, Debug, Deserialize)]
pub struct VideoJob {
    pub id: String,
    pub project_id: String,
    pub status: RequestStatus,
    pub model: String,
    pub provider: String,
    pub created: i64,
    pub status_url: String,
    pub client_ref: Option<String>,
    pub app_ref: Option<String>,
    pub operation: Option<VideoOperation>,
    pub duration_seconds: u16,
    pub resolution: String,
    pub requested_aspect_ratio: String,
    pub applied_aspect_ratio: Option<String>,
    pub requested_seed: Option<u32>,
    pub estimated_usd_nanos: Option<String>,
    pub provider_reported_usd_nanos: Option<String>,
    pub provider_charge: Option<ProviderCharge>,
    pub supplier_settlement: Option<SupplierSettlement>,
    pub cost_state: CostState,
    pub error_code: Option<String>,
}

#[derive(Clone, Deserialize)]
pub struct VideoGeneration {
    #[serde(flatten)]
    pub job: VideoJob,
    pub content_status: Option<VideoContentStatus>,
    pub video: Option<VideoFile>,
    pub expires_at: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct VideoHistoryPage {
    pub videos: Vec<VideoJob>,
    pub next_after: Option<String>,
}
