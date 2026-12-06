import { useEffect, useMemo, useState } from "react";
import { Layers3 } from "lucide-react";
import { Button, Card } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { errorMessage, gatewayRequest, readGatewayWithBackoff, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import type { UsageSelection } from "./usageData";

type Report = {
  project_id: string;
  window: { from: string; to: string };
  as_of: string;
  coverage: { from: string; to: string } | null;
  totals: { hits: number; coalesced: number } | null;
};
type Result = { report: Report } | { issue: string; hidden?: boolean; canRetry?: boolean };
const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const timeoutMs = 10_000;

export function ResponseCacheActivity({ scope, filters, revision, backoff }: {
  scope: ProjectScope; filters: UsageSelection; revision: number; backoff: GatewayReadBackoff;
}) {
  const [attempt, setAttempt] = useState(0);
  const request = useMemo(() => ({ scope, filters, revision, backoff, attempt }), [scope, filters, revision, backoff, attempt]);
  const [loaded, setLoaded] = useState<{ request: typeof request; result: Result }>();
  useEffect(() => {
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([controller.signal, deadline]);
    const expiresAt = performance.now() + timeoutMs;
    const query = new URLSearchParams(Object.entries(request.filters).filter(([, value]) => Boolean(value)));
    query.set("project_id", request.scope.project_id);
    query.set("account_id", request.scope.account_id);
    const url = `/v1/usage/response-cache?${query}`;
    readGatewayWithBackoff(() => gatewayRequest<Report>(url, { cache: "no-store", signal }), {
      backoff: request.backoff, expiresAt, signal,
    }).then((report) => {
      signal.throwIfAborted();
      if (report?.project_id !== request.scope.project_id || report.window?.from !== request.filters.from
          || report.window.to !== request.filters.to || report.totals === undefined || report.coverage === undefined
          || (report.totals === null) !== (report.coverage === null)
          || !Number.isFinite(Date.parse(report.as_of)) || (report.coverage && (
            !Number.isFinite(Date.parse(report.coverage.from)) || !Number.isFinite(Date.parse(report.coverage.to))
            || Date.parse(report.coverage.from) >= Date.parse(report.coverage.to)
          )) || (report.totals && (![report.totals.hits, report.totals.coalesced].every((n) => Number.isSafeInteger(n) && n >= 0)))) {
        throw new ApiError(0, "invalid_cache_activity", "The gateway returned an incomplete response cache report.");
      }
      setLoaded({ request, result: { report } });
    }).catch((failure) => {
      if (controller.signal.aborted) return;
      const status = failure instanceof ApiError ? failure.status : undefined;
      const authorizationDenied = status === 401 || status === 403;
      const issue = authorizationDenied ? "Response cache activity requires Usage access for this project."
        : deadline.aborted ? "Reading response cache activity timed out." : errorMessage(failure);
      setLoaded({ request, result: { issue, hidden: status === 404 || status === 405, canRetry: !authorizationDenied } });
    });
    return () => controller.abort();
  }, [request]);
  const result = loaded?.request === request ? loaded.result : undefined;
  if (result && "issue" in result && result.hidden) return null;

  return <section aria-label="Exact response cache"><Card className="min-w-0 space-y-3 p-4 sm:p-5">
    <div className="flex items-start gap-3">
      <Layers3 className="mt-1 h-4 w-4 shrink-0 text-brand" aria-hidden />
      <div>
        <h2 className="font-display text-lg font-semibold">Exact response cache</h2>
        <p className="text-sm text-muted">Recorded gateway replies that reused an existing response. Counts use the time of reuse and may be incomplete.</p>
      </div>
    </div>
    {!result && <p className="text-sm text-muted" role="status">Loading response cache activity…</p>}
    {result && "issue" in result && <div className="space-y-2">
      <p className="text-sm text-muted" role="alert">{result.issue}</p>
      {result.canRetry && <Button variant="outline" size="sm" onClick={() => setAttempt((value) => value + 1)}>Retry cache activity</Button>}
    </div>}
    {result && "report" in result && <>
      {result.report.totals && result.report.coverage ? <>
        <dl className="grid grid-cols-2 gap-3">
          <div className="min-w-0 border-l border-border pl-3">
            <dt className="text-sm text-muted">Warm cache hits</dt>
            <dd className="mt-1 font-mono text-lg font-semibold tabular-nums">{result.report.totals.hits.toLocaleString()}</dd>
            <dd className="text-xs text-muted">Reused a completed reply</dd>
          </div>
          <div className="min-w-0 border-l border-border pl-3">
            <dt className="text-sm text-muted">Coalesced replies</dt>
            <dd className="mt-1 font-mono text-lg font-semibold tabular-nums">{result.report.totals.coalesced.toLocaleString()}</dd>
            <dd className="text-xs text-muted">Shared an identical admission</dd>
          </div>
        </dl>
        <p className="text-xs text-muted">Evidence from {date.formatRange(new Date(result.report.coverage.from), new Date(result.report.coverage.to))} UTC.</p>
      </> : <p className="text-sm text-muted" role="status">No response cache coverage for this date range.</p>}
    </>}
  </Card></section>;
}
