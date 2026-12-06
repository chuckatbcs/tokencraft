import { gatewayRequest, isProviderId, withProject, type ProjectScope } from "@/lib/gateway";
import { ApiError } from "@/lib/api";
import { assuranceStatusLabels, isRetentionTier, retentionTierFor, validProviderAssurance,
  type AssuranceStatus, type DataHandling, type DataRequirements, type RetentionTier } from "@/lib/routing-policy";
import { serviceTierLabels, type ServiceTier } from "@/lib/service-tier";

export const adapters = { mock: "Fixture", openai_compatible_chat: "Chat connector", connector_queue: "Queued connector" } as const;
export const policyLabels = {
  no_requirements: "No data policy limits",
  meets_requirements: "Meets data policy",
  region_unmet: "Region requirement unmet",
  retention_unmet: "Retention requirement unmet",
  retention_purpose_unmet: "Retention-purpose requirement unmet",
  training_unmet: "No-training requirement unmet",
  assurance_unmet: "Current assurance requirement unmet",
} as const;

export type DirectoryOffer = {
  offer_id: string;
  model: string;
  provider: string;
  adapter: keyof typeof adapters;
  service_tier: ServiceTier;
  consumer_funding_required: boolean;
  data_handling?: DataHandling;
  retention_tier?: RetentionTier;
  assurance_status?: AssuranceStatus;
  data_policy: keyof typeof policyLabels;
};

export type DirectorySnapshot = ProjectScope & {
  client_ref: string | null;
  catalog_revision: string;
  cell_processing_regions?: string[];
  data_requirements: DataRequirements;
  offers: DirectoryOffer[];
};

const regionPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const identifier = /^[A-Za-z0-9_./:-]{1,160}$/;

function validRegions(regions: unknown, allowEmpty = false) {
  return Array.isArray(regions) && (allowEmpty || regions.length > 0) && regions.length <= 16
    && regions.every((value) => typeof value === "string" && value.length >= 2 && value.length <= 32 && regionPattern.test(value))
    && new Set(regions).size === regions.length;
}

function validSeconds(value: number | undefined) {
  return value === undefined || Number.isSafeInteger(value) && value >= 0 && value <= 4_294_967_295;
}

function validOffer(offer: DirectoryOffer) {
  if (!offer || typeof offer.offer_id !== "string" || !identifier.test(offer.offer_id) || typeof offer.model !== "string"
      || !identifier.test(offer.model) || !isProviderId(offer.provider) || !Object.hasOwn(adapters, offer.adapter)
      || !Object.hasOwn(serviceTierLabels, offer.service_tier) || !Object.hasOwn(policyLabels, offer.data_policy)
      || typeof offer.consumer_funding_required !== "boolean") return false;
  const data = offer.data_handling;
  if (offer.retention_tier !== undefined && (!isRetentionTier(offer.retention_tier)
      || offer.retention_tier !== retentionTierFor(data))) return false;
  if (offer.assurance_status !== undefined && (!Object.hasOwn(assuranceStatusLabels, offer.assurance_status)
      || (offer.assurance_status === "missing") !== (data?.assurance === undefined))) return false;
  return data === undefined || Boolean(data && typeof data === "object"
    && (data.processing_regions !== undefined || data.retention_seconds !== undefined || data.training_use !== undefined)
    && (data.training_use === undefined || data.training_use === "allowed" || data.training_use === "not_allowed")
    && validSeconds(data.retention_seconds)
    && (data.retention_purpose === undefined || retentionTierFor(data) !== "unknown")
    && (data.assurance === undefined || validProviderAssurance(data.assurance))
    && (data.processing_regions === undefined || validRegions(data.processing_regions)));
}

export async function readProviderDirectory(scope: ProjectScope, client: string | null, signal: AbortSignal) {
  const path = withProject("/v1/catalog/providers/scoped", scope.project_id, scope.account_id);
  const directory = await gatewayRequest<DirectorySnapshot>(path, { cache: "no-store", redirect: "error", signal });
  signal.throwIfAborted();
  const policy = directory?.data_requirements;
  if (!directory || directory.account_id !== scope.account_id || directory.project_id !== scope.project_id
      || directory.client_ref !== client || typeof directory.catalog_revision !== "string" || !directory.catalog_revision
      || (directory.cell_processing_regions !== undefined && !validRegions(directory.cell_processing_regions))
      || !policy || typeof policy !== "object" || Array.isArray(policy) || !validSeconds(policy.max_retention_seconds)
      || (policy.require_no_training !== undefined && typeof policy.require_no_training !== "boolean")
      || (policy.require_abuse_prevention_only !== undefined && typeof policy.require_abuse_prevention_only !== "boolean")
      || (policy.require_current_assurance !== undefined && typeof policy.require_current_assurance !== "boolean")
      || (policy.allowed_regions !== undefined && !validRegions(policy.allowed_regions, true))
      || !Array.isArray(directory.offers) || !directory.offers.every(validOffer)
      || new Set(directory.offers.map((offer) => offer.offer_id)).size !== directory.offers.length) {
    throw new ApiError(502, "invalid_provider_directory", "The gateway returned provider declarations for a different scope or in an unexpected format.");
  }
  return directory;
}

export function providerDirectoryLink(scope: ProjectScope, offer?: string) {
  const path = withProject(`/dashboard/${encodeURIComponent(scope.account_id)}/providers/data-handling`, scope.project_id);
  return offer ? path + `&${new URLSearchParams({ offer })}` : path;
}

export function retentionLabel(seconds: number | undefined) {
  if (seconds === undefined) return "Unknown";
  if (seconds === 0) return "Zero retention declared";
  for (const [size, unit] of [[86400, "day"], [3600, "hour"], [60, "minute"]] as const) {
    if (seconds % size === 0) {
      const amount = seconds / size;
      return `Up to ${amount.toLocaleString()} ${unit}${amount === 1 ? "" : "s"}`;
    }
  }
  return `Up to ${seconds.toLocaleString()} s`;
}

export function summarizeDeclarations<T>(offers: DirectoryOffer[], select: (offer: DirectoryOffer) => T | undefined, label: (value: T) => string) {
  const unknown = offers.filter((offer) => select(offer) === undefined).length;
  const known = new Set(offers.flatMap((offer) => {
    const value = select(offer);
    return value === undefined ? [] : [label(value)];
  }));
  if (known.size === 0) return "Unknown";
  if (known.size === 1 && unknown === 0) return [...known][0];
  return unknown > 0 ? `Varies · ${unknown} unknown` : "Varies";
}
