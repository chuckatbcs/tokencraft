import { useEffect, useId, useState } from "react";
import { Link } from "react-router-dom";
import { ChartNoAxesColumn } from "lucide-react";
import { Button } from "@/components/ui";
import { readGatewayWithBackoff, type ProjectScope } from "@/lib/gateway";
import { comparisonApi, errorMessage, type TraceBaseline as Baseline } from "@/surfaces/comparison/api";
import { durationLabel } from "./traceTiming";

const timingNames = { elapsed: "Admission to outcome", queue: "Queue before dispatch", publication: "Artifact publication" };
const readTimeout = 10_000;
const utcTime = new Intl.DateTimeFormat(undefined, {
  month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "UTC",
});

function difference(current: number | null, median: number | null) {
  if (current == null || median == null) return "—";
  const delta = current - median;
  if (delta === 0) return "Same as median";
  return `${durationLabel(Math.abs(delta))} ${delta > 0 ? "longer" : "shorter"}`;
}

export function TraceBaseline({ scope, requestId, revision, sampleLink }: {
  scope: ProjectScope; requestId: string; revision: string; sampleLink: (id: string) => string;
}) {
  const panel = useId();
  const { account_id, project_id } = scope;
  const [open, setOpen] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ attempt: number; revision: string; data?: Baseline; error?: string }>();
  const current = result?.attempt === attempt && result.revision === revision ? result : undefined;

  useEffect(() => {
    if (!open || current) return;
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(readTimeout);
    const signal = AbortSignal.any([controller.signal, deadline]);
    void readGatewayWithBackoff(
      () => comparisonApi.traceBaseline({ account_id, project_id }, requestId, signal),
      { backoff: { current: undefined }, expiresAt: performance.now() + readTimeout, signal },
    ).then((data) => {
      if (!controller.signal.aborted) {
        signal.throwIfAborted();
        setResult({ attempt, revision, data });
      }
    }).catch((cause) => {
      if (!controller.signal.aborted) setResult({ attempt, revision,
        error: deadline.aborted ? "Timed out reading the timing baseline." : errorMessage(cause) });
    });
    return () => controller.abort();
  }, [account_id, project_id, requestId, open, current, attempt, revision]);

  const baseline = current?.data;
  return (
    <section aria-label="Timing baseline" className="tc-trace-baseline border-b border-border">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3">
        <h4 className="flex items-center gap-2 text-sm font-semibold"><ChartNoAxesColumn className="h-4 w-4 text-brand" aria-hidden /> Timing baseline</h4>
        <Button type="button" size="sm" variant="outline" aria-expanded={open} aria-controls={panel}
          onClick={() => setOpen(!open)}>{open ? "Hide comparison" : "Compare similar requests"}</Button>
      </div>
      <div id={panel} hidden={!open} className="space-y-3 px-4 pb-4" aria-busy={open && !current}>
        {open && !current && <p role="status" className="text-xs text-muted">Reading the timing baseline…</p>}
        {current?.error && <div className="flex flex-wrap items-center gap-2">
          <p role="alert" className="text-xs text-muted">{current.error}</p>
          <Button type="button" size="sm" variant="ghost" onClick={() => setAttempt(attempt + 1)}>Retry baseline</Button>
        </div>}
        {baseline && <>
          <p className="text-xs text-muted">
            {baseline.request_ids.length === 0 ? "No earlier successful requests matched." : `${baseline.request_ids.length} comparable successful ${baseline.request_ids.length === 1 ? "request" : "requests"}.`}
            {" "}Seven days before admission, matching the model, workload, gateway offer, client, and app.
          </p>
          <div className="overflow-x-auto">
            <table className="tc-trace-baseline-table w-full text-left text-xs">
              <thead className="text-muted"><tr>
                <th scope="col">Recorded timing</th><th scope="col">This request</th>
                <th scope="col">Median</th><th scope="col">Difference</th>
              </tr></thead>
              <tbody>{baseline.timings.map(({ metric, request_ms, median_ms, samples }) => (
                <tr key={metric}>
                  <th scope="row" className="font-medium">{timingNames[metric]}</th>
                  <td className="font-mono tabular-nums">{request_ms == null ? "—" : durationLabel(request_ms)}</td>
                  <td className="font-mono tabular-nums">
                    {median_ms == null ? "—" : durationLabel(median_ms)}
                    <span className="block font-sans text-muted">{samples} {samples === 1 ? "sample" : "samples"}</span>
                  </td>
                  <td>{difference(request_ms, median_ms)}</td>
                </tr>
              ))}</tbody>
            </table>
          </div>
          {baseline.request_ids.length > 0 && <details className="text-xs text-muted">
            <summary className="cursor-pointer font-medium text-fg">Sample requests</summary>
            <p className="mt-2">{utcTime.formatRange(new Date(baseline.window_start), new Date(baseline.window_end))} UTC · Offer <code className="wrap-break-word">{baseline.offer_id}</code></p>
            <ul className="mt-2 flex max-h-36 flex-wrap gap-2 overflow-auto">
              {baseline.request_ids.map((id) => <li key={id} className="min-w-0">
                <Link to={sampleLink(id)} className="inline-block border border-border px-2 py-1 font-mono wrap-break-word text-brand hover:underline">{id}</Link>
              </li>)}
            </ul>
          </details>}
        </>}
      </div>
    </section>
  );
}
