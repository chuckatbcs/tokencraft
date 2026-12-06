import type { Provider } from "./gateway";
import type { OperationKind, OutputOptions } from "./operation";

export const policyRequestTimeoutMs = 10_000;

export type PolicySource =
  | "request" | "model_default" | "organization_default" | "project_default"
  | "organization_limit" | "project_limit" | "organization_offer" | "project_offer";

export type PolicySetting<T = number> = { value: T; source: PolicySource };

export const policySources: Record<PolicySource, string> = {
  request: "Request",
  model_default: "Model default",
  organization_default: "Organization default",
  project_default: "Project default",
  organization_limit: "Organization limit",
  project_limit: "Project limit",
  organization_offer: "Organization offer limit",
  project_offer: "Project offer limit",
};

export type RouteRanking = "price" | "recent_reliability" | "cost_per_completion";

export const routeRankingNames: Record<RouteRanking, string> = {
  price: "Lowest estimated cost",
  recent_reliability: "Recent queue reliability",
  cost_per_completion: "Settled cost per completion",
};

export const chatProviderSortNames = {
  price: "Lowest estimated cost",
  latency: "Recent first-output latency (p90)",
  throughput: "Recent output throughput (p10)",
  balanced: "Balanced price and performance",
} as const;
export type ChatProviderSort = keyof typeof chatProviderSortNames;
export const chatProviderSortSources = {
  project_default: "Project default",
  project_requirement: "Required by project",
  request_preference: "Request preference took precedence",
} as const;
export type ProjectChatRouting = { sort: ChatProviderSort; enforce: boolean };
export type ProjectChatSortDecision = { sort: ChatProviderSort; source: keyof typeof chatProviderSortSources };

export function isChatProviderSort(value: unknown): value is ChatProviderSort {
  return typeof value === "string" && Object.hasOwn(chatProviderSortNames, value);
}

export type DataRequirements = {
  allowed_regions?: string[];
  max_retention_seconds?: number;
  require_no_training?: boolean;
  require_abuse_prevention_only?: boolean;
  require_current_assurance?: boolean;
};

export type TrainingUse = "allowed" | "not_allowed";
export type RetentionPurpose = "abuse_prevention_only" | "general_purpose";
export const retentionTierLabels = {
  zero: "Zero retention declared",
  abuse_prevention_only: "Abuse prevention only",
  general_purpose: "General-purpose retention",
  unknown: "Retention purpose unknown",
} as const;
export type RetentionTier = keyof typeof retentionTierLabels;

export const assuranceStatusLabels = {
  missing: "No review recorded", current: "Current review", expired: "Review expired", withdrawn: "Review withdrawn",
} as const;
export type AssuranceStatus = keyof typeof assuranceStatusLabels;
export const reviewedDataFieldLabels = { processing_regions: "Processing regions", retention: "Retention", training: "Training use" } as const;
export type ProviderAssurance = {
  reviewed_on: string;
  expires_on: string;
  reviewed_fields: (keyof typeof reviewedDataFieldLabels)[];
  evidence_url: string;
  withdrawn?: boolean;
};

export type DataHandling = {
  processing_regions?: string[];
  retention_seconds?: number;
  retention_purpose?: RetentionPurpose;
  training_use?: TrainingUse;
  assurance?: ProviderAssurance;
};

export function assuranceEvidenceUrl(raw: string) {
  if (typeof raw !== "string" || raw.length > 512 || !raw.startsWith("https://") || /[\s\\]/.test(raw)) return undefined;
  try {
    const url = new URL(raw);
    const domain = url.hostname.replace(/\.$/, "");
    if (url.username || url.password || url.search || url.hash || url.port
        || raw.slice(8).split("/")[0]?.toLowerCase() !== url.hostname.toLowerCase()
        || !domain.includes(".") || /\.(?:localhost|local|internal)$/.test(domain)
        || /^\d+(?:\.\d+)+$/.test(domain)
        || domain.split(".").some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(label))) return undefined;
    return url.href;
  } catch { return undefined; }
}

function utcDate(value: unknown) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return undefined;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 10) === value ? date.valueOf() : undefined;
}

export function validProviderAssurance(review: ProviderAssurance) {
  const reviewed = utcDate(review?.reviewed_on);
  const expires = utcDate(review?.expires_on);
  return review && reviewed !== undefined && expires !== undefined && expires > reviewed && expires - reviewed <= 366 * 86_400_000
    && Array.isArray(review.reviewed_fields) && review.reviewed_fields.length > 0 && review.reviewed_fields.length <= 3
    && new Set(review.reviewed_fields).size === review.reviewed_fields.length
    && review.reviewed_fields.every((field) => Object.hasOwn(reviewedDataFieldLabels, field))
    && (review.withdrawn === undefined || typeof review.withdrawn === "boolean") && Boolean(assuranceEvidenceUrl(review.evidence_url));
}

export function isRetentionTier(value: unknown): value is RetentionTier {
  return typeof value === "string" && Object.hasOwn(retentionTierLabels, value);
}

export function retentionTierFor(data?: DataHandling): RetentionTier {
  if (data?.retention_seconds === 0 && !data.retention_purpose) return "zero";
  if (!data?.retention_seconds || data.retention_seconds < 0) return "unknown";
  if (data.retention_purpose === "general_purpose") return "general_purpose";
  return data.retention_purpose === "abuse_prevention_only" && data.training_use === "not_allowed"
    ? "abuse_prevention_only" : "unknown";
}

export function trainingUseLabel(use: TrainingUse | undefined) {
  return use === "not_allowed" ? "Excluded from training by declaration"
    : use === "allowed" ? "Training permitted by declaration" : "Unknown";
}

export type PolicyResolution = {
  cell_processing_regions?: string[];
  data_requirements?: DataRequirements;
  organization_revision: number;
  project_revision: number;
  principal_guardrail?: boolean;
  credential_guardrail?: boolean;
  aspect_ratio_tolerance: PolicySetting | null;
  cost_cap: PolicySetting | null;
  provider_limits?: { organization: boolean; project: boolean };
  provider_preference?: PolicySetting<Provider[]>;
  route_ranking?: PolicySetting<RouteRanking>;
  chat_provider_sort?: ProjectChatSortDecision;
  min_quality?: PolicySetting;
  min_usage_accounts?: PolicySetting;
};

export type Bounds = {
  max_relative_error_bps: number | null;
  video_max_relative_error_bps?: number | null;
  max_total_usd_nanos: number | null;
};

export type ActiveRequestLimits = {
  total?: number;
  by_provider?: Partial<Record<Provider, number>>;
};

export type ActiveRequests = {
  total: number;
  by_provider: Partial<Record<Provider, number>>;
};

export type ChatContentRule = { id: string; pattern: string; action?: ChatSensitiveAction };
export type ChatSensitiveDetector = "email" | "ipv4" | "payment_card" | "us_phone" | "us_ssn";
export type ChatSensitiveAction = "block" | "redact";
export type ChatSensitiveInfo = Partial<Record<ChatSensitiveDetector, ChatSensitiveAction>>;

export const scopeBudgetPeriods = ["daily", "weekly", "lifetime"] as const;
export type ScopeBudgetPeriod = (typeof scopeBudgetPeriods)[number];
export type ScopeBudgetLimits = Partial<Record<ScopeBudgetPeriod, number | null>>;
export type ScopeBudgetWindow = {
  period: ScopeBudgetPeriod;
  limit_usd_nanos: number;
  reserved_usd_nanos: string;
  resets_at: string | null;
};

export type RoutingPolicy = {
  advisor_enabled?: boolean;
  data_requirements?: DataRequirements;
  output_defaults?: Partial<Record<OperationKind, OutputOptions>>;
  defaults: Bounds;
  limits: Bounds;
  offer_overrides: Record<string, { max_relative_error_bps: number }>;
  monthly_estimated_budget_usd_nanos?: number | null;
  periodic_estimated_budgets_usd_nanos?: ScopeBudgetLimits;
  active_request_limits?: ActiveRequestLimits;
  allowed_providers?: Provider[] | null;
  preferred_providers?: Provider[] | null;
  route_ranking?: RouteRanking | null;
  chat_provider_routing?: ProjectChatRouting;
  chat_content_rules?: ChatContentRule[];
  chat_sensitive_info?: ChatSensitiveInfo;
  min_quality?: number;
  min_usage_accounts?: number;
};

export type PolicyRevision = {
  revision: number;
  policy: RoutingPolicy;
  active_requests?: ActiveRequests;
  monthly_budget?: { reserved_usd_nanos: string; limit_usd_nanos: number; resets_at: string };
  budget_windows?: ScopeBudgetWindow[];
};

export function parseToleratedPercent(value: string): number | null | undefined {
  const text = value.trim();
  if (!text) return null;
  if (!/^\d{1,2}(?:\.\d{0,2})?$/.test(text)) return undefined;
  const [whole, fraction = ""] = text.split(".");
  const bps = Number(whole) * 100 + Number(fraction.padEnd(2, "0"));
  return bps <= 5000 ? bps : undefined;
}

export const maxMonthlyBudget = 1_000_000_000_000_000;

export function dollarText(nanos: number | null) {
  return nanos === null ? "" : (nanos / 1_000_000_000).toFixed(9).replace(/\.?0+$/, "");
}

export function parseDollarCap(value: string, maximum = 1_000_000_000_000): number | null | undefined {
  const text = value.trim();
  if (!text) return null;
  if (!/^\d{1,7}(?:\.\d{0,9})?$/.test(text)) return undefined;
  const [whole, fraction = ""] = text.split(".");
  const nanos = Number(whole) * 1_000_000_000 + Number(fraction.padEnd(9, "0"));
  return nanos <= maximum ? nanos : undefined;
}

export function parseActiveRequestLimit(value: string): number | null | undefined {
  const text = value.trim();
  if (!text) return null;
  if (!/^\d{1,10}$/.test(text)) return undefined;
  const limit = Number(text);
  return limit <= 4_294_967_295 ? limit : undefined;
}


export function isDataRegion(value: string) {
  return value.length >= 2 && value.length <= 32 && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value);
}

export function parseDataRequirements(regions: string, retention: string, noTraining?: boolean, abuseOnly?: boolean, currentAssurance?: boolean): DataRequirements | null | undefined {
  const allowed = regions.trim() ? regions.split(",").map((region) => region.trim()) : [];
  const seconds = parseActiveRequestLimit(retention);
  if (allowed.length > 16 || new Set(allowed).size !== allowed.length ||
      allowed.some((region) => !isDataRegion(region)) ||
      seconds === undefined) return undefined;
  if (!allowed.length && seconds === null && noTraining === undefined && abuseOnly === undefined && currentAssurance === undefined) return null;
  return {
    ...(allowed.length ? { allowed_regions: allowed.sort() } : {}),
    ...(seconds === null ? {} : { max_retention_seconds: seconds }),
    ...(noTraining === undefined ? {} : { require_no_training: noTraining }),
    ...(abuseOnly === undefined ? {} : { require_abuse_prevention_only: abuseOnly }),
    ...(currentAssurance === undefined ? {} : { require_current_assurance: currentAssurance }),
  };
}
