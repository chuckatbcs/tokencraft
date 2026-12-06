import { ApiError } from "@/lib/api";
import { gatewayResponse, type ProjectScope } from "@/lib/gateway";
import { parseRetryAfter } from "@/lib/retryAfter";
import { statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import { type ProviderVideo, type Trace } from "@/surfaces/comparison/api";

export type VideoJob = {
  id: string;
  project_id: string;
  model: string;
  provider: string;
  created: number;
  status: Trace["status"];
  client_ref: string | null;
  app_ref: string | null;
  operation?: "text_to_video" | "image_to_video";
  duration_seconds: number;
  resolution: string;
  requested_aspect_ratio: string;
  applied_aspect_ratio?: string;
  requested_seed?: number;
  estimated_usd_nanos?: string;
  provider_reported_usd_nanos?: string;
  provider_charge?: NonNullable<Trace["upstream"]>["provider_charge"];
  supplier_settlement?: Trace["supplier_settlement"];
  cost_state: Trace["cost_state"];
  error_code?: string;
};

export type VideoDetail = VideoJob & {
  content_status?: "available" | "unavailable";
  video?: ProviderVideo;
  expires_at?: string;
};

export type VideoPage = { videos: VideoJob[]; next_after: string | null };
export const videoRequestId = /^req_[0-9a-hjkmnp-tv-z]{26}$/;
export const operationLabel = { text_to_video: "Text to video", image_to_video: "Image to video" };

export function validVideoJob(row: VideoJob, project: string, client?: string) {
  return Boolean(row && videoRequestId.test(row.id) && row.project_id === project
    && (client === undefined || row.client_ref === client)
    && Number.isSafeInteger(row.created) && Math.abs(row.created) <= 8.64e12
    && typeof row.model === "string" && typeof row.provider === "string"
    && Object.hasOwn(statusNames, row.status));
}

export function videoJobPath(scope: ProjectScope, id: string, client?: string, content = false) {
  const query = new URLSearchParams(scope);
  if (client) query.set("client_ref", client);
  return `/v1/videos/${encodeURIComponent(id)}${content ? "/content" : ""}?${query}`;
}

export async function readVideoJob(scope: ProjectScope, id: string, signal: AbortSignal, validator: string | null, client?: string | null) {
  const response = await gatewayResponse(videoJobPath(scope, id, client ?? undefined), {
    signal, redirect: "error", cache: "no-store", headers: validator ? { "If-None-Match": validator } : undefined,
  });
  const retryAfterMs = parseRetryAfter(response.headers.get("Retry-After"));
  if (response.status === 304) return { data: null, validator, retryAfterMs };
  const data = await response.json() as VideoDetail;
  if (!validVideoJob(data, scope.project_id, client ?? undefined) || data.id !== id
      || (client === null && data.client_ref !== null)) {
    throw new ApiError(422, "video_scope_mismatch", "The gateway did not return the requested video receipt.");
  }
  const delay = data.status === "queued" || data.status === "running" ? 1_000
    : data.status === "awaiting_reconciliation" ? 5_000 : 15_000;
  return { data, validator: response.headers.get("ETag"), delay, retryAfterMs };
}
