import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import { BarChart3 } from "lucide-react";
import { Button } from "@/components/ui";
import { errorMessage, isGatewayEndpointUnavailable, readGatewayWithBackoff, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import type { HistoryFilters } from "@/surfaces/comparison/api";
import { statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import { dateRangeError, shiftDate } from "./historyDiagnostics";
import { histogramStatuses, readRequestHistogram, type RequestHistogram, type RequestHistogramDay } from "./requestHistogram";

const label = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", month: "short", day: "numeric" });
const countLabel = new Intl.NumberFormat();
const compactCount = new Intl.NumberFormat(undefined, { notation: "compact" });
const timeoutMs = 10_000;
type Observation = { key: string; data?: RequestHistogram; error?: string };

export function RequestActivityChart({ scope, filters, boundClient, revision, onDay }: {
  scope: ProjectScope; filters: HistoryFilters; boundClient?: string | null; revision: number; onDay: (day: string) => void;
}) {
  const { account_id, project_id } = scope;
  const client = boundClient ?? filters.client_ref ?? null;
  const [retry, setRetry] = useState(0);
  const [read, setRead] = useState<Observation>();
  const key = JSON.stringify([account_id, project_id, client, filters, revision, retry]);
  const current = read?.key === key ? read : undefined;
  const invalidDate = dateRangeError(filters);
  const backoff = useMemo<GatewayReadBackoff>(() => ({ current: undefined }), [account_id, project_id, client]);

  useEffect(() => {
    if (invalidDate) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([controller.signal, timeout]);
    const request = () => readRequestHistogram({ account_id, project_id }, filters, client, signal);
    void readGatewayWithBackoff(request, { signal, backoff, expiresAt: performance.now() + timeoutMs }).then((data) => {
      if (!controller.signal.aborted) setRead({ key, data });
    }).catch((cause) => {
      if (controller.signal.aborted) return;
      setRead({ key, error: timeout.aborted ? "Reading request volume timed out."
        : isGatewayEndpointUnavailable(cause) ? "This gateway does not provide request volume." : errorMessage(cause) });
    });
    return () => controller.abort();
  }, [account_id, backoff, client, filters, invalidDate, key, project_id]);

  return <section className="tc-request-activity" aria-label="Requests by UTC day">
    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
      <h3 className="mr-auto flex items-center gap-1.5 font-semibold"><BarChart3 className="h-4 w-4 text-brand" aria-hidden /> Request volume</h3>
      {current?.data && <p className="text-muted">
        {countLabel.format(current.data.total)} {current.data.total === 1 ? "request" : "requests"} · {windowLabel(current.data)}
      </p>}
    </div>
    {!invalidDate && !current && <p className="pt-2 text-xs text-muted" role="status">Reading request volume…</p>}
    {invalidDate && <p role="alert" className="pt-2 text-xs text-muted">{invalidDate}</p>}
    {current?.error && <div className="flex flex-wrap items-center gap-2 pt-2">
      <p role="alert" className="text-xs text-muted">{current.error}</p>
      <Button type="button" size="sm" variant="outline" onClick={() => setRetry((value) => value + 1)}>Retry volume</Button>
    </div>}
    {current?.data && (current.data.total === 0
      ? <p className="pt-2 text-xs text-muted" role="status">No matching requests in this UTC window.</p>
      : <VolumeBars key={key} data={current.data} onDay={onDay} />)}
  </section>;
}

function windowLabel({ from, to }: RequestHistogram) {
  const end = shiftDate(to, -1);
  return from === end ? `${label.format(Date.parse(from))} UTC` : `${label.format(Date.parse(from))}–${label.format(Date.parse(end))} UTC`;
}

function dayDescription(day: RequestHistogramDay) {
  const attention = day.failed + day.awaiting_reconciliation;
  return `${day.day} UTC, ${countLabel.format(day.total)} ${day.total === 1 ? "request" : "requests"}${attention ? `, ${countLabel.format(attention)} failed or unconfirmed` : ""}`;
}

function VolumeBars({ data, onDay }: { data: RequestHistogram; onDay: (day: string) => void }) {
  const points = useRef(new Map<string, HTMLButtonElement>());
  const latest = data.buckets.reduce((last, day, index) => day.total > 0 ? index : last, 0);
  const [focus, setFocus] = useState(latest);
  const [hover, setHover] = useState<number>();
  const focused = data.buckets[hover ?? focus];
  const max = Math.max(...data.buckets.map(({ total }) => total));
  const activeStatuses = histogramStatuses.filter((status) => data.buckets.some((day) => day[status] > 0));

  function move(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    const next = event.key === "ArrowRight" ? Math.min(data.buckets.length - 1, index + 1)
      : event.key === "ArrowLeft" ? Math.max(0, index - 1)
      : event.key === "Home" ? 0 : event.key === "End" ? data.buckets.length - 1 : -1;
    if (next < 0) return;
    event.preventDefault();
    setHover(undefined);
    points.current.get(data.buckets[next].day)?.focus();
  }

  return <>
    <div className="tc-request-activity-bars" aria-label="Daily request volumes">
      {data.buckets.map((day, index) => {
        const description = dayDescription(day);
        return <button key={day.day} type="button" className="tc-request-activity-day" title={description}
          ref={(node) => { if (node) points.current.set(day.day, node); else points.current.delete(day.day); }}
          tabIndex={index === focus ? 0 : -1} onFocus={() => setFocus(index)} onKeyDown={(event) => move(event, index)}
          onMouseEnter={() => setHover(index)} onMouseLeave={() => setHover(undefined)}
          aria-label={`Filter to ${description}`} onClick={() => onDay(day.day)}>
          <span aria-hidden className="font-mono text-[0.625rem] tabular-nums">{compactCount.format(day.total)}</span>
          <span aria-hidden className="tc-request-activity-track">
            {day.total > 0 && <span className="tc-request-activity-bar" style={{ "--request-total": `${day.total / max * 100}%` } as CSSProperties}>
              {activeStatuses.map((status) => day[status] > 0 && <span key={status} data-status={status} style={{ flexGrow: day[status] }} />)}
            </span>}
          </span>
          <time className="whitespace-nowrap text-xs text-muted" dateTime={day.day} aria-hidden>{label.format(Date.parse(day.day))}</time>
        </button>;
      })}
    </div>
    <div className="flex flex-wrap gap-x-3 gap-y-1 border-t border-border/70 pt-2 text-xs text-muted">
      <time dateTime={focused.day} className="text-fg">{label.format(Date.parse(focused.day))} UTC</time>
      {focused.total === 0 ? <span>No requests</span> : activeStatuses.map((status) => focused[status] > 0 && <span key={status} className="flex items-center gap-1.5">
        <span className="tc-request-activity-legend size-2 shrink-0 rounded-sm" data-status={status} aria-hidden />
        {countLabel.format(focused[status])} {statusNames[status].toLowerCase()}
      </span>)}
    </div>
  </>;
}
