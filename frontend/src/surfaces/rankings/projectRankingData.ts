import { useEffect, useMemo, useState } from "react";
import { ApiError } from "@/lib/api";
import { errorMessage, readGatewayWithBackoff, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import { comparisonApi, formatNanoUsd, type ModelCatalog, type UsageFilters, type UsageMetrics, type UsageReport } from "@/surfaces/comparison/api";
import type { UsageWindow } from "@/surfaces/dashboard/usage/usageData";
import { shiftDate, validDate } from "@/surfaces/requests/historyDiagnostics";
import { durationLabel } from "@/surfaces/requests/traceTiming";

const count = (value: number | null | undefined) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? BigInt(value) : undefined;
const usd = (value: string | null | undefined) => typeof value === "string" && /^\d{1,40}$/.test(value) ? BigInt(value) : undefined;
const dollars = (value: bigint) => formatNanoUsd(value.toString());
const number = (value: bigint) => value.toLocaleString();

type Metric = { label: string; detail: string; read: (row: UsageMetrics) => bigint | undefined; format: (value: bigint) => string };
export const rankingMetrics = {
  requests: { label: "Requests", detail: "Accepted gateway requests in the selected UTC interval.", read: (row) => count(row.requests), format: number },
  tokens: { label: "Provider-reported tokens", detail: "Sum of available provider input and output token reports.",
    read: (row) => { const input = count(row.provider_input_tokens), output = count(row.provider_output_tokens);
      return input === undefined && output === undefined ? undefined : (input ?? 0n) + (output ?? 0n); }, format: number },
  reported: { label: "Provider-reported USD", detail: "USD amounts explicitly reported by providers. Other charge units and unreported amounts are excluded.",
    read: (row) => usd(row.provider_reported_usd_nanos), format: dollars },
  settled: { label: "Supplier-settled USD", detail: "Latest recorded supplier settlement per request.", read: (row) => usd(row.supplier_settled_usd_nanos), format: dollars },
  estimate: { label: "Quoted estimates (USD)", detail: "Stored route estimates for accepted requests across all request states.",
    read: (row) => usd(row.estimated_usd_nanos), format: dollars },
  latency: { label: "Mean successful completion time", detail: "Time from gateway acceptance to completion for successful requests. Includes queue and processing time.",
    read: (row) => count(row.avg_success_latency_ms), format: (value) => durationLabel(Number(value)) },
} satisfies Record<string, Metric>;
export type RankingMetric = keyof typeof rankingMetrics;

export const rankingModalities = { text: "Text", image: "Image", video: "Video", audio: "Audio", mesh: "3D model", retrieval: "Retrieval", unclassified: "Unclassified" } as const;
export type RankingModality = keyof typeof rankingModalities;

export function modelModalities(model?: ModelCatalog["models"][number]) {
  const output: RankingModality[] = [];
  const capabilities = model?.capabilities ?? [];
  if (model?.text || capabilities.some(({ kind }) => kind === "transcription")) output.push("text");
  if (model?.image || capabilities.some(({ kind, features }) => kind === "image_edit" || features?.includes("image_output"))) output.push("image");
  if (model?.video?.length) output.push("video");
  if (model?.audio?.length || capabilities.some(({ kind, features }) => kind === "speech_synthesis" || features?.includes("audio_output"))) output.push("audio");
  if (model?.mesh_formats?.length) output.push("mesh");
  if (capabilities.some(({ kind }) => kind === "embeddings" || kind === "rerank")) output.push("retrieval");
  return output.length ? output : ["unclassified" as const];
}

export function orderRanks(rows: UsageReport["groups"], metric: RankingMetric) {
  const entries = rows.flatMap((row) => typeof row.key === "string" ? [{ model: row.key, row, value: rankingMetrics[metric].read(row) }] : []);
  return entries.sort((first, second) => {
    const { value: a } = first, { value: b } = second;
    if (a === b) return first.model.localeCompare(second.model);
    if (a === undefined) return 1;
    if (b === undefined) return -1;
    return (a < b ? 1 : -1) * (metric === "latency" ? -1 : 1);
  });
}

export function rankShare(value: bigint, total: bigint) {
  if (total <= 0n) return "—";
  const tenths = value * 1_000n / total;
  return tenths === 0n && value > 0n ? "<0.1%" : `${tenths / 10n}.${tenths % 10n}%`;
}

export function trendDays(window: UsageWindow, groups: UsageReport["groups"], model: string, metric: RankingMetric) {
  const exact = new Map(groups.filter((group) => group.secondary_key === model && typeof group.key === "string").map((group) => [group.key, group]));
  const points = [];
  for (let day = window.from; day < window.to; day = shiftDate(day, 1)) {
    const row = exact.get(day);
    points.push({ day, value: row ? rankingMetrics[metric].read(row) : metric === "requests" ? 0n : undefined, requests: row?.requests ?? 0 });
  }
  return points;
}

const maxPages = 24;

function validates(report: UsageReport, scope: ProjectScope, filters: UsageFilters) {
  return report?.project_id === scope.project_id && report.window?.from === filters.from && report.window?.to === filters.to
    && report.group_by === filters.group_by && report.secondary_group_by === filters.secondary_group_by
    && (report.client_ref ?? "") === filters.client_ref && (report.model ?? "") === filters.model
    && (report.provider ?? "") === filters.provider && !(report.app_ref || report.api_key_ref || report.credential_id)
    && (report.source === "provider" || report.source === "mixed" || report.source === "mock_provider")
    && report.currency === "USD" && Number.isFinite(Date.parse(report.as_of)) && count(report.totals?.requests) !== undefined
    && Array.isArray(report.groups) && (report.next_after === null || (typeof report.next_after === "string" && report.next_after.length <= 384));
}

function sameTotals(previous: UsageMetrics, next: UsageMetrics) {
  return previous.requests === next.requests && previous.provider_requests === next.provider_requests && previous.succeeded === next.succeeded
    && Object.values(rankingMetrics).every(({ read }) => read(previous) === read(next));
}

export type RankingsReport = { report: UsageReport; rows: UsageReport["groups"]; updated: string };

export function useRankingsReport(scope: ProjectScope, filters: UsageFilters, backoff: GatewayReadBackoff, revision: number, enabled = true) {
  const key = useMemo(() => ({ scope, filters, backoff, revision, enabled }), [scope, filters, backoff, revision, enabled]);
  const [state, setState] = useState<{ key: typeof key; data?: RankingsReport; issue?: string }>();
  const current = state?.key === key ? state : undefined;
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(12_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    const expiresAt = performance.now() + 12_000;
    async function complete(): Promise<RankingsReport> {
      let cursor: string | null = null;
      let first: UsageReport | undefined;
      const cursors = new Set<string>();
      const seen = new Set<string>();
      const rows: UsageReport["groups"] = [];
      let included = 0n;
      let updated = "";
      for (let page = 0; page < maxPages; page++) {
        const report = await readGatewayWithBackoff(() => comparisonApi.usage(scope, filters, cursor, signal, 92), { backoff, expiresAt, signal });
        signal.throwIfAborted();
        if (!validates(report, scope, filters)) throw new Error("The gateway returned a different usage scope or report window.");
        if (first && !sameTotals(first.totals, report.totals)) throw new Error("Usage changed while loading rankings. Refresh to compare matching totals.");
        first ??= report;
        if (!updated || Date.parse(updated) < Date.parse(report.as_of)) updated = report.as_of;
        for (const row of report.groups) {
          const groupKey = JSON.stringify([row.key, row.secondary_key]);
          const validKey = typeof row.key === "string" && (filters.group_by !== "day"
            || (validDate(row.key) && row.key >= filters.from && row.key < filters.to && typeof row.secondary_key === "string"));
          const requests = count(row.requests);
          if (!validKey || seen.has(groupKey) || requests === undefined) throw new Error("The gateway returned incomplete or repeated usage groups.");
          seen.add(groupKey);
          rows.push(row);
          included += requests;
        }
        cursor = report.next_after;
        if (cursor === null) {
          if (included !== count(first.totals.requests)) throw new Error("Usage groups do not match the scoped request total. Refresh to rebuild the rankings.");
          return { report: first, rows, updated };
        }
        if (cursors.has(cursor)) throw new Error("The gateway repeated a usage page cursor.");
        cursors.add(cursor);
      }
      throw new Error("This ranking window has too many usage groups. Choose a shorter period.");
    }
    void complete().then((data) => setState({ key, data })).catch((failure) => {
      if (controller.signal.aborted) return;
      setState({ key, issue: timeout.aborted ? "Reading the full rankings timed out. Choose a shorter window or retry."
        : failure instanceof ApiError ? errorMessage(failure) : failure instanceof Error ? failure.message : errorMessage(failure) });
    });
    return () => controller.abort();
  }, [backoff, enabled, filters, key, scope]);
  return { ...current, loading: enabled && !current };
}
