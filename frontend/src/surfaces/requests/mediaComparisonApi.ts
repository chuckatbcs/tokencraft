import { ApiError } from "@/lib/api";
import { parseRetentionDeadline } from "@/lib/deadline";
import { gatewayRequest, gatewayResponse, withProject, type ProjectScope } from "@/lib/gateway";
import { parseRetryAfter } from "@/lib/retryAfter";
import type { ProviderResult, Quote, Trace } from "@/surfaces/comparison/api";

export const mediaKinds = { image: "Image", video: "Video", audio: "Audio" } as const;
export type MediaKind = keyof typeof mediaKinds;
export const receiptId = /^req_[0-9a-hjkmnp-tv-z]{26}$/;
export function mediaComparisonStorageKey(actor: string, scope: ProjectScope, client: string | null) {
  return `tokencraft.media-comparison/v1/${JSON.stringify([actor, scope.account_id, scope.project_id, client])}`;
}

export function stageMediaComparison(actor: string, scope: ProjectScope, client: string | null, ids: string[]) {
  if (ids.length < 2 || ids.length > 4 || !ids.every((id) => receiptId.test(id)) || new Set(ids).size !== ids.length) return false;
  try {
    sessionStorage.setItem(mediaComparisonStorageKey(actor, scope, client), JSON.stringify(ids));
    return true;
  } catch { return false; }
}
export type MediaReceipt = Pick<Trace, "status" | "provider" | "supplier_settlement" | "content_removed_at" | "client_ref"> & {
  id: string; project_id: string; active_model?: string; active_estimated_usd_nanos?: number;
  quote: Omit<Quote, "input"> & { input: { model: string; workload: { kind: string; operation?: string; aspect_ratios?: string[] };
    operation?: { kind: string; features?: string[]; assets?: unknown[]; output?: { dimensions?: { width: number; height: number }; format?: string } } } };
  upstream?: (NonNullable<Trace["upstream"]> & { result_observed_at?: string }) | null;
  events: { kind: string; at: string }[];
};
type MediaHistoryFilter = { model?: string; provider?: string; after?: string };
type HistoryPage = { requests: MediaReceipt[]; next_after: string | null };
export type MediaFile = { contentType: string; reference: { slot: number; byte_length: number; sha256: string };
  width?: number; height?: number; duration?: number; sampleRate?: number; channels?: number };
export type RetainedMedia = { files: MediaFile[]; deadline: number; archived?: boolean };
export type MediaRun = { receipt: MediaReceipt; kind: MediaKind; media?: RetainedMedia; archiveAvailable?: boolean; unavailable?: string };
type Content = { phase: string; archive_at?: string; expires_at?: string; input?: { prompt?: unknown }; result?: ProviderResult["result"] };
type MediaCandidate = NonNullable<MediaReceipt["quote"]["candidates"]>[number];
const types: Record<MediaKind, Set<string>> = {
  image: new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]),
  video: new Set(["video/mp4", "video/webm", "video/quicktime"]),
  audio: new Set(["audio/wav", "audio/mpeg", "audio/flac", "audio/ogg"]),
};

export function mediaKind(receipt: MediaReceipt): MediaKind | undefined {
  const workload = receipt.quote?.input?.workload;
  if (!workload) return;
  if (Object.hasOwn(mediaKinds, workload.kind)) return workload.kind as MediaKind;
  if (workload.kind === "inference" && workload.operation === "speech_synthesis") return "audio";
  const features = receipt.quote.input.operation?.features ?? [];
  if (features.includes("image_output") && !features.includes("audio_output")) return "image";
  if (features.includes("audio_output") && !features.includes("image_output")) return "audio";
}

export function modelOf(receipt: MediaReceipt) {
  return receipt.active_model ?? receipt.quote.resolved_model ?? receipt.quote.input.model;
}

export function eventAt(receipt: MediaReceipt, kind: string) {
  return receipt.events.find((event) => event.kind === kind)?.at;
}

function interval(start?: string, end?: string) {
  const elapsed = Date.parse(end ?? "") - Date.parse(start ?? "");
  return Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : undefined;
}

const nanos = (value: string | undefined) => typeof value === "string" && /^\d+$/.test(value) ? value : undefined;
export function mediaMetrics(receipt: MediaReceipt) {
  const selected: MediaCandidate | undefined = receipt.quote.candidates.find(({ offer_id }) => offer_id === receipt.quote.selected_offer_id);
  const estimate = receipt.active_estimated_usd_nanos ?? selected?.estimated_usd_nanos;
  return {
    elapsed: interval(eventAt(receipt, "accepted"), eventAt(receipt, "provider_completed")),
    observation: interval(eventAt(receipt, "provider_submit_started"), receipt.upstream?.result_observed_at),
    estimate: estimate != null && Number.isSafeInteger(estimate) && estimate >= 0 ? String(estimate) : undefined,
    reported: nanos(receipt.upstream?.reported_usd_nanos ?? undefined),
    settled: nanos(receipt.supplier_settlement?.amount_usd_nanos),
    applied: selected?.applied_output,
  };
}

function file(kind: MediaKind, output: { content_type?: string; artifact?: MediaFile["reference"]; width?: number; height?: number;
  duration_ms?: number; sample_rate_hz?: number; channels?: number }): MediaFile | undefined {
  const artifact = output?.artifact;
  const contentType = output?.content_type;
  if (!artifact || !contentType || !types[kind].has(contentType) || !Number.isInteger(artifact.slot) || artifact.slot < 0 || artifact.slot > 7
      || !Number.isInteger(artifact.byte_length) || artifact.byte_length < 1 || artifact.byte_length > 8 * 1_024 * 1_024
      || !/^[0-9a-f]{64}$/.test(artifact.sha256)) return;
  return { contentType, reference: artifact, width: output.width, height: output.height, duration: output.duration_ms,
    sampleRate: output.sample_rate_hz, channels: output.channels };
}

function files(kind: MediaKind, result: ProviderResult["result"] | undefined) {
  if (!result || typeof result !== "object") return [];
  const outputs = kind === "image" && "images" in result && Array.isArray(result.images) ? result.images.slice(0, 8)
    : kind === "video" && "video" in result ? [result.video] : kind === "audio" && "audio" in result ? [result.audio] : [];
  return outputs.flatMap((output) => { const verified = file(kind, output); return verified ? [verified] : []; });
}

function validScope(row: MediaReceipt, scope: ProjectScope, client: string | null) {
  return row?.project_id === scope.project_id && typeof row.id === "string" && receiptId.test(row.id)
    && (!client || row.client_ref === client) && Array.isArray(row.events) && Array.isArray(row.quote?.candidates);
}

function endpoint(id: string, scope: ProjectScope, suffix = "") {
  return withProject(`/v1/requests/${encodeURIComponent(id)}${suffix}`, scope.project_id, scope.account_id);
}

export function mediaArtifactPath(scope: ProjectScope, id: string, artifact: MediaFile, archived: boolean) {
  return endpoint(id, scope, `${archived ? "/content" : ""}/artifacts/${artifact.reference.slot}`);
}

export async function listMediaHistory(scope: ProjectScope, client: string | null, filter: MediaHistoryFilter, signal: AbortSignal) {
  const params = new URLSearchParams({ ...scope, status: "succeeded", ...(client && { client_ref: client }) });
  for (const [key, value] of Object.entries(filter)) if (value) params.set(key, value);
  const data = await gatewayRequest<HistoryPage>(`/v1/requests?${params}`, { cache: "no-store", redirect: "error", signal });
  if (!Array.isArray(data?.requests) || data.requests.some((row) => !validScope(row, scope, client))
      || (data.next_after !== null && !receiptId.test(data.next_after))) {
    throw new ApiError(502, "media_history_invalid", "The gateway did not return matching request history.");
  }
  return { next: data.next_after, rows: data.requests.filter((row) => row.status === "succeeded" && !row.content_removed_at && mediaKind(row)) };
}

export async function readMediaRun(scope: ProjectScope, client: string | null, id: string, signal: AbortSignal, validator: string | null, previous?: MediaRun) {
  const options = { cache: "no-store", redirect: "error", signal } as const;
  const response = await gatewayResponse(endpoint(id, scope), { ...options, headers: validator ? { "If-None-Match": validator } : undefined });
  const receipt = response.status === 304 ? previous?.receipt : await response.json() as MediaReceipt;
  const info = { validator: response.headers.get("ETag"), delay: 15_000, retryAfterMs: parseRetryAfter(response.headers.get("Retry-After")) };
  if (!receipt || receipt.id !== id || !validScope(receipt, scope, client)) {
    throw new ApiError(404, "media_receipt_mismatch", "This receipt is unavailable in the selected scope.");
  }
  const kind = mediaKind(receipt);
  if (!kind || receipt.status !== "succeeded" || receipt.content_removed_at) {
    throw new ApiError(404, "media_receipt_unavailable", "This receipt does not have a completed image, video, or audio run available in this project.");
  }
  if (response.status === 304 && previous?.media && previous.media.deadline > Date.now()) return { data: null, ...info };
  const cutoff = parseRetentionDeadline(receipt.upstream?.result_expires_at);
  if (cutoff > Date.now()) {
    try {
      const payload = await gatewayRequest<ProviderResult & { request_id?: string }>(endpoint(id, scope, "/result"), options);
      const deadline = Math.min(cutoff, parseRetentionDeadline(payload.expires_at));
      if (payload.request_id !== undefined && payload.request_id !== id) throw new ApiError(404, "media_result_mismatch", "The retained result did not match the selected receipt.");
      const verified = files(kind, payload.result);
      if (deadline > Date.now()) {
        const data: MediaRun = verified.length ? { receipt, kind, media: { deadline, files: verified } }
          : { receipt, kind, unavailable: "This result has no verified media artifact available for comparison." };
        return { data, ...info };
      }
    } catch (failure) {
      if (!(failure instanceof ApiError) || ![404, 410].includes(failure.status) || failure.code === "media_result_mismatch") throw failure;
    }
  }
  const content = await gatewayRequest<Content>(`${endpoint(id, scope, "/content")}&metadata_only=true`, options)
    .catch((failure: unknown) => { if (failure instanceof ApiError && failure.status === 404) return null; throw failure; });
  const archiveAvailable = content?.phase === "archived" && parseRetentionDeadline(content.expires_at) > Date.now();
  const data: MediaRun = { receipt, kind, archiveAvailable, unavailable: archiveAvailable ? undefined : "Retained media is unavailable or expired." };
  return { data, ...info };
}

export async function retrieveMediaArchive(scope: ProjectScope, id: string, kind: MediaKind, signal: AbortSignal): Promise<RetainedMedia> {
  const content = await gatewayRequest<Content>(endpoint(id, scope, "/content/retrieve"), { method: "POST", cache: "no-store", redirect: "error", signal });
  const deadline = parseRetentionDeadline(content.expires_at);
  const verified = files(kind, content.result);
  if (content.phase !== "archived" || deadline <= Date.now() || !verified.length) throw new Error("The archive has no verified media for comparison.");
  return { files: verified, deadline, archived: true };
}

export async function readMediaPrompt(scope: ProjectScope, id: string, signal: AbortSignal) {
  const content = await gatewayRequest<Content>(endpoint(id, scope, "/content"), { cache: "no-store", redirect: "error", signal });
  const deadline = Math.min(parseRetentionDeadline(content.archive_at), parseRetentionDeadline(content.expires_at));
  const text = content.input?.prompt;
  if (content.phase !== "available" || deadline <= Date.now() || typeof text !== "string" || !text.trim()) return null;
  return { text, deadline };
}
