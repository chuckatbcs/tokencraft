import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight } from "lucide-react";
import { Link } from "react-router-dom";
import { Badge, Button, Checkbox, Select, Textarea } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { errorMessage, withProject, type ProjectScope } from "@/lib/gateway";
import { chatProviderSortNames, isChatProviderSort, type PolicyRevision, type RoutingPolicy } from "@/lib/routing-policy";
import { formatNanoUsd, providerLabel, type Provider } from "@/surfaces/comparison/api";
import { offerReasonLabel } from "@/surfaces/comparison/OfferComparison";
import { ProjectDisclosure } from "./ProjectDisclosure";
import { readRoutingImpact, unknownReasonLabels, type ImpactReport, type Outcome } from "./routingImpactApi";

const utc = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", dateStyle: "medium", timeStyle: "short" });
const alert = "text-sm text-rose-600 dark:text-rose-300";
const preserved = ["connection_projects", "excluded_connections", "compute_order", "principal_guardrails"] as const;

function editablePolicy(policy: RoutingPolicy) {
  const fields = { ...policy } as Record<string, unknown>;
  for (const managed of preserved) delete fields[managed];
  return JSON.stringify(fields, null, 2);
}

function parseDraft(input: string): RoutingPolicy | null {
  try {
    const value: unknown = JSON.parse(input);
    return value && typeof value === "object" && !Array.isArray(value) ? value as RoutingPolicy : null;
  } catch {
    return null;
  }
}

function signedUsd(nanos: string) {
  const amount = BigInt(nanos);
  return `${amount < 0n ? "−" : amount > 0n ? "+" : ""}${formatNanoUsd((amount < 0n ? -amount : amount).toString())}`;
}

export function ProjectRoutingImpact({ scope, current, providers }: {
  scope: ProjectScope; current: PolicyRevision; providers: readonly (readonly [Provider, string])[];
}) {
  return <ProjectDisclosure title="Policy impact report" description="Compare a separate draft on recent project requests" defer>
    <ImpactEditor key={JSON.stringify(scope)} scope={scope} current={current} providers={providers} />
  </ProjectDisclosure>;
}

function ImpactEditor({ scope, current, providers }: {
  scope: ProjectScope; current: PolicyRevision; providers: readonly (readonly [Provider, string])[];
}) {
  const [base, setBase] = useState(current.revision);
  const [text, setText] = useState(() => editablePolicy(current.policy));
  const [window, setWindow] = useState<7 | 30>(7);
  const [report, setReport] = useState<ImpactReport>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const textarea = useId();
  const pending = useRef<AbortController | null>(null);
  const policy = parseDraft(text);
  const restricted = Array.isArray(policy?.allowed_providers);
  const stale = base !== current.revision || conflict;

  useEffect(() => () => pending.current?.abort(), []);

  function clearResult() {
    pending.current?.abort();
    pending.current = null;
    setReport(undefined);
    setError("");
    setBusy(false);
  }

  function changePolicy(change: Partial<RoutingPolicy>) {
    if (!policy) return;
    clearResult();
    setText(JSON.stringify({ ...policy, ...change }, null, 2));
  }

  function reset() {
    clearResult();
    setBase(current.revision);
    setText(editablePolicy(current.policy));
    setConflict(false);
  }

  async function compare(event: FormEvent) {
    event.preventDefault();
    if (pending.current || stale) return;
    if (!policy) {
      setError("Enter a JSON object for the draft project policy.");
      return;
    }
    const input = { expected_revision: base, policy, window_days: window };
    if (new TextEncoder().encode(JSON.stringify(input)).length > 16 * 1024) {
      setError("The draft must fit within 16 KiB.");
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    setError("");
    setReport(undefined);
    setBusy(true);
    try {
      const value = await readRoutingImpact(scope, input, controller.signal);
      if (!controller.signal.aborted) setReport(value);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setConflict(cause instanceof ApiError && cause.status === 409);
        setError(cause instanceof DOMException && cause.name === "TimeoutError"
          ? "The comparison timed out. Retry the same preview." : errorMessage(cause));
      }
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setBusy(false);
      }
    }
  }

  return <>
    <form className="space-y-4" onSubmit={compare}>
      <p className="text-sm text-muted">Compare recent admitted workloads using today’s offers, eligibility and prices. The draft is only used for this preview.</p>
      <div className="grid gap-3 md:grid-cols-2">
        <label className="space-y-1.5 text-xs font-medium">Recent request window
          <Select aria-label="Recent request window" value={String(window)} onValueChange={(value) => {
            clearResult(); setWindow(value === "30" ? 30 : 7);
          }} options={[{ value: "7", label: "Last 7 days" }, { value: "30", label: "Last 30 days" }]} />
        </label>
        <label className="space-y-1.5 text-xs font-medium">Draft chat provider sort
          <Select aria-label="Draft chat provider sort" value={policy?.chat_provider_routing?.sort ?? ""} disabled={!policy}
            options={[{ value: "", label: "Use existing routing policy" },
              ...Object.entries(chatProviderSortNames).map(([value, label]) => ({ value, label }))]}
            onValueChange={(value) => changePolicy({ chat_provider_routing: isChatProviderSort(value)
              ? { sort: value, enforce: policy?.chat_provider_routing?.enforce === true } : undefined })} />
        </label>
      </div>
      <div className="space-y-2">
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={restricted} disabled={!policy} onCheckedChange={(checked) => changePolicy({
            allowed_providers: checked ? providers.map(([provider]) => provider) : undefined,
          })} /> Restrict draft to selected providers
        </label>
        {restricted && <div className="flex flex-wrap gap-x-4 gap-y-2 pl-5 text-xs">
          {providers.map(([provider, label]) => <label key={provider} className="flex items-center gap-2">
            <Checkbox checked={policy?.allowed_providers?.includes(provider) ?? false} onCheckedChange={(checked) => {
              const current = policy?.allowed_providers ?? [];
              changePolicy({ allowed_providers: checked ? [...current, provider] : current.filter((value) => value !== provider) });
            }} /> {label}
          </label>)}
        </div>}
      </div>
      <details className="space-y-2 rounded-lg border border-border p-3">
        <summary className="cursor-pointer text-sm font-medium">Edit draft policy JSON</summary>
        <label htmlFor={textarea} className="sr-only">Draft project policy JSON</label>
        <Textarea id={textarea} className="max-h-80 font-mono text-xs" rows={9} spellCheck={false} value={text}
          onChange={(event) => { clearResult(); setText(event.target.value); }} />
      </details>
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="outline" disabled={busy || stale}>{busy ? "Comparing…" : "Compare policy impact"}</Button>
        <Button type="button" variant="ghost" onClick={reset}>Start from saved policy</Button>
        <span className="text-xs text-muted">Based on revision {base}</span>
      </div>
      {stale && <p role="status" className="text-xs text-muted">
        Reload the current policy if needed, then start from the saved revision to compare again.
      </p>}
      {error && <p role="alert" className={alert}>{error}</p>}
    </form>
    {!stale && report && <ImpactResults report={report} scope={scope} />}
  </>;
}

function ImpactResults({ report, scope }: { report: ImpactReport; scope: ProjectScope }) {
  const { summary, paired_estimates: costs } = report;
  const history = withProject(`/dashboard/${encodeURIComponent(scope.account_id)}/requests`, scope.project_id);
  return <section aria-label="Project policy impact results" className="mt-4 space-y-3 border-t border-border pt-4">
    <div>
      <h3 className="font-semibold">Impact on {summary.sampled} recent {summary.sampled === 1 ? "request" : "requests"}</h3>
      <p className="text-xs text-muted">
        {utc.format(new Date(report.from))} – {utc.format(new Date(report.to))} UTC · Sample limit {report.sample_limit} · Project revision {report.project_revision}
      </p>
    </div>
    {!summary.sampled ? <p className="text-sm text-muted" role="status">No provider-backed project requests in this window.</p> : <>
      <dl className="grid gap-2 sm:grid-cols-2">
        <div className="rounded-lg border border-border p-2.5"><dt className="text-sm font-medium">Current policy</dt>
          <dd className="text-xs text-muted">{summary.current.selected} selected · {summary.current.rejected} rejected · {summary.current.unknown} unknown</dd></div>
        <div className="rounded-lg border border-border p-2.5"><dt className="text-sm font-medium">Draft policy</dt>
          <dd className="text-xs text-muted">{summary.draft.selected} selected · {summary.draft.rejected} rejected · {summary.draft.unknown} unknown</dd></div>
        <div className="rounded-lg border border-border p-2.5"><dt className="text-sm font-medium">Both selected a route</dt>
          <dd className="text-xs text-muted">{summary.comparable} compared · {summary.changed_routes} changed routes · {summary.changed_models} changed models · {summary.changed_outputs} changed outputs</dd></div>
        <div className="rounded-lg border border-border p-2.5"><dt className="text-sm font-medium">Newly rejected by draft</dt>
          <dd className="text-xs text-muted">{summary.newly_rejected} previously had a current route</dd></div>
      </dl>
      {costs ? <div className="space-y-1 rounded-lg border border-border p-2.5 text-sm">
        <h4 className="font-medium">Paired estimates · {costs.pairs} {costs.pairs === 1 ? "request" : "requests"}</h4>
        <p className="wrap-anywhere font-mono text-xs">{formatNanoUsd(costs.current_usd_nanos)} current → {formatNanoUsd(costs.draft_usd_nanos)} draft · {signedUsd(costs.delta_usd_nanos)}</p>
        <p className="text-xs text-muted">Pairs use matching output settings and current estimated prices.</p>
      </div> : <p className="text-xs text-muted">No matching output pairs with estimates on both sides.</p>}
      <ul className="space-y-2" aria-label="Sampled request receipts">
        {report.requests.map((row) => <li key={row.request_id} className="space-y-2 rounded-lg border border-border p-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <p className="min-w-0 wrap-anywhere text-sm font-medium">{row.admitted_model} · <time className="text-xs text-muted" dateTime={row.admitted_at}>{utc.format(new Date(row.admitted_at))} UTC</time></p>
            <Link to={`${history}&request_id=${encodeURIComponent(row.request_id)}`} className="inline-flex items-center gap-1 text-xs font-medium text-brand hover:underline">
              Open receipt <ArrowUpRight className="size-3.5" aria-hidden />
            </Link>
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <RouteResult title="Current" outcome={row.current} />
            <RouteResult title="Draft" outcome={row.draft} />
          </div>
          <div className="flex flex-wrap gap-1.5">
            {row.route_changed && <Badge tone="muted">Route changed</Badge>}
            {row.model_changed && <Badge tone="muted">Model changed</Badge>}
            {row.output_changed && <Badge tone="amber">Output changed</Badge>}
          </div>
        </li>)}
      </ul>
    </>}
    <p className="text-xs text-muted">Results measure route selection and estimated price for the displayed sample. Budget reservations and concurrency are evaluated during admission.</p>
  </section>;
}

function RouteResult({ title, outcome }: { title: string; outcome: Outcome }) {
  return <div className="min-w-0 space-y-1 rounded-md bg-surface2 p-2 text-xs">
    <p className="font-medium">{title}</p>
    {outcome.state === "selected" ? <>
      <p className="wrap-anywhere">{outcome.model} · {providerLabel(outcome.provider)}</p>
      <p className="wrap-anywhere font-mono text-muted">{outcome.offer_id}</p>
      <p className="font-mono">{outcome.estimated_usd_nanos !== null ? formatNanoUsd(outcome.estimated_usd_nanos) : "Estimate unavailable"}</p>
    </> : outcome.state === "rejected" ? <>
      <Badge tone="amber">Rejected</Badge>
      <p className="wrap-anywhere text-muted">{outcome.requirements_conflict ? "Request conflicts with routing policy"
        : outcome.reasons.map(offerReasonLabel).join(" · ")}</p>
    </> : <>
      <Badge tone="muted">Unknown</Badge>
      <p className="text-muted">{unknownReasonLabels[outcome.reason]}</p>
    </>}
  </div>;
}
