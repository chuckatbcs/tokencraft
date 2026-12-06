import type { ChatPerformanceTargets, ChatPerformanceTargetsOutcome, CostState, PromptCacheCost, ReasoningEffort, RequestStatus, ServiceTier } from "./types.js";
import type { ChatResponseHealingOutcome, ChatToolResultClipping } from "./compatible-chat.js";
import type { RoutingDecisionTiming } from "./trace.js";
import type { CodingBenchmarkEvidence } from "./benchmarks.js";

export interface GenerationMetadata {
  id: string;
  account_id: string;
  project_id: string;
  status: RequestStatus;
  client_ref?: string;
  app_ref?: string;
  api_key_ref?: string;
  credential_id?: string;
  trace_id?: string;
  request_url: string;
  trace_url: string;
  response_healing?: ChatResponseHealingOutcome;
  tool_result_clipping?: ChatToolResultClipping;
  route: {
    requested_model: string;
    requested_models?: string[];
    model: string;
    provider: string;
    service_tier?: ServiceTier;
    requested_reasoning_effort?: ReasoningEffort;
    requested_reasoning_max_tokens?: number;
    reported_upstream_model?: string;
    reported_upstream_provider?: string;
    initial_provider?: string;
    initial_offer_id?: string;
    offer_id?: string;
    coding_priority?: number;
    coding_benchmark?: CodingBenchmarkEvidence;
    offer_switches: number;
    same_offer_retries: number;
    requested_performance_sort?: "latency" | "throughput" | "balanced" | "tool_quality" | "effective_cost";
    effective_cost_fallback?: import("./types.js").EffectiveCostFallback;
    effective_cost?: import("./types.js").EffectiveCostEvidence;
    performance_sort_applied?: boolean;
    requested_performance_targets?: ChatPerformanceTargets;
    performance_targets_outcome?: ChatPerformanceTargetsOutcome;
    session_affinity?: "applied" | "applied_model" | "no_recent_success" | "prior_route_unavailable" | "routing_override";
    outcome_code?: string;
  };
  timing: {
    admitted_at: string;
    sent_at?: string;
    first_stored_output_at?: string;
    terminal_at?: string;
    time_to_send_ms?: number;
    send_to_first_stored_output_ms?: number;
    end_to_end_ms?: number;
    routing_decision?: RoutingDecisionTiming;
  };
  costs: {
    currency: "USD";
    state: CostState;
    estimated_usd_nanos?: string;
    provider_reported_usd_nanos?: string;
    supplier_settled_usd_nanos?: string;
    fixture_reported_usd_nanos?: string;
    prompt_cache?: PromptCacheCost;
  };
  tokens?: { input?: number; output?: number; reasoning?: number; cached_input?: number; cache_write_input?: number };
}
