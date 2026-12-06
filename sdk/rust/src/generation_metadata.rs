use serde::Deserialize;

use crate::{ChatPerformanceTargets, ChatPerformanceTargetsOutcome, ChatResponseHealingOutcome, CostState, ReasoningEffort, RequestStatus, RoutingDecisionTiming, ServiceTier};

#[derive(Clone, Debug, Deserialize)]
pub struct GenerationMetadata {
    pub id: String,
    pub account_id: String,
    pub project_id: String,
    pub status: RequestStatus,
    pub client_ref: Option<String>,
    pub app_ref: Option<String>,
    pub api_key_ref: Option<String>,
    pub credential_id: Option<String>,
    pub trace_id: Option<String>,
    pub request_url: String,
    pub trace_url: String,
    pub route: GenerationRoute,
    pub timing: GenerationTiming,
    pub costs: GenerationCosts,
    pub tokens: Option<GenerationTokens>,
    pub response_healing: Option<ChatResponseHealingOutcome>,
    pub tool_result_clipping: Option<crate::ChatToolResultClipping>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GenerationPerformanceSort {
    Latency,
    Throughput,
    Balanced,
    ToolQuality,
    EffectiveCost,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum GenerationSessionAffinity {
    Applied,
    AppliedModel,
    NoRecentSuccess,
    PriorRouteUnavailable,
    RoutingOverride,
}

#[derive(Clone, Debug, Deserialize)]
pub struct GenerationRoute {
    pub requested_model: String,
    #[serde(default)]
    pub requested_models: Vec<String>,
    pub model: String,
    pub provider: String,
    #[serde(default)]
    pub service_tier: ServiceTier,
    pub requested_reasoning_effort: Option<ReasoningEffort>,
    pub requested_reasoning_max_tokens: Option<u32>,
    pub reported_upstream_model: Option<String>,
    pub reported_upstream_provider: Option<String>,
    pub initial_provider: Option<String>,
    pub initial_offer_id: Option<String>,
    pub offer_id: Option<String>,
    pub coding_priority: Option<u16>,
    pub coding_benchmark: Option<crate::CodingBenchmarkEvidence>,
    pub offer_switches: usize,
    pub same_offer_retries: usize,
    pub requested_performance_sort: Option<GenerationPerformanceSort>,
    pub performance_sort_applied: Option<bool>,
    pub effective_cost_fallback: Option<crate::EffectiveCostFallback>,
    pub effective_cost: Option<crate::EffectiveCostEvidence>,
    pub requested_performance_targets: Option<ChatPerformanceTargets>,
    pub performance_targets_outcome: Option<ChatPerformanceTargetsOutcome>,
    pub session_affinity: Option<GenerationSessionAffinity>,
    pub outcome_code: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct GenerationTiming {
    pub admitted_at: String,
    pub sent_at: Option<String>,
    pub first_stored_output_at: Option<String>,
    pub terminal_at: Option<String>,
    pub time_to_send_ms: Option<u64>,
    pub send_to_first_stored_output_ms: Option<u64>,
    pub end_to_end_ms: Option<u64>,
    pub routing_decision: Option<RoutingDecisionTiming>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct GenerationCosts {
    pub currency: String,
    pub state: CostState,
    pub estimated_usd_nanos: Option<String>,
    pub provider_reported_usd_nanos: Option<String>,
    pub supplier_settled_usd_nanos: Option<String>,
    pub fixture_reported_usd_nanos: Option<String>,
    pub prompt_cache: Option<crate::PromptCacheCost>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct GenerationTokens {
    pub input: Option<u32>,
    pub output: Option<u32>,
    pub reasoning: Option<u32>,
    pub cached_input: Option<u32>,
    pub cache_write_input: Option<u32>,
}
