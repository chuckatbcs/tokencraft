import { gatewayRequest, readGatewayWithBackoff, type ProjectScope } from "@/lib/gateway";
import type { UnitPriceCeilings } from "@/lib/unitPriceCeilings";
import type { ChatQuantization } from "@/surfaces/comparison/api";

export type ChatPresetConfig = {
  model: string;
  fallback_models?: string[];
  provider?: PresetProviderRules;
  system_message?: string;
  temperature?: number;
  top_p?: number;
};

export type PresetProviderRules = {
  only?: string[];
  ignore?: string[];
  order?: string[];
  sort?: "price" | "latency" | "throughput" | "balanced";
  quantizations?: ChatQuantization[];
  max_price?: UnitPriceCeilings;
};

export function hasPresetRouting(config: ChatPresetConfig) {
  return Boolean(config.fallback_models?.length || config.provider);
}

export type ChatPreset = {
  slug: string;
  revision: number;
  config: ChatPresetConfig;
  created_at: string;
};

type ChatPresetRestoreReceipt = { preset: ChatPreset; restored_from_revision: number; current_revision: number };

const requestTimeout = 10_000;

function path(scope: ProjectScope, suffix = "", cursor?: { after: string } | { before: string }) {
  const query = new URLSearchParams({ account_id: scope.account_id, ...cursor });
  return `/v1/projects/${encodeURIComponent(scope.project_id)}/presets${suffix}?${query}`;
}

function read<T>(url: string, signal: AbortSignal) {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(requestTimeout)]);
  return readGatewayWithBackoff(() => gatewayRequest<T>(url, { signal: bounded, cache: "no-store" }), {
    backoff: { current: undefined }, expiresAt: performance.now() + requestTimeout, signal: bounded,
  });
}

function write<T>(url: string, method: "POST" | "PUT", body: object, signal: AbortSignal) {
  return gatewayRequest<T>(url, {
    method, body: JSON.stringify(body), headers: { "Content-Type": "application/json" },
    signal: AbortSignal.any([signal, AbortSignal.timeout(requestTimeout)]), cache: "no-store",
  });
}

export const chatPresetsApi = {
  list: (scope: ProjectScope, after: string | undefined, signal: AbortSignal) =>
    read<{ presets: ChatPreset[]; next_after: string | null }>(path(scope, "", after ? { after } : undefined), signal),
  get: (scope: ProjectScope, slug: string, revision: number | undefined, signal: AbortSignal) =>
    read<ChatPreset>(path(scope, `/${encodeURIComponent(slug)}${revision === undefined ? "" : `/versions/${revision}`}`), signal),
  versions: (scope: ProjectScope, slug: string, before: number | undefined, signal: AbortSignal) =>
    read<{ versions: ChatPreset[]; next_before: number | null }>(
      path(scope, `/${encodeURIComponent(slug)}/versions`, before === undefined ? undefined : { before: String(before) }), signal,
    ),
  create: (scope: ProjectScope, slug: string, config: ChatPresetConfig, signal: AbortSignal) =>
    write<ChatPreset>(path(scope), "POST", { slug, config }, signal),
  update: (scope: ProjectScope, preset: ChatPreset, config: ChatPresetConfig, signal: AbortSignal) =>
    write<ChatPreset>(path(scope, `/${encodeURIComponent(preset.slug)}`), "PUT", { expected_revision: preset.revision, config }, signal),
  restore: (scope: ProjectScope, slug: string, source: number, expected: number, signal: AbortSignal) =>
    write<ChatPresetRestoreReceipt>(path(scope, `/${encodeURIComponent(slug)}/versions/${source}/restore`),
      "POST", { expected_revision: expected }, signal),
};

export function chatPresetAlias(slug: string, revision?: number) {
  return `@preset/${slug}${revision === undefined ? "" : `@${revision}`}`;
}
