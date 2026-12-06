import { useMemo, useState } from "react";
import { ArrowUpRight } from "lucide-react";
import { Link } from "react-router-dom";
import { Button, Card } from "@/components/ui";
import type { GatewayReadBackoff, ProjectScope } from "@/lib/gateway";
import type { UsageFilters } from "@/surfaces/comparison/api";
import { shortDay, usageModelName, type UsageWindow } from "@/surfaces/dashboard/usage/usageData";
import { usageRequestsLink } from "@/surfaces/dashboard/usageRequestsLink";
import { rankingMetrics, trendDays, useRankingsReport, type RankingMetric, type RankingsReport } from "./projectRankingData";

export function ProjectRankingTrend({ scope, window, clientRef, model, metric, backoff, canReadRequests }: {
  scope: ProjectScope; window: UsageWindow; clientRef: string; model: string; metric: RankingMetric; backoff: GatewayReadBackoff; canReadRequests: boolean;
}) {
  const [revision, setRevision] = useState(0);
  const filters = useMemo<UsageFilters>(() => ({ ...window, model, client_ref: clientRef, group_by: "day", secondary_group_by: "model",
    app_ref: "", provider: "", api_key_ref: "", credential_id: "" }), [window, clientRef, model]);
  const { data, issue, loading } = useRankingsReport(scope, filters, backoff, revision);
  return <Card className="min-w-0 space-y-3 p-4 sm:p-5">
    <div className="space-y-1">
      <h2 className="font-semibold">Daily model trend</h2>
      <p className="wrap-anywhere text-sm text-muted">{usageModelName(model)} · {rankingMetrics[metric].label} · UTC</p>
    </div>
    {loading && <p role="status" className="text-sm text-muted">Loading daily usage…</p>}
    {issue && <div className="space-y-2"><p role="alert" className="text-sm text-muted">{issue}</p>
      <Button type="button" size="sm" variant="outline" onClick={() => setRevision((value) => value + 1)}>Retry daily usage</Button>
    </div>}
    {data && <TrendBars key={`${window.from}/${window.to}/${model}/${metric}`} data={data} model={model} metric={metric} scope={scope} canReadRequests={canReadRequests} />}
  </Card>;
}

function TrendBars({ data, model, metric, scope, canReadRequests }: {
  data: RankingsReport; model: string; metric: RankingMetric; scope: ProjectScope; canReadRequests: boolean;
}) {
  const points = trendDays(data.report.window, data.rows, model, metric);
  const latest = points.reduce((value, point, index) => point.requests > 0 ? index : value, -1);
  const [picked, setPicked] = useState(Math.max(0, latest));
  const [hover, setHover] = useState<number>();
  const active = hover ?? picked;
  const point = points[active];
  const max = points.reduce((maximum, { value }) => value !== undefined && value > maximum ? value : maximum, 0n);
  const definition = rankingMetrics[metric];
  if (latest < 0 || !point) return <p className="text-sm text-muted">No accepted requests for this exact model in the selected window.</p>;

  return <div className="min-w-0 space-y-3">
    <div className="overflow-x-auto" aria-label="Daily usage chart">
      <div className="grid gap-1" style={{ gridTemplateColumns: `repeat(${points.length}, minmax(24px, 1fr))` }}>
        {points.map(({ day, value }, index) => {
          const height = value === undefined || max === 0n ? 0 : Number(value * 1_000n / max) / 10;
          return <button key={day} type="button" aria-pressed={active === index} onMouseEnter={() => setHover(index)} onMouseLeave={() => setHover(undefined)}
            onFocus={() => setHover(index)} onBlur={() => setHover(undefined)} onClick={() => { setPicked(index); setHover(undefined); }}
            aria-label={`${day}: ${value === undefined ? "No recorded evidence" : definition.format(value)}`}
            className="group flex h-32 min-w-0 flex-col justify-end gap-1 bg-surface2/40 px-0.5 pt-1 focus-visible:outline-brand">
            <span className={`w-full ${active === index ? "bg-brand" : "bg-brand/55 group-hover:bg-brand/75"}`}
              style={{ height: `${height}%`, minHeight: value === undefined ? 0 : 2 }} />
            {value === undefined && <span aria-hidden className="h-px w-full border-t border-dashed border-muted" />}
          </button>;
        })}
      </div>
    </div>
    <div className="flex flex-wrap justify-between gap-2 text-xs text-muted">
      <span>{shortDay(points[0].day)}</span><span>{shortDay(points.at(-1)!.day)}</span>
    </div>
    <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3 text-sm">
      <div className="min-w-0 space-y-1">
        <p className="font-semibold"><time dateTime={point.day}>{shortDay(point.day)} UTC</time> · {point.value === undefined ? "No recorded evidence" : definition.format(point.value)}</p>
        <p className="text-xs text-muted">{point.requests.toLocaleString()} {point.requests === 1 ? "request" : "requests"}</p>
      </div>
      {canReadRequests && point.requests > 0 && <Link to={usageRequestsLink(scope, data.report, { key: point.day, secondary_key: model })}
        className="inline-flex items-center gap-1 text-xs font-medium text-brand hover:underline">View requests for this day <ArrowUpRight className="size-3.5" aria-hidden /></Link>}
    </div>
  </div>;
}
