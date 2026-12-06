use serde::{Deserialize, Serialize};

use crate::{Provider, ServiceTier};

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
pub enum EndpointPerformanceRange {
    #[serde(rename = "24h")]
    Hours24,
    #[default]
    #[serde(rename = "7d")]
    Days7,
    #[serde(rename = "30d")]
    Days30,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EndpointPerformanceInterval {
    Hour,
    Day,
}

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EndpointLatencyBasis {
    ProviderSendToCompletion,
    ProviderAcceptanceToCompletion,
}

#[derive(Clone, Debug, Deserialize)]
pub struct PerformanceEndpointInventory {
    pub endpoints: Vec<PerformanceEndpoint>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct PerformanceEndpoint {
    pub model: String,
    pub offer_id: String,
    pub provider: Provider,
    pub service_tier: ServiceTier,
    pub latency_basis: EndpointLatencyBasis,
}

#[derive(Clone, Debug, Deserialize)]
pub struct EndpointPerformance {
    #[serde(flatten)]
    pub endpoint: PerformanceEndpoint,
    pub resolved_model: Option<String>,
    pub range: EndpointPerformanceRange,
    pub interval: EndpointPerformanceInterval,
    pub from: String,
    pub to: String,
    pub observed_at: String,
    pub sample_limit_per_bucket: u32,
    pub minimum_tail_samples: u32,
    pub buckets: Vec<EndpointPerformanceBucket>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct EndpointPerformanceBucket {
    pub start: String,
    pub end: String,
    pub samples: u32,
    pub succeeded: u32,
    pub failed: u32,
    pub unconfirmed: u32,
    pub truncated: bool,
    pub completion: EndpointLatency,
    pub first_output: EndpointLatency,
    pub throughput: EndpointThroughput,
    pub tool_quality: Option<EndpointToolQuality>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct ToolQualityEvidence {
    pub samples: u32,
    pub valid: u32,
    pub malformed_arguments: u32,
    pub unknown_tool: u32,
    pub contract_violation: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub valid_bps: Option<u32>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct EndpointToolQuality {
    #[serde(flatten)]
    pub evidence: ToolQualityEvidence,
    pub truncated: bool,
}

#[derive(Clone, Debug, Deserialize)]
pub struct EndpointLatency {
    pub samples: u32,
    pub p50_ms: Option<u64>,
    pub p90_ms: Option<u64>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct EndpointThroughput {
    pub samples: u32,
    pub p10_tokens_per_second: Option<f64>,
    pub p50_tokens_per_second: Option<f64>,
}

#[derive(Clone, Copy, Debug, Default, Serialize)]
pub struct EndpointPerformanceOptions<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub range: Option<EndpointPerformanceRange>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub client_ref: Option<&'a str>,
}

pub(crate) fn valid_catalog_identifier(value: &str) -> bool {
    value.len() <= 64 && value.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'.' | b':' | b'-'))
}
