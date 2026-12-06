use serde::{Deserialize, Serialize};

use crate::{CostState, Receipt, RequestStatus};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DecisionAnswerSpec {
    Choice { options: Vec<String> },
    Boolean,
    Score { min: i32, max: i32 },
}

#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum DecisionAnswer {
    Choice { value: String },
    Boolean { value: bool },
    Score { value: i32 },
}

#[derive(Clone, Debug, Serialize)]
pub struct DecisionRequest {
    pub model: String,
    pub input: String,
    pub question: String,
    pub answer: DecisionAnswerSpec,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_total_usd_nanos: Option<u64>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct DecisionReceipt {
    #[serde(flatten)]
    pub receipt: Receipt,
    pub decision_url: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct DecisionView {
    pub id: String,
    pub project_id: String,
    pub status: RequestStatus,
    pub model: String,
    pub provider: String,
    pub status_url: String,
    pub answer_spec: DecisionAnswerSpec,
    pub answer: Option<DecisionAnswer>,
    pub usage: Option<DecisionUsage>,
    pub estimated_usd_nanos: Option<String>,
    pub provider_reported_usd_nanos: Option<String>,
    pub cost_state: CostState,
    pub error_code: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct DecisionUsage {
    pub input_tokens: Option<u32>,
    pub output_tokens: Option<u32>,
}
