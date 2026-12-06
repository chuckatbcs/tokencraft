import { gatewayRequest, readGatewayWithBackoff, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import type { Trace } from "@/surfaces/comparison/api";

export type ChatBatchStatus = "submitting" | "in_progress" | "completed";
export type EvaluationSuiteRef = { slug: string; revision: number };
export type ChatBatchProgress = Record<Trace["status"] | "submitting", number>;
export type ChatBatchSummary = {
  id: string;
  created_at: string;
  item_count: number;
  status: ChatBatchStatus;
  status_url: string;
  progress: ChatBatchProgress;
  evaluation_suite?: EvaluationSuiteRef;
};
export type ChatBatchItem = {
  ordinal: number;
  custom_id: string;
  request_id: string | null;
  status: Trace["status"] | "submitting";
  error_code: string | null;
  status_url: string | null;
  can_cancel: boolean;
};
export type ChatBatch = ChatBatchSummary & { items: ChatBatchItem[] };
export type ChatBatchPage = { batches: ChatBatchSummary[]; next_cursor: string | null };
export type BatchInput = { requests: { custom_id: string; body: Record<string, unknown> }[]; evaluation_suite?: EvaluationSuiteRef };
export const batchIdPattern = /^batch_[0-9a-hjkmnp-tv-z]{26}$/;

function query(scope: ProjectScope, suffix = "", before?: string) {
  const params = new URLSearchParams(scope);
  if (before) params.set("before", before);
  return `/v1/chat/batches${suffix}?${params}`;
}

function headers(clientRef: string): Record<string, string> {
  return clientRef ? { "X-TokenCraft-Client-Ref": clientRef } : {};
}

function read<T>(path: string, clientRef: string, backoff: GatewayReadBackoff, signal: AbortSignal) {
  const timeout = 8_000;
  const readSignal = AbortSignal.any([signal, AbortSignal.timeout(timeout)]);
  return readGatewayWithBackoff(() => gatewayRequest<T>(path, {
    signal: readSignal, headers: headers(clientRef), cache: "no-store", redirect: "error",
  }), { signal: readSignal, backoff, expiresAt: performance.now() + timeout });
}

export const chatBatchesApi = {
  list: (scope: ProjectScope, before: string | undefined, clientRef: string, backoff: GatewayReadBackoff, signal: AbortSignal) =>
    read<ChatBatchPage>(query(scope, "", before), clientRef, backoff, signal),
  detail: (scope: ProjectScope, id: string, clientRef: string, backoff: GatewayReadBackoff, signal: AbortSignal) =>
    read<ChatBatch>(query(scope, `/${encodeURIComponent(id)}`), clientRef, backoff, signal),
  create: (scope: ProjectScope, clientRef: string, input: BatchInput, key: string, signal: AbortSignal,
    options?: { appRef?: string; maxCostNanos?: number }) =>
    gatewayRequest<ChatBatch>(query(scope), {
      method: "POST", body: JSON.stringify(input), redirect: "error", cache: "no-store", signal,
      headers: { ...headers(clientRef), "Content-Type": "application/json", "Idempotency-Key": key,
        ...(options?.appRef ? { "X-TokenCraft-App-Ref": options.appRef } : {}),
        ...(options?.maxCostNanos !== undefined ? { "X-TokenCraft-Max-Cost-Nanos": String(options.maxCostNanos) } : {}) },
    }),
  cancel: (scope: ProjectScope, id: string, clientRef: string, signal: AbortSignal) =>
    gatewayRequest<ChatBatch>(query(scope, `/${encodeURIComponent(id)}/cancel`), {
      method: "POST", redirect: "error", cache: "no-store", signal, headers: headers(clientRef),
    }),
};
