import { gatewayRequest, readGatewayWithBackoff, type ProjectScope } from "@/lib/gateway";

export type CatalogWatchPreferences = { added_models: boolean; alias_promotions: boolean };
type Settings = { revision: number; preferences: CatalogWatchPreferences; read_through: number | null };
type Head = { sequence: number; observed_at: string; baseline: boolean };
type Status = "unconfigured" | "awaiting_publication" | "publication_mismatch" | "ready";

export type CatalogWatchRelease = {
  sequence: number;
  previous_sequence: number;
  observed_at: string;
  added_models: string[];
  alias_promotions: { alias: string; model: string }[];
  unread: boolean;
};

export type CatalogWatchPage = ProjectScope & {
  status: Status;
  channel: string | null;
  latest: Head | null;
  settings: Settings;
  releases: CatalogWatchRelease[];
  next_before: number | null;
};

export type WatchUpdate = {
  channel: string;
  expected_revision: number;
  preferences: CatalogWatchPreferences;
  mark_read_through?: number;
};

const catalogId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const states: readonly Status[] = ["unconfigured", "awaiting_publication", "publication_mismatch", "ready"];

function sequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2_147_483_647;
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && catalogId.exec(value)?.[0] === value;
}

function instant(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function settingsValid(value: Settings | undefined) {
  return (value?.revision === 0 || sequence(value?.revision))
    && (value?.read_through === null || sequence(value?.read_through))
    && typeof value?.preferences?.added_models === "boolean" && typeof value.preferences.alias_promotions === "boolean";
}

function belongsTo(value: ProjectScope | undefined, scope: ProjectScope) {
  return value?.account_id === scope.account_id && value.project_id === scope.project_id;
}

function releaseValid(value: CatalogWatchRelease, settings: Settings, through: number) {
  return value && sequence(value.sequence) && value.sequence <= through
    && sequence(value.previous_sequence) && value.previous_sequence < value.sequence && instant(value.observed_at)
    && value.unread === (settings.read_through === null || value.sequence > settings.read_through)
    && Array.isArray(value.added_models) && value.added_models.length <= 64 && value.added_models.every(identifier)
    && Array.isArray(value.alias_promotions) && value.alias_promotions.length <= 64
    && value.alias_promotions.every(entry => entry && identifier(entry.alias) && identifier(entry.model) && entry.alias !== entry.model)
    && (value.added_models.length === 0 || settings.preferences.added_models)
    && (value.alias_promotions.length === 0 || settings.preferences.alias_promotions);
}

function watchPath(scope: ProjectScope, before?: number) {
  const query = new URLSearchParams({ account_id: scope.account_id });
  if (before !== undefined) query.set("before", String(before));
  return `/v1/projects/${encodeURIComponent(scope.project_id)}/catalog-watch?${query}`;
}

export async function readCatalogWatch(scope: ProjectScope, abort: AbortSignal, before?: number) {
  const expiresAt = performance.now() + 10_000;
  const signal = AbortSignal.any([abort, AbortSignal.timeout(10_000)]);
  const page = await readGatewayWithBackoff(
    () => gatewayRequest<CatalogWatchPage>(watchPath(scope, before), { signal, cache: "no-store", redirect: "error" }),
    { signal, expiresAt, backoff: { current: undefined } },
  );
  if (!belongsTo(page, scope) || !states.includes(page.status) || !settingsValid(page.settings)
    || !Array.isArray(page.releases) || page.releases.length > 12
    || (page.status === "unconfigured" ? page.channel !== null : !identifier(page.channel))) {
    throw new Error("The gateway returned an invalid catalog watch for this project.");
  }
  if (page.status === "ready") {
    const latest = page.latest;
    if (!latest || !sequence(latest.sequence) || !instant(latest.observed_at) || typeof latest.baseline !== "boolean"
      || (page.next_before !== null && (!sequence(page.next_before) || page.next_before > latest.sequence
        || (before !== undefined && page.next_before >= before)))
      || !page.releases.every((release, index) => releaseValid(release, page.settings, latest.sequence)
        && (before === undefined || release.sequence < before)
        && (index === 0 || page.releases[index - 1].sequence > release.sequence))) {
      throw new Error("The gateway returned inconsistent catalog publication evidence.");
    }
  } else if (page.latest !== null || page.releases.length || page.next_before !== null) {
    throw new Error("The gateway returned changes without an observed publication.");
  }
  return page;
}

export async function writeCatalogWatch(scope: ProjectScope, input: WatchUpdate, abort: AbortSignal) {
  const view = await gatewayRequest<ProjectScope & { channel: string; settings: Settings }>(watchPath(scope), {
    method: "PUT", cache: "no-store", redirect: "error", body: JSON.stringify(input),
    headers: { "Content-Type": "application/json" }, signal: AbortSignal.any([abort, AbortSignal.timeout(12_000)]),
  });
  if (!belongsTo(view, scope) || view.channel !== input.channel || !settingsValid(view.settings)
    || view.settings.revision < input.expected_revision
    || view.settings.preferences.added_models !== input.preferences.added_models
    || view.settings.preferences.alias_promotions !== input.preferences.alias_promotions
    || (input.mark_read_through !== undefined && (view.settings.read_through ?? 0) < input.mark_read_through)) {
    throw new Error("The saved catalog watch could not be verified.");
  }
  return view.settings;
}
