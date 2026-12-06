import { ApiError } from "@/lib/api";
import { gatewayRequest, gatewayResponse, gatewayRoutingPreview, lookupGatewayReceipt, type ProjectScope } from "@/lib/gateway";
import type { OperationInput } from "@/lib/operation";
import { parseRetryAfter } from "@/lib/retryAfter";
import { parseDollarCap } from "@/lib/routing-policy";
import { comparisonApi, type Quote, type Trace } from "@/surfaces/comparison/api";
import { retrievalId } from "./retrievalApi";

export type AudioMode = "speech_synthesis" | "transcription";
export type Timestamp = "segment" | "word";
type AudioSource = { type: "upload"; id: string };
type AudioInput = { type: "speech_synthesis"; text: string; voice: string }
  | { type: "transcription"; audio: AudioSource; byte_length: number; language?: string; timestamp_granularities?: Timestamp[] };
type AudioWorkload = {
  kind: "inference"; operation: AudioMode; units: number; timestamp_granularities?: Timestamp[];
};
type AudioOffer = {
  id: string; provider: string; response_formats: string[]; voices?: string[];
  input_audio?: { media_types: string[]; max_bytes: number }; timestamp_granularities?: Timestamp[]; language_hints?: string[];
};
export type AudioModel = { id: string; operation: AudioMode; resolved_model?: string; offers: AudioOffer[] };
type AudioQuoteInput = {
  model: string; max_total_usd_nanos: number; workload: AudioWorkload; operation: OperationInput;
};
export type AudioQuote = Omit<Quote, "input"> & { input: AudioQuoteInput };
export type AudioDraft = { input: AudioInput; quoteInput: AudioQuoteInput; sourceExpires?: string };
type AudioReceipt = { id: string; project_id: string; status_url: string };
type AudioRequest = Pick<Trace, "id" | "app_ref" | "status" | "client_ref" | "upstream" | "content_removed_at">
  & { project_id: string; quote: AudioQuote };

const app = "playground-audio";
const audioIdentifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const uploadId = /^asset_[0-9a-hjkmnp-tv-z]{26}$/;
const states = new Set<Trace["status"]>(["queued", "running", "awaiting_reconciliation", "succeeded", "failed", "canceled"]);
const maxRecordingBytes = 3 * 1024 * 1024;
const recordingTypes = new Set(["audio/wav", "audio/x-wav", "audio/mpeg", "audio/mp3", "audio/flac", "audio/x-flac", "audio/ogg", "application/ogg"]);

export function canonicalRecordingType(contentType: string) {
  switch (contentType) {
    case "audio/x-wav": return "audio/wav";
    case "audio/mp3": return "audio/mpeg";
    case "audio/x-flac": return "audio/flac";
    case "application/ogg": return "audio/ogg";
    default: return contentType;
  }
}

function headers(client: string): Record<string, string> {
  return client ? { "X-TokenCraft-Client-Ref": client } : {};
}

function scopeWithClient(scope: ProjectScope, client: string) {
  return new URLSearchParams({ ...scope, ...(client && { client_ref: client }) });
}

function isAudioIdentifier(value: unknown): value is string {
  return typeof value === "string" && audioIdentifier.test(value);
}

function validOffer(offer: AudioOffer) {
  return offer && isAudioIdentifier(offer.id) && isAudioIdentifier(offer.provider)
    && Array.isArray(offer.response_formats) && offer.response_formats.every((format) => typeof format === "string")
    && (offer.voices === undefined || (Array.isArray(offer.voices) && offer.voices.every(isAudioIdentifier)))
    && (offer.timestamp_granularities === undefined || (Array.isArray(offer.timestamp_granularities)
      && offer.timestamp_granularities.every((stamp) => stamp === "segment" || stamp === "word")))
    && (offer.language_hints === undefined || (Array.isArray(offer.language_hints)
      && offer.language_hints.every((hint) => isAudioIdentifier(hint) && hint.length <= 24)))
    && (offer.input_audio === undefined || (offer.input_audio && Array.isArray(offer.input_audio.media_types)
      && offer.input_audio.media_types.every((mime) => typeof mime === "string")
      && Number.isSafeInteger(offer.input_audio.max_bytes) && offer.input_audio.max_bytes > 0));
}

export async function readAudioModels(scope: ProjectScope, client: string, operation: AudioMode, signal: AbortSignal) {
  const kind = operation === "speech_synthesis" ? "speech" : "transcriptions";
  const value = await gatewayRequest<{ data: AudioModel[] }>(`/v1/audio/${kind}/models?${scopeWithClient(scope, client)}`, {
    cache: "no-store", redirect: "error", signal,
  });
  if (!Array.isArray(value?.data) || value.data.some((model) => !model || model.operation !== operation
    || !isAudioIdentifier(model.id) || (model.resolved_model !== undefined && !isAudioIdentifier(model.resolved_model))
    || !Array.isArray(model.offers) || !model.offers.length || !model.offers.every(validOffer))) {
    throw new ApiError(502, "audio_models_invalid", "The gateway returned an incomplete audio catalog.");
  }
  return value.data;
}

export async function makeAudioDraft(scope: ProjectScope, client: string, model: AudioModel, form: FormData,
  file: File | undefined, signal: AbortSignal, previous?: { file: File; asset: { id: string; expires_at: string } },
) {
  const read = (name: string) => String(form.get(name) ?? "");
  const cap = parseDollarCap(read("cost"));
  if (cap == null) throw new Error("Enter a maximum estimated cost in USD, with up to nine decimal places.");
  const mode = model.operation;
  const operation: OperationInput = { kind: mode, output: { format: mode === "speech_synthesis" ? "wav" : "json" } };
  const workload: AudioWorkload = { kind: "inference", operation: mode, units: 0 };
  const quoteInput: AudioQuoteInput = { model: model.id, max_total_usd_nanos: cap, operation, workload };
  if (mode === "speech_synthesis") {
    const text = read("speech_text");
    const voice = read("voice").trim();
    const units = Array.from(text).length;
    if (!text.trim() || text.includes("\0") || units > 10_000 || !audioIdentifier.test(voice)) {
      throw new Error("Enter text up to 10,000 characters and a valid voice ID.");
    }
    const draft: AudioDraft = {
      input: { type: mode, text, voice },
      quoteInput: { ...quoteInput, operation: { ...operation, speech_voice: voice }, workload: { ...workload, units } },
    };
    return { draft };
  }
  const language = read("language").trim();
  if (language && (!audioIdentifier.test(language) || language.length > 24)) {
    throw new Error("Enter a language hint of at most 24 letters, numbers, periods, underscores, colons, or hyphens.");
  }
  if (!file || file.size < 1 || file.size > maxRecordingBytes || !recordingTypes.has(file.type)) {
    throw new Error("Choose a WAV, MP3, FLAC, or Ogg recording up to 3 MiB.");
  }
  const timestamps = (["segment", "word"] as const).filter((stamp) => form.has(stamp));
  const contentType = canonicalRecordingType(file.type);
  const matching = model.offers.some((offer) => offer.input_audio?.media_types.includes(contentType)
    && file.size <= offer.input_audio.max_bytes
    && timestamps.every((stamp) => offer.timestamp_granularities?.includes(stamp)));
  if (!matching) throw new Error("Choose a model with an offer for this recording format, size, and timestamp combination.");
  const normalized = contentType === file.type ? file : new File([file], file.name, { type: contentType });
  const asset = previous?.file === file && Date.parse(previous.asset.expires_at) > Date.now()
    ? previous.asset : await comparisonApi.uploadAsset(scope, client || undefined, normalized, signal);
  if (!uploadId.test(asset?.id) || !Number.isFinite(Date.parse(asset?.expires_at)) || Date.parse(asset.expires_at) <= Date.now()) {
    throw new ApiError(502, "audio_asset_invalid", "The gateway did not return an active recording upload.");
  }
  const audio: AudioSource = { type: "upload", id: asset.id };
  const options = timestamps.length ? { timestamp_granularities: timestamps } : {};
  const draft: AudioDraft = {
    input: { type: mode, audio, byte_length: file.size, ...(language && { language }), ...options },
    quoteInput: { ...quoteInput, operation: { ...operation, assets: [{ kind: "reference_audio", source: audio }] },
      workload: { ...workload, units: file.size, ...options } },
    sourceExpires: asset.expires_at,
  };
  return { draft, prepared: { file, asset } };
}

function selectedAssetIds(operation?: OperationInput) {
  return operation?.assets?.map(({ kind, source }) => kind === "reference_audio" && source.type === "upload" ? source.id : "") ?? [];
}

export async function quoteAudio(scope: ProjectScope, client: string, draft: AudioDraft, signal: AbortSignal) {
  const input = draft.quoteInput;
  const quote = await gatewayRoutingPreview<AudioQuote>(`/v1/quotes/scoped?${scopeWithClient(scope, client)}`, {
    method: "POST", cache: "no-store", redirect: "error", signal,
    headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
  });
  const returned = quote?.input;
  if (typeof quote?.id !== "string" || !quote.id || quote.currency !== "USD"
    || !Number.isFinite(Date.parse(quote.expires_at ?? "")) || !Array.isArray(quote.candidates)
    || returned?.model !== input.model || returned.max_total_usd_nanos !== input.max_total_usd_nanos
    || returned.workload?.kind !== "inference" || returned.workload.operation !== input.workload.operation
    || returned.workload.units !== input.workload.units || returned.operation?.kind !== input.operation.kind
    || returned.operation?.output?.format !== input.operation.output?.format
    || returned.operation?.speech_voice !== input.operation.speech_voice
    || JSON.stringify(returned.workload.timestamp_granularities ?? []) !== JSON.stringify(input.workload.timestamp_granularities ?? [])
    || JSON.stringify(selectedAssetIds(returned.operation)) !== JSON.stringify(selectedAssetIds(input.operation))) {
    throw new ApiError(502, "audio_quote_invalid", "The gateway returned a quote for a different audio workload.");
  }
  const selected = quote.candidates.find((candidate) => candidate?.offer_id === quote.selected_offer_id);
  if (quote.selected_offer_id && (!selected || selected.reason !== "eligible" || selected.estimated_usd_nanos == null
    || !Number.isSafeInteger(selected.estimated_usd_nanos) || selected.estimated_usd_nanos < 0
    || selected.estimated_usd_nanos > input.max_total_usd_nanos)) {
    throw new ApiError(502, "audio_quote_invalid", "The selected audio offer does not have an estimate within the reviewed cap.");
  }
  return quote;
}

export function audioInferenceBody(draft: AudioDraft, quote: AudioQuote) {
  return { model: draft.quoteInput.model, quote_id: quote.id, max_total_usd_nanos: draft.quoteInput.max_total_usd_nanos, input: draft.input };
}

async function checkedReceipt(response: Response, scope: ProjectScope, recovered: boolean) {
  const value = await response.json() as AudioReceipt;
  const location = response.headers.get("Location");
  const header = response.headers.get("TokenCraft-Request-Id");
  const path = `/v1/requests/${value?.id}`;
  const scoped = `${path}?${new URLSearchParams({ account_id: scope.account_id, project_id: scope.project_id })}`;
  if (!value || !retrievalId.test(value.id) || value.project_id !== scope.project_id
    || value.status_url !== (recovered ? scoped : path)
    || (header !== null && header !== value.id) || (location !== null && location !== value.status_url)) {
    throw new ApiError(502, "audio_receipt_invalid", "The gateway did not return a matching audio receipt.");
  }
  return value.id;
}

export async function submitAudio(scope: ProjectScope, client: string, body: ReturnType<typeof audioInferenceBody>, key: string, signal: AbortSignal) {
  const response = await gatewayResponse(`/v1/inference?${new URLSearchParams(scope)}`, {
    method: "POST", cache: "no-store", redirect: "error", signal, body: JSON.stringify(body),
    headers: { ...headers(client), "X-TokenCraft-App-Ref": app, "Idempotency-Key": key, "Content-Type": "application/json" },
  });
  if (response.status !== 202 && response.status !== 200) throw new ApiError(502, "audio_receipt_invalid", "The admission acknowledgement is unavailable.");
  return checkedReceipt(response, scope, false);
}

export async function lookupAudio(scope: ProjectScope, key: string, signal: AbortSignal) {
  const lookup = await lookupGatewayReceipt(`/v1/requests/receipt?${new URLSearchParams(scope)}`, key, signal);
  if (lookup.state !== "found") return lookup;
  return { state: "found" as const, id: await checkedReceipt(lookup.response, scope, true) };
}

export async function audioStatus(scope: ProjectScope, client: string, id: string, signal: AbortSignal, validator: string | null) {
  const response = await gatewayResponse(`/v1/requests/${encodeURIComponent(id)}?${new URLSearchParams(scope)}`, {
    cache: "no-store", redirect: "error", signal, headers: { ...headers(client), ...(validator && { "If-None-Match": validator }) },
  });
  const data = response.status === 304 ? null : await response.json() as AudioRequest;
  if (response.status !== 304 && (!data || data.id !== id || data.project_id !== scope.project_id
    || (data.client_ref ?? "") !== client || !states.has(data.status) || data.app_ref !== app
    || data.quote?.input?.workload?.kind !== "inference"
    || !["speech_synthesis", "transcription"].includes(data.quote.input.workload.operation))) {
    throw new ApiError(404, "audio_receipt_unavailable", "This receipt does not identify an Audio Playground request in the selected scope.");
  }
  const delay = !data ? undefined : data.status === "queued" || data.status === "running" ? 1500
    : data.status === "awaiting_reconciliation" ? 5000 : data.status === "succeeded" ? 15000 : null;
  return { data, delay, validator: response.headers.get("ETag"), retryAfterMs: parseRetryAfter(response.headers.get("Retry-After")) };
}
