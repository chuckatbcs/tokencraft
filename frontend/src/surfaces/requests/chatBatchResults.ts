import { ApiError } from "@/lib/api";
import { parseRetentionDeadline } from "@/lib/deadline";
import { gatewayResponse, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import { batchIdPattern, chatBatchesApi, type ChatBatch, type ChatBatchItem } from "./chatBatchesApi";

const maxRows = 32;
const maxResultBytes = 5 * 1024 * 1024;
const maxOutputBytes = 8 * 1024 * 1024;
const timeout = 30_000;
const requestIdPattern = /^req_[0-9a-hjkmnp-tv-z]{26}$/;
const customIdPattern = /^[A-Za-z0-9._:-]{1,64}$/;
const outcome = new Set(["succeeded", "failed", "canceled"]);
const encoder = new TextEncoder();

const explanations = {
  batch_requires_model: "This row needs one model.",
  batch_requires_text: "This row contains unsupported chat input.",
  invalid_request: "The row failed request validation.",
  outbound_chat_text_blocked: "The project’s outbound chat policy blocked this row.",
  provider_failed: "The provider request failed.",
  admission_failed: "The row was not admitted.",
  request_failed: "The request failed.",
  request_canceled: "The request was canceled.",
  result_unavailable: "The retained result is unavailable or expired.",
  result_read_failed: "The retained result could not be read.",
  result_too_large: "The retained result exceeds the read limit.",
  result_invalid: "The gateway returned an invalid text result.",
} as const;
type Diagnostic = keyof typeof explanations;
type TextResult = { text: string; finish_reason: string | null };
type ExportResult = { result: TextResult; expiresAt: number } | { problem: Diagnostic };
type Line = { item: ChatBatchItem; json: string; expiresAt?: number };

function checkedRows(batch: ChatBatch, id: string, query: string): ChatBatchItem[] {
  const mismatch = () => new ApiError(422, "invalid_batch_receipt", "This batch did not return a matching completed receipt.");
  if (!batch || !batchIdPattern.test(id) || batch.id !== id || batch.status !== "completed"
      || batch.status_url !== `/v1/chat/batches/${id}?${query}` || !Array.isArray(batch.items)
      || batch.items.length !== batch.item_count || batch.items.length < 1 || batch.items.length > maxRows
      || batch.items.some((item) => !item || !Number.isSafeInteger(item.ordinal))) throw mismatch();

  const rows = [...batch.items].sort((a, b) => a.ordinal - b.ordinal);
  const references = new Set<string>();
  const keys = new Set<string>();
  for (const [index, item] of rows.entries()) {
    if (item.ordinal !== index || typeof item.custom_id !== "string" || !customIdPattern.test(item.custom_id)
        || keys.has(item.custom_id) || !outcome.has(item.status)) throw mismatch();
    keys.add(item.custom_id);
    if (item.request_id === null) {
      if (item.status !== "failed" || item.status_url !== null) throw mismatch();
      continue;
    }
    const request = item.request_id;
    if (typeof request !== "string" || !requestIdPattern.test(request) || references.has(request)
        || item.status_url !== `/v1/requests/${request}?${query}`) throw mismatch();
    references.add(request);
  }
  return rows;
}

function localOutcome(item: ChatBatchItem): Diagnostic {
  if (item.status === "canceled") return "request_canceled";
  switch (item.error_code) {
    case "batch_requires_model":
    case "batch_requires_text":
    case "invalid_request":
    case "outbound_chat_text_blocked":
    case "provider_failed":
      return item.error_code;
    default:
      return item.request_id ? "request_failed" : "admission_failed";
  }
}

async function readText(response: Response, signal: AbortSignal): Promise<ExportResult> {
  const mime = response.headers.get("Content-Type")?.split(";", 1)[0].trim().toLowerCase();
  if (!response.body || mime !== "application/json") {
    await response.body?.cancel().catch(() => {});
    return { problem: "result_invalid" };
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let json = "";
  let size = 0;
  try {
    for (;;) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxResultBytes) return { problem: "result_too_large" };
      json += decoder.decode(value, { stream: true });
    }
    signal.throwIfAborted();
    const payload = JSON.parse(json + decoder.decode()) as { result?: Partial<TextResult>; expires_at?: string } | null;
    const expiresAt = typeof payload?.expires_at === "string" ? parseRetentionDeadline(payload.expires_at) : 0;
    const result = payload?.result;
    if (!expiresAt || typeof result?.text !== "string"
        || (result.finish_reason !== null && typeof result.finish_reason !== "string")) return { problem: "result_invalid" };
    if (expiresAt <= Date.now()) return { problem: "result_unavailable" };
    return { result: { text: result.text, finish_reason: result.finish_reason }, expiresAt };
  } catch {
    signal.throwIfAborted();
    return { problem: "result_invalid" };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

async function resultFor(item: ChatBatchItem, query: string, clientRef: string, signal: AbortSignal): Promise<ExportResult> {
  if (item.status !== "succeeded") return { problem: localOutcome(item) };
  const rowSignal = AbortSignal.any([signal, AbortSignal.timeout(8_000)]);
  try {
    const response = await gatewayResponse(`/v1/requests/${item.request_id}/result?${query}`, {
      signal: rowSignal, cache: "no-store", redirect: "error",
      headers: clientRef ? { "X-TokenCraft-Client-Ref": clientRef } : undefined,
    }, [401, 403, 404, 410]);
    if (response.status === 401 || response.status === 403) {
      await response.body?.cancel().catch(() => {});
      throw new ApiError(403, "batch_export_forbidden", "You no longer have access to these results.");
    }
    if (response.status === 404 || response.status === 410) {
      await response.body?.cancel().catch(() => {});
      return { problem: "result_unavailable" };
    }
    return await readText(response, rowSignal);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ApiError && error.status === 403) throw error;
    return { problem: "result_read_failed" };
  }
}

function line(item: ChatBatchItem, outcome: ExportResult): string {
  return JSON.stringify({
    custom_id: item.custom_id,
    status: item.status,
    request_id: item.request_id,
    ...("problem" in outcome
      ? { error: { code: outcome.problem, message: explanations[outcome.problem] } }
      : { result: outcome.result }),
  }) + "\n";
}

export async function chatBatchResults(
  scope: ProjectScope, id: string, clientRef: string, backoff: GatewayReadBackoff, signal: AbortSignal,
) {
  const query = new URLSearchParams({ account_id: scope.account_id, project_id: scope.project_id }).toString();
  const controller = new AbortController();
  const timer = AbortSignal.timeout(timeout);
  const operation = AbortSignal.any([signal, controller.signal, timer]);
  const limit = () => new ApiError(413, "batch_export_limit", "The results exceed the 8 MiB download limit. Open individual requests to read their results.");
  async function currentRows() {
    return checkedRows(await chatBatchesApi.detail(scope, id, clientRef, backoff, operation), id, query);
  }
  try {
    const rows = await currentRows();
    const lines: Line[] = [];
    let next = 0;
    let bytes = 0;
    async function collect() {
      while (next < rows.length) {
        operation.throwIfAborted();
        const item = rows[next++];
        const result = await resultFor(item, query, clientRef, operation);
        const json = line(item, result);
        bytes += encoder.encode(json).byteLength;
        if (bytes > maxOutputBytes) throw limit();
        lines[item.ordinal] = { item, json, expiresAt: "expiresAt" in result ? result.expiresAt : undefined };
      }
    }
    await Promise.all([collect(), collect()]);
    const confirmed = await currentRows();
    operation.throwIfAborted();
    if (confirmed.length !== rows.length || confirmed.some((item, position) => {
      const row = rows[position];
      return item.custom_id !== row.custom_id || item.request_id !== row.request_id || item.status !== row.status;
    })) throw new ApiError(409, "batch_export_changed", "The batch changed while gathering results. Refresh and try again.");

    const now = Date.now();
    const output = new Blob(lines.map(({ item, json, expiresAt }) => expiresAt !== undefined && expiresAt <= now
      ? line(item, { problem: "result_unavailable" }) : json), { type: "application/x-ndjson;charset=utf-8" });
    if (output.size > maxOutputBytes) throw limit();
    return output;
  } catch (error) {
    if (!signal.aborted && timer.aborted) {
      throw new ApiError(0, "batch_export_timeout", "Downloading batch results timed out. Try again.");
    }
    throw error;
  } finally {
    controller.abort();
  }
}
