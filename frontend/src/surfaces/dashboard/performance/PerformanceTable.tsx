import { useState } from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { Badge, Card } from "@/components/ui";
import { serviceTierLabels } from "@/lib/service-tier";
import { providerLabel } from "@/surfaces/comparison/api";
import {
  bucketFor, bucketLabel, latencyClocks, performanceMetrics,
  type LatencyBasis, type PerformanceBucket, type PerformanceEndpoint, type PerformanceMetric,
} from "./providerPerformance";

type Column = "endpoint" | "samples" | PerformanceMetric;
type Direction = "ascending" | "descending";
const columns: { key: Column; label: string }[] = [
  { key: "endpoint", label: "Endpoint" }, { key: "samples", label: "Outcomes" },
  { key: "success", label: performanceMetrics.success.label },
  { key: "p50", label: performanceMetrics.p50.label },
  { key: "p90", label: performanceMetrics.p90.label },
  { key: "first", label: performanceMetrics.first.label },
  { key: "throughput", label: performanceMetrics.throughput.label },
  { key: "slow", label: performanceMetrics.slow.label },
  { key: "tools", label: performanceMetrics.tools.label },
];
const integer = new Intl.NumberFormat();

function measure(col: Column, bucket: PerformanceBucket | undefined) {
  if (col === "endpoint" || !bucket) return null;
  return col === "samples" ? bucket.samples : performanceMetrics[col].value(bucket);
}

function metricValue(col: PerformanceMetric, bucket: PerformanceBucket | undefined, minimum: number) {
  if (!bucket) return <span className="text-muted">—</span>;
  const value = measure(col, bucket);
  if (col === "tools") {
    const quality = bucket.tool_quality;
    if (!quality) return <span className="text-muted">—</span>;
    return <div className="min-w-36 space-y-0.5">
      {value !== null && <span className="font-medium tabular-nums">{performanceMetrics.tools.format(value)}</span>}
      <span className="block text-xs text-muted">{quality.valid}/{quality.samples} valid</span>
      {value === null && <span className="block text-xs text-muted">{minimum} samples for rate</span>}
      {!!quality.malformed_arguments && <span className="block text-xs text-muted">{quality.malformed_arguments} malformed arguments</span>}
      {!!quality.unknown_tool && <span className="block text-xs text-muted">{quality.unknown_tool} unknown tool</span>}
      {!!quality.contract_violation && <span className="block text-xs text-muted">{quality.contract_violation} contract violations</span>}
      {quality.truncated && <Badge tone="amber">Tool sample cap reached</Badge>}
    </div>;
  }
  if (bucket.samples === 0) return <span className="text-muted">—</span>;
  if (col === "success") return value === null ? "—" : <>
    <span className="font-medium tabular-nums">{performanceMetrics.success.format(value)}</span>
    <span className="block text-xs text-muted">{bucket.succeeded}/{bucket.samples} succeeded</span>
  </>;
  const samples = col === "first" ? bucket.first_output.samples
    : col === "slow" || col === "throughput" ? bucket.throughput.samples : bucket.completion.samples;
  return <>
    <span className={value === null ? "text-muted" : "font-medium tabular-nums"}>{value === null ? "—" : performanceMetrics[col].format(value)}</span>
    <span className="block text-xs text-muted">{value === null && samples > 0 && col !== "p50" && col !== "throughput" && samples < minimum
      ? `${integer.format(samples)}/${minimum} for percentile` : `${integer.format(samples)} timing samples`}</span>
  </>;
}

export function PerformanceTable({ endpoints, active, basis }: {
  endpoints: PerformanceEndpoint[]; active: number; basis: LatencyBasis;
}) {
  const [sorting, setSorting] = useState<{ col: Column; direction: Direction }>({ col: "samples", direction: "descending" });
  const { col, direction } = sorting;
  const activeEndpoints = endpoints.filter(({ report }) => report.latency_basis === basis);
  const rows = activeEndpoints.map((endpoint) => ({ ...endpoint, bucket: bucketFor(endpoint.report, active) }))
    .sort((a, b) => {
      const byId = a.offer.offer_id.localeCompare(b.offer.offer_id);
      if (col === "endpoint") return direction === "ascending" ? byId : -byId;
      const aa = measure(col, a.bucket);
      const bb = measure(col, b.bucket);
      if (aa === null || bb === null) return aa === bb ? byId : aa === null ? 1 : -1;
      return (direction === "ascending" ? aa - bb : bb - aa) || byId;
    });
  if (!rows.length) return null;
  const stamp = bucketLabel(active, rows[0].report.interval);
  const current = rows.some(({ bucket, report }) => bucket && bucket === report.buckets.at(-1));
  function sort(next: Column) {
    const defaultDirection = next === "endpoint" || next === "p50" || next === "p90" || next === "first" ? "ascending" : "descending";
    setSorting({ col: next, direction: col === next ? direction === "ascending" ? "descending" : "ascending" : defaultDirection });
  }

  return <Card className="min-w-0 space-y-3 p-4 sm:p-5">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="space-y-1">
        <h2 className="font-semibold">Endpoint comparison</h2>
        <p className="text-sm text-muted"><time dateTime={new Date(active).toISOString()}>{stamp} UTC</time> · {latencyClocks[basis]}</p>
      </div>
      {current && <Badge tone="muted">In progress</Badge>}
    </div>
    <div role="region" aria-label="Sortable provider endpoint comparison" tabIndex={0} className="overflow-x-auto">
      <table className="w-full min-w-[76rem] border-collapse text-left text-sm">
        <thead className="border-y border-border bg-surface2/60">
          <tr>{columns.map(({ key, label }) => <th key={key} scope="col"
            className={`px-2 py-2 align-top ${key === "endpoint" ? "sticky left-0 z-10 bg-surface2" : ""}`}
            aria-sort={key === col ? direction : undefined}>
            <button type="button" className="flex items-center gap-1 whitespace-nowrap text-xs font-semibold hover:text-brand focus-visible:outline-brand" onClick={() => sort(key)}>
              {label}{key === col && (direction === "ascending" ? <ArrowUp className="size-3" aria-hidden /> : <ArrowDown className="size-3" aria-hidden />)}
            </button>
          </th>)}</tr>
        </thead>
        <tbody>{rows.map(({ offer, bucket, report }) => <tr key={offer.offer_id} className="border-b border-border align-top">
          <th scope="row" className="sticky left-0 z-10 min-w-40 bg-surface px-2 py-2.5 text-left">
            <span className="font-semibold">{providerLabel(offer.provider)}</span>
            <code className="block wrap-anywhere text-xs font-normal text-muted">{offer.offer_id}</code>
            {offer.service_tier && offer.service_tier !== "default" && <span className="block text-xs text-muted">{serviceTierLabels[offer.service_tier]}</span>}
          </th>
          <td className="min-w-36 space-y-1 px-2 py-2.5">
            {bucket ? <>
              <p className="font-medium tabular-nums">{integer.format(bucket.samples)} sampled</p>
              {!!bucket.samples && <p className="text-xs text-muted">{bucket.failed} failed · {bucket.unconfirmed} unconfirmed</p>}
              {bucket.truncated && <Badge tone="amber">Sampling cap reached</Badge>}
            </> : <p className="text-xs text-muted">No matching bucket</p>}
          </td>
          {columns.slice(2).map(({ key }) => <td key={key} className="px-2 py-2.5">
            {metricValue(key as PerformanceMetric, bucket, report.minimum_tail_samples)}
          </td>)}
        </tr>)}</tbody>
      </table>
    </div>
    {current && <p className="text-xs text-muted">The latest bucket is partial. Each endpoint includes observations through its own read time.</p>}
  </Card>;
}
