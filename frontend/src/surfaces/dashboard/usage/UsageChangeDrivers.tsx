import { useEffect, useId, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowDownRight, ArrowUpRight, ChevronsUpDown } from "lucide-react";
import { Badge, Button, Card, Select } from "@/components/ui";
import { ApiError } from "@/lib/api";
import type { GatewayReadBackoff, ProjectScope } from "@/lib/gateway";
import { errorMessage, providerLabel, type UsageReport } from "@/surfaces/comparison/api";
import { usageRequestsLink } from "../usageRequestsLink";
import { groupLabels, usageModelName, windowLabel, type UsageSelection } from "./usageData";
import { changeDrivers, driverDimensions, driverMetrics, readDriverPeriods,
  type DriverDimension, type DriverMetric, type DriverPeriods, type DriverRow } from "./usageDriversData";

const readTimeoutMs = 12_000;
const visibleRows = 5;
const reportTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const metricNotes: Record<DriverMetric, string> = {
  requests: "Counts use gateway acceptance time, across all request states.",
  estimates: "Quoted estimates use stored route prices for accepted requests across all request states. Actual charges are recorded separately.",
  reported: "Changes use the USD amounts providers had reported when Usage was read. Unreported amounts are excluded. Later reports can change either period.",
};

export function UsageChangeDrivers({ scope, query, previous, boundClient, backoff, revision, canLink }: {
  scope: ProjectScope; query: UsageSelection; previous: UsageSelection; boundClient: string | null;
  backoff: GatewayReadBackoff; revision: number; canLink: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [dimension, setDimension] = useState<DriverDimension>("model");
  const [metric, setMetric] = useState<DriverMetric>("requests");
  const [attempt, setAttempt] = useState(0);
  const heading = useId();
  const content = useId();
  const key = useMemo(() => ({ scope, query, previous, boundClient, dimension, open, revision, attempt, backoff }),
    [scope, query, previous, boundClient, dimension, open, revision, attempt, backoff]);
  const [state, setState] = useState<{ key: typeof key; data: DriverPeriods } | { key: typeof key; issue: string }>();
  const result = state?.key === key ? state : undefined;

  useEffect(() => {
    if (!key.open) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(readTimeoutMs);
    const signal = AbortSignal.any([controller.signal, timeout]);
    void readDriverPeriods(key.scope, { ...key.query, client_ref: key.query.client_ref || key.boundClient || "" },
      { ...key.previous, client_ref: key.previous.client_ref || key.boundClient || "" }, key.dimension,
      { backoff: key.backoff, expiresAt: performance.now() + readTimeoutMs, signal }).then((data) => {
      if (!signal.aborted) setState({ key, data });
    }).catch((failure) => {
      if (!controller.signal.aborted) setState({ key, issue: timeout.aborted
        ? "Reading both usage periods timed out. Retry or choose a shorter window."
        : failure instanceof Error && !(failure instanceof ApiError) ? failure.message : errorMessage(failure) });
    });
    return () => controller.abort();
  }, [key]);

  return <section aria-labelledby={heading}>
    <Card className="min-w-0 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 p-4 sm:px-5">
        <div>
          <h2 id={heading} className="font-display text-lg font-semibold">Usage change drivers</h2>
          <p className="text-sm text-muted">Find which groups explain the change between these UTC periods.</p>
        </div>
        <Button type="button" variant="outline" size="sm" aria-expanded={open} aria-controls={open ? content : undefined}
          onClick={() => setOpen((value) => !value)}>
          <ChevronsUpDown className="size-4" aria-hidden /> {open ? "Hide change drivers" : "Investigate change drivers"}
        </Button>
      </div>
      {open && <div id={content} className="space-y-4 border-t border-border p-4 sm:px-5">
        <div className="flex flex-wrap gap-3">
          <label className="flex flex-wrap items-center gap-2 text-sm text-muted">Driver dimension
            <Select aria-label="Driver dimension" value={dimension} onValueChange={(value) => setDimension(value as DriverDimension)}>
              {driverDimensions.filter((value) => !boundClient || value !== "client").map((value) => (
                <option value={value} key={value}>{groupLabels[value]}</option>
              ))}
            </Select>
          </label>
          <label className="flex flex-wrap items-center gap-2 text-sm text-muted">Change metric
            <Select aria-label="Change metric" value={metric} onValueChange={(value) => setMetric(value as DriverMetric)}>
              {Object.entries(driverMetrics).map(([value, definition]) => <option key={value} value={value}>{definition.label}</option>)}
            </Select>
          </label>
        </div>
        {!result && <p className="text-sm text-muted" role="status">Reading both usage periods…</p>}
        {result && "issue" in result && <div role="alert" className="flex flex-wrap items-center gap-3">
          <p className="text-sm text-rose-700 dark:text-rose-300">{result.issue}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => setAttempt((value) => value + 1)}>Retry change drivers</Button>
        </div>}
        {result && "data" in result && <DriverResults data={result.data} metric={metric} dimension={dimension} scope={scope} canLink={canLink} />}
      </div>}
    </Card>
  </section>;
}

function DriverResults({ data, metric, dimension, scope, canLink }: {
  data: DriverPeriods; metric: DriverMetric; dimension: DriverDimension; scope: ProjectScope; canLink: boolean;
}) {
  const { increases, decreases, membershipOnly, rows, newCount, droppedCount } = changeDrivers(data, metric);
  const { current, previous } = data;
  const currentValue = current.totals[metric];
  const previousValue = previous.totals[metric];
  const asOfDay = new Date(current.report.as_of).toISOString().slice(0, 10);
  const partial = asOfDay >= current.report.window.from && asOfDay < current.report.window.to;
  const topIncrease = increases[0]?.delta ?? 0n;
  const topDecrease = -(decreases[0]?.delta ?? 0n);
  const largest = topIncrease > topDecrease ? topIncrease : topDecrease;
  const ranked = increases.length + decreases.length;
  const format = driverMetrics[metric].format;

  return <>
    <div className="grid min-w-0 gap-2 sm:grid-cols-3">
      <PeriodTotal title="Selected period" report={current.report} value={currentValue} metric={metric} />
      <PeriodTotal title="Previous period" report={previous.report} value={previousValue} metric={metric} />
      <div className="min-w-0 rounded-lg border border-border bg-surface2/50 p-3">
        <p className="text-xs font-semibold text-muted">Net change</p>
        <p className="wrap-anywhere font-mono text-lg font-semibold tabular-nums">{currentValue === null && previousValue === null
          ? "Unreported" : signed((currentValue ?? 0n) - (previousValue ?? 0n), format)}</p>
        <p className="text-xs text-muted">{newCount.toLocaleString()} new · {droppedCount.toLocaleString()} dropped</p>
      </div>
    </div>
    <div className="space-y-1 text-xs text-muted">
      <p>{metricNotes[metric]}</p>
      <p>{partial ? `The selected period includes an incomplete UTC day as of ${reportTime.format(new Date(current.report.as_of))} UTC. ` : ""}
        {rows.length.toLocaleString()} groups across both filtered periods.</p>
    </div>
    {rows.length === 0 ? <p className="rounded-lg border border-border px-4 py-3 text-sm text-muted">No requests matched either period.</p>
      : ranked === 0 && <p className="rounded-lg border border-border px-4 py-3 text-sm text-muted">{metric === "reported" && currentValue === null && previousValue === null
        ? "Neither period has provider-reported USD amounts." : "No group changed for this metric."}</p>}
    {ranked > 0 && <div className="grid min-w-0 gap-3 lg:grid-cols-2">
      <DriverList key={`up-${metric}`} title="Largest increases" rows={increases} largest={largest} dimension={dimension} metric={metric}
        data={data} scope={scope} canLink={canLink} />
      <DriverList key={`down-${metric}`} title="Largest decreases" rows={decreases} largest={largest} dimension={dimension} metric={metric}
        data={data} scope={scope} canLink={canLink} />
    </div>}
    {membershipOnly.length > 0 && <DriverList key={`membership-${metric}`} title="New and dropped groups with no ranked change" rows={membershipOnly}
      largest={largest} dimension={dimension} metric={metric} data={data} scope={scope} canLink={canLink} />}
  </>;
}

function PeriodTotal({ title, report, value, metric }: { title: string; report: UsageReport; value: bigint | null; metric: DriverMetric }) {
  return <div className="min-w-0 rounded-lg border border-border p-3">
    <p className="text-xs font-semibold text-muted">{title}</p>
    <p className="wrap-anywhere font-mono text-lg font-semibold tabular-nums">{value === null ? "Unreported" : driverMetrics[metric].format(value)}</p>
    <p className="text-xs text-muted">{windowLabel(report.window)} UTC</p>
  </div>;
}

function DriverList({ title, rows, largest, dimension, metric, data, scope, canLink }: {
  title: string; rows: DriverRow[]; largest: bigint; dimension: DriverDimension; metric: DriverMetric;
  data: DriverPeriods; scope: ProjectScope; canLink: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  return <div className="min-w-0 rounded-lg border border-border">
    <h3 className="border-b border-border px-3 py-2 text-sm font-semibold">{title} <span className="ml-1 font-normal text-muted">{rows.length}</span></h3>
    {rows.length ? <ol aria-label={title} className="divide-y divide-border">
      {rows.slice(0, expanded ? undefined : visibleRows).map((row) => <DriverItem key={JSON.stringify(row.key)} row={row}
        largest={largest} dimension={dimension} metric={metric} data={data} scope={scope} canLink={canLink} />)}
    </ol> : <p className="px-3 py-3 text-sm text-muted">No groups in this direction.</p>}
    {rows.length > visibleRows && <div className="border-t border-border px-3 py-2">
      <Button type="button" size="sm" variant="ghost" aria-expanded={expanded} onClick={() => setExpanded((value) => !value)}>
        {expanded ? "Show top five" : `Show all ${rows.length}`}
      </Button>
    </div>}
  </div>;
}

function DriverItem({ row, largest, dimension, metric, data, scope, canLink }: {
  row: DriverRow; largest: bigint; dimension: DriverDimension; metric: DriverMetric; data: DriverPeriods;
  scope: ProjectScope; canLink: boolean;
}) {
  const { key, delta } = row;
  const title = row.label ?? (key === null ? "Unattributed" : dimension === "model" ? usageModelName(key)
    : dimension === "provider" ? providerLabel(key) : key);
  const linkable = canLink && (key !== null || dimension === "client" || dimension === "app");
  const { format } = driverMetrics[metric];
  const magnitude = delta < 0n ? -delta : delta;
  const width = largest ? Math.max(2, Number(magnitude * 100n / largest)) : 0;
  const direction = delta < 0n ? "text-amber-700 dark:text-amber-300" : delta > 0n ? "text-brand" : "text-muted";
  return <li className="space-y-2 p-3">
    <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-1">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <p className="min-w-0 wrap-anywhere text-sm font-semibold">{title}</p>
        {!row.preceding && <Badge tone="brand">New</Badge>}
        {!row.selected && <Badge>Dropped</Badge>}
      </div>
      <span className={`flex min-w-0 items-center gap-1 wrap-anywhere font-mono text-sm font-semibold tabular-nums ${direction}`}>
        {delta !== 0n && (delta > 0n ? <ArrowUpRight className="size-4 shrink-0" aria-hidden /> : <ArrowDownRight className="size-4 shrink-0" aria-hidden />)}
        {delta === 0n ? "No recorded change" : signed(delta, format)}
      </span>
    </div>
    {key && key !== title && <p className="wrap-anywhere font-mono text-xs text-muted">{key}</p>}
    {delta !== 0n && <div className="h-1 overflow-hidden rounded-full bg-surface2" aria-hidden>
      <div className={`h-full rounded-full ${delta > 0n ? "bg-brand" : "bg-amber-500"}`} style={{ width: `${width}%` }} />
    </div>}
    <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
      <AmountAndLink label="Selected" window={data.current.report} present={row.selected} value={row.currentValue}
        format={format} scope={scope} groupKey={key} linkable={linkable} title={title} />
      <AmountAndLink label="Previous" window={data.previous.report} present={row.preceding} value={row.previousValue}
        format={format} scope={scope} groupKey={key} linkable={linkable} title={title} />
    </div>
  </li>;
}

function AmountAndLink({ label, window, present, value, format, scope, groupKey, linkable, title }: {
  label: string; window: UsageReport; present: boolean; value: bigint | null; format: (value: bigint) => string;
  scope: ProjectScope; groupKey: string | null; linkable: boolean; title: string;
}) {
  return <div className="min-w-0 space-y-1">
    <p className="text-muted">{label} <span className="wrap-anywhere font-mono tabular-nums text-fg">{!present ? "No requests" : value === null ? "Unreported" : format(value)}</span></p>
    {present && linkable && <Link to={usageRequestsLink(scope, window, { key: groupKey })} aria-label={`${label} period requests for ${title}`}
      className="inline-flex items-center gap-1 font-semibold text-brand hover:underline focus-visible:outline-brand">
      {label} requests <ArrowUpRight className="size-3" aria-hidden />
    </Link>}
  </div>;
}

function signed(value: bigint, format: (value: bigint) => string) {
  if (value < 0n) return `−${format(-value)}`;
  return value > 0n ? `+${format(value)}` : format(value);
}
