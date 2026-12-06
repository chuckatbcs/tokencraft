import { Link } from "react-router-dom";
import { ArrowUpRight } from "lucide-react";
import { Button, Card } from "@/components/ui";
import type { UsageReport } from "@/surfaces/comparison/api";
import { availableMetrics, metrics, windowLabel, type MetricId, type UsageWindow } from "./usageData";
import type { UsageResult } from "./useUsageReport";

const formatPercent = new Intl.NumberFormat(undefined, { style: "percent", maximumFractionDigits: 1 });
const cellClass = "wrap-anywhere px-2 py-2 align-top sm:px-4 sm:py-3";

function usageChange(current: bigint | null, previous: bigint | null, format: (value: bigint) => string) {
  if (current === null || previous === null) return { summary: "Unavailable" };
  const difference = current - previous;
  if (difference === 0n) return { summary: "No change" };
  const magnitude = difference < 0n ? -difference : difference;
  const direction = difference < 0n ? "lower" : "higher";
  return {
    summary: `${format(magnitude)} ${direction}`,
    percentage: previous > 0n ? `${formatPercent.format(Number(magnitude) / Number(previous))} ${direction}` : undefined,
  };
}

export function UsageComparison({ id, current, previous, window, onRetry, requestLink }: {
  id: string; current: UsageReport; previous?: UsageResult; window: UsageWindow; onRetry: () => void;
  requestLink?: (report: UsageReport) => string;
}) {
  const report = previous?.report;
  const keys = new Set<MetricId>([...availableMetrics(current), ...(report ? availableMetrics(report) : [])]);
  const asOfDay = current.as_of.slice(0, 10);
  const partial = asOfDay >= current.window.from && asOfDay < current.window.to;

  return <section id={id} aria-label="Usage period comparison">
    <Card className="min-w-0 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-3 sm:px-4">
        <div>
          <h2 className="font-display text-lg font-semibold">Usage period comparison</h2>
          <p className="text-xs text-muted">Previous period · {windowLabel(window)} UTC</p>
        </div>
        {report && requestLink && <Link to={requestLink(report)} className="inline-flex items-center gap-1 text-xs font-semibold text-brand hover:underline focus-visible:outline-brand sm:text-sm">
          Previous period requests <ArrowUpRight className="size-3.5" aria-hidden />
        </Link>}
      </div>
      {!previous && <p role="status" className="border-t border-border px-3 py-3 text-sm text-muted sm:px-4">Loading previous usage…</p>}
      {previous?.error && <div role="alert" className="flex flex-wrap items-center gap-3 border-t border-border px-3 py-3 text-sm sm:px-4">
        <p className="text-rose-700 dark:text-rose-300">{previous.error}</p>
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>Retry comparison</Button>
      </div>}
      {report && <table className="w-full table-fixed border-t border-border text-left text-xs sm:text-sm">
        <thead className="border-b border-border bg-surface2/70 text-muted">
          <tr>
            <th scope="col" className={`${cellClass} w-[29%]`}>Metric</th>
            <th scope="col" className={cellClass}>Selected period{partial && <span className="block text-xs font-normal">In progress</span>}</th>
            <th scope="col" className={cellClass}>Previous period</th>
            <th scope="col" className={cellClass}>Change</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-border">
          {Array.from(keys, (key) => {
            const { label, read, format } = metrics[key];
            const value = read(current.totals);
            const priorValue = read(report.totals);
            const change = usageChange(value, priorValue, format);
            return <tr key={key}>
              <th scope="row" className={`${cellClass} font-medium`}>{label}</th>
              <td className={`${cellClass} font-mono tabular-nums`}>{value === null ? "Unavailable" : format(value)}</td>
              <td className={`${cellClass} font-mono tabular-nums`}>{priorValue === null ? "Unavailable" : format(priorValue)}</td>
              <td className={cellClass}>
                <span className="font-medium">{change.summary}</span>
                {change.percentage && <span className="block text-xs text-muted">{change.percentage}</span>}
              </td>
            </tr>;
          })}
        </tbody>
      </table>}
    </Card>
  </section>;
}
