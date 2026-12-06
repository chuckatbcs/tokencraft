import { ApiError } from "@/lib/api";
import { gatewayRequest, isGatewayEndpointUnavailable, readGatewayWithBackoff, type ProjectScope } from "@/lib/gateway";
import { shiftDate, validDate } from "@/surfaces/requests/historyDiagnostics";

export type ModelRetirementNotice = { model: string; retire_at: string; retired: boolean; aliases: string[]; replacement_model?: string };
export type RetirementImpactRange = "7d" | "30d";
export type ModelRetirementReport = ProjectScope & {
  client_ref: string | null;
  catalog_revision: string;
  retirement: ModelRetirementNotice;
  range: RetirementImpactRange;
  from: string;
  to: string;
  as_of: string;
  requests: number;
  last_admitted_at: string | null;
  send_authorized_requests: number | null;
  last_send_authorized_at: string | null;
  truncated: boolean;
};

const catalogId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const time = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isModel(value: unknown): value is string {
  return typeof value === "string" && catalogId.test(value);
}

function isTime(value: unknown): value is string {
  return typeof value === "string" && time.test(value) && Number.isFinite(Date.parse(value));
}

export function isRetirementNotice(value: unknown): value is ModelRetirementNotice {
  return isRecord(value) && isModel(value.model) && isTime(value.retire_at) && typeof value.retired === "boolean"
    && (value.replacement_model === undefined || (isModel(value.replacement_model) && value.replacement_model !== value.model))
    && Array.isArray(value.aliases) && value.aliases.length <= 64 && value.aliases.every(isModel);
}

function validCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 50_000;
}

function validateImpact(
  report: ModelRetirementReport, scope: ProjectScope, model: string, range: RetirementImpactRange, clientRef: string,
) {
  if (!report || report.account_id !== scope.account_id || report.project_id !== scope.project_id
    || report.client_ref !== (clientRef || null) || report.range !== range || typeof report.catalog_revision !== "string"
    || !isRetirementNotice(report.retirement) || report.retirement.model !== model || !isTime(report.as_of)
    || !validDate(report.from) || !validDate(report.to) || !validCount(report.requests) || typeof report.truncated !== "boolean"
    || (report.truncated && report.requests !== 50_000)) {
    throw new Error("The gateway returned impact evidence for a different project, client, model, or period.");
  }
  const today = new Date(report.as_of).toISOString().slice(0, 10);
  const from = shiftDate(today, range === "7d" ? -6 : -29);
  const to = shiftDate(today, 1);
  const inWindow = (value: unknown) => isTime(value) && Date.parse(value) >= Date.parse(from) && Date.parse(value) <= Date.parse(report.as_of);
  if (report.from !== from || report.to !== to
    || (report.requests === 0 ? report.last_admitted_at !== null : !inWindow(report.last_admitted_at))
    || (report.truncated
      ? report.send_authorized_requests !== null || report.last_send_authorized_at !== null
      : !validCount(report.send_authorized_requests) || report.send_authorized_requests > report.requests
        || (report.send_authorized_requests === 0 ? report.last_send_authorized_at !== null : !inWindow(report.last_send_authorized_at)))) {
    throw new Error("The gateway returned inconsistent retirement impact evidence.");
  }
  return report;
}

export function replacementUrl(scope: ProjectScope, replacement: string) {
  return `/compare?${new URLSearchParams({ ...scope, view: "project", project_models: replacement, retirement_replacement: replacement })}`;
}

export function retirementRequestUrl(report: ModelRetirementReport) {
  const params = new URLSearchParams({
    project_id: report.project_id, model: report.retirement.model, exact_model: "true", from: report.from, to: report.to,
    ...(report.client_ref ? { client_ref: report.client_ref } : {}),
  });
  return `/dashboard/${encodeURIComponent(report.account_id)}/requests?${params}`;
}

export async function readRetirementImpact(
  scope: ProjectScope, model: string, range: RetirementImpactRange, clientRef: string, abort: AbortSignal,
) {
  const timeout = 9_000;
  const signal = AbortSignal.any([abort, AbortSignal.timeout(timeout)]);
  const query = new URLSearchParams({ ...scope, range });
  const path = `/v1/catalog/retirements/scoped/${encodeURIComponent(model)}/impact?${query}`;
  const report = await readGatewayWithBackoff(
    () => gatewayRequest<ModelRetirementReport>(path, {
      cache: "no-store", redirect: "error", signal, headers: clientRef ? { "X-TokenCraft-Client-Ref": clientRef } : undefined,
    }),
    { backoff: { current: undefined }, expiresAt: performance.now() + timeout, signal },
  );
  return validateImpact(report, scope, model, range, clientRef);
}

export function retirementImpactError(cause: unknown) {
  if (isGatewayEndpointUnavailable(cause)) return "This gateway does not expose retirement impact evidence.";
  if (cause instanceof ApiError && (cause.status === 401 || cause.status === 403)) {
    return "Request read access is required to review retirement impact.";
  }
  if (cause instanceof ApiError && cause.status === 404) return "This retirement could not be verified for the selected project and client.";
  if (cause instanceof ApiError && (cause.status === 429 || cause.status === 503)) return "The gateway is busy. Retry the retirement impact read.";
  if (cause instanceof Error && cause.name === "Error") return cause.message;
  return "Couldn’t read retirement impact from the gateway.";
}
