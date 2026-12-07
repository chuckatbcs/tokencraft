import { hasIdPrefix, isRequestId, object } from "./http.js";
import type { BudgetWebhookEvent, VerifyWebhookOptions, WebhookEvent, WorkflowWebhookEvent } from "./types.js";

export class WebhookVerificationError extends Error {
  constructor(readonly code: "headers" | "timestamp" | "secret" | "signature" | "payload", message: string) {
    super(message);
    this.name = "WebhookVerificationError";
  }
}

const eventTypes = new Set(["request.succeeded", "request.canceled", "request.failed"]);
const terminalStates = new Set(["succeeded", "failed", "canceled", "expired"]);
const bytes = new TextEncoder();
const utf8 = new TextDecoder("utf-8", { fatal: true });

export async function verifyWebhook(
  body: Uint8Array,
  headers: HeadersInit,
  signingSecrets: string | readonly string[],
  options: VerifyWebhookOptions = {},
): Promise<WebhookEvent> {
  const { event, id, type, data } = await verifyEnvelope(body, headers, signingSecrets, options);
  if (!eventTypes.has(type) || !isRequestId(data.request_id)
      || id.slice(4) !== data.request_id.slice(4)
      || !hasIdPrefix(data.project_id, "proj_") || data.status !== type.slice("request.".length)
      || data.fetch_url !== `/v1/requests/${data.request_id}`
      || (data.client_ref != null && !isClientReference(data.client_ref))) {
    throw invalidPayload();
  }
  return event as unknown as WebhookEvent;
}

export async function verifyWorkflowWebhook(
  body: Uint8Array,
  headers: HeadersInit,
  signingSecrets: string | readonly string[],
  options: VerifyWebhookOptions = {},
): Promise<WorkflowWebhookEvent> {
  const { event, type, data } = await verifyEnvelope(body, headers, signingSecrets, options);
  if (!hasIdPrefix(data.run_id, "wfr_") || !hasIdPrefix(data.workflow_id, "wf_") || !hasIdPrefix(data.project_id, "proj_")
      || typeof data.workflow_version !== "number" || !Number.isSafeInteger(data.workflow_version) || data.workflow_version < 1
      || typeof data.status !== "string" || !terminalStates.has(data.status) || type !== `workflow.run.${data.status}`
      || (data.client_ref != null && !isClientReference(data.client_ref))
      || data.fetch_url !== `/v1/projects/${data.project_id}/workflow-endpoints/${data.workflow_id}/runs/${data.run_id}`) {
    throw invalidPayload();
  }
  return event as unknown as WorkflowWebhookEvent;
}

export async function verifyBudgetWebhook(
  body: Uint8Array,
  headers: HeadersInit,
  signingSecrets: string | readonly string[],
  options: VerifyWebhookOptions = {},
): Promise<BudgetWebhookEvent> {
  const { event, type, data } = await verifyEnvelope(body, headers, signingSecrets, options);
  const subject = data.scope === "project" ? data.subject_ref === null
    : data.scope === "client" ? isClientReference(data.subject_ref)
    : data.scope === "principal" && hasIdPrefix(data.subject_ref, "svc_");
  const window = data.period === "lifetime" ? data.resets_at === null
    : (data.period === "monthly" || data.period === "daily" || data.period === "weekly")
      && typeof data.resets_at === "string" && Number.isFinite(Date.parse(data.resets_at));
  const limit = budgetNanos(data.limit_usd_nanos);
  const reserved = budgetNanos(data.reserved_usd_nanos);
  const threshold = data.threshold_percent;
  if (type !== "budget.threshold_reached" || event.sequence !== 1 || !hasIdPrefix(data.project_id, "proj_") || !subject || !window
      || typeof data.budget_alert_id !== "string"
      || !/^(?:bal_[0-7][0-9a-hjkmnp-tv-z]{25}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(data.budget_alert_id)
      || limit === null || reserved === null || reserved > limit || (threshold !== 80 && threshold !== 100)
      || reserved * 100n < limit * BigInt(threshold)) {
    throw invalidPayload();
  }
  return event as unknown as BudgetWebhookEvent;
}

export interface CatalogReleaseWebhookEvent {
  id: string;
  schema_version: 1;
  type: "catalog.release";
  occurred_at: string;
  sequence: number;
  data: {
    project_id: string;
    channel: string;
    added_models: string[];
    alias_promotions: { alias: string; model: string }[];
    omitted_entries: number;
  };
}

/** Verify a signed catalog release using the unmodified body bytes. */
export async function verifyCatalogWebhook(
  body: Uint8Array, headers: HeadersInit, signingSecrets: string | readonly string[], options: VerifyWebhookOptions = {},
): Promise<CatalogReleaseWebhookEvent> {
  const { event, type, data } = await verifyEnvelope(body, headers, signingSecrets, options);
  const { added_models: models, alias_promotions: aliases, omitted_entries: omitted } = data;
  if (type !== "catalog.release" || body.byteLength > 16384 || typeof event.sequence !== "number" || event.sequence > 2147483647
      || !hasIdPrefix(data.project_id, "proj_") || !isClientReference(data.channel)
      || !Array.isArray(models) || models.length > 64 || !models.every(isClientReference)
      || !Array.isArray(aliases) || aliases.length > 64 || (models.length === 0 && aliases.length === 0)
      || !aliases.every((entry) => object(entry) && Object.keys(entry).length === 2 && entry.alias !== entry.model
        && isClientReference(entry.alias) && isClientReference(entry.model))
      || typeof omitted !== "number" || !Number.isSafeInteger(omitted) || omitted < 0
      || Object.keys(data).length !== 5) throw invalidPayload();
  return event as unknown as CatalogReleaseWebhookEvent;
}

export interface WebhookTestEvent {
  id: string;
  schema_version: 1;
  type: "webhook.test";
  occurred_at: string;
  sequence: 1;
  data: { synthetic: true };
}

export interface OtlpTestSpan {
  id: string;
  trace_id: string;
  span_id: string;
  time_unix_nano: string;
}

/** Verify a synthetic event sent to an event or budget receiver. */
export async function verifyWebhookTest(
  body: Uint8Array, headers: HeadersInit, signingSecrets: string | readonly string[], options: VerifyWebhookOptions = {},
): Promise<WebhookTestEvent> {
  const { event, type, data } = await verifyEnvelope(body, headers, signingSecrets, options);
  if (type !== "webhook.test" || event.sequence !== 1 || data.synthetic !== true || Object.keys(data).length !== 1) {
    throw invalidPayload();
  }
  return event as unknown as WebhookTestEvent;
}

/** Verify a synthetic OTLP/HTTP JSON span and return its unique delivery ID. */
export async function verifyOtlpTest(
  body: Uint8Array, headers: HeadersInit, signingSecrets: string | readonly string[], options: VerifyWebhookOptions = {},
): Promise<OtlpTestSpan> {
  const signed = await verifySignedBytes(body, headers, signingSecrets, options);
  const value = decodeJson(signed.body);
  const resource = object(value) ? singleObject(value.resourceSpans) : undefined;
  const scope = singleObject(resource?.scopeSpans);
  const span = singleObject(scope?.spans);
  const marker = singleObject(span?.attributes);
  const service = object(resource?.resource) ? singleObject(resource.resource.attributes) : undefined;
  if (!object(scope?.scope) || scope.scope.name !== "tokencraft.webhook.verification"
      || service?.key !== "service.name" || !object(service.value) || service.value.stringValue !== "tokencraft"
      || marker?.key !== "tokencraft.synthetic" || !object(marker.value) || marker.value.boolValue !== true
      || span?.name !== "tokencraft.webhook.test" || span.kind !== 1
      || !otlpId(span.traceId, 32) || !otlpId(span.spanId, 16)
      || typeof span.startTimeUnixNano !== "string" || !/^[1-9]\d{0,18}$/.test(span.startTimeUnixNano)
      || BigInt(span.startTimeUnixNano) > 9_223_372_036_854_775_807n || span.endTimeUnixNano !== span.startTimeUnixNano) {
    throw invalidPayload();
  }
  return { id: signed.id, trace_id: span.traceId, span_id: span.spanId, time_unix_nano: span.startTimeUnixNano };
}

function singleObject(value: unknown): Record<string, unknown> | undefined {
  return Array.isArray(value) && value.length === 1 && object(value[0]) ? value[0] : undefined;
}

function otlpId(value: unknown, length: number): value is string {
  return typeof value === "string" && value.length === length && /^[0-9a-f]+$/.test(value) && /[^0]/.test(value);
}

function budgetNanos(value: unknown) {
  if (typeof value !== "string" || !/^[1-9]\d{0,15}$/.test(value)) return null;
  const amount = BigInt(value);
  return amount <= 1_000_000_000_000_000n ? amount : null;
}

async function verifyEnvelope(
  body: Uint8Array, headers: HeadersInit, signingSecrets: string | readonly string[], options: VerifyWebhookOptions,
) {
  const signed = await verifySignedBytes(body, headers, signingSecrets, options);
  const { id } = signed;
  const event = decodeJson(signed.body);
  if (!object(event) || event.id !== id || event.schema_version !== 1
      || typeof event.type !== "string"
      || typeof event.occurred_at !== "string" || !Number.isFinite(Date.parse(event.occurred_at))
      || typeof event.sequence !== "number" || !Number.isSafeInteger(event.sequence) || event.sequence < 1
      || !object(event.data)) {
    throw invalidPayload();
  }
  return { event, id, type: event.type, data: event.data };
}

async function verifySignedBytes(
  body: Uint8Array, headers: HeadersInit, signingSecrets: string | readonly string[], options: VerifyWebhookOptions,
) {
  const incoming = new Headers(headers);
  const id = incoming.get("webhook-id");
  const timestamp = incoming.get("webhook-timestamp");
  const signature = incoming.get("webhook-signature");
  if (!id || !/^whd_[0-9a-hjkmnp-tv-z]{26}$/.test(id) || !timestamp || !/^[0-9]{1,12}$/.test(timestamp)
      || !signature || signature.length > 1024) {
    throw new WebhookVerificationError("headers", "A required webhook header is invalid.");
  }

  const now = options.now ?? Math.floor(Date.now() / 1000);
  const tolerance = options.toleranceSeconds ?? 300;
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(tolerance) || tolerance < 0) {
    throw new RangeError("Webhook timestamp options must be whole seconds.");
  }
  if (Math.abs(now - Number(timestamp)) > tolerance) {
    throw new WebhookVerificationError("timestamp", "The webhook timestamp is outside the allowed window.");
  }
  if (body.byteLength > 1_048_576) {
    throw new WebhookVerificationError("payload", "The webhook body is too large.");
  }

  const signatures = signature.split(/\s+/).flatMap((part) => {
    const candidate = part.startsWith("v1,") ? decodeSha256(part.slice(3)) : undefined;
    return candidate ? [candidate] : [];
  });
  if (!signatures.length) throw new WebhookVerificationError("signature", "A valid v1 signature is required.");

  const secrets = typeof signingSecrets === "string" ? [signingSecrets] : signingSecrets;
  if (!Array.isArray(secrets) || !secrets.length || secrets.length > 4) {
    throw new WebhookVerificationError("secret", "Supply one to four TokenCraft signing secrets.");
  }
  const keys = secrets.map((secret) => {
    const raw = typeof secret === "string" && secret.startsWith("whsec_") ? decodeSha256(secret.slice(6)) : undefined;
    if (!raw) throw new WebhookVerificationError("secret", "A TokenCraft signing secret is invalid.");
    return raw;
  });

  const prefix = bytes.encode(`${id}.${timestamp}.`);
  const message = new Uint8Array(prefix.length + body.byteLength);
  message.set(prefix);
  message.set(body, prefix.length);
  const matches = await Promise.all(keys.map(async (raw) => {
    const key = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    const checked = await Promise.all(signatures.map((candidate) => crypto.subtle.verify("HMAC", key, candidate, message)));
    return checked.some(Boolean);
  }));
  if (!matches.some(Boolean)) {
    throw new WebhookVerificationError("signature", "No signature matched the webhook body.");
  }
  return { id, body: message.subarray(prefix.length) };
}

function decodeJson(body: Uint8Array): unknown {
  try {
    return JSON.parse(utf8.decode(body));
  } catch {
    throw new WebhookVerificationError("payload", "The signed body is not UTF-8 JSON.");
  }
}

function invalidPayload() {
  return new WebhookVerificationError("payload", "The signed event does not match the TokenCraft v1 contract.");
}

function isClientReference(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64
    && /^[A-Za-z0-9]/.test(value) && !/[^A-Za-z0-9._:-]/.test(value);
}

function decodeSha256(value: string) {
  if (!/^[A-Za-z0-9+/]{43}=$/.test(value)) return undefined;
  const binary = atob(value);
  if (btoa(binary) !== value) return undefined;
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}
