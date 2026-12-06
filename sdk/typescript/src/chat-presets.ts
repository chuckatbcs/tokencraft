import { hasIdPrefix } from "./http.js";
import type { ChatProviderRouting } from "./compatible-chat.js";

export type ChatPresetProviderRouting = Pick<ChatProviderRouting, "only" | "ignore" | "order" | "quantizations" | "max_price"> & {
  sort?: Exclude<ChatProviderRouting["sort"], "tool_quality">;
};

export type ChatPresetConfig = {
  model: string;
  fallback_models?: string[];
  provider?: ChatPresetProviderRouting;
  system_message?: string;
  temperature?: number;
  top_p?: number;
};

export type ChatPreset = { slug: string; revision: number; config: ChatPresetConfig; created_at: string };
export type ChatPresetPage = { presets: ChatPreset[]; next_after: string | null };
export type ChatPresetVersionPage = { versions: ChatPreset[]; next_before: number | null };

export function validPresetSlug(slug: string) {
  return typeof slug === "string" && slug.length <= 48 && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug);
}

export function validPresetRevision(revision: number) {
  return Number.isSafeInteger(revision) && revision > 0;
}

/** Use a revision when sending an Idempotency-Key on a compatible chat route. */
export function chatPresetAlias(slug: string, revision?: number): string {
  if (!validPresetSlug(slug) || (revision !== undefined && !validPresetRevision(revision))) {
    throw new TypeError("Supply a valid chat preset slug and revision.");
  }
  return `@preset/${slug}${revision === undefined ? "" : `@${revision}`}`;
}

export function presetPath(projectId: string, slug?: string) {
  if (!hasIdPrefix(projectId, "proj_") || (slug !== undefined && !validPresetSlug(slug))) {
    throw new TypeError("Supply a valid TokenCraft project ID and preset slug.");
  }
  return `v1/projects/${projectId}/presets${slug === undefined ? "" : `/${slug}`}`;
}

export function managedPresetPath(slug?: string) {
  if (slug !== undefined && !validPresetSlug(slug)) throw new TypeError("Supply a valid preset slug.");
  return slug === undefined ? "v1/management/presets" : `v1/management/presets/${slug}`;
}
