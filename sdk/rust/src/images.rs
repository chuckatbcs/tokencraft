use serde::{Deserialize, Serialize};

use crate::{
    AssetReference, CandidateReason, CostState, DataRequirements, ImageBackground, ImageOutput, OutputOptions,
    Provider, ProviderCharge, Receipt, RequestStatus, SupplierSettlement,
};

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ImageOperation {
    TextToImage,
    ImageEdit,
}

#[derive(Clone, Debug, Default, Serialize)]
pub struct ImageGenerationInput {
    pub model: String,
    pub prompt: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub operation: Option<ImageOperation>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub n: Option<u16>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub aspect_ratio: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_relative_error_bps: Option<u16>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub input_references: Vec<AssetReference>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output: Option<OutputOptions>,
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub preview: bool,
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
pub(crate) struct ImagePreview<'a> {
    #[serde(flatten)]
    pub input: &'a ImageGenerationInput,
    pub dry_run: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ImageGenerationQuote {
    pub id: String,
    pub expires_at: Option<String>,
    pub catalog_revision: String,
    pub resolved_model: Option<String>,
    pub candidates: Vec<ImageQuoteCandidate>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ImageQuoteCandidate {
    pub selected: bool,
    pub reason: CandidateReason,
    pub estimated_usd_nanos: Option<u64>,
    pub applied_aspect_ratio: Option<String>,
    pub applied_output: Option<OutputOptions>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ImageGenerationReceipt {
    #[serde(flatten)]
    pub receipt: Receipt,
    pub image_url: String,
    pub preview_url: Option<String>,
}

pub struct ImagePreviewFrame {
    pub sequence: u8,
    pub image: crate::VerifiedArtifact,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
pub struct ImageTokenUsage {
    pub input_tokens: u32,
    pub output_tokens: u32,
    pub total_tokens: u32,
    pub input_tokens_details: Option<ImageInputTokens>,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
pub struct ImageInputTokens {
    pub image_tokens: Option<u32>,
    pub text_tokens: Option<u32>,
}

#[derive(Clone, Deserialize)]
pub struct ImageGeneration {
    pub id: String,
    pub project_id: String,
    pub status: RequestStatus,
    pub model: String,
    pub provider: String,
    pub created: i64,
    pub status_url: String,
    pub data: Option<Vec<ImageOutput>>,
    pub expires_at: Option<String>,
    pub background: Option<ImageBackground>,
    pub estimated_usd_nanos: Option<String>,
    pub provider_reported_usd_nanos: Option<String>,
    pub usage: Option<ImageTokenUsage>,
    pub provider_charge: Option<ProviderCharge>,
    pub supplier_settlement: Option<SupplierSettlement>,
    pub cost_state: CostState,
    pub error_code: Option<String>,
}
