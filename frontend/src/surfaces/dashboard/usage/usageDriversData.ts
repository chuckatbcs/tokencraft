import { readGatewayWithBackoff, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import { comparisonApi, formatNanoUsd, type UsageMetrics, type UsageReport } from "@/surfaces/comparison/api";
import type { UsageSelection } from "./usageData";

export const driverDimensions = ["model", "provider", "client", "app"] as const;
export type DriverDimension = typeof driverDimensions[number];

export const driverMetrics = {
  requests: { label: "Accepted requests", format: (value: bigint) => value.toLocaleString() },
  estimates: { label: "Quoted estimates (USD)", format: (value: bigint) => formatNanoUsd(value.toString()) },
  reported: { label: "Provider-reported USD", format: (value: bigint) => formatNanoUsd(value.toString()) },
};
export type DriverMetric = keyof typeof driverMetrics;

type Amounts = { requests: bigint; estimates: bigint; reported: bigint | null };
type Group = UsageReport["groups"][number];
type Period = { report: UsageReport; totals: Amounts; groups: Map<Group["key"], { group: Group; amounts: Amounts }> };
export type DriverPeriods = { current: Period; previous: Period };
export type DriverRow = {
  key: Group["key"]; label?: string; currentValue: bigint | null; previousValue: bigint | null;
  selected: boolean; preceding: boolean; delta: bigint;
};

const maxPages = 4;

function amount(value: string) {
  if (typeof value !== "string" || !/^\d{1,40}$/.test(value)) throw new Error("Usage returned an invalid USD amount.");
  return BigInt(value);
}

function amounts(totals: UsageMetrics): Amounts {
  if (!Number.isSafeInteger(totals?.requests) || totals.requests < 0) throw new Error("Usage returned an invalid request count.");
  return {
    requests: BigInt(totals.requests), estimates: amount(totals.estimated_usd_nanos),
    reported: totals.provider_reported_usd_nanos === null ? null : amount(totals.provider_reported_usd_nanos),
  };
}

function sameAmounts(first: Amounts, next: Amounts) {
  return first.requests === next.requests && first.estimates === next.estimates && first.reported === next.reported;
}

function matchesReport(report: UsageReport, scope: ProjectScope, filters: UsageSelection, dimension: DriverDimension) {
  return report.project_id === scope.project_id && report.window?.from === filters.from && report.window?.to === filters.to
    && report.group_by === dimension && !report.secondary_group_by && report.currency === "USD"
    && Number.isFinite(Date.parse(report.as_of)) && Array.isArray(report.groups)
    && (report.client_ref ?? "") === filters.client_ref && (report.app_ref ?? "") === filters.app_ref
    && (report.api_key_ref ?? "") === filters.api_key_ref && (report.credential_id ?? "") === filters.credential_id
    && (report.model ?? "") === filters.model && (report.provider ?? "") === filters.provider;
}

export async function readDriverPeriods(scope: ProjectScope, current: UsageSelection, previous: UsageSelection,
  dimension: DriverDimension, { backoff, expiresAt, signal }: { backoff: GatewayReadBackoff; expiresAt: number; signal: AbortSignal },
): Promise<DriverPeriods> {
  async function readPeriod(filters: UsageSelection): Promise<Period> {
    const groups: Period["groups"] = new Map();
    const cursors = new Set<string>();
    const subtotal: Amounts = { requests: 0n, estimates: 0n, reported: null };
    let first: { report: UsageReport; totals: Amounts } | undefined;
    let cursor: string | null = null;
    for (let page = 0; page < maxPages; page++) {
      const report = await readGatewayWithBackoff(
        () => comparisonApi.usage(scope, { ...filters, group_by: dimension }, cursor, signal, 92),
        { backoff, expiresAt, signal },
      );
      signal.throwIfAborted();
      if (!matchesReport(report, scope, filters, dimension)) throw new Error("Usage returned a different scope, filter, or period.");
      const totals = amounts(report.totals);
      if (first && !sameAmounts(first.totals, totals)) throw new Error("Usage changed while reading groups. Retry for matching totals.");
      first ??= { report, totals };
      for (const group of report.groups) {
        if (groups.has(group.key) || (group.key !== null && (typeof group.key !== "string" || !group.key))) {
          throw new Error("Usage returned a repeated or invalid group.");
        }
        const values = amounts(group);
        if (values.requests === 0n) throw new Error("Usage returned a group without requests.");
        groups.set(group.key, { group, amounts: values });
        subtotal.requests += values.requests;
        subtotal.estimates += values.estimates;
        if (values.reported !== null) subtotal.reported = (subtotal.reported ?? 0n) + values.reported;
      }
      cursor = report.next_after;
      if (cursor === null) {
        if (!sameAmounts(first.totals, subtotal)) throw new Error("Usage groups did not match the period totals. Retry to read both complete periods.");
        return { ...first, groups };
      }
      if (typeof cursor !== "string" || cursor.length === 0 || cursor.length > 384 || cursors.has(cursor)) {
        throw new Error("Usage returned an invalid or repeated cursor.");
      }
      cursors.add(cursor);
    }
    throw new Error("Too many groups to compare in this window. Narrow the dates or filters and try again.");
  }

  // Both windows use the same read lane and deadline. Finish one before requesting the other.
  return { current: await readPeriod(current), previous: await readPeriod(previous) };
}

export function changeDrivers({ current, previous }: DriverPeriods, metric: DriverMetric) {
  const rows = Array.from(new Set([...current.groups.keys(), ...previous.groups.keys()]), (key): DriverRow => {
    const selected = current.groups.get(key);
    const preceding = previous.groups.get(key);
    const currentValue = selected ? selected.amounts[metric] : 0n;
    const previousValue = preceding ? preceding.amounts[metric] : 0n;
    return {
      key, label: selected?.group.key_label ?? preceding?.group.key_label,
      currentValue, previousValue, selected: Boolean(selected), preceding: Boolean(preceding),
      delta: currentValue === null && previousValue === null ? 0n : (currentValue ?? 0n) - (previousValue ?? 0n),
    };
  });
  const byKey = (a: DriverRow, b: DriverRow) => (a.key ?? "").localeCompare(b.key ?? "");
  const increases = rows.filter(({ delta }) => delta > 0n).sort((a, b) => a.delta === b.delta ? byKey(a, b) : a.delta > b.delta ? -1 : 1);
  const decreases = rows.filter(({ delta }) => delta < 0n).sort((a, b) => a.delta === b.delta ? byKey(a, b) : a.delta < b.delta ? -1 : 1);
  return {
    rows, increases, decreases,
    membershipOnly: rows.filter(({ delta, selected, preceding }) => delta === 0n && selected !== preceding).sort(byKey),
    newCount: rows.filter(({ preceding }) => !preceding).length,
    droppedCount: rows.filter(({ selected }) => !selected).length,
  };
}
