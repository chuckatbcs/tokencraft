import { useEffect, useRef, useState } from "react";
import { ApiError } from "@/lib/api";
import { readGatewayWithBackoff, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import { comparisonApi, errorMessage, type UsageFilters, type UsageReport } from "@/surfaces/comparison/api";

export function useUsageDownload(scope: ProjectScope, filters: UsageFilters, backoff: GatewayReadBackoff) {
  const pending = useRef<AbortController | null>(null);
  const [state, setState] = useState<{ filters: UsageFilters; error?: string }>();

  useEffect(() => () => {
    pending.current?.abort();
    pending.current = null;
  }, [scope, filters]);

  async function download() {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setState({ filters });
    const timeout = 15_000;
    const deadline = AbortSignal.timeout(timeout);
    const signal = AbortSignal.any([controller.signal, deadline]);
    try {
      const blob = await readGatewayWithBackoff(() => comparisonApi.usageCsv(scope, filters, signal), {
        backoff, expiresAt: performance.now() + timeout, signal,
      });
      downloadFile(blob, `tokencraft-usage-${filters.from}${groupSuffix(filters)}.csv`);
      setState(undefined);
    } catch (error) {
      if (!controller.signal.aborted) {
        const message = deadline.aborted && !(error instanceof ApiError) ? "Timed out exporting usage." : errorMessage(error);
        setState({ filters, error: message });
      }
    } finally {
      if (pending.current === controller) pending.current = null;
    }
  }

  return { download, pending: state?.filters === filters && !state.error, error: state?.filters === filters ? state.error : undefined };
}

export function downloadUsagePage(report: UsageReport) {
  const blob = new Blob([JSON.stringify(report, null, 2) + "\n"], { type: "application/json" });
  const prefix = report.source === "mock_provider" ? "mock-" : "";
  downloadFile(blob, `tokencraft-${prefix}usage-${report.window.from}${groupSuffix(report)}.json`);
}

function groupSuffix({ group_by, secondary_group_by }: Pick<UsageFilters, "group_by" | "secondary_group_by">) {
  return `-${group_by}${secondary_group_by ? `-${secondary_group_by}` : ""}`;
}

function downloadFile(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
