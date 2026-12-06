import { ApiError } from "@/lib/api";
import { gatewayRequest, readGatewayWithBackoff, withProject, type ProjectScope } from "@/lib/gateway";
import type { Provider, Reason } from "@/surfaces/comparison/api";

type UnknownReason = "saved_workload_unavailable" | "saved_workload_needs_additional_evidence" |
  "current_offers_unavailable" | "performance_evidence_unavailable" | "routing_runtime_unavailable";
export type Outcome = { state: "selected"; offer_id: string; model: string; provider: Provider; estimated_usd_nanos: string | null } |
  { state: "rejected"; requirements_conflict: boolean; reasons: Reason[] } |
  { state: "unknown"; reason: UnknownReason };
export type ImpactRow = {
  request_id: string; admitted_at: string; admitted_model: string; current: Outcome; draft: Outcome;
  route_changed: boolean | null; model_changed: boolean | null; output_changed: boolean | null;
};
type SideCounts = { selected: number; rejected: number; unknown: number };
export type ImpactReport = {
  account_id: string; project_id: string; from: string; to: string; sample_limit: number;
  organization_revision: number; project_revision: number; catalog_revision: string;
  requests: ImpactRow[];
  summary: {
    sampled: number; comparable: number; changed_routes: number; changed_models: number; changed_outputs: number;
    newly_rejected: number; current: SideCounts; draft: SideCounts;
  };
  paired_estimates: { pairs: number; current_usd_nanos: string; draft_usd_nanos: string; delta_usd_nanos: string } | null;
};
type Draft = { expected_revision: number; policy: object; window_days: 7 | 30 };

export const unknownReasonLabels: Record<UnknownReason, string> = {
  saved_workload_unavailable: "Saved workload metadata unavailable",
  saved_workload_needs_additional_evidence: "Saved workload needs additional evidence",
  current_offers_unavailable: "Comparable current offers unavailable",
  performance_evidence_unavailable: "Insufficient comparable performance evidence",
  routing_runtime_unavailable: "Provider routing is unavailable",
};
const requestId = /^req_[0-9a-hjkmnp-tv-z]{26}$/;
const positiveNanos = /^(?:0|[1-9][0-9]{0,23})$/;
const signedNanos = /^-?(?:0|[1-9][0-9]{0,23})$/;
const count = (amount: number, limit: number) => Number.isSafeInteger(amount) && amount >= 0 && amount <= limit;

function validOutcome(outcome: Outcome) {
  switch (outcome?.state) {
    case "selected": return typeof outcome.offer_id === "string" && typeof outcome.model === "string" &&
      typeof outcome.provider === "string" && (outcome.estimated_usd_nanos === null || positiveNanos.test(outcome.estimated_usd_nanos));
    case "rejected": return typeof outcome.requirements_conflict === "boolean" && Array.isArray(outcome.reasons);
    case "unknown": return Object.hasOwn(unknownReasonLabels, outcome.reason);
    default: return false;
  }
}

function validReport(report: ImpactReport, scope: ProjectScope, draft: Draft) {
  if (!report || report.account_id !== scope.account_id || report.project_id !== scope.project_id ||
      report.project_revision !== draft.expected_revision || !count(report.sample_limit, 32) || report.sample_limit < 1 ||
      !Array.isArray(report.requests) || report.requests.length > report.sample_limit ||
      !Number.isFinite(Date.parse(report.from)) || !Number.isFinite(Date.parse(report.to)) || Date.parse(report.to) <= Date.parse(report.from) ||
      report.requests.some((row) => !requestId.test(row.request_id) || !Number.isFinite(Date.parse(row.admitted_at)) ||
        !validOutcome(row.current) || !validOutcome(row.draft))) return false;
  const { summary, paired_estimates: estimates } = report;
  if (!summary || summary.sampled !== report.requests.length ||
      ![summary.comparable, summary.newly_rejected].every((value) => count(value, summary.sampled)) ||
      ![summary.changed_routes, summary.changed_models, summary.changed_outputs].every((value) => count(value, summary.comparable))) return false;
  if (![summary.current, summary.draft].every((side) => side && [side.selected, side.rejected, side.unknown]
    .every((value) => count(value, summary.sampled)) && side.selected + side.rejected + side.unknown === summary.sampled)) return false;
  return estimates === null || (count(estimates.pairs, summary.comparable) && estimates.pairs > 0 &&
    positiveNanos.test(estimates.current_usd_nanos) && positiveNanos.test(estimates.draft_usd_nanos) &&
    signedNanos.test(estimates.delta_usd_nanos) &&
    BigInt(estimates.draft_usd_nanos) - BigInt(estimates.current_usd_nanos) === BigInt(estimates.delta_usd_nanos));
}

const READ_MS = 10_000;
export async function readRoutingImpact(scope: ProjectScope, draft: Draft, signal: AbortSignal) {
  const readSignal = AbortSignal.any([signal, AbortSignal.timeout(READ_MS)]);
  const path = withProject("/v1/routing-policy/impact", scope.project_id, scope.account_id);
  const report = await readGatewayWithBackoff(() => gatewayRequest<ImpactReport>(path, {
    method: "POST", cache: "no-store", redirect: "error", signal: readSignal,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(draft),
  }), { signal: readSignal, backoff: { current: undefined }, expiresAt: performance.now() + READ_MS });
  if (!validReport(report, scope, draft)) throw new ApiError(502, "policy_impact_invalid", "The gateway did not return a matching policy impact report.");
  return report;
}
