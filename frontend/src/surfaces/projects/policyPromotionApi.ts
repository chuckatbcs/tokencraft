import { ApiError } from "@/lib/api";
import { gatewayRequest, type ProjectScope } from "@/lib/gateway";

export const fieldLabels = {
  defaults: "Aspect ratio defaults",
  output_defaults: "Media output defaults",
  route_ranking: "Route ranking",
  chat_provider_routing: "Chat provider ranking",
  min_quality: "Minimum model quality",
  min_usage_accounts: "Minimum model usage accounts",
  advisor_enabled: "Routing advisor",
} as const;

type PolicyProject = { project_id: string; name: string; revision: number };
export type PolicyChange = { field: keyof typeof fieldLabels; current: unknown; proposed: unknown };
export type PolicyReview = {
  source: PolicyProject;
  target: PolicyProject;
  changes: PolicyChange[];
  review_token: string | null;
  expires_at: string | null;
};

function promotionPath(scope: ProjectScope) {
  return `/v1/projects/${encodeURIComponent(scope.project_id)}/routing-policy/promotion`;
}

function request<T>(scope: ProjectScope, suffix: string, method: string, body: object, signal: AbortSignal) {
  return gatewayRequest<T>(`${promotionPath(scope)}${suffix}?${new URLSearchParams({ account_id: scope.account_id })}`, {
    method, signal, redirect: "error", cache: "no-store",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
}

export async function previewPromotion(scope: ProjectScope, sourceId: string, signal: AbortSignal) {
  const review = await request<PolicyReview>(scope, "/preview", "POST", { source_project_id: sourceId }, signal);
  if (review?.source?.project_id !== sourceId || review.target?.project_id !== scope.project_id
      || !Number.isSafeInteger(review.source.revision) || review.source.revision < 1
      || !Number.isSafeInteger(review.target.revision) || review.target.revision < 0
      || !Array.isArray(review.changes) || review.changes.length > Object.keys(fieldLabels).length
      || review.changes.some((change) => !change || !Object.hasOwn(fieldLabels, change.field))
      || (review.changes.length > 0 && (!/^rpr_[A-Za-z0-9_-]{54}$/.test(review.review_token ?? "")
        || !review.expires_at || !Number.isFinite(Date.parse(review.expires_at))))) {
    throw new ApiError(0, "invalid_promotion_preview", "The gateway didn’t return a complete policy review.");
  }
  return review;
}

export async function applyPromotion(scope: ProjectScope, review: PolicyReview, signal: AbortSignal) {
  const result = await request<{ project_id: string; revision: number }>(scope, "", "PUT", {
    source_project_id: review.source.project_id,
    expected_source_revision: review.source.revision,
    expected_target_revision: review.target.revision,
    review_token: review.review_token,
  }, signal);
  if (result?.project_id !== scope.project_id || result.revision !== review.target.revision + 1) {
    throw new ApiError(0, "invalid_promotion_receipt", "Couldn’t confirm the policy update. Review the current policy before applying again.");
  }
  return result;
}
