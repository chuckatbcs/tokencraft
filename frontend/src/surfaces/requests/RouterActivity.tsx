import { useEffect, useState, type FormEvent } from "react";
import { Activity, ArrowUpRight } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { Button, Card, Input, Select } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { errorMessage, gatewayRequest, readGatewayWithBackoff, isProviderId, withProject, type ProjectScope } from "@/lib/gateway";
import { formatNanoUsd, providerLabel } from "@/surfaces/comparison/api";
import { recentWindow } from "@/surfaces/dashboard/usage/usageData";
import { ProjectStatus, useProject } from "@/surfaces/projects/ProjectScope";
import { dateRangeError, shiftDate, validDate } from "./historyDiagnostics";

const routers = { "auto-code": "Auto Code", "zero-rated": "Zero-rated" } as const;
type Router = keyof typeof routers;
const evidence = ["requests", "succeeded", "failed", "pending", "unconfirmed", "canceled", "fell_back", "provider_cost_requests"] as const;
type Totals = Record<(typeof evidence)[number], number>;
type Window = { from: string; to: string };
type Bucket = Totals & {
  day: string; model: string; provider: string; estimated_usd_nanos: string; provider_reported_usd_nanos: string | null;
  latest_request_id: string; latest_request_at: string;
};
type Report = Window & { router: Router; project_id: string; client_ref: string | null; buckets: Bucket[] };
type Target = Totals & { model: string; provider: string; estimated: bigint; reported: bigint; latestId: string; latestAt: string };
const requestId = /^req_[0-9a-hjkmnp-tv-z]{26}$/;
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const money = /^\d{1,32}$/;
const dateFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
const number = new Intl.NumberFormat();
const label = "block min-w-0 space-y-1 text-xs font-medium";

function days({ from, to }: Window) {
  return (Date.parse(to) - Date.parse(from)) / 86_400_000;
}

function emptyTotals(): Totals {
  return { requests: 0, succeeded: 0, failed: 0, pending: 0, unconfirmed: 0, canceled: 0, fell_back: 0, provider_cost_requests: 0 };
}

async function readReport(scope: ProjectScope, client: string | null, router: Router, window: Window, signal: AbortSignal) {
  const params = new URLSearchParams({ ...scope, ...window, router, ...(client && { client_ref: client }) });
  const value = await gatewayRequest<Report>(`/v1/requests/router-activity?${params}`, { signal, cache: "no-store", redirect: "error" });
  if (value?.project_id !== scope.project_id || value.client_ref !== client || value.router !== router
    || value.from !== window.from || value.to !== window.to || !Array.isArray(value.buckets) || value.buckets.length > 2000) {
    throw new ApiError(502, "router_activity_invalid", "The gateway returned a report for a different project or window.");
  }
  const unique = new Set<string>();
  let requests = 0;
  for (const row of value.buckets) {
    const key = JSON.stringify([row?.day, row?.model, row?.provider]);
    if (!row || unique.has(key) || !validDate(row.day) || row.day < window.from || row.day >= window.to
      || typeof row.model !== "string" || !identifier.test(row.model) || !isProviderId(row.provider)
      || evidence.some((field) => !Number.isSafeInteger(row[field]) || row[field] < 0 || row[field] > row.requests)
      || row.requests !== row.succeeded + row.failed + row.pending + row.unconfirmed + row.canceled || !row.requests
      || typeof row.estimated_usd_nanos !== "string" || !money.test(row.estimated_usd_nanos)
      || (row.provider_cost_requests ? typeof row.provider_reported_usd_nanos !== "string" || !money.test(row.provider_reported_usd_nanos)
        : row.provider_reported_usd_nanos !== null)
      || !requestId.test(row.latest_request_id) || !Number.isFinite(Date.parse(row.latest_request_at))
      || new Date(row.latest_request_at).toISOString().slice(0, 10) !== row.day) {
      throw new ApiError(502, "router_activity_invalid", "The gateway returned invalid routing evidence.");
    }
    unique.add(key);
    requests += row.requests;
  }
  if (requests > 10_000) throw new ApiError(502, "router_activity_invalid", "The gateway returned too many routing receipts.");
  return value;
}

export default function RouterActivity() {
  const { scope, project } = useProject();
  if (!scope || !project) return <ProjectStatus />;
  if (project.role === "billing_viewer") return <Card className="p-5 text-sm text-muted">Your project role cannot read router activity.</Card>;
  return <ActivityWorkspace key={JSON.stringify([scope, project.client_ref])} scope={scope} client={project.client_ref} />;
}

function ActivityWorkspace({ scope, client }: { scope: ProjectScope; client: string | null }) {
  const [search, setSearch] = useSearchParams();
  const [defaultWindow] = useState(() => recentWindow(7));
  const from = search.get("from") ?? defaultWindow.from;
  const to = search.get("to") ?? defaultWindow.to;
  const router: Router = search.get("router") === "zero-rated" ? "zero-rated" : "auto-code";
  const [attempt, setAttempt] = useState(0);
  const [formError, setFormError] = useState("");
  const [read, setRead] = useState<{ key: string; report?: Report; error?: string }>();
  const { account_id, project_id } = scope;
  const key = JSON.stringify([from, to, router, attempt]);
  const invalid = !from || !to || Boolean(dateRangeError({ from, to })) || days({ from, to }) > 31;
  const selectedDay = search.get("day");

  useEffect(() => {
    if (invalid) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(12_000);
    const signal = AbortSignal.any([timeout, controller.signal]);
    void readGatewayWithBackoff(() => readReport({ account_id, project_id }, client, router, { from, to }, signal), {
      backoff: { current: undefined }, expiresAt: performance.now() + 12_000, signal,
    }).then((report) => {
      signal.throwIfAborted();
      setRead({ key, report });
    }).catch((cause) => {
      if (!controller.signal.aborted) setRead({ key, error: timeout.aborted ? "Reading router activity timed out." : errorMessage(cause) });
    });
    return () => controller.abort();
  }, [key, account_id, project_id, client, router, from, to, invalid]);

  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const entries = new FormData(event.currentTarget);
    const next = { from: String(entries.get("from")), to: String(entries.get("to")) };
    if (!next.from || !next.to || dateRangeError(next) || days(next) > 31) {
      setFormError("Choose a window of 1 to 31 UTC days.");
      return;
    }
    setFormError("");
    setSearch((previous) => {
      const params = new URLSearchParams(previous);
      params.set("router", String(entries.get("router")));
      params.set("from", next.from);
      params.set("to", next.to);
      params.delete("day");
      return params;
    });
  }

  function selectDay(day: string | null) {
    setSearch((previous) => {
      const params = new URLSearchParams(previous);
      if (day) params.set("day", day);
      else params.delete("day");
      return params;
    }, { replace: true });
  }

  const current = read?.key === key ? read : undefined;
  const problem = formError || (invalid ? "Choose a window of 1 to 31 UTC days." : current?.error);
  return <section aria-labelledby="router-activity-title" className="min-w-0 space-y-4">
    <div>
      <h2 id="router-activity-title" className="flex items-center gap-2 font-display text-xl font-semibold"><Activity className="size-5 text-brand" aria-hidden /> Router activity</h2>
      <p className="mt-1 text-sm text-muted">Follow admitted requests to their latest recorded model and provider. Cost totals show recorded amounts and estimates separately.</p>
    </div>
    <Card className="p-3 sm:p-4">
      <form key={JSON.stringify([router, from, to])} className="flex flex-wrap items-end gap-3" onSubmit={apply}>
        <label className={label}>Router
          <Select name="router" aria-label="Router" defaultValue={router}>
            {Object.entries(routers).map(([id, name]) => <option key={id} value={id}>{name}</option>)}
          </Select>
        </label>
        <label className={label}>From (UTC)<Input name="from" type="date" defaultValue={from} required /></label>
        <label className={label}>Before (UTC)<Input name="to" type="date" defaultValue={to} required /></label>
        <Button type="submit" variant="outline">Apply filters</Button>
      </form>
    </Card>
    {problem && <Card className="flex flex-wrap items-center gap-3 p-4">
      <p role="alert" className="text-sm text-muted">{problem}</p>
      {current?.error && <Button type="button" size="sm" variant="outline" onClick={() => setAttempt((n) => n + 1)}>Retry activity</Button>}
    </Card>}
    {!invalid && !current && <p role="status" className="text-sm text-muted">Reading scoped router activity…</p>}
    {current?.report && (current.report.buckets.length
      ? <ActivityReport scope={scope} report={current.report} selectedDay={selectedDay} onDay={selectDay} />
      : <Card className="p-5 text-sm text-muted">This router has no admitted requests in the selected window.</Card>)}
  </section>;
}

function ActivityReport({ scope, report, selectedDay, onDay }: {
  scope: ProjectScope; report: Report; selectedDay: string | null; onDay: (day: string | null) => void;
}) {
  const timeline = new Map<string, number>();
  for (const bucket of report.buckets) timeline.set(bucket.day, (timeline.get(bucket.day) ?? 0) + bucket.requests);
  const day = selectedDay && timeline.has(selectedDay) ? selectedDay : null;
  const targets = new Map<string, Target>();
  for (const row of report.buckets) {
    if (day && row.day !== day) continue;
    const key = JSON.stringify([row.model, row.provider]);
    const target = targets.get(key) ?? { ...emptyTotals(), model: row.model, provider: row.provider,
      estimated: 0n, reported: 0n, latestId: row.latest_request_id, latestAt: row.latest_request_at };
    for (const field of evidence) target[field] += row[field];
    target.estimated += BigInt(row.estimated_usd_nanos);
    if (row.provider_reported_usd_nanos !== null) target.reported += BigInt(row.provider_reported_usd_nanos);
    if (Date.parse(row.latest_request_at) > Date.parse(target.latestAt)
      || (row.latest_request_at === target.latestAt && row.latest_request_id > target.latestId)) {
      target.latestAt = row.latest_request_at;
      target.latestId = row.latest_request_id;
    }
    targets.set(key, target);
  }
  const peak = Math.max(1, ...timeline.values());
  const rows = [...targets.values()].sort((a, b) => b.requests - a.requests || a.model.localeCompare(b.model) || a.provider.localeCompare(b.provider));
  const total = rows.reduce((sum, row) => sum + row.requests, 0);
  const recent = withProject(`/dashboard/${encodeURIComponent(scope.account_id)}/requests`, scope.project_id);
  return <Card className="min-w-0 space-y-4 p-3 sm:p-5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold">Requests by day</h3>
      <Button type="button" size="sm" variant="outline" onClick={() => onDay(null)} disabled={!day}>Show all days</Button>
    </div>
    <div className="flex min-w-0 items-stretch gap-1.5 overflow-x-auto pb-1" role="group" aria-label="Daily router activity">
      {Array.from({ length: days(report) }, (_, index) => {
        const date = shiftDate(report.from, index);
        const count = timeline.get(date) ?? 0;
        const name = dateFormat.format(new Date(date));
        return <button type="button" key={date} title={`${date} UTC · ${number.format(count)} requests`}
          aria-label={`${name}, ${number.format(count)} requests`} aria-pressed={date === day}
          disabled={!count} onClick={() => onDay(date === day ? null : date)}
          className="flex min-w-10 flex-1 flex-col items-center justify-end gap-1 rounded border border-transparent p-1 enabled:hover:border-border aria-pressed:border-brand">
          <span className="flex h-20 w-full items-end" aria-hidden>
            <span className="w-full bg-brand/65" style={{ height: `${count / peak * 100}%` }} />
          </span>
          <span className="text-[11px] tabular-nums text-muted">{date.slice(-2)}</span>
        </button>;
      })}
    </div>
    <p role="status" className="text-sm text-muted">{number.format(total)} {total === 1 ? "request" : "requests"} · {day ? `${day} UTC` : "Full window"}</p>
    <div className="max-w-full overflow-x-auto">
      <table className="w-full text-left text-xs sm:text-sm">
        <caption className="sr-only">Routing outcomes and costs by model and provider</caption>
        <thead className="border-b border-border text-muted">
          <tr><th className="p-2" scope="col">Model and provider</th><th className="p-2" scope="col">Requests</th>
            <th className="p-2" scope="col">Outcomes</th><th className="p-2" scope="col">Cost</th><th className="p-2" scope="col">Receipt</th></tr>
        </thead>
        <tbody>{rows.map((row) => <tr key={JSON.stringify([row.model, row.provider])} className="border-b border-border">
          <th scope="row" className="min-w-32 p-2 align-top font-medium">
            <span className="block wrap-anywhere">{row.model}</span><span className="block text-xs text-muted">{providerLabel(row.provider)}</span>
          </th>
          <td className="p-2 align-top tabular-nums">{number.format(row.requests)} <span className="block text-xs text-muted">{Math.round(row.requests * 100 / total)}%</span></td>
          <td className="min-w-28 p-2 align-top">
            <p>{row.succeeded} succeeded</p>
            <p className="text-xs text-muted">{[
              [row.failed, "failed"], [row.pending, "pending"], [row.canceled, "canceled"],
              [row.unconfirmed, "unconfirmed"], [row.fell_back, "used fallback"],
            ].filter(([count]) => count).map(([count, text]) => `${count} ${text}`).join(" · ")}</p>
          </td>
          <td className="min-w-36 p-2 align-top">
            <p>{formatNanoUsd(String(row.estimated))} <span className="text-xs text-muted">estimated</span></p>
            {row.provider_cost_requests > 0
              ? <p>{formatNanoUsd(String(row.reported))} <span className="text-xs text-muted">reported for {row.provider_cost_requests}</span></p>
              : <p className="text-xs text-muted">No reported USD</p>}
          </td>
          <td className="p-2 align-top"><Link className="inline-flex items-center gap-1 whitespace-nowrap text-brand hover:underline"
            to={`${recent}&request_id=${encodeURIComponent(row.latestId)}`}>Latest receipt <ArrowUpRight className="size-3" aria-hidden /></Link></td>
        </tr>)}</tbody>
      </table>
    </div>
  </Card>;
}
