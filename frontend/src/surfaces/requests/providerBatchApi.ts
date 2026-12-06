import { ApiError } from "@/lib/api";
import { parseRetentionDeadline } from "@/lib/deadline";
import { gatewayRequest, gatewayResponse, gatewayRoutingPreview, isProviderId, lookupGatewayReceipt, type ProjectScope } from "@/lib/gateway";
import { parseRetryAfter } from "@/lib/retryAfter";
import type { ModelCatalog, Quote, Trace } from "@/surfaces/comparison/api";

const encoder = new TextEncoder();
const customId = /^[A-Za-z0-9._:-]{1,64}$/;
const concreteModel = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const routers = new Set(["auto", "advise", "auto-code", "zero-rated"]);
const statuses = new Set(["queued", "running", "succeeded", "failed", "canceled", "awaiting_reconciliation"]);
const finishReasons = ["stop", "length", "content_filter"] as const;
const failures = ["provider_rejected", "provider_failed", "result_unavailable"] as const;
export const providerBatchId = /^req_[0-9a-hjkmnp-tv-z]{26}$/;
export const providerBatchLimits = { rows: 32, promptBytes: 4096, outputTokens: 4096, units: 131_072 } as const;

export type ProviderBatchRow = { custom_id: string; prompt: string; max_output_tokens: number };
export type ProviderBatchDraft = {
  body: { model: string; max_total_usd_nanos: number; input: { type: "chat_batch"; rows: ProviderBatchRow[] } };
  workload: ProviderBatchWorkload;
};
type ProviderBatchWorkload = {
  kind: "inference"; operation: "chat_batch"; results: number; units: number; batch_order_sha256: string;
};
type ProviderBatchQuoteInput = { model: string; max_total_usd_nanos: number; workload: ProviderBatchWorkload };
export type ProviderBatchQuote = Omit<Quote, "input"> & { input: ProviderBatchQuoteInput };
export type ProviderBatchStatus = {
  id: string; project_id: string; client_ref: string | null; provider: Trace["provider"]; status: Trace["status"];
  cost_state: Trace["cost_state"]; content_removed_at?: string; quote: ProviderBatchQuote;
  upstream?: Pick<NonNullable<Trace["upstream"]>, "error_code" | "result_expires_at">;
};
export type ProviderBatchResultRow = { custom_id: string } & (
  | { status: "succeeded"; text: string; finish_reason: (typeof finishReasons)[number] }
  | { status: "failed"; code: (typeof failures)[number] }
  | { status: "expired" | "canceled" }
);

async function orderDigest(ids: readonly string[]): Promise<string> {
  const prefix = new Uint8Array(ids.reduce((sum, id) => sum + 1 + id.length, 0));
  let offset = 0;
  for (const id of ids) {
    prefix[offset++] = id.length;
    prefix.set(encoder.encode(id), offset);
    offset += id.length;
  }
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", prefix)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function createProviderBatchDraft(model: string, cap: number, rows: ProviderBatchRow[]): Promise<ProviderBatchDraft> {
  if (!concreteModel.test(model) || routers.has(model)) throw new Error("Choose a concrete provider batch model.");
  if (!rows.length || rows.length > providerBatchLimits.rows) throw new Error("Supply 1 to 32 provider batch rows.");
  const seen = new Set<string>();
  let units = 0;
  for (const [index, row] of rows.entries()) {
    if (!customId.test(row.custom_id) || seen.has(row.custom_id)) {
      throw new Error(`Row ${index + 1} needs a unique ID with 1–64 letters, digits, periods, underscores, colons, or hyphens.`);
    }
    seen.add(row.custom_id);
    const bytes = encoder.encode(row.prompt).length;
    if (!row.prompt.trim() || row.prompt.includes("\u0000") || bytes > providerBatchLimits.promptBytes) {
      throw new Error(`Row ${index + 1} needs nonempty text within 4,096 UTF-8 bytes.`);
    }
    if (!Number.isInteger(row.max_output_tokens) || row.max_output_tokens < 1 || row.max_output_tokens > providerBatchLimits.outputTokens) {
      throw new Error(`Row ${index + 1} needs a whole output limit from 1 to 4,096 tokens.`);
    }
    units += bytes + 8 + row.max_output_tokens;
  }
  if (units > providerBatchLimits.units) throw new Error("The combined input and output budget exceeds 131,072 units.");
  const workload: ProviderBatchWorkload = { kind: "inference", operation: "chat_batch", units,
    results: rows.length, batch_order_sha256: await orderDigest(rows.map((row) => row.custom_id)) };
  return { workload, body: { model, max_total_usd_nanos: cap, input: { type: "chat_batch", rows } } };
}

const clientHeaders = (client: string): Record<string, string> => client ? { "X-TokenCraft-Client-Ref": client } : {};
const scopeQuery = (scope: ProjectScope) => new URLSearchParams({ account_id: scope.account_id, project_id: scope.project_id });
const isWorkload = (value?: ProviderBatchWorkload) =>
  value?.kind === "inference" && value.operation === "chat_batch"
  && Number.isInteger(value.results) && value.results >= 1 && value.results <= providerBatchLimits.rows
  && Number.isInteger(value.units) && value.units >= 1 && value.units <= providerBatchLimits.units
  && /^[a-f0-9]{64}$/.test(value.batch_order_sha256);

function invalid(message: string) { return new ApiError(502, "provider_batch_invalid_response", message); }

async function receiptId(response: Response, scope: ProjectScope, recovered = false) {
  const data = await response.json() as { id?: string; project_id?: string; status_url?: string } | null;
  const header = response.headers.get("TokenCraft-Request-Id");
  const location = response.headers.get("Location");
  const statusUrl = `/v1/requests/${data?.id}${recovered ? `?${scopeQuery(scope)}` : ""}`;
  if (typeof data?.id !== "string" || !providerBatchId.test(data.id) || data.project_id !== scope.project_id
      || data.status_url !== statusUrl || (header !== null && header !== data.id) || (location !== null && location !== statusUrl)) {
    throw invalid("The gateway did not return a matching provider batch receipt.");
  }
  return data.id;
}

export function providerBatchOffer(quote: ProviderBatchQuote | undefined) {
  return quote?.candidates.find((candidate) => {
    const cost = candidate.estimated_usd_nanos;
    return candidate.offer_id === quote.selected_offer_id && candidate.reason === "eligible"
      && isProviderId(candidate.provider) && candidate.capability?.kind === "chat_batch"
      && typeof cost === "number" && Number.isSafeInteger(cost) && cost >= 0 && cost <= quote.input.max_total_usd_nanos;
  });
}

export const providerBatchApi = {
  async models(scope: ProjectScope, signal: AbortSignal) {
    const params = scopeQuery(scope);
    params.set("operation", "chat_batch");
    const catalog = await gatewayRequest<ModelCatalog>(`/v1/catalog/models/scoped?${params}`, { cache: "no-store", redirect: "error", signal });
    if (!Array.isArray(catalog?.models)) throw invalid("The gateway did not return a scoped provider batch catalog.");
    return catalog.models.filter(({ id, resolved_model, capabilities }) => !resolved_model && concreteModel.test(id)
      && !routers.has(id) && capabilities?.some(({ kind }) => kind === "chat_batch"));
  },
  async quote(scope: ProjectScope, client: string, draft: ProviderBatchDraft, signal: AbortSignal) {
    const params = scopeQuery(scope);
    if (client) params.set("client_ref", client);
    const input = { model: draft.body.model, workload: draft.workload, max_total_usd_nanos: draft.body.max_total_usd_nanos,
      operation: { kind: "chat_batch", output: { format: "json" } } };
    const quote = await gatewayRoutingPreview<ProviderBatchQuote>(`/v1/quotes/scoped?${params}`, {
      method: "POST", cache: "no-store", redirect: "error", signal, body: JSON.stringify(input),
      headers: { "Content-Type": "application/json" },
    });
    const workload = quote?.input?.workload;
    if (!quote?.id || !parseRetentionDeadline(quote.expires_at) || quote.currency !== "USD"
        || !isWorkload(workload) || workload.units !== draft.workload.units || workload.results !== draft.workload.results
        || workload.batch_order_sha256 !== draft.workload.batch_order_sha256 || quote.input.model !== input.model
        || quote.input.max_total_usd_nanos !== input.max_total_usd_nanos || !Array.isArray(quote.candidates)) {
      throw invalid("The gateway returned an estimate for a different provider batch.");
    }
    return quote;
  },
  async submit(scope: ProjectScope, client: string, body: string, key: string, signal: AbortSignal) {
    const response = await gatewayResponse(`/v1/inference?${scopeQuery(scope)}`, {
      method: "POST", cache: "no-store", redirect: "error", signal, body,
      headers: { ...clientHeaders(client), "X-TokenCraft-App-Ref": "console-provider-batch", "Content-Type": "application/json", "Idempotency-Key": key },
    });
    if (response.status !== 200 && response.status !== 202) throw invalid("The gateway did not confirm a provider batch receipt.");
    return receiptId(response, scope);
  },
  async lookup(scope: ProjectScope, key: string, signal: AbortSignal) {
    const result = await lookupGatewayReceipt(`/v1/requests/receipt?${scopeQuery(scope)}`, key, signal);
    return result.state === "found" ? { state: "found" as const, id: await receiptId(result.response, scope, true) } : result;
  },
  async status(scope: ProjectScope, client: string, id: string, signal: AbortSignal, validator: string | null) {
    const response = await gatewayResponse(`/v1/requests/${id}?${scopeQuery(scope)}`, {
      cache: "no-store", redirect: "error", signal, headers: { ...clientHeaders(client), ...(validator && { "If-None-Match": validator }) },
    });
    const data = response.status === 304 ? null : await response.json() as ProviderBatchStatus;
    if (response.status !== 304 && (!data || data.id !== id || data.project_id !== scope.project_id
        || (client && data.client_ref !== client) || !statuses.has(data.status)
        || !isProviderId(data.provider) || !isWorkload(data.quote?.input?.workload))) {
      throw new ApiError(404, "provider_batch_receipt_unavailable", "No provider batch matches this receipt and client scope.");
    }
    const delay = !data ? undefined : data.status === "queued" || data.status === "running" ? 1_500
      : data.status === "awaiting_reconciliation" ? 5_000 : data.status === "succeeded" && !data.content_removed_at ? 15_000 : null;
    return { data, delay, validator: response.headers.get("ETag"), retryAfterMs: parseRetryAfter(response.headers.get("Retry-After")) };
  },
  async result(scope: ProjectScope, client: string, id: string, workload: ProviderBatchWorkload, signal: AbortSignal) {
    const data = await gatewayRequest<{ expires_at: string; result: { inference: { type: string; rows: ProviderBatchResultRow[] } } }>(
      `/v1/requests/${id}/result?${scopeQuery(scope)}`, { cache: "no-store", redirect: "error", signal, headers: clientHeaders(client) },
    );
    const inference = data?.result?.inference;
    const expiresAt = parseRetentionDeadline(data?.expires_at);
    if (!expiresAt || expiresAt <= Date.now()) throw new ApiError(410, "provider_batch_result_expired", "The retained provider batch results expired.");
    if (inference?.type !== "chat_batch" || !Array.isArray(inference.rows) || inference.rows.length !== workload.results) {
      throw invalid("The retained result did not match this provider batch.");
    }
    const seen = new Set<string>();
    const rows = inference.rows.map((row): ProviderBatchResultRow => {
      if (!row || typeof row.custom_id !== "string" || !customId.test(row.custom_id) || seen.has(row.custom_id)) {
        throw invalid("The retained result contains invalid provider batch row IDs.");
      }
      seen.add(row.custom_id);
      switch (row.status) {
        case "succeeded":
          if (typeof row.text === "string" && !row.text.includes("\u0000") && encoder.encode(row.text).length <= 32 * 1024
              && finishReasons.includes(row.finish_reason)) {
            return { custom_id: row.custom_id, status: row.status, text: row.text, finish_reason: row.finish_reason };
          }
          break;
        case "failed":
          if (failures.includes(row.code)) return { custom_id: row.custom_id, status: row.status, code: row.code };
          break;
        case "canceled": case "expired": return { custom_id: row.custom_id, status: row.status };
      }
      throw invalid("The retained result contains an invalid provider batch outcome.");
    });
    if (await orderDigest(rows.map((row) => row.custom_id)) !== workload.batch_order_sha256) {
      throw invalid("The retained row order does not match this provider batch receipt.");
    }
    signal.throwIfAborted();
    return { rows, expiresAt };
  },
};
