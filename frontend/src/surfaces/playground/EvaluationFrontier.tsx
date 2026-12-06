import { useState } from "react";
import { ToggleChips } from "@/components/ui";
import { formatNanoUsd } from "@/surfaces/comparison/api";
import { durationLabel } from "@/surfaces/requests/traceTiming";

type Metric = "cost" | "time";
type Evidence = { pass?: boolean; elapsedMs?: number; reportedUsdNanos?: string };
type Series = { model: string; cases: (Evidence | null)[] };
type Summary = { model: string; planned: number; passed: number; graded: number };
type PlotPoint = Summary & { x: number; rank: bigint; measure: string };

const percent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
const ticks = [1, 0.75, 0.5, 0.25, 0];
const metricLabel = { cost: "Average reported USD per case", time: "Median completion time" };

function modelEvidence(series: Series, metric: Metric): PlotPoint | (Summary & { x?: never }) {
  const graded = series.cases.filter((result) => result?.pass !== undefined);
  const passed = graded.filter((result) => result?.pass === true).length;
  const summary = { model: series.model, planned: series.cases.length, passed, graded: graded.length };
  if (graded.length !== series.cases.length) return summary;

  if (metric === "cost") {
    const costs = graded.flatMap((result) => result?.reportedUsdNanos === undefined ? [] : [BigInt(result.reportedUsdNanos)]);
    if (costs.length === graded.length) {
      const total = costs.reduce((sum, cost) => sum + cost, 0n);
      return { ...summary, x: Number(total) / graded.length,
        rank: total, measure: formatNanoUsd(String(total), graded.length) };
    }
  } else {
    const times = graded.flatMap((result) => result?.elapsedMs === undefined ? [] : [result.elapsedMs]).sort((a, b) => a - b);
    if (times.length === graded.length) {
      const middle = (times.length - 1) / 2;
      const doubled = times[Math.floor(middle)] + times[Math.ceil(middle)];
      return { ...summary, x: doubled / 2, rank: BigInt(doubled), measure: durationLabel(doubled / 2) };
    }
  }
  return summary;
}

export function EvaluationFrontier({ series }: { series: Series[] }) {
  const [metric, setMetric] = useState<Metric>("cost");
  const [selected, setSelected] = useState<string>();
  const observed = series.filter((row) => row.cases.length > 0).map((row) => modelEvidence(row, metric));
  const plotted = observed.filter((row): row is PlotPoint => row.x !== undefined);
  const active = plotted.find(({ model }) => model === selected);
  const maximum = plotted.reduce<PlotPoint | undefined>((max, row) => !max || row.rank > max.rank ? row : max, undefined);
  const ceiling = maximum?.x || 1;
  const maxLabel = maximum?.x ? maximum.measure : metric === "cost" ? "$0.000000001" : "1 ms";

  return <section aria-label="Evaluation trade-offs" className="min-w-0 space-y-3 rounded-lg border border-border p-3 sm:p-4">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h4 className="font-semibold">{metric === "cost" ? "Pass rate and cost" : "Pass rate and completion time"}</h4>
      <ToggleChips<Metric> label="Evaluation comparison measure" look="segmented" value={metric} onValueChange={setMetric}
        items={[{ value: "cost", label: "Cost" }, { value: "time", label: "Completion time" }]} />
    </div>
    {plotted.length ? <>
      <div className="grid grid-cols-[3rem_minmax(0,1fr)] gap-x-2 gap-y-1 py-1 text-xs text-muted">
        <p className="col-span-2 pb-1">Pass rate across this suite</p>
        <div aria-hidden className="relative h-40">
          {ticks.map((tick) => <span key={tick} className="absolute right-0 -translate-y-1/2 font-mono"
            style={{ top: `${(1 - tick) * 100}%` }}>{percent.format(tick)}</span>)}
        </div>
        <div aria-hidden className="relative mx-2 h-40 border-l border-border">
          {ticks.map((tick) => <div key={tick} className="absolute inset-x-0 border-t border-border"
            style={{ top: `${(1 - tick) * 100}%` }} />)}
          {plotted.map((row) => <span key={row.model}
            className={`absolute size-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-surface bg-brand ${row.model === active?.model ? "z-10 ring-2 ring-brand ring-offset-2 ring-offset-surface" : ""}`}
            style={{ left: `${row.x / ceiling * 100}%`, top: `${(1 - row.passed / row.graded) * 100}%` }} />)}
        </div>
        <div aria-hidden className="col-start-2 mx-1 mt-1 flex justify-between gap-2 font-mono">
          <span>{metric === "cost" ? "$0" : "0 ms"}</span><span>{maxLabel}</span>
        </div>
        <p className="col-start-2 text-center">{metricLabel[metric]}</p>
      </div>
      <ul aria-label="Models with complete evaluation evidence" className="grid gap-2 md:grid-cols-2">
        {plotted.map((row) => {
          const dominated = plotted.some((other) => other.rank <= row.rank && other.passed >= row.passed
            && (other.rank < row.rank || other.passed > row.passed));
          return <li key={row.model} className="min-w-0">
            <button type="button" aria-pressed={row.model === active?.model} onClick={() => setSelected(row.model)}
              className="w-full space-y-1 rounded border border-border p-2 text-left text-xs hover:bg-surface2 aria-pressed:border-brand">
              <span className="block wrap-anywhere text-sm font-medium">{row.model}</span>
              <span className="block text-muted">{row.passed} / {row.graded} passed · {row.measure}
                {plotted.length > 1 && !dominated && " · On the frontier"}</span>
            </button>
          </li>;
        })}
      </ul>
    </> : <p className="text-sm text-muted">The chart needs a grade and {metric === "cost" ? "a reported cost" : "a completion time"} for every case.</p>}
    {observed.some((row) => row.x === undefined) && <ul aria-label="Models with incomplete evaluation evidence" className="space-y-1 text-xs text-muted">
      {observed.filter((row) => row.x === undefined).map((row) => <li key={row.model} className="wrap-anywhere">
        {row.model} · {row.graded < row.planned ? `${row.graded} / ${row.planned} cases graded` : `${metricLabel[metric]} unavailable`}
      </li>)}
    </ul>}
  </section>;
}
