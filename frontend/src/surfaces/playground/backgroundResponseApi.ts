import { ApiError } from "@/lib/api";
import { gatewayRequest, gatewayResponse, lookupGatewayReceipt, type ProjectScope } from "@/lib/gateway";
import { parseRetryAfter } from "@/lib/retryAfter";
import type { ChatSourceCitation, Trace } from "@/surfaces/comparison/api";
import type { RequestLabels } from "./requestLabels";

export const responseIdPattern = /^resp_[0-9a-hjkmnp-tv-z]{26}$/;
const nativeIdPattern = /^req_[0-9a-hjkmnp-tv-z]{26}$/;
const modelIdPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const states = new Set(["queued", "in_progress", "completed", "incomplete", "failed", "cancelled"]);
const nativeStates = new Set(["queued", "running", "awaiting_reconciliation", "succeeded", "failed", "canceled"]);
const resultStates = new Set(["available", "removed", "expired"]);

export type ResponseInput = {
  model: string; input: string; instructions?: string; max_output_tokens: number; background: true; store: boolean;
  previous_response_id?: string; metadata?: RequestLabels; reasoning?: { max_tokens: number };
};
type ResponseIdentity = {
  id: string; object: "response"; background: true; request_id: string; project_id: string; response_url: string; status_url: string;
};
type Text = { type: "output_text"; text: string; annotations?: (ChatSourceCitation & { type: string })[] };
type Output = { type: "message"; id: string; content: Text[] } | { type: "function_call"; id: string; name: string; arguments: string };
export type Job = ResponseIdentity & {
  status: "queued" | "in_progress" | "completed" | "incomplete" | "failed" | "cancelled";
  request_status: Trace["status"]; model: string; can_cancel: boolean; result_status?: "available" | "removed" | "expired";
  result_expires_at?: string; output: Output[];
  usage: null | { input_tokens?: number; output_tokens?: number };
  error: null | { code: string; message: string }; incomplete_details: null | { reason: string };
};

function query(scope: ProjectScope, client: string) {
  return new URLSearchParams({ ...scope, ...(client && { client_ref: client }) });
}

function matchesPath(value: unknown, path: string, params: URLSearchParams) {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) return false;
  try {
    const url = new URL(value, "https://gateway.invalid");
    return url.origin === "https://gateway.invalid" && url.pathname === path && !url.hash
      && url.searchParams.size === params.size && [...params].every(([key, value]) => url.searchParams.get(key) === value);
  } catch {
    return false;
  }
}

function sameIdentity(value: ResponseIdentity, scope: ProjectScope, client: string, expected?: string) {
  return Boolean(value && value.object === "response" && value.background === true && responseIdPattern.test(value.id)
    && value.project_id === scope.project_id && (!expected || value.id === expected)
    && value.request_id === `req_${value.id.slice(5)}`
    && matchesPath(value.response_url, `/v1/responses/${value.id}`, query(scope, client))
    && matchesPath(value.status_url, `/v1/requests/${value.request_id}`, query(scope, "")));
}

function invalidReceipt() {
  return new ApiError(502, "background_response_invalid", "The gateway returned an unexpected background response receipt.");
}

export async function backgroundModels(scope: ProjectScope, signal: AbortSignal) {
  const params = new URLSearchParams({ ...scope, operation: "chat", output_modalities: "text" });
  const value = await gatewayRequest<{ object: string; data: { id: string }[] }>(`/v1/models?${params}`, {
    signal, cache: "no-store", redirect: "error",
  });
  if (value?.object !== "list" || !Array.isArray(value.data)
    || value.data.some((row) => !row || typeof row.id !== "string" || !modelIdPattern.test(row.id))) {
    throw new ApiError(502, "background_models_invalid", "The gateway returned an invalid model catalog.");
  }
  return [...new Set(value.data.map(({ id }) => id))].sort();
}

export async function submitBackground(scope: ProjectScope, client: string, input: ResponseInput, cap: number, key: string, signal: AbortSignal) {
  const response = await gatewayResponse(`/v1/responses?${query(scope, client)}`, {
    method: "POST", signal, cache: "no-store", redirect: "error",
    headers: { "Content-Type": "application/json", "Idempotency-Key": key, "X-TokenCraft-Max-Cost-Nanos": String(cap),
      "X-TokenCraft-App-Ref": "playground-responses" },
    body: JSON.stringify(input),
  });
  const value = await response.json() as ResponseIdentity & { status: string; store?: boolean; previous_response_id?: string };
  if ((response.status !== 202 && response.status !== 200) || !sameIdentity(value, scope, client)
    || value.status !== "queued" || response.headers.get("Location") !== value.response_url
    || (value.store ?? false) !== input.store || value.previous_response_id !== input.previous_response_id
    || response.headers.get("TokenCraft-Request-Id") !== value.request_id) throw invalidReceipt();
  return value.id;
}

export async function recoverBackground(scope: ProjectScope, client: string, key: string, signal: AbortSignal) {
  const lookup = await lookupGatewayReceipt(`/v1/requests/receipt?${query(scope, "")}`, key, signal);
  if (lookup.state !== "found") return lookup;
  const receipt = await lookup.response.json() as { id: string; project_id: string; status_url: string };
  if (!receipt || !nativeIdPattern.test(receipt.id) || receipt.project_id !== scope.project_id
    || !matchesPath(receipt.status_url, `/v1/requests/${receipt.id}`, query(scope, ""))) throw invalidReceipt();
  const id = `resp_${receipt.id.slice(4)}`;
  await backgroundStatus(scope, client, id, signal, null);
  return { state: "found" as const, id };
}

async function checkedJob(response: Response, scope: ProjectScope, client: string, id: string) {
  const value = await response.json() as Job;
  if (!sameIdentity(value, scope, client, id) || !states.has(value.status) || !nativeStates.has(value.request_status)
    || typeof value.model !== "string" || !modelIdPattern.test(value.model) || typeof value.can_cancel !== "boolean"
    || !Array.isArray(value.output) || (value.result_status !== undefined && !resultStates.has(value.result_status))
    || (value.result_status === "available" && (typeof value.result_expires_at !== "string" || !Number.isFinite(Date.parse(value.result_expires_at))))
    || value.output.some((item) => !item || typeof item.id !== "string" ||
      (item.type === "message" ? !Array.isArray(item.content) || item.content.some((part) => !part || part.type !== "output_text" || typeof part.text !== "string")
        : item.type !== "function_call" || typeof item.name !== "string" || typeof item.arguments !== "string"))) throw invalidReceipt();
  return value;
}

export async function backgroundStatus(scope: ProjectScope, client: string, id: string, signal: AbortSignal, validator: string | null) {
  const response = await gatewayResponse(`/v1/responses/${encodeURIComponent(id)}?${query(scope, client)}`, {
    cache: "no-store", redirect: "error", signal, headers: validator ? { "If-None-Match": validator } : undefined,
  });
  const data = response.status === 304 ? null : await checkedJob(response, scope, client, id);
  const delay = !data ? undefined : data.request_status === "awaiting_reconciliation" ? 5_000
    : data.status === "queued" || data.status === "in_progress" ? 1_500 : data.result_status === "available" ? 15_000 : null;
  return { data, delay, validator: response.headers.get("ETag"), retryAfterMs: parseRetryAfter(response.headers.get("Retry-After")) };
}

export async function cancelBackground(scope: ProjectScope, client: string, id: string, signal: AbortSignal) {
  const response = await gatewayResponse(`/v1/responses/${encodeURIComponent(id)}/cancel?${query(scope, client)}`, {
    method: "POST", cache: "no-store", redirect: "error", signal,
  });
  return checkedJob(response, scope, client, id);
}
