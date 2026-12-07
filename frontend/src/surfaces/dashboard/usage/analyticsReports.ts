import { ApiError } from "@/lib/api";
import { gatewayRequest, type ProjectScope } from "@/lib/gateway";
import type { UsageGroupBy } from "@/surfaces/comparison/api";
import type { Interval } from "./UsageTrend";
import { recentWindow, type MetricId, type UsageSelection } from "./usageData";

type ReportFilters = Omit<UsageSelection, "from" | "to">;

export type ReportWindow =
  | { type: "fixed"; from: string; to: string }
  | { type: "rolling"; days: number };

export type ReportSpec = {
  window: ReportWindow;
  filters: Partial<ReportFilters>;
  group_by: UsageGroupBy;
  secondary_group_by?: UsageGroupBy | null;
  chart: { metric: MetricId; interval: Interval; compare_previous: boolean };
};

export type ReportVisibility = "private" | "project";
export type SavedReport = {
  id: string;
  project_id: string;
  label: string;
  visibility: ReportVisibility;
  spec: ReportSpec;
  revision: number;
  updated_at: string;
  can_edit: boolean;
};

export type SaveReport = Pick<SavedReport, "label" | "visibility" | "spec"> & { expected_revision: number };
type Page = { reports: SavedReport[]; next_after: string | null };

const root = "/v1/analytics/reports";
const idPattern = /^report_(?:[a-f0-9]{32}|[0-7][0-9a-hjkmnp-tv-z]{25})$/;
export const validReportId = (id: string) => idPattern.test(id);

export function newReportId() {
  const alphabet = "0123456789abcdefghjkmnpqrstvwxyz";
  const random = crypto.getRandomValues(new Uint8Array(26));
  random[0] &= 7;
  return `report_${Array.from(random, (byte) => alphabet[byte & 31]).join("")}`;
}

function path(scope: ProjectScope, id?: string, after?: string) {
  if (id !== undefined && !validReportId(id)) {
    throw new ApiError(400, "invalid_report", "The saved report identifier is invalid.");
  }
  const params = new URLSearchParams(scope);
  if (after) params.set("after", after);
  return `${root}${id ? `/${id}` : ""}?${params}`;
}

function checked(report: SavedReport, scope: ProjectScope, id?: string) {
  if (!report || !validReportId(report.id) || report.project_id !== scope.project_id
      || (id !== undefined && id !== report.id)) {
    throw new ApiError(502, "invalid_report", "The gateway returned a report outside this selection.");
  }
  return report;
}

export const analyticsReports = {
  async list(scope: ProjectScope, signal: AbortSignal, after?: string): Promise<Page> {
    const page = await gatewayRequest<Page>(path(scope, undefined, after), { cache: "no-store", redirect: "error", signal });
    if (!Array.isArray(page?.reports) || (page.next_after !== null && !validReportId(page.next_after))) {
      throw new ApiError(502, "invalid_report", "The gateway returned an invalid report list.");
    }
    return { reports: page.reports.map((report) => checked(report, scope)), next_after: page.next_after };
  },
  async get(scope: ProjectScope, id: string, signal: AbortSignal) {
    return checked(await gatewayRequest<SavedReport>(path(scope, id), { cache: "no-store", redirect: "error", signal }), scope, id);
  },
  async save(scope: ProjectScope, id: string, body: SaveReport, signal: AbortSignal) {
    return checked(await gatewayRequest<SavedReport>(path(scope, id), {
      method: "PUT", cache: "no-store", redirect: "error", signal,
      headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    }), scope, id);
  },
  remove(scope: ProjectScope, id: string, revision: number, signal: AbortSignal) {
    return gatewayRequest<void>(path(scope, id), {
      method: "DELETE", cache: "no-store", redirect: "error", signal,
      headers: { "Content-Type": "application/json" }, body: JSON.stringify({ expected_revision: revision }),
    });
  },
};

export function reportDates(window: ReportWindow) {
  return window.type === "rolling" ? recentWindow(window.days) : { from: window.from, to: window.to };
}

export function applyReport(spec: ReportSpec): UsageSelection {
  const { filters } = spec;
  return {
    ...reportDates(spec.window),
    provider: filters.provider ?? "", model: filters.model ?? "",
    client_ref: filters.client_ref ?? "", app_ref: filters.app_ref ?? "",
    api_key_ref: filters.api_key_ref ?? "", credential_id: filters.credential_id ?? "",
  };
}
