import { useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, ChevronDown, Radio } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { Badge, Button, Card, Input, Select } from "@/components/ui";
import { errorMessage, gatewayRequest, isProviderId, readGatewayWithBackoff, withProject, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import { useOrg } from "@/lib/org";
import { providerLabel, type Trace } from "@/surfaces/comparison/api";
import { statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import { recentWindow } from "@/surfaces/dashboard/usage/usageData";
import { ProjectStatus, useProject } from "@/surfaces/projects/ProjectScope";
import { dateRangeError, shiftDate } from "./historyDiagnostics";

type RouteRetry = {
  kind: "route_retry"; provider: string | null; offer_id: string; recorded_at: string;
  outcome: "rate_limited" | "rejected_before_acceptance";
};
type ComputeTransport = {
  kind: "compute_transport"; recorded_at: string; http_status: number | null; transport_observation_ms: number | null;
  outcome: "connection_failed" | "capacity_rejected" | "response_started" | "upstream_error" | "transport_unconfirmed";
};
type CurrentSubmission = {
  kind: "current_submission"; authorized_at: string | null; acknowledged_at: string | null;
  first_saved_output_at: string | null; result_observed_at: string | null; provider_response_observed: boolean;
  authorization_to_acknowledgement_ms: number | null; authorization_to_first_saved_output_ms: number | null;
  authorization_to_result_observation_ms: number | null;
};
type Evidence = RouteRetry | ComputeTransport | CurrentSubmission;
type UpstreamRequest = {
  id: string; project_id: string; model: string; provider: string; status: Trace["status"]; created_at: string;
  client_ref: string | null; api_key_ref: string | null; credential_id: string | null;
  reported_provider?: string; request_elapsed_ms?: number; evidence: Evidence[];
};
type UpstreamPage = { requests: UpstreamRequest[]; next_after: string | null };
const requestId = /^req_[0-9a-hjkmnp-tv-z]{26}$/;
const utc = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium", timeZone: "UTC" });
const duration = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });
const fields = ["request_id", "model", "provider", "status", "client_ref", "api_key_ref", "credential_id", "from", "to"] as const;
type FilterKey = typeof fields[number];
type Filters = Partial<Record<FilterKey, string>> & { from: string; to: string };
const fieldClass = "block min-w-0 space-y-1.5 text-xs font-medium";
const transportNames: Record<ComputeTransport["outcome"], string> = {
  connection_failed: "Connection failed", capacity_rejected: "Capacity rejected", response_started: "Response started",
  upstream_error: "Upstream error response", transport_unconfirmed: "Transport unconfirmed",
};

function Timestamp({ value }: { value: string }) {
  const time = new Date(value);
  return Number.isFinite(time.getTime()) ? <time dateTime={value}>{utc.format(time)} UTC</time> : null;
}

function Duration({ value }: { value: number }) {
  return value < 1000 ? <>{duration.format(value)} ms</> : <>{duration.format(value / 1000)} s</>;
}

function EvidenceCard({ item }: { item: Evidence }) {
  if (item.kind === "route_retry") return <li className="min-w-0 space-y-1 border border-border p-3 text-sm">
    <p className="font-medium">{item.outcome === "rate_limited" ? "Rate limited before acceptance" : "Offer fallback after pre-acceptance rejection"}</p>
    <p className="wrap-anywhere text-xs text-muted">{item.provider && `${providerLabel(item.provider)} · `}{item.offer_id}</p>
    <p className="text-xs text-muted">Decision recorded <Timestamp value={item.recorded_at} /></p>
  </li>;
  if (item.kind === "compute_transport") return <li className="min-w-0 space-y-1 border border-border p-3 text-sm">
    <p className="font-medium">Compute transport · {transportNames[item.outcome]}</p>
    <p className="text-xs text-muted">Target recorded <Timestamp value={item.recorded_at} /></p>
    <dl className="space-y-1 text-xs">
      {item.http_status != null && <><dt className="inline text-muted">HTTP status </dt><dd className="inline font-mono">{item.http_status}</dd></>}
      {item.transport_observation_ms != null && <div><dt className="inline text-muted">Target record to transport observation </dt><dd className="inline font-mono"><Duration value={item.transport_observation_ms} /></dd></div>}
    </dl>
  </li>;
  const times = [["Send authorized", item.authorized_at], ["Provider acknowledged", item.acknowledged_at],
    ["First saved output", item.first_saved_output_at], ["Provider result observed", item.result_observed_at]] as const;
  const intervals = [["Authorization to acknowledgement", item.authorization_to_acknowledgement_ms],
    ["Authorization to first saved output", item.authorization_to_first_saved_output_ms],
    ["Authorization to result observation", item.authorization_to_result_observation_ms]] as const;
  return <li className="min-w-0 space-y-1 border border-border p-3 text-sm">
    <p className="font-medium">Current gateway submission</p>
    {item.provider_response_observed && <p className="text-xs text-muted">Provider response recorded</p>}
    <dl className="space-y-1 text-xs">
      {times.map(([label, value]) => value && <div key={label} className="flex flex-wrap gap-x-2"><dt className="text-muted">{label}</dt><dd><Timestamp value={value} /></dd></div>)}
      {intervals.map(([label, value]) => value != null && <div key={label} className="flex flex-wrap gap-x-2"><dt className="text-muted">{label}</dt><dd className="font-mono"><Duration value={value} /></dd></div>)}
    </dl>
  </li>;
}

function ReceiptRow({ row, history }: { row: UpstreamRequest; history: string }) {
  return <li className="min-w-0">
    <details className="group border border-border bg-surface">
      <summary className="grid min-w-0 cursor-pointer list-none items-start gap-2 px-3 py-3 hover:bg-surface2 sm:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_auto] sm:px-4 [&::-webkit-details-marker]:hidden">
        <div className="min-w-0 space-y-1">
          <p className="wrap-anywhere text-sm font-semibold">{row.model}</p>
          <p className="wrap-anywhere font-mono text-xs text-muted">{row.id}</p>
        </div>
        <div className="min-w-0 space-y-1">
          <p className="wrap-anywhere text-sm">{providerLabel(row.provider)}</p>
          <p className="text-xs text-muted"><Timestamp value={row.created_at} /></p>
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-2 sm:justify-end">
          <Badge tone={row.status === "failed" ? "red" : row.status === "succeeded" ? "green" : "muted"}>{statusNames[row.status]}</Badge>
          <span className="text-xs text-muted">{row.evidence.length} evidence {row.evidence.length === 1 ? "record" : "records"}</span>
          <ChevronDown className="size-4 text-muted group-open:rotate-180" aria-hidden />
        </div>
      </summary>
      <div className="space-y-3 border-t border-border px-3 py-3 sm:px-4">
        <dl className="grid min-w-0 gap-2 text-xs sm:grid-cols-2 lg:grid-cols-4">
          <div><dt className="text-muted">Latest gateway provider</dt><dd className="wrap-anywhere font-medium">{providerLabel(row.provider)}</dd></div>
          {row.reported_provider && <div><dt className="text-muted">Provider-reported downstream</dt><dd className="wrap-anywhere font-medium">{row.reported_provider}</dd></div>}
          {row.request_elapsed_ms != null && <div><dt className="text-muted">Request acceptance to outcome</dt><dd className="font-mono"><Duration value={row.request_elapsed_ms} /></dd></div>}
          {row.client_ref && <div><dt className="text-muted">Client reference</dt><dd className="wrap-anywhere font-mono">{row.client_ref}</dd></div>}
          {row.api_key_ref && <div><dt className="text-muted">API key reference</dt><dd className="wrap-anywhere font-mono">{row.api_key_ref}</dd></div>}
          {row.credential_id && <div><dt className="text-muted">Credential ID</dt><dd className="wrap-anywhere font-mono">{row.credential_id}</dd></div>}
        </dl>
        <ul className="grid gap-2 lg:grid-cols-2" aria-label="Recorded upstream evidence">
          {row.evidence.map((item, index) => <EvidenceCard key={`${item.kind}/${index}`} item={item} />)}
        </ul>
        {!row.evidence.length && <p className="text-xs text-muted">Individual evidence is unavailable for this receipt.</p>}
        <Link to={`${history}&request_id=${encodeURIComponent(row.id)}`} className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline">
          Open request receipt <ArrowUpRight className="size-4" aria-hidden />
        </Link>
      </div>
    </details>
  </li>;
}

function UpstreamFilters({ filters, boundClient, onApply }: {
  filters: Filters; boundClient: string | null; onApply: (filters: Filters) => void;
}) {
  const [error, setError] = useState("");
  const [status, setStatus] = useState(filters.status ?? "");
  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const read = (key: FilterKey) => String(form.get(key) ?? "").trim();
    const next: Filters = { from: read("from"), to: shiftDate(read("to"), 1), ...(status && { status }) };
    for (const name of ["request_id", "model", "provider", "client_ref", "api_key_ref", "credential_id"] as const) {
      const value = read(name);
      if (value) next[name] = value;
    }
    const issue = next.request_id && !requestId.test(next.request_id) ? "Enter a valid request receipt ID."
      : next.provider && !isProviderId(next.provider) ? "Enter a lowercase provider ID." : dateRangeError({ from: next.from, to: next.to });
    setError(issue);
    if (!issue) onApply(next);
  }
  return <form aria-label="Filter upstream requests" onSubmit={apply} className="grid min-w-0 items-end gap-3 sm:grid-cols-2 xl:grid-cols-4">
    <label className={fieldClass}>From (UTC)<Input type="date" name="from" defaultValue={filters.from} required /></label>
    <label className={fieldClass}>Through (UTC)<Input type="date" name="to" defaultValue={shiftDate(filters.to, -1)} required /></label>
    <label className={fieldClass}>Gateway provider<Input name="provider" maxLength={64} defaultValue={filters.provider} placeholder="All providers" /></label>
    <label className={fieldClass}>Parent request status
      <Select value={status} onValueChange={setStatus}><option value="">All statuses</option>
        {Object.entries(statusNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </Select>
    </label>
    <label className={fieldClass}>Model ID<Input name="model" maxLength={64} defaultValue={filters.model} placeholder="All models" /></label>
    <label className={fieldClass}>Request ID<Input name="request_id" maxLength={30} defaultValue={filters.request_id} placeholder="req_…" spellCheck={false} /></label>
    {boundClient ? <p className="wrap-anywhere text-xs text-muted">Client scope · {boundClient}</p>
      : <label className={fieldClass}>Client reference<Input name="client_ref" maxLength={64} defaultValue={filters.client_ref} placeholder="All clients" /></label>}
    <label className={fieldClass}>API key reference<Input name="api_key_ref" maxLength={64} defaultValue={filters.api_key_ref} spellCheck={false} /></label>
    <label className={fieldClass}>Credential ID<Input name="credential_id" maxLength={64} defaultValue={filters.credential_id} spellCheck={false} /></label>
    <div className="flex flex-wrap gap-2 sm:col-span-2 xl:col-span-4">
      <Button type="submit" size="sm" variant="outline">Apply upstream filters</Button>
      <Button type="button" size="sm" variant="ghost" onClick={() => { setError(""); onApply(recentWindow(7)); }}>Clear filters</Button>
    </div>
    {error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300 sm:col-span-2 xl:col-span-4">{error}</p>}
  </form>;
}

export default function UpstreamRequests() {
  const { scope, project } = useProject();
  const { withScope } = useOrg();
  if (!scope || !project) return <ProjectStatus />;
  if (project.role === "billing_viewer") return <p className="text-sm text-muted">Your billing viewer role can read project usage.</p>;
  return <UpstreamWorkspace key={JSON.stringify([scope, project.role, project.client_ref])} scope={scope} boundClient={project.client_ref}
    history={withProject(withScope("/requests"), scope.project_id)} />;
}

function UpstreamWorkspace({ scope, boundClient, history }: { scope: ProjectScope; boundClient: string | null; history: string }) {
  const [params, setParams] = useSearchParams();
  const [initialWindow] = useState(() => recentWindow(7));
  const [cursors, setCursors] = useState<{ selector: string; values: string[] }>();
  const [revision, setRevision] = useState(0);
  const [read, setRead] = useState<{ key: string; page?: UpstreamPage; issue?: string }>();
  const backoff = useRef<GatewayReadBackoff["current"]>(undefined);
  const filters: Filters = { ...initialWindow };
  for (const field of fields) {
    const value = params.get(field);
    if (value !== null) filters[field] = value;
  }
  if (boundClient) delete filters.client_ref;
  const selector = new URLSearchParams({ ...scope, ...filters, ...(boundClient && { client_ref: boundClient }) }).toString();
  const pages = cursors?.selector === selector ? cursors.values : [];
  const after = pages.at(-1);
  const path = `/v1/upstream-requests?${selector}${after ? `&after=${encodeURIComponent(after)}` : ""}`;
  const key = `${path}/${revision}`;
  const current = read?.key === key ? read : undefined;
  const rangeIssue = filters.from && filters.to ? dateRangeError({ from: filters.from, to: filters.to }) : "Enter both UTC dates.";
  const invalid = rangeIssue || (filters.request_id && !requestId.test(filters.request_id) ? "Enter a valid request receipt ID." : "");
  const expectedClient = boundClient || filters.client_ref;
  const { project_id } = scope;

  useEffect(() => {
    if (invalid) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    const fetchPage = () => gatewayRequest<UpstreamPage>(path, { signal, cache: "no-store", redirect: "error" });
    void readGatewayWithBackoff(fetchPage, { signal, backoff, expiresAt: performance.now() + 10_000 }).then((page) => {
      signal.throwIfAborted();
      if (!Array.isArray(page?.requests) || (page.next_after !== null && !requestId.test(page.next_after))
          || page.requests.some((row) => row.project_id !== project_id || !requestId.test(row.id)
            || (expectedClient && row.client_ref !== expectedClient) || !Object.hasOwn(statusNames, row.status) || !Array.isArray(row.evidence))) {
        setRead({ key, issue: "The gateway did not return a matching upstream request page." });
        return;
      }
      setRead({ key, page });
    }).catch((cause) => {
      if (!controller.signal.aborted) setRead({ key, issue: timeout.aborted ? "The upstream history check timed out." : errorMessage(cause) });
    });
    return () => controller.abort();
  }, [expectedClient, invalid, key, path, project_id]);

  function apply(next: Filters) {
    setCursors(undefined);
    setParams((current) => {
      const search = new URLSearchParams(current);
      for (const field of fields) {
        search.delete(field);
        if (next[field]) search.set(field, next[field]);
      }
      return search;
    });
  }

  return <section aria-label="Upstream requests" className="space-y-4">
    <Card className="space-y-3 p-4 sm:p-5">
      <h2 className="flex items-center gap-2 font-display text-xl font-semibold"><Radio className="size-5 text-brand" aria-hidden /> Upstream Requests</h2>
      <p className="text-sm text-muted">Recorded upstream evidence by parent receipt. Compute observations can describe the same submission as a gateway record.</p>
      <UpstreamFilters key={selector} filters={filters} boundClient={boundClient} onApply={apply} />
    </Card>
    {(invalid || current?.issue) ? <Card className="space-y-2 p-4"><p role="alert" className="text-sm text-muted">{invalid || current?.issue}</p>
      {!invalid && <Button type="button" size="sm" variant="outline" onClick={() => setRevision((value) => value + 1)}>Retry upstream history</Button>}
    </Card> : !current?.page ? <p role="status" className="text-sm text-muted">Loading upstream requests…</p> : <>
      {current.page.requests.length ? <ol className="space-y-2" aria-label="Receipts with upstream evidence">
        {current.page.requests.map((row) => <ReceiptRow key={row.id} row={row} history={history} />)}
      </ol> : <Card className="p-4 text-sm text-muted">No upstream evidence matches these filters.</Card>}
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={!pages.length} onClick={() => setCursors({ selector, values: pages.slice(0, -1) })}>Previous</Button>
        <span className="text-xs text-muted">Page {pages.length + 1}</span>
        <Button type="button" size="sm" variant="outline" disabled={!current.page.next_after}
          onClick={() => { const cursor = current.page?.next_after; if (cursor) setCursors({ selector, values: [...pages, cursor] }); }}>Next</Button>
      </div>
    </>}
  </section>;
}
