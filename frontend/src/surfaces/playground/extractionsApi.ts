import { ApiError } from "@/lib/api";
import { gatewayRequest, gatewayResponse, lookupGatewayReceipt, type ProjectScope } from "@/lib/gateway";
import type { OperationAsset } from "@/lib/operation";
import { parseRetryAfter } from "@/lib/retryAfter";
import type { CostState, ModelCatalog, Trace } from "@/surfaces/comparison/api";

export const scalarTypes = { text: "Text", number: "Number", integer: "Integer", boolean: "Boolean", date: "Date" } as const;
export type Scalar = keyof typeof scalarTypes;
export type FieldSpec = { type: Scalar } | { type: "list"; items: Scalar };
export type Field = FieldSpec & { instructions?: string };
export type FieldDraft = { id: string; name: string; type: FieldSpec["type"]; items: Scalar; instructions: string };
export type ExtractionAsset = OperationAsset & { kind: "reference_image" | "document" };
export type ExtractionInput = { model: string; fields: Record<string, Field>; input?: string; assets?: ExtractionAsset[];
  source_evidence?: true; max_output_tokens: number; max_total_usd_nanos: number; client_ref?: string; app_ref: string };
type ScalarValue = string | number | boolean;
export type ExtractionValue = ScalarValue | ScalarValue[] | null;
export type SourceSpan = { start: number; end: number; excerpt: string };
export type FieldEvidence = SourceSpan | (SourceSpan | null)[] | null;
export type ExtractionView = { id: string; project_id: string; status: Trace["status"]; model: string; provider: string;
  status_url: string; fields: Record<string, FieldSpec>; values?: Record<string, ExtractionValue>;
  source_evidence?: Record<string, FieldEvidence>;
  usage?: { input_tokens?: number; output_tokens?: number }; estimated_usd_nanos?: string; provider_reported_usd_nanos?: string;
  cost_state: CostState; error_code?: string };
type Receipt = { id: string; project_id: string; status_url: string; extraction_url?: string };

export const extractionId = /^req_[0-9a-hjkmnp-tv-z]{26}$/;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const states = new Set(["queued", "running", "succeeded", "failed", "canceled", "awaiting_reconciliation"]);
export const utf8Length = (text: string) => new TextEncoder().encode(text).length;

export function extractionFields(fields: FieldDraft[]) {
  const entries = fields.map(({ name, type, items, instructions }) => [name.trim(), { type, ...(type === "list" && { items }),
    ...(instructions.trim() && { instructions: instructions.trim() }) }] as const);
  if (entries.length < 1 || entries.length > 16 || entries.some(([name]) => !identifier.test(name))) {
    throw new Error("Use 1–16 field names up to 64 characters, starting with a letter or number. Dots, colons, underscores, and hyphens are allowed.");
  }
  if (new Set(entries.map(([name]) => name)).size !== entries.length) throw new Error("Each field needs a unique name.");
  if (entries.some(([, field]) => field.instructions && (utf8Length(field.instructions) > 256 || field.instructions.includes("\0")))) {
    throw new Error("Each field instruction must fit within 256 UTF-8 bytes.");
  }
  return Object.fromEntries(entries) as ExtractionInput["fields"];
}

function validScalar(kind: Scalar, value: unknown) {
  switch (kind) {
    case "text": return typeof value === "string" && utf8Length(value) <= 1_024 && !value.includes("\0");
    case "boolean": return typeof value === "boolean";
    case "integer": return Number.isSafeInteger(value);
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "date": {
      if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const date = new Date(`${value}T00:00:00.000Z`);
      return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
    }
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function matchingFields(fields: ExtractionView["fields"], values: ExtractionView["values"], succeeded: boolean) {
  if (!isRecord(fields)) return false;
  const keys = Object.keys(fields);
  if (keys.length < 1 || keys.length > 16 || keys.some((name) => {
    const spec = fields[name];
    return !identifier.test(name) || !spec || (spec.type === "list" ? !Object.hasOwn(scalarTypes, spec.items) : !Object.hasOwn(scalarTypes, spec.type));
  })) return false;
  if (!succeeded) return values === undefined;
  return isRecord(values) && Object.keys(values).length === keys.length && keys.every((name) => {
    if (!Object.hasOwn(values, name)) return false;
    const value = values[name];
    const spec = fields[name];
    return value === null || (spec.type === "list" ? Array.isArray(value) && value.length <= 16 && value.every((item) => validScalar(spec.items, item))
      : validScalar(spec.type, value));
  });
}

function validSpan(value: unknown): value is SourceSpan {
  if (!isRecord(value) || Object.keys(value).length !== 3) return false;
  const { start, end, excerpt } = value;
  return typeof start === "number" && Number.isInteger(start) && start >= 0
    && typeof end === "number" && Number.isInteger(end) && end > start && end <= 4_096
    && typeof excerpt === "string" && excerpt.trim().length > 0 && utf8Length(excerpt) <= 256
    && !excerpt.includes("\0") && Array.from(excerpt).length === end - start;
}

function matchingEvidence(evidence: unknown, values: ExtractionView["values"]) {
  if (evidence === undefined) return true;
  if (!values || !isRecord(evidence) || Object.keys(evidence).length !== Object.keys(values).length) return false;
  return Object.entries(values).every(([name, value]) => {
    if (!Object.hasOwn(evidence, name)) return false;
    const entry = evidence[name];
    if (value === null) return entry === null;
    if (Array.isArray(value)) return Array.isArray(entry) && entry.length === value.length && entry.every((span) => span === null || validSpan(span));
    return entry === null || validSpan(entry);
  });
}

function validUrl(path: string | undefined, expected: string, scope: ProjectScope, clientRef = "") {
  if (path === expected) return true;
  if (typeof path !== "string" || !path.startsWith(`${expected}?`) || path.includes("#")) return false;
  const query = new URLSearchParams(path.slice(expected.length + 1));
  return query.get("account_id") === scope.account_id && query.get("project_id") === scope.project_id
    && (query.size === 2 || (query.size === 3 && clientRef && query.get("client_ref") === clientRef));
}

async function receipt(response: Response, scope: ProjectScope, clientRef: string, requireExtraction: boolean) {
  const value = await response.json() as Receipt;
  const header = response.headers.get("TokenCraft-Request-Id");
  const location = response.headers.get("Location");
  if (typeof value?.id !== "string" || !extractionId.test(value.id) || value.project_id !== scope.project_id
      || !validUrl(value.status_url, `/v1/requests/${value.id}`, scope)
      || (requireExtraction && !validUrl(value.extraction_url, `/v1/extractions/${value.id}`, scope, clientRef))
      || (location !== null && location !== (requireExtraction ? value.extraction_url : value.status_url)) || (header !== null && header !== value.id)) {
    throw new ApiError(0, "extraction_receipt_unavailable", "The gateway did not return a matching extraction receipt.");
  }
  return value.id;
}

export const extractionsApi = {
  async models(scope: ProjectScope, signal: AbortSignal) {
    const query = new URLSearchParams({ ...scope, operation: "chat", output_modalities: "text", features: "structured_output" });
    const catalog = await gatewayRequest<ModelCatalog>(`/v1/catalog/models/scoped?${query}`, { cache: "no-store", redirect: "error", signal });
    if (!Array.isArray(catalog?.models)) throw new ApiError(502, "extraction_catalog_invalid", "The gateway did not return a scoped extraction catalog.");
    return catalog.models.filter(({ id, text, capabilities }) => text && identifier.test(id) && !["auto", "advise", "auto-code", "zero-rated"].includes(id)
      && capabilities?.some(({ kind, features }) => kind === "chat" && features?.includes("structured_output")));
  },
  async create(scope: ProjectScope, body: ExtractionInput, key: string, signal: AbortSignal) {
    const response = await gatewayResponse(`/v1/extractions?${new URLSearchParams(scope)}`, { method: "POST", cache: "no-store", redirect: "error", signal,
      body: JSON.stringify(body), headers: { "Content-Type": "application/json", "Idempotency-Key": key } });
    if (response.status !== 200 && response.status !== 202) throw new ApiError(0, "extraction_receipt_unavailable", "The gateway did not return an extraction receipt.");
    return receipt(response, scope, body.client_ref ?? "", true);
  },
  async recover(scope: ProjectScope, key: string, signal: AbortSignal) {
    const lookup = await lookupGatewayReceipt(`/v1/requests/receipt?${new URLSearchParams(scope)}`, key, signal);
    if (lookup.state !== "found") return lookup;
    return { state: "found" as const, id: await receipt(lookup.response, scope, "", false) };
  },
  async read(scope: ProjectScope, clientRef: string, id: string, signal: AbortSignal, validator: string | null) {
    const query = new URLSearchParams({ ...scope, ...(clientRef && { client_ref: clientRef }) });
    const response = await gatewayResponse(`/v1/extractions/${id}?${query}`, { cache: "no-store", redirect: "error", signal,
      headers: validator ? { "If-None-Match": validator } : undefined });
    const raw = response.status === 304 ? null : await response.text();
    const data = raw === null ? null : JSON.parse(raw) as ExtractionView;
    if (response.status !== 304 && (!data || data.id !== id || data.project_id !== scope.project_id || !states.has(data.status)
      || !validUrl(data.status_url, `/v1/requests/${id}`, scope) || !matchingFields(data.fields, data.values, data.status === "succeeded")
      || !matchingEvidence(data.source_evidence, data.values))) {
      throw new ApiError(502, "extraction_result_invalid", "The extraction result does not match its receipt and field definitions.");
    }
    const delay = !data ? undefined : data.status === "queued" || data.status === "running" ? 1_500
      : data.status === "awaiting_reconciliation" ? 5_000 : data.status === "succeeded" ? 15_000 : null;
    return { data, raw, delay, validator: response.headers.get("ETag"), retryAfterMs: parseRetryAfter(response.headers.get("Retry-After")) };
  },
};
