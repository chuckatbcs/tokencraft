import { useEffect, useState } from "react";
import { ArrowUpRight, RefreshCw } from "lucide-react";
import { Link } from "react-router-dom";
import { Badge, Button, Card, Select } from "@/components/ui";
import { gatewayRequest, errorMessage, withProject, type ProjectScope } from "@/lib/gateway";
import { useOrg } from "@/lib/org";
import { formatNanoUsd, providerLabel, type Trace } from "@/surfaces/comparison/api";
import { statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import { ProjectStatus, useProject } from "@/surfaces/projects/ProjectScope";

type Status = Trace["status"];
type Window = { from: string; to: string };
type Summary = { id: string; first_request_at: string; last_request_at: string; requests: number; statuses: Record<Status, number> };
type Tokens = { reported_requests: number; input: number | null; output: number | null; reasoning: number | null;
  cached_input: number | null; cache_write_input: number | null };
type SessionPage = { window: Window; requests: number; total_sessions: number; sessions: Summary[]; next_after: string | null };
type Receipt = { id: string; created_at: string; status: Status; model: string; provider: string; reported_provider: string | null;
  estimated_usd_nanos: string; provider_reported_usd_nanos: string | null; tokens: Tokens };
type Session = { window: Window; session: Summary; estimated_usd_nanos: string; provider_reported_usd_nanos: string | null;
  provider_reported_requests: number; tokens: Tokens; requests: Receipt[]; next_after: string | null;
  providers: { provider: string; requests: number; succeeded: number; upstream_observed: number }[] };

const windows = [[1, "Last minute"], [5, "Last 5 minutes"], [15, "Last 15 minutes"], [60, "Last hour"],
  [360, "Last 6 hours"], [1440, "Last day"], [10080, "Last 7 days"]] as const;
const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const number = new Intl.NumberFormat();
const root = "/v1/requests/sessions";

function range(minutes: number): Window {
  const to = Date.now();
  return { from: new Date(to - minutes * 60_000).toISOString(), to: new Date(to).toISOString() };
}

function time(value: string) {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? <time dateTime={value}>{date.format(parsed)} UTC</time> : "—";
}

function dollars(nanos: string | null) {
  return typeof nanos === "string" && /^\d{1,40}$/.test(nanos) ? formatNanoUsd(nanos) : "—";
}

function readPath(scope: ProjectScope, client: string | null, window: Window, cursor?: string, session?: string) {
  const query = new URLSearchParams({ ...scope, ...window });
  if (client) query.set("client_ref", client);
  if (cursor) query.set("after", cursor);
  return `${root}${session ? `/${encodeURIComponent(session)}` : ""}?${query}`;
}

function useSessionRead<T>(path: string) {
  const [revision, setRevision] = useState(0);
  const [data, setData] = useState<{ path: string; revision: number; value?: T; error?: string }>();
  useEffect(() => {
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    void gatewayRequest<T>(path, { cache: "no-store", signal }).then((value) => {
      if (!controller.signal.aborted && !timeout.aborted) setData({ path, revision, value });
    }).catch((error) => {
      if (!controller.signal.aborted) setData({ path, revision, error: timeout.aborted ? "The session read timed out." : errorMessage(error) });
    });
    return () => controller.abort();
  }, [path, revision]);
  const current = data?.path === path && data.revision === revision ? data : undefined;
  return { ...current, pending: !current, retry: () => setRevision((version) => version + 1) };
}

export default function RequestSessions() {
  const { scope, project } = useProject();
  if (!scope || !project) return <ProjectStatus />;
  if (project.role === "billing_viewer") return <p className="text-sm text-muted">Your billing viewer role can read usage for this project.</p>;
  return <Sessions key={JSON.stringify([scope, project.client_ref, project.role])} scope={scope} client={project.client_ref} />;
}

function Sessions({ scope, client }: { scope: ProjectScope; client: string | null }) {
  const [minutes, setMinutes] = useState(60);
  const [window, setWindow] = useState(() => range(minutes));
  const [pages, setPages] = useState<(string | undefined)[]>([undefined]);
  const [selected, setSelected] = useState<string>();
  const read = useSessionRead<SessionPage>(readPath(scope, client, window, pages.at(-1)));
  const changeRange = (minutes: number) => {
    setMinutes(minutes);
    setWindow(range(minutes));
    setPages([undefined]);
    setSelected(undefined);
  };
  return <section aria-labelledby="request-sessions-title" className="space-y-4">
    <div className="flex flex-wrap items-end justify-between gap-3">
      <div>
        <h2 id="request-sessions-title" className="font-display text-xl font-semibold">Sessions</h2>
        <p className="mt-1 text-sm text-muted">Follow related Chat Completions and Responses receipts across model and provider changes.</p>
      </div>
      <div className="flex flex-wrap items-end gap-2">
        <label className="space-y-1 text-xs font-medium">
          <span>Receipt window</span>
          <Select aria-label="Receipt window" value={String(minutes)} onValueChange={(value) => changeRange(Number(value))}>
            {windows.map(([value, label]) => <option value={String(value)} key={value}>{label}</option>)}
          </Select>
        </label>
        <Button type="button" size="sm" variant="outline" onClick={() => changeRange(minutes)}>
          <RefreshCw className="size-4" aria-hidden /> Refresh
        </Button>
      </div>
    </div>
    <p className="text-xs text-muted">{time(window.from)} to {time(window.to)}</p>
    {read.pending && <p role="status" className="text-sm text-muted">Loading sessions…</p>}
    {read.error && <ReadError message={read.error} retry={read.retry} />}
    {read.value && !read.value.sessions.length && <Card className="p-5 text-sm text-muted">
      No sessions in this window. Use <code>session_id</code> with a concrete model or <code>auto</code>, <code>auto-code</code>, or <code>zero-rated</code> to group later receipts.
    </Card>}
    {read.value && read.value.sessions.length > 0 && <div className="grid items-start gap-4 lg:grid-cols-[minmax(15rem,1fr)_minmax(0,2fr)]">
      <div className="min-w-0 space-y-2">
        <p className="text-sm text-muted">{number.format(read.value.total_sessions)} {read.value.total_sessions === 1 ? "session" : "sessions"}
          {" · "}{number.format(read.value.requests)} {read.value.requests === 1 ? "receipt" : "receipts"}</p>
        <ul aria-label="Sessions in this window" className="space-y-2">
          {read.value.sessions.map((session) => <li key={session.id}>
            <button type="button" aria-pressed={selected === session.id} onClick={() => setSelected(session.id)}
              className="block w-full space-y-1 rounded-lg border border-border bg-surface p-3 text-left hover:bg-surface2 aria-pressed:border-brand">
              <span className="block font-mono text-sm font-semibold">Session {session.id.slice(-12)}</span>
              <span className="block text-xs text-muted">{number.format(session.requests)} {session.requests === 1 ? "receipt" : "receipts"} · {session.statuses.succeeded} succeeded</span>
              <span className="block text-xs text-muted">{time(session.last_request_at)}</span>
            </button>
          </li>)}
        </ul>
        <Pages label="Session pages" page={pages.length} next={read.value.next_after}
          advance={(cursor) => { setPages((current) => [...current, cursor]); setSelected(undefined); }}
          previous={() => { setPages((current) => current.slice(0, -1)); setSelected(undefined); }} />
      </div>
      {selected ? <SessionPanel key={selected} id={selected} scope={scope} client={client} window={window} />
        : <Card className="p-5 text-sm text-muted">Select a session to view its receipts and recorded usage.</Card>}
    </div>}
  </section>;
}

function SessionPanel({ id, scope, client, window }: { id: string; scope: ProjectScope; client: string | null; window: Window }) {
  const { withScope } = useOrg();
  const [pages, setPages] = useState<(string | undefined)[]>([undefined]);
  const read = useSessionRead<Session>(readPath(scope, client, window, pages.at(-1), id));
  const url = withProject(withScope("/requests"), scope.project_id);
  if (read.error) return <ReadError message={read.error} retry={read.retry} />;
  if (!read.value) return <p role="status" className="text-sm text-muted">Loading session receipts…</p>;
  const { session, requests, tokens, providers } = read.value;
  return <Card className="min-w-0 space-y-4 p-4" key={id}>
    <div className="space-y-2">
      <h3 className="text-lg font-semibold">Session {session.id.slice(-12)}</h3>
      <p className="text-xs text-muted">{time(session.first_request_at)} to {time(session.last_request_at)}</p>
      <div className="flex flex-wrap gap-2">
        {Object.entries(session.statuses).filter(([, count]) => count > 0).map(([status, count]) => (
          <Badge tone={status === "succeeded" ? "green" : status === "failed" ? "red" : "muted"} key={status}>
            {statusNames[status as Status]} · {number.format(count)}
          </Badge>
        ))}
      </div>
    </div>
    <dl className="grid gap-2 border-y border-border py-3 sm:grid-cols-2">
      <Metric label="Estimated USD" value={dollars(read.value.estimated_usd_nanos)} />
      <Metric label="Provider-reported USD" value={dollars(read.value.provider_reported_usd_nanos)}
        coverage={`${read.value.provider_reported_requests} of ${session.requests} receipts reported cost`} />
    </dl>
    <section aria-label="Recorded tokens" className="space-y-2">
      <h4 className="text-sm font-semibold">Recorded tokens</h4>
      <p className="text-xs text-muted">{tokens.reported_requests} of {session.requests} receipts reported tokens</p>
      <dl className="grid grid-cols-2 gap-2 sm:grid-cols-3">
        {([["Input", tokens.input], ["Output", tokens.output], ["Cached input", tokens.cached_input],
          ["Cache write", tokens.cache_write_input], ["Reasoning", tokens.reasoning]] as const).map(([label, count]) => (
          <Metric label={label} value={count == null ? "—" : number.format(count)} key={label} />
        ))}
      </dl>
    </section>
    <section aria-label="Session providers" className="space-y-2">
      <h4 className="text-sm font-semibold">Providers</h4>
      <ul className="flex flex-wrap gap-2">
        {providers.map((provider) => <li className="rounded-lg border border-border px-3 py-2" key={provider.provider}>
          <p className="text-sm font-medium">{providerLabel(provider.provider)}</p>
          <p className="text-xs text-muted">{provider.requests} routed · {provider.upstream_observed} responses observed</p>
        </li>)}
      </ul>
    </section>
    <section aria-label="Session receipts" className="space-y-2">
      <h4 className="text-sm font-semibold">Receipts</h4>
      <ul className="divide-y divide-border rounded-lg border border-border">
        {requests.map((receipt) => <li key={receipt.id} className="flex min-w-0 flex-wrap items-center justify-between gap-2 p-3">
          <div className="min-w-0">
            <p className="wrap-anywhere text-sm font-medium">{receipt.model}</p>
            <p className="text-xs text-muted">{providerLabel(receipt.provider)}{receipt.reported_provider && ` · ${receipt.reported_provider}`} · {time(receipt.created_at)}</p>
            <p className="text-xs text-muted">Estimate {dollars(receipt.estimated_usd_nanos)} · Reported {dollars(receipt.provider_reported_usd_nanos)}</p>
          </div>
          <div className="space-y-1 text-right">
            <p className="text-xs font-medium">{statusNames[receipt.status]}</p>
            <Link aria-label={`View request ${receipt.id}`} to={`${url}&request_id=${encodeURIComponent(receipt.id)}`}
              className="inline-flex items-center gap-1 text-xs font-medium text-brand hover:underline">
              View request <ArrowUpRight className="size-3" aria-hidden />
            </Link>
          </div>
        </li>)}
      </ul>
      <Pages label="Receipt pages" page={pages.length} next={read.value.next_after}
        advance={(cursor) => setPages((current) => [...current, cursor])} previous={() => setPages((current) => current.slice(0, -1))} />
    </section>
  </Card>;
}

function Metric({ label, value, coverage }: { label: string; value: string; coverage?: string }) {
  return <div className="min-w-0 space-y-1">
    <dt className="text-xs text-muted">{label}</dt>
    <dd className="wrap-anywhere font-mono text-sm font-medium tabular-nums">{value}</dd>
    {coverage && <dd className="text-xs text-muted">{coverage}</dd>}
  </div>;
}

function ReadError({ message, retry }: { message: string; retry: () => void }) {
  return <div className="flex flex-wrap items-center gap-2">
    <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{message}</p>
    <Button type="button" variant="outline" size="sm" onClick={retry}>Retry</Button>
  </div>;
}

function Pages({ label, page, next, advance, previous }: {
  label: string; page: number; next: string | null; advance: (cursor: string) => void; previous: () => void;
}) {
  return (page > 1 || next) && <nav aria-label={label} className="flex flex-wrap items-center gap-2">
    <Button type="button" variant="outline" size="sm" onClick={previous} disabled={page === 1}>Newer</Button>
    <span className="text-xs text-muted">Page {page}</span>
    <Button type="button" variant="outline" size="sm" onClick={() => { if (next) advance(next); }} disabled={!next}>Older</Button>
  </nav>;
}
