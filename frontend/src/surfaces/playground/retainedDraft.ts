import { parseRetentionDeadline, scheduleDeadline } from "@/lib/deadline";
import { gatewayRequest, withProject, type ProjectScope } from "@/lib/gateway";
import { validAnimation, type OutputOptions } from "@/lib/operation";
import type { DataRequirements } from "@/lib/routing-policy";
import type { Trace } from "@/surfaces/comparison/api";
import { parseClientReference } from "@/surfaces/comparison/modelSubmission";
import { validAspectRatio } from "@/surfaces/requests/modelOptions";

const HANDOFF_MS = 30_000;
const DRAFT_MS = 15 * 60_000;

type SourcePhase = "available" | "archived";
type DraftInput =
  | { kind: "image"; prompt: string; count: number; ratio: string; output?: OutputOptions }
  | { kind: "text"; prompt: string; outputTokens: number; minimumInput: number; sampling?: Trace["chat_options"] };

export type RetainedDraft = DraftInput & {
  id: string;
  sourceId: string;
  phase: SourcePhase;
  model: string;
  clientRef: string | null;
  requirements?: DataRequirements;
  until: number;
};

type Staged = { owner: string; scope: ProjectScope; draft: RetainedDraft };
let staged: Staged | undefined;
let cancelHandoff: (() => void) | undefined;

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function only(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= max;
}

function uploadFreePrompt(value: unknown, limit: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && !value.includes("\0")
    && new TextEncoder().encode(value).byteLength <= limit;
}

function imageOutput(value: unknown): OutputOptions | null | undefined {
  if (value === undefined) return undefined;
  if (!record(value) || !only(value, ["format", "quality", "dimensions", "style", "background", "output_compression", "animation"])) return null;
  const { format, quality, dimensions, style, background, output_compression, animation } = value;
  if ((format !== undefined && format !== "png" && format !== "jpeg" && format !== "webp" && format !== "gif")
      || (quality !== undefined && quality !== "low" && quality !== "standard" && quality !== "high")
      || (dimensions !== undefined && (!record(dimensions) || !only(dimensions, ["width", "height"])
         || !integer(dimensions.width, 1, 16384) || !integer(dimensions.height, 1, 16384)))
      || (style !== undefined && (typeof style !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/.test(style)))
      || (background !== undefined && ((background !== "transparent" && background !== "opaque")
          || (format === "jpeg" && background !== "opaque")))
      || (output_compression !== undefined && (!integer(output_compression, 0, 100) || (format !== "jpeg" && format !== "webp")))) return null;
  const size = dimensions && { width: dimensions.width as number, height: dimensions.height as number };
  const timing = record(animation) && only(animation, ["frame_count", "frame_duration_ms"])
    && integer(animation.frame_count, 2, 16) && integer(animation.frame_duration_ms, 20, 2000)
    ? { frame_count: animation.frame_count, frame_duration_ms: animation.frame_duration_ms } : undefined;
  if ((format !== "gif" && animation !== undefined) || (format === "gif"
    && (!timing || !size || !validAnimation(size, timing) || style !== undefined || background !== undefined))) return null;
  return {
    ...(format !== undefined && { format }), ...(quality !== undefined && { quality }),
    ...(size && { dimensions: size }),
    ...(style !== undefined && { style }),
    ...(background !== undefined && { background }),
    ...(output_compression !== undefined && { output_compression }),
    ...(timing && { animation: timing }),
  };
}

function draftInput(source: unknown): DraftInput | undefined {
  if (!record(source)) return;
  if (source.kind === "image") {
    if (!only(source, ["kind", "prompt", "count", "aspect_ratio", "output", "assets"])
        || !uploadFreePrompt(source.prompt, 4000) || !integer(source.count, 1, 8)
        || typeof source.aspect_ratio !== "string" || !validAspectRatio(source.aspect_ratio)
        || (source.assets !== undefined && (!Array.isArray(source.assets) || source.assets.length > 0))) return;
    const output = imageOutput(source.output);
    if (output === null) return;
    return { kind: "image", prompt: source.prompt, count: source.count, ratio: source.aspect_ratio, output };
  }

  if (!only(source, ["messages", "max_tokens", "options", "stream", "parameters", "response_healing"])
      || !Array.isArray(source.messages) || source.messages.length !== 1 || !integer(source.max_tokens, 1, 64000)
      || (source.stream !== undefined && source.stream !== false)
      || (source.response_healing !== undefined && source.response_healing !== false)
      || (source.parameters !== undefined && (!record(source.parameters) || Object.keys(source.parameters).length > 0))) return;
  const [message] = source.messages as unknown[];
  if (!record(message) || !only(message, ["role", "content"]) || message.role !== "user"
      || !uploadFreePrompt(message.content, 5000)) return;
  const options = source.options ?? {};
  if (!record(options) || !only(options, ["temperature", "top_p"])) return;
  const { temperature, top_p } = options;
  if ((temperature !== undefined && (typeof temperature !== "number" || !Number.isFinite(temperature) || temperature < 0 || temperature > 2))
      || (top_p !== undefined && (typeof top_p !== "number" || !Number.isFinite(top_p) || top_p < 0 || top_p > 1))) return;
  return { kind: "text", prompt: message.content, outputTokens: source.max_tokens,
    minimumInput: new TextEncoder().encode(message.content).byteLength + 8,
    sampling: { ...(temperature !== undefined && { temperature }), ...(top_p !== undefined && { top_p }) } };
}

export function retainedDraft(source: unknown, trace: Trace, phase: SourcePhase, cutoff: number): RetainedDraft | undefined {
  if (trace.status !== "succeeded" || trace.content_removed_at || trace.context_compression
      || trace.tool_result_clipping?.truncated_results
      || !/^[A-Za-z0-9_./:-]{1,160}$/.test(trace.model)
      || typeof trace.client_ref !== "string" && trace.client_ref !== null
      || (trace.client_ref !== null && (!trace.client_ref || parseClientReference(trace.client_ref) !== trace.client_ref))
      || !Number.isFinite(cutoff) || cutoff <= Date.now()) return;
  const input = draftInput(source);
  if (!input) return;
  const data = trace.routing?.data_requirements;
  const regions = data?.allowed_regions;
  const maxRetention = data?.max_retention_seconds;
  const noTraining = data?.require_no_training === true;
  const abuseOnly = data?.require_abuse_prevention_only === true;
  const assurance = data?.require_current_assurance === true;
  if ((regions !== undefined && (!Array.isArray(regions) || regions.length < 1 || regions.length > 16
      || regions.some((region) => typeof region !== "string" || !/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(region) || region.length > 32)))
      || (maxRetention !== undefined && !integer(maxRetention, 0, 4_294_967_295))) return;
  return { ...input, id: trace.id, sourceId: trace.id, phase, model: trace.model, clientRef: trace.client_ref,
    until: Math.min(cutoff, Date.now() + DRAFT_MS),
    requirements: regions !== undefined || maxRetention !== undefined || noTraining || abuseOnly || assurance ? {
      allowed_regions: regions?.slice(), max_retention_seconds: maxRetention,
      ...(noTraining && { require_no_training: true }),
      ...(abuseOnly && { require_abuse_prevention_only: true }),
      ...(assurance && { require_current_assurance: true }),
    } : undefined };
}

export function clearRetainedHandoff() {
  staged = undefined;
  cancelHandoff?.();
  cancelHandoff = undefined;
}

export function stageRetainedDraft(owner: string, scope: ProjectScope, draft: RetainedDraft) {
  clearRetainedHandoff();
  if (draft.until <= Date.now()) return false;
  staged = { owner, scope, draft: { ...draft, id: crypto.randomUUID() } };
  cancelHandoff = scheduleDeadline(Math.min(draft.until, Date.now() + HANDOFF_MS), clearRetainedHandoff);
  return true;
}

export function discardUnscopedHandoff(owner: string | undefined, scope?: ProjectScope) {
  if (staged && (staged.owner !== owner || staged.scope.account_id !== scope?.account_id
      || staged.scope.project_id !== scope?.project_id)) clearRetainedHandoff();
}

export function takeRetainedDraft(owner: string, scope: ProjectScope, boundClient: string | null) {
  discardUnscopedHandoff(owner, scope);
  const draft = staged?.draft;
  clearRetainedHandoff();
  if (draft && draft.until > Date.now() && (boundClient === null || boundClient === draft.clientRef)) return draft;
}

export async function confirmRetainedDraft(scope: ProjectScope, draft: RetainedDraft, parent: AbortSignal): Promise<number> {
  const path = withProject(`/v1/requests/${encodeURIComponent(draft.sourceId)}/content`, scope.project_id, scope.account_id);
  const signal = AbortSignal.any([parent, AbortSignal.timeout(10_000)]);
  const result = await gatewayRequest<{ phase: string; archive_at: string | null; expires_at: string | null }>(
    `${path}&metadata_only=true`, { cache: "no-store", signal },
  );
  signal.throwIfAborted();
  const until = Math.min(draft.until, parseRetentionDeadline(draft.phase === "available" ? result.archive_at : result.expires_at));
  if (result.phase !== draft.phase || until <= Date.now()) throw new Error("The retained input is no longer available for this draft.");
  return until;
}

/** Check that a fresh quote can really preserve all displayed image settings. */
export function matchingImageOutput(expected: OutputOptions, actual?: OutputOptions): boolean {
  return (expected.format === undefined || expected.format === actual?.format)
    && (expected.quality === undefined || expected.quality === actual?.quality)
    && (expected.style === undefined || expected.style === actual?.style)
    && (expected.background === undefined || expected.background === actual?.background)
    && (expected.output_compression === undefined || expected.output_compression === actual?.output_compression)
    && (expected.animation === undefined || (expected.animation.frame_count === actual?.animation?.frame_count
      && expected.animation.frame_duration_ms === actual.animation.frame_duration_ms))
    && (expected.dimensions === undefined || (expected.dimensions.width === actual?.dimensions?.width
      && expected.dimensions.height === actual.dimensions.height));
}
