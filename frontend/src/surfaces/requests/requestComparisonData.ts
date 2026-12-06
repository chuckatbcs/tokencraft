import { ApiError } from "@/lib/api";
import { gatewayRequest, readGatewayWithBackoff, withProject, type ProjectScope } from "@/lib/gateway";
import type { CostState, ProviderAttempt, Trace, TraceSnapshot } from "@/surfaces/comparison/api";

export const comparisonReceiptId = /^req_[0-9a-hjkmnp-tv-z]{26}$/;

type Generation = {
  id: string;
  account_id: string;
  project_id: string;
  client_ref?: string | null;
  status: Trace["status"];
  route: {
    requested_model: string;
    model: string;
    resolved_model?: string;
    provider: string;
    service_tier?: string;
    initial_provider?: string;
    initial_offer_id?: string;
    offer_id?: string;
    reported_upstream_provider?: string;
    reported_upstream_model?: string;
    offer_switches: number;
    same_offer_retries: number;
    outcome_code?: string;
  };
  timing: {
    admitted_at: string;
    sent_at?: string;
    terminal_at?: string;
    first_stored_output_at?: string;
    time_to_send_ms?: number;
    end_to_end_ms?: number;
    send_to_first_stored_output_ms?: number;
    routing_decision?: { source: string; duration_us: number };
  };
  costs: {
    currency: "USD";
    state: CostState;
    estimated_usd_nanos?: string;
    provider_reported_usd_nanos?: string;
    supplier_settled_usd_nanos?: string;
    fixture_reported_usd_nanos?: string;
  };
  tokens?: { input?: number; output?: number; reasoning?: number; cached_input?: number; cache_write_input?: number };
};

export type ComparisonReceipt = {
  receipt: Generation;
  attempts: (ProviderAttempt & { diagnostic?: string; nextOffer?: string })[];
  providerWindow?: { adapter: string; ms: number };
};

type Pair = readonly [string, string];

class PairReadError extends Error {}

const scopeError = "Both receipts must be available in this project and belong to the same client, or both be unattributed.";
const changedError = "Receipt evidence changed during this read. Refresh the comparison to try again.";
const statuses = new Set(["queued", "running", "succeeded", "canceled", "failed", "awaiting_reconciliation"]);
const clocks = new Set(["openai_compatible_chat", "connector_queue", "fal_queue", "kinovi_queue"]);

export function recordedCount(value: unknown) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export function recordedNanos(value: unknown) {
  return typeof value === "string" && /^-?[0-9]{1,20}$/.test(value) ? BigInt(value) : undefined;
}

function timestamp(value: unknown) {
  const ms = typeof value === "string" ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : undefined;
}

function validateReceipt(payload: Generation, scope: ProjectScope, id: string, boundClient?: string | null) {
  if (!payload || payload.id !== id || payload.account_id !== scope.account_id || payload.project_id !== scope.project_id
    || (payload.client_ref != null && (typeof payload.client_ref !== "string" || !payload.client_ref.trim()))
    || (boundClient && payload.client_ref !== boundClient)) throw new PairReadError(scopeError);
  if (!statuses.has(payload.status) || typeof payload.route?.model !== "string"
    || typeof payload.route.requested_model !== "string" || typeof payload.route.provider !== "string"
    || payload.costs?.currency !== "USD" || timestamp(payload.timing?.admitted_at) === undefined) {
    throw new PairReadError("The gateway returned incomplete receipt evidence.");
  }
  return payload;
}

function mergeTrace(receipt: Generation, snapshot: TraceSnapshot): ComparisonReceipt {
  if (snapshot?.evidence?.request_id !== receipt.id) throw new PairReadError(scopeError);
  if (snapshot.evidence.status !== receipt.status || !Array.isArray(snapshot.evidence.steps)) {
    throw new PairReadError(changedError);
  }
  const attempts = Array.isArray(snapshot.provider_path?.attempts) ? snapshot.provider_path.attempts : [];
  const lastAttempt = attempts.at(-1);
  if (lastAttempt && lastAttempt.offer_id !== receipt.route.offer_id) throw new PairReadError(changedError);
  const providerStep = snapshot.evidence.steps.find(step => step.id === "provider" && step.status === "Completion observed");
  const start = timestamp(providerStep?.started_at);
  const end = timestamp(providerStep?.ended_at);
  const adapter = lastAttempt?.adapter;
  // The waterfall's provider interval starts at the first recorded send. Require a
  // single attempt so a fallback or retry can't inflate the current provider's clock.
  const providerWindow = adapter && clocks.has(adapter) && lastAttempt.step_id === "provider"
    && attempts.length === 1 && receipt.route.offer_switches === 0 && receipt.route.same_offer_retries === 0
    && start !== undefined && end !== undefined && start === timestamp(receipt.timing.sent_at) && end >= start
    ? { adapter, ms: end - start } : undefined;
  return {
    receipt, providerWindow,
    attempts: attempts.map(attempt => {
      if (!/^route-retry-[1-9][0-9]*$/.test(attempt.step_id)) return attempt;
      const step = snapshot.evidence.steps.find(item => item.id === attempt.step_id && item.component === "dispatch worker");
      if (!step) return attempt;
      return { ...attempt, diagnostic: step.status,
        nextOffer: step.attributes?.find(attribute => attribute.label === "Next offer")?.value };
    }),
  };
}

export async function readReceiptComparison(scope: ProjectScope, pair: Pair, boundClient: string | null | undefined, abort: AbortSignal) {
  const timeout = 12_000;
  const signal = AbortSignal.any([abort, AbortSignal.timeout(timeout)]);
  const retry = { backoff: { current: undefined }, expiresAt: performance.now() + timeout, signal };
  function read<T>(endpoint: string, clientRef?: string | null) {
    return readGatewayWithBackoff(
      () => gatewayRequest<T>(withProject(endpoint, scope.project_id, scope.account_id), {
        cache: "no-store", redirect: "error", signal,
        headers: clientRef ? { "X-TokenCraft-Client-Ref": clientRef } : undefined,
      }),
      retry,
    );
  }
  const receipts = await Promise.all(pair.map(async id => validateReceipt(
    await read<Generation>(`/v1/generations/${encodeURIComponent(id)}`, boundClient), scope, id, boundClient,
  )));
  const [a, b] = receipts;
  if ((a.client_ref ?? null) !== (b.client_ref ?? null)) throw new PairReadError(scopeError);
  const [traceA, traceB] = await Promise.all(pair.map(id => read<TraceSnapshot>(
    `/v1/requests/${encodeURIComponent(id)}/trace`, a.client_ref,
  )));
  return [mergeTrace(a, traceA), mergeTrace(b, traceB)] as const;
}

export function comparisonError(cause: unknown) {
  if (cause instanceof PairReadError) return cause.message;
  if (cause instanceof ApiError && [401, 403, 404, 410].includes(cause.status)) return scopeError;
  if (cause instanceof ApiError && [429, 503].includes(cause.status)) {
    return "The gateway is busy. Refresh after the current requests finish.";
  }
  return "Couldn’t read both receipts from the gateway. Try refreshing the comparison.";
}

export function comparisonUrl(path: string, scope: ProjectScope, pair?: Pair) {
  const params = new URLSearchParams({ project_id: scope.project_id, account_id: scope.account_id });
  if (pair) {
    params.set("a", pair[0]);
    params.set("b", pair[1]);
  }
  return `${path}?${params}`;
}
