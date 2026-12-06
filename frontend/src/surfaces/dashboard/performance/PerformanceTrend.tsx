import { useRef, type KeyboardEvent } from "react";
import { Badge, Card } from "@/components/ui";
import { providerLabel } from "@/surfaces/comparison/api";
import {
  bucketFor, bucketLabel, performanceMetrics, type PerformanceEndpoint, type PerformanceMetric,
} from "./providerPerformance";

const tones = ["bg-sky-500", "bg-orange-500", "bg-violet-500", "bg-emerald-500"];

export function PerformanceTrend({ endpoints, times, metric, active, onSelect }: {
  endpoints: PerformanceEndpoint[]; times: number[]; metric: PerformanceMetric; active: number;
  onSelect: (timestamp: number) => void;
}) {
  const places = useRef(new Map<number, HTMLButtonElement>());
  const definition = performanceMetrics[metric];
  const interval = endpoints[0]?.report.interval ?? "day";
  const rows = times.map((start) => ({
    start, values: endpoints.map(({ report }) => {
      const bucket = bucketFor(report, start);
      const limited = metric === "tools" ? bucket?.tool_quality?.truncated : bucket?.truncated;
      return { value: bucket ? definition.value(bucket) : null, limited: limited ?? false };
    }),
  }));
  const maximum = metric === "success" || metric === "tools" ? 100 : Math.max(0, ...rows.flatMap((row) => row.values.map(({ value }) => value ?? 0)));
  const hasValues = rows.some((row) => row.values.some(({ value }) => value !== null));
  const chartMax = maximum || 1;

  function move(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const next = event.key === "ArrowRight" ? Math.min(times.length - 1, index + 1)
      : event.key === "ArrowLeft" ? Math.max(0, index - 1)
      : event.key === "Home" ? 0 : event.key === "End" ? times.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    onSelect(times[next]);
    places.current.get(times[next])?.focus();
  }

  return <Card className="min-w-0 space-y-3 p-4 sm:p-5">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="min-w-0 space-y-1">
        <h2 className="font-semibold">{definition.label} trend</h2>
        <p className="text-xs text-muted">By request admission time in UTC. Choose a bucket to compare its endpoints.</p>
      </div>
      <Badge tone="muted">{interval === "hour" ? "Hourly" : "Daily"}</Badge>
    </div>
    {!hasValues && <p role="status" className="text-sm text-muted">No usable {definition.label.toLowerCase()} measurements in this window.</p>}
    <ul aria-label="Endpoint series" className="flex flex-wrap gap-x-4 gap-y-1.5">
      {endpoints.map(({ offer }, index) => <li key={offer.offer_id} className="flex min-w-0 items-baseline gap-1.5 text-xs">
        <span aria-hidden className={`size-2 shrink-0 ${tones[index]}`} />
        <span className="min-w-0 wrap-anywhere">{providerLabel(offer.provider)} · {offer.offer_id}</span>
      </li>)}
    </ul>
    <div className="flex min-w-0 items-stretch gap-2">
      <div aria-hidden className="flex shrink-0 flex-col justify-between pb-3 text-right text-[0.625rem] text-muted sm:text-xs">
        <span>{hasValues ? definition.format(maximum) : "—"}</span><span>{hasValues ? definition.format(0) : "—"}</span>
      </div>
      <div className="min-w-0 flex-1 overflow-x-auto pb-2" aria-label="Provider performance chart">
        <div className="grid min-w-full gap-1" style={{ gridTemplateColumns: `repeat(${times.length}, minmax(${endpoints.length > 2 ? 38 : 28}px, 1fr))` }}>
          {rows.map(({ start, values }, index) => {
            const text = values.map(({ value, limited }, i) => `${endpoints[i].offer.offer_id}: ${value === null ? "no measurement" : definition.format(value)}${limited ? " from a capped sample" : ""}`);
            const selected = active === start;
            return <button key={start} ref={(node) => {
              if (node) places.current.set(start, node);
              else places.current.delete(start);
            }} type="button" tabIndex={selected ? 0 : -1}
              onClick={() => onSelect(start)} onKeyDown={(event) => move(event, index)}
              aria-pressed={selected} aria-label={`${bucketLabel(start, interval)} UTC, ${text.join(", ")}`}
              title={text.join("\n")}
              className={`relative flex h-32 min-w-0 items-end gap-px border-b px-0.5 pt-0.5 focus-visible:outline-brand sm:h-44 ${selected
                ? "border-brand bg-brand/10" : "border-border bg-surface2/50 hover:bg-surface2"}`}>
              {values.map(({ value, limited }, series) => value === null
                ? <span key={endpoints[series].offer.offer_id} aria-hidden className="mb-0.5 h-0 min-w-0 flex-1 border-t border-dashed border-muted" />
                : <span key={endpoints[series].offer.offer_id} aria-hidden
                  style={{ height: `${Math.max(2, 100 * value / chartMax)}%` }}
                  className={`min-w-0 flex-1 ${tones[series]} ${limited ? "opacity-55" : ""}`} />)}
            </button>;
          })}
        </div>
      </div>
    </div>
    {!!times.length && <div className="flex flex-wrap justify-between gap-2 text-xs text-muted">
      <time dateTime={new Date(times[0]).toISOString()}>{bucketLabel(times[0], interval)} UTC</time>
      <span>Dashed marks indicate unavailable observations</span>
      <time dateTime={new Date(times.at(-1)!).toISOString()}>{bucketLabel(times.at(-1)!, interval)} UTC</time>
    </div>}
  </Card>;
}
