import { ApiError } from "@/lib/api";
import { gatewayResponse, type ProjectScope } from "@/lib/gateway";
import { parseRetryAfter } from "@/lib/retryAfter";
import type { CostState, Trace } from "@/surfaces/comparison/api";

export type AnswerSpec = { type: "choice"; options: string[] } | { type: "boolean" } | { type: "score"; min: number; max: number };
export type DecisionAnswer = { type: "choice"; value: string } | { type: "boolean"; value: boolean } | { type: "score"; value: number };
export type DecisionInput = {
  model: string;
  input: string;
  question: string;
  answer: AnswerSpec;
  client_ref?: string;
  app_ref: string;
  max_total_usd_nanos?: number;
};

type DecisionReceipt = { id: string; project_id: string; status_url: string; decision_url: string };
export type DecisionView = Omit<DecisionReceipt, "decision_url"> & {
  status: Trace["status"];
  model: string;
  provider: string;
  answer_spec: AnswerSpec;
  answer?: DecisionAnswer;
  usage?: { input_tokens?: number; output_tokens?: number };
  estimated_usd_nanos?: string;
  provider_reported_usd_nanos?: string;
  cost_state: CostState;
  error_code?: string;
};

export const decisionIdPattern = /^req_[0-9a-hjkmnp-tv-z]{26}$/;
const statuses = new Set(["queued", "running", "succeeded", "canceled", "failed", "awaiting_reconciliation"]);

function scopedUrl(scope: ProjectScope, clientRef: string, id = "") {
  const query = new URLSearchParams(scope);
  if (id && clientRef) query.set("client_ref", clientRef);
  return `/v1/decisions${id ? `/${encodeURIComponent(id)}` : ""}?${query}`;
}

function validAnswer(spec: AnswerSpec | undefined, answer: DecisionAnswer | undefined) {
  if (!spec || !answer || answer.type !== spec.type) return false;
  if (answer.type === "boolean") return typeof answer.value === "boolean";
  if (answer.type === "choice" && spec.type === "choice") return Array.isArray(spec.options) && typeof answer.value === "string" && spec.options.includes(answer.value);
  return answer.type === "score" && spec.type === "score" && Number.isSafeInteger(answer.value)
    && Number.isSafeInteger(spec.min) && Number.isSafeInteger(spec.max) && answer.value >= spec.min && answer.value <= spec.max;
}

function validUrl(path: string, expected: string, scope: ProjectScope, clientRef = "") {
  if (path === expected) return true;
  if (typeof path !== "string" || !path.startsWith(`${expected}?`) || path.includes("#")) return false;
  const params = new URLSearchParams(path.slice(expected.length + 1));
  if (params.get("account_id") !== scope.account_id || params.get("project_id") !== scope.project_id) return false;
  return params.size === 2 || (params.size === 3 && Boolean(clientRef) && params.get("client_ref") === clientRef);
}

export const decisionsApi = {
  async create(scope: ProjectScope, input: DecisionInput, key: string, signal: AbortSignal) {
    const response = await gatewayResponse(scopedUrl(scope, ""), {
      method: "POST", cache: "no-store", redirect: "error", signal, body: JSON.stringify(input),
      headers: { "Content-Type": "application/json", "Idempotency-Key": key },
    });
    const value = await response.json() as DecisionReceipt;
    const location = response.headers.get("Location");
    const requestId = response.headers.get("TokenCraft-Request-Id");
    if ((response.status !== 200 && response.status !== 202) || !decisionIdPattern.test(value?.id)
        || value.project_id !== scope.project_id || !validUrl(value.status_url, `/v1/requests/${value.id}`, scope)
        || !validUrl(value.decision_url, `/v1/decisions/${value.id}`, scope, input.client_ref)
        || (location !== null && location !== value.decision_url) || (requestId !== null && requestId !== value.id)) {
      throw new ApiError(0, "decision_receipt_unavailable", "The gateway did not return a matching decision receipt.");
    }
    return value;
  },
  async read(scope: ProjectScope, clientRef: string, id: string, signal: AbortSignal, validator: string | null) {
    const response = await gatewayResponse(scopedUrl(scope, clientRef, id), {
      cache: "no-store", redirect: "error", signal, headers: validator ? { "If-None-Match": validator } : undefined,
    });
    const data = response.status === 304 ? null : await response.json() as DecisionView;
    if (response.status !== 304 && (!data || data.id !== id || data.project_id !== scope.project_id || !statuses.has(data.status)
      || !validUrl(data.status_url, `/v1/requests/${id}`, scope) || (data.status === "succeeded" && !validAnswer(data.answer_spec, data.answer)))) {
      throw new ApiError(502, "decision_result_unavailable", "The gateway returned an invalid result for this decision.");
    }
    const delay = !data ? undefined : data.status === "queued" || data.status === "running" ? 1_500
      : data.status === "awaiting_reconciliation" ? 5_000 : data.status === "succeeded" ? 15_000 : null;
    return { data, delay, validator: response.headers.get("ETag"), retryAfterMs: parseRetryAfter(response.headers.get("Retry-After")) };
  },
};
