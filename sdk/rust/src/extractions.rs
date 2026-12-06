use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};

use crate::{AssetReference, CostState, Receipt, RequestStatus};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ExtractionScalarKind {
    Text,
    Number,
    Integer,
    Boolean,
    Date,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ExtractionFieldSpec {
    Text,
    Number,
    Integer,
    Boolean,
    Date,
    List { items: ExtractionScalarKind },
}

#[derive(Clone, Debug, Serialize)]
pub struct ExtractionField {
    #[serde(flatten)]
    pub spec: ExtractionFieldSpec,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub instructions: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ExtractionRequest {
    pub model: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub input: Option<String>,
    /// Scoped reference images or documents.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub assets: Vec<AssetReference>,
    pub fields: BTreeMap<String, ExtractionField>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_total_usd_nanos: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_ref: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ExtractionReceipt {
    #[serde(flatten)]
    pub receipt: Receipt,
    pub extraction_url: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum ExtractionScalar {
    Text(String),
    Integer(i64),
    Number(serde_json::Number),
    Boolean(bool),
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(untagged)]
pub enum ExtractionValue {
    Scalar(ExtractionScalar),
    List(Vec<ExtractionScalar>),
    Null,
}

/// A half-open range in Unicode scalar values of the submitted input.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
pub struct ExtractionSourceSpan {
    pub start: u16,
    pub end: u16,
    pub excerpt: String,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(untagged)]
pub enum ExtractionFieldEvidence {
    Span(ExtractionSourceSpan),
    List(Vec<Option<ExtractionSourceSpan>>),
    Null,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ExtractionView {
    pub id: String,
    pub project_id: String,
    pub status: RequestStatus,
    pub model: String,
    pub provider: String,
    pub status_url: String,
    pub fields: BTreeMap<String, ExtractionFieldSpec>,
    pub values: Option<BTreeMap<String, ExtractionValue>>,
    pub source_evidence: Option<BTreeMap<String, ExtractionFieldEvidence>>,
    pub usage: Option<ExtractionUsage>,
    pub estimated_usd_nanos: Option<String>,
    pub provider_reported_usd_nanos: Option<String>,
    pub cost_state: CostState,
    pub error_code: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ExtractionUsage {
    pub input_tokens: Option<u32>,
    pub output_tokens: Option<u32>,
}
