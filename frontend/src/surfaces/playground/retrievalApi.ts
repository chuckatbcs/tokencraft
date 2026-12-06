import { ApiError } from "@/lib/api";
import { gatewayRequest, gatewayResponse, gatewayRoutingPreview, lookupGatewayReceipt, type ProjectScope } from "@/lib/gateway";
import type { OperationInput } from "@/lib/operation";
import { parseRetryAfter } from "@/lib/retryAfter";
import type { ModelCatalog, Quote, Trace } from "@/surfaces/comparison/api";

export type RetrievalKind = "embeddings" | "rerank" | "web_search" | "web_fetch";
export type RerankImageDocument = { image: { type: "upload"; id: string }; text?: string };
export type RetrievalDocument = string | RerankImageDocument;
export type RetrievalInput = { type: "embeddings"; input: string[]; dimensions?: number }
  | { type: "rerank"; query: string; documents: RetrievalDocument[]; top_n: number }
  | { type: "web_search"; query: string; max_results: number; include_domains?: string[]; exclude_domains?: string[] }
  | { type: "web_fetch"; url: string };
export type RetrievalWorkload = { kind: "inference"; operation: RetrievalKind; units: number; results: number; dimensions?: number | null };
export type RetrievalDraft = {
  model: string;
  offerId?: string;
  input: RetrievalInput;
  workload: RetrievalWorkload;
  documents: RetrievalDocument[];
  query?: string;
  cap: number | null;
};
export type RetrievalQuote = Omit<Quote, "input"> & { input: { model: string; workload: RetrievalWorkload; operation?: OperationInput; max_total_usd_nanos?: number | null } };
type RetrievalReceipt = { id: string; project_id: string; status_url: string };
export type RetrievalStatus = Pick<Trace, "status" | "provider" | "cost_state" | "upstream" | "supplier_settlement" | "content_removed_at"> & {
  id: string; project_id: string; active_model?: string; active_estimated_usd_nanos?: number;
  client_ref?: string | null; quote: RetrievalQuote;
};
export type RetrievalOutput = { type: "embeddings"; embeddings: number[][]; usage?: { prompt_tokens: number; total_tokens: number } }
  | { type: "rerank"; ranking: { index: number; score: number }[] }
  | { type: "web_search"; results: { url: string; title?: string; highlights: string[] }[] }
  | { type: "web_fetch"; page: { url: string; title?: string; text: string; truncated: boolean; source: "cached" } | null };

export const retrievalId = /^req_[0-9a-hjkmnp-tv-z]{26}$/;
const supportedStatus = new Set(["queued", "running", "succeeded", "failed", "canceled", "awaiting_reconciliation"]);
const MAX_BATCH_TEXT = 128 * 1_024;
const bytes = (value: string) => new TextEncoder().encode(value).length;
const privateSuffixes = new Set(["local", "localhost", "internal", "test", "invalid", "example", "onion", "arpa", "lan", "home", "corp"]);

export function pinnedWeb(operation: RetrievalKind) {
  return operation === "web_search" || operation === "web_fetch";
}

export function createRetrievalDraft({ operation, model, documents, query, limit, cap, offerId, include, exclude, images = [] }: {
  operation: RetrievalKind; model: string; documents: string[]; query: string; limit: string; cap: number | null;
  offerId?: string; include?: string; exclude?: string; images?: RerankImageDocument[];
}): RetrievalDraft {
  if (operation === "web_fetch") {
    const url = fetchUrl(query.trim());
    if (!offerId || !url) throw new Error("Choose a reviewed offer and enter a public HTTPS URL without a port, query, or credentials.");
    return { model, offerId, input: { type: "web_fetch", url }, workload: { kind: "inference", operation, units: 1, results: 1 },
      documents: [], cap };
  }
  if (operation === "web_search") {
    const normalized = query.trim();
    const max_results = limit.trim() ? Number(limit) : 5;
    if (!offerId || !normalized || bytes(normalized) > 800 || normalized.includes("://")
        || /\p{Cc}/u.test(normalized) || !/\p{L}/u.test(normalized)) {
      throw new Error("Choose a reviewed offer and enter a plain-language query of up to 800 UTF-8 bytes.");
    }
    if (!Number.isSafeInteger(max_results) || max_results < 1 || max_results > 10) {
      throw new Error("Choose a result limit from 1 to 10.");
    }
    const include_domains = readDomains(include);
    const exclude_domains = readDomains(exclude);
    if (include_domains.some((domain) => exclude_domains.includes(domain))) {
      throw new Error("A domain can appear in either the include list or the exclude list.");
    }
    return { model, offerId, input: { type: "web_search", query: normalized, max_results,
      ...(include_domains.length && { include_domains }), ...(exclude_domains.length && { exclude_domains }),
    }, workload: { kind: "inference", operation, units: 1, results: max_results }, documents: [], cap };
  }
  const source = operation === "embeddings" && query.trim() ? [query, ...documents] : documents;
  const validatedText = [...source, ...images.flatMap(({ text }) => text === undefined ? [] : [text])];
  const inputSize = validatedText.reduce((sum, value) => sum + bytes(value), operation === "rerank" ? bytes(query) : 0);
  const count = documents.length + images.length;
  if (!count || source.length + images.length > 64 || images.length > 8 || (images.length > 0 && operation !== "rerank")
      || inputSize > MAX_BATCH_TEXT || validatedText.some((value) => !value.trim() || value.includes("\0")) || query.includes("\0")) {
    throw new Error("Supply 1–64 documents and keep the query and document text within 128 KiB of UTF-8 text.");
  }
  if (operation === "embeddings") {
    const dimensions = limit.trim() ? Number(limit) : undefined;
    if (dimensions !== undefined && (!Number.isSafeInteger(dimensions) || dimensions < 1 || dimensions > 4_096)) {
      throw new Error("Embedding dimensions must be a whole number from 1 to 4,096.");
    }
    return { model, input: { type: "embeddings", input: source, ...(dimensions !== undefined && { dimensions }) },
      workload: { kind: "inference", operation, units: inputSize, results: source.length, ...(dimensions !== undefined && { dimensions }) },
      documents, query: query.trim() ? query : undefined, cap };
  }
  const top_n = limit.trim() ? Number(limit) : Math.min(count, 10);
  if (!query.trim() || !Number.isSafeInteger(top_n) || top_n < 1 || top_n > count) {
    throw new Error("Enter a reranking query and a Top N between 1 and the number of documents.");
  }
  const ranked = [...documents, ...images];
  return { model, input: { type: "rerank", query, documents: ranked, top_n },
    workload: { kind: "inference", operation, units: count, results: top_n }, documents: ranked, query, cap };
}

function readDomains(value?: string) {
  const domains = value?.split(",").map((domain) => domain.trim().toLowerCase()).filter(Boolean) ?? [];
  if (domains.length > 16 || new Set(domains).size !== domains.length
      || domains.some((domain) => domain.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain))) {
    throw new Error("Each domain list accepts up to 16 distinct exact hostnames, separated by commas.");
  }
  return domains.sort();
}

export function parsePassages(source: string, format: "lines" | "json") {
  if (format === "lines") return source.split(/\r?\n/).filter((value) => value.trim());
  let values: unknown;
  try { values = JSON.parse(source); } catch { throw new Error("Enter a JSON array of passage strings."); }
  if (!Array.isArray(values) || values.some((value) => typeof value !== "string")) {
    throw new Error("Enter a JSON array of passage strings.");
  }
  return values as string[];
}

function validWorkload(workload: RetrievalWorkload | undefined): workload is RetrievalWorkload {
  return Boolean(workload && workload.kind === "inference"
    && (workload.operation === "embeddings" || workload.operation === "rerank"
      || (workload.operation === "web_search" && workload.units === 1 && workload.results <= 10)
      || (workload.operation === "web_fetch" && workload.units === 1 && workload.results === 1))
    && Number.isSafeInteger(workload.units) && workload.units > 0 && Number.isSafeInteger(workload.results)
    && workload.results >= 1 && workload.results <= 64);
}

export function inferenceBody(draft: RetrievalDraft, quote: RetrievalQuote) {
  return { model: draft.model, input: draft.input, quote_id: quote.id,
    ...(draft.offerId && { pinned_offer_id: draft.offerId }),
    ...(draft.cap !== null && { max_total_usd_nanos: draft.cap }) };
}

function invalidResult() {
  return new ApiError(502, "retrieval_result_invalid", "The gateway returned a retrieval result that did not match the admitted workload.");
}

export function verifiedOutput(value: RetrievalOutput | undefined, workload: RetrievalWorkload): RetrievalOutput {
  if (!value || value.type !== workload.operation) throw invalidResult();
  if (value.type === "embeddings") {
    const width = value.embeddings?.[0]?.length;
    if (!Array.isArray(value.embeddings) || value.embeddings.length !== workload.results || !width || width > 4_096
        || (workload.dimensions != null && width !== workload.dimensions)
        || value.embeddings.some((row) => !Array.isArray(row) || row.length !== width || row.some((item) => !Number.isFinite(item)))) {
      throw invalidResult();
    }
  } else if (value.type === "rerank") {
    const used = new Set<number>();
    if (!Array.isArray(value.ranking) || value.ranking.length !== workload.results || value.ranking.some((row, index) => {
      if (!row || !Number.isSafeInteger(row.index) || row.index < 0 || row.index >= workload.units
          || !Number.isFinite(row.score) || used.has(row.index) || (index > 0 && value.ranking[index - 1].score < row.score)) return true;
      used.add(row.index);
      return false;
    })) throw invalidResult();
  } else if (value.type === "web_fetch") {
    const page = value.page;
    if (page !== null && (!page || typeof page.url !== "string" || fetchUrl(page.url) !== page.url || page.source !== "cached" || typeof page.truncated !== "boolean"
        || (page.title !== undefined && !boundedText(page.title, 256)) || typeof page.text !== "string" || !page.text.trim()
        || bytes(page.text) > 12_288 || /\p{Cc}/u.test(page.text.replaceAll("\n", "").replaceAll("\t", "")))) throw invalidResult();
  } else {
    const seen = new Set<string>();
    if (!Array.isArray(value.results) || value.results.length > workload.results || value.results.some((hit) => {
      if (!hit || !validCitation(hit.url) || seen.has(hit.url)
          || (hit.title !== undefined && !boundedText(hit.title, 256))
          || !Array.isArray(hit.highlights) || hit.highlights.length > 3
          || hit.highlights.some((highlight) => !boundedText(highlight, 512))) return true;
      seen.add(hit.url);
      return false;
    })) throw invalidResult();
  }
  return value;
}

function boundedText(value: unknown, limit: number) {
  return typeof value === "string" && !!value.trim() && bytes(value) <= limit && !/\p{Cc}/u.test(value);
}

function validCitation(raw: unknown) {
  if (typeof raw !== "string" || raw.length > 2048 || /[\s\\\p{Cc}]/u.test(raw)) return false;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && /^[a-z0-9.-]+\.[a-z]{2,63}$/.test(url.hostname)
      && !url.username && !url.password && !url.port && !url.search && !url.hash;
  } catch {
    return false;
  }
}

function fetchUrl(raw: unknown) {
  if (typeof raw !== "string" || !raw.startsWith("https://") || bytes(raw) > 2_048 || !validCitation(raw)) return;
  const url = new URL(raw);
  const suffix = url.hostname.split(".").at(-1);
  if (url.hostname !== raw.slice(8).split("/")[0].toLowerCase() || !suffix || privateSuffixes.has(suffix)
      || url.hostname.length > 253 || !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(url.hostname)
      || bytes(url.href) > 2_048) return;
  return url.href;
}

function clientHeaders(clientRef: string): Record<string, string> {
  return clientRef ? { "X-TokenCraft-Client-Ref": clientRef } : {};
}

async function receiptId(response: Response, scope: ProjectScope, recovered = false) {
  const data = await response.json() as RetrievalReceipt;
  const header = response.headers.get("TokenCraft-Request-Id");
  const location = response.headers.get("Location");
  const suffix = recovered ? `?${new URLSearchParams({ account_id: scope.account_id, project_id: scope.project_id })}` : "";
  if (typeof data?.id !== "string" || !retrievalId.test(data.id) || data.project_id !== scope.project_id
      || data.status_url !== `/v1/requests/${data.id}${suffix}` || (header !== null && header !== data.id)
      || (location !== null && location !== data.status_url)) {
    throw new ApiError(0, "retrieval_receipt_invalid", "The gateway did not return a matching retrieval receipt.");
  }
  return data.id;
}

export const retrievalApi = {
  async models(scope: ProjectScope, operation: RetrievalKind, signal: AbortSignal) {
    const query = new URLSearchParams({ ...scope, operation, ...(!pinnedWeb(operation) && { output_modalities: operation }) });
    const catalog = await gatewayRequest<ModelCatalog>(`/v1/catalog/models/scoped?${query}`, { cache: "no-store", redirect: "error", signal });
    if (!Array.isArray(catalog.models)) throw new ApiError(502, "retrieval_catalog_invalid", "The gateway did not return a scoped retrieval catalog.");
    return catalog.models.filter(({ capabilities }) => capabilities?.some(({ kind }) => kind === operation));
  },
  async quote(scope: ProjectScope, clientRef: string, draft: RetrievalDraft, signal: AbortSignal) {
    const query = new URLSearchParams({ ...scope, ...(clientRef && { client_ref: clientRef }),
      ...(draft.offerId && { pinned_offer_id: draft.offerId }) });
    const imageIds = draft.input.type === "rerank" ? draft.input.documents.flatMap((document) =>
      typeof document === "string" ? [] : [document.image.id]) : [];
    const input = { model: draft.model, workload: draft.workload, operation: { kind: draft.input.type, output: { format: "json" },
      ...(imageIds.length > 0 && { features: ["rerank_images"], assets: imageIds.map((id) => ({ kind: "reference_image", source: { type: "upload", id } })) }),
    },
      ...(draft.cap !== null && { max_total_usd_nanos: draft.cap }) };
    const quote = await gatewayRoutingPreview<RetrievalQuote>(`/v1/quotes/scoped?${query}`, {
      method: "POST", headers: { "Content-Type": "application/json" }, cache: "no-store", redirect: "error", signal, body: JSON.stringify(input),
    });
    const workload = quote?.input?.workload;
    const quotedOperation = quote?.input?.operation;
    const quotedAssets = quotedOperation?.assets ?? [];
    if (!quote?.id || !Number.isFinite(Date.parse(quote.expires_at ?? "")) || !validWorkload(workload)
        || quote.input.model !== draft.model || workload.operation !== draft.workload.operation
        || workload.units !== draft.workload.units || workload.results !== draft.workload.results
        || (workload.dimensions ?? null) !== (draft.workload.dimensions ?? null) || (quote.input.max_total_usd_nanos ?? null) !== draft.cap
        || (imageIds.length > 0 && (!quotedOperation?.features?.includes("rerank_images")
          || !Array.isArray(quotedAssets) || quotedAssets.length !== imageIds.length
          || !imageIds.every((id, index) => quotedAssets[index]?.kind === "reference_image"
            && quotedAssets[index].source?.type === "upload" && quotedAssets[index].source.id === id)))
        || (draft.offerId && (quote.pinned_offer_id !== draft.offerId
          || (quote.selected_offer_id != null && quote.selected_offer_id !== draft.offerId)))
        || !Array.isArray(quote.candidates)) {
      throw new ApiError(502, "retrieval_quote_invalid", "The gateway returned an estimate for a different retrieval workload.");
    }
    return quote;
  },
  async submit(scope: ProjectScope, clientRef: string, body: ReturnType<typeof inferenceBody>, key: string, signal: AbortSignal) {
    const response = await gatewayResponse(`/v1/inference?${new URLSearchParams(scope)}`, {
      method: "POST", cache: "no-store", redirect: "error", signal, body: JSON.stringify(body),
      headers: { ...clientHeaders(clientRef), "X-TokenCraft-App-Ref": "playground-retrieval", "Content-Type": "application/json", "Idempotency-Key": key },
    });
    if (response.status !== 200 && response.status !== 202) {
      throw new ApiError(0, "retrieval_receipt_invalid", "The gateway did not return a matching retrieval receipt.");
    }
    return receiptId(response, scope);
  },
  async lookup(scope: ProjectScope, key: string, signal: AbortSignal) {
    const lookup = await lookupGatewayReceipt(`/v1/requests/receipt?${new URLSearchParams(scope)}`, key, signal);
    if (lookup.state !== "found") return lookup;
    return { state: "found" as const, id: await receiptId(lookup.response, scope, true) };
  },
  async status(scope: ProjectScope, clientRef: string, id: string, signal: AbortSignal, validator: string | null) {
    const response = await gatewayResponse(`/v1/requests/${id}?${new URLSearchParams(scope)}`, {
      cache: "no-store", redirect: "error", signal, headers: { ...clientHeaders(clientRef), ...(validator && { "If-None-Match": validator }) },
    });
    const data = response.status === 304 ? null : await response.json() as RetrievalStatus;
    if (response.status !== 304 && (!data || data.id !== id || data.project_id !== scope.project_id || !supportedStatus.has(data.status)
        || !validWorkload(data.quote?.input?.workload) || !Array.isArray(data.quote.candidates) || (clientRef && data.client_ref !== clientRef))) {
      throw new ApiError(404, "retrieval_request_unavailable", "This request does not identify a retrieval job in the selected scope.");
    }
    const delay = !data ? undefined : data.status === "queued" || data.status === "running" ? 1_500
      : data.status === "awaiting_reconciliation" ? 5_000 : data.status === "succeeded" ? 15_000 : null;
    return { data, delay, validator: response.headers.get("ETag"), retryAfterMs: parseRetryAfter(response.headers.get("Retry-After")) };
  },
  async result(scope: ProjectScope, clientRef: string, id: string, workload: RetrievalWorkload, signal: AbortSignal) {
    const data = await gatewayRequest<{ expires_at: string; request_id?: string; result: { inference: RetrievalOutput } }>(
      `/v1/requests/${id}/result?${new URLSearchParams(scope)}`, { cache: "no-store", redirect: "error", signal, headers: clientHeaders(clientRef) },
    );
    if (data?.request_id !== undefined && data.request_id !== id) throw invalidResult();
    return { expiresAt: data?.expires_at, output: verifiedOutput(data?.result?.inference, workload) };
  },
};
