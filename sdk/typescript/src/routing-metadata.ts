import type { ChatResponseHealingOutcome } from "./compatible-chat.js";
import type { ServiceTier } from "./types.js";

export interface InlineRoutingMetadata {
  stage: "admission" | "current" | "terminal";
  model_selection: "explicit" | "automatic" | "model_chain";
  service_tier: ServiceTier;
  guardrails?: {
    principal_guardrail: boolean;
    credential_guardrail: boolean;
    data_requirements: boolean;
    estimate_cap: boolean;
  };
  requested_provider_sort?: "price" | "latency" | "throughput" | "balanced" | "tool_quality" | "effective_cost";
  performance_sort_applied?: boolean;
  context_messages_dropped?: number;
  offer_switches?: number;
  same_offer_retries?: number;
  response_healing?: ChatResponseHealingOutcome;
}

const rejections = [
  "no_eligible_offer", "provider_policy", "data_handling", "estimate_cap", "offer_requirements",
  "provider_credential", "context_limit", "outbound_content_policy", "organization_or_project_budget",
  "client_budget", "principal_budget", "credential_budget", "managed_credits", "capacity",
] as const;

export type ChatAdmissionRejection = typeof rejections[number];

export function checkedAdmissionRejection(value: unknown): ChatAdmissionRejection | undefined {
  return rejections.find((reason) => value === reason);
}
