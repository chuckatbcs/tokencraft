import { ApiError } from "@/lib/api";
import { gatewayRequest, type ProjectScope } from "@/lib/gateway";
import { requestHistoryParams, type HistoryFilters, type Trace } from "@/surfaces/comparison/api";
import { dateRangeError, shiftDate } from "./historyDiagnostics";

export const histogramStatuses = [
  "succeeded", "running", "queued", "awaiting_reconciliation", "failed", "canceled",
] as const satisfies readonly Trace["status"][];

export type RequestHistogramDay = Record<(typeof histogramStatuses)[number], number> & { day: string; total: number };
export type RequestHistogram = {
  project_id: string; client_ref: string | null; from: string; to: string; total: number;
  buckets: RequestHistogramDay[];
};

function validCount(value: number) { return Number.isSafeInteger(value) && value >= 0; }

export async function readRequestHistogram(scope: ProjectScope, filters: HistoryFilters,
  expectedClient: string | null, signal: AbortSignal) {
  const params = requestHistoryParams(scope, filters);
  const report = await gatewayRequest<RequestHistogram>(`/v1/requests/histogram?${params}`, { signal, cache: "no-store", redirect: "error" });
  signal.throwIfAborted();
  if (!report?.from || !report.to || report.project_id !== scope.project_id || report.client_ref !== expectedClient ||
      dateRangeError({ from: report.from, to: report.to }) ||
      (filters.from && report.from !== filters.from) || (filters.to && report.to !== filters.to) ||
      !validCount(report.total) || !Array.isArray(report.buckets) ||
      report.buckets.length !== (Date.parse(report.to) - Date.parse(report.from)) / 86_400_000 ||
      report.buckets.some((bucket, index) => bucket.day !== shiftDate(report.from, index) ||
        !validCount(bucket.total) || !histogramStatuses.every((status) => validCount(bucket[status])) ||
        histogramStatuses.reduce((sum, status) => sum + bucket[status], 0) !== bucket.total) ||
      report.buckets.reduce((sum, bucket) => sum + bucket.total, 0) !== report.total) {
    throw new ApiError(502, "request_histogram_invalid", "The gateway did not return a matching request histogram.");
  }
  return report;
}
