import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, ClipboardList } from "lucide-react";
import { Button, Input, Select } from "@/components/ui";
import { type ProjectScope } from "@/lib/gateway";
import { parseClientReference } from "@/surfaces/comparison/modelSubmission";
import { shiftDate } from "@/surfaces/requests/historyDiagnostics";
import {
  readRetirementImpact, replacementUrl, retirementImpactError, retirementRequestUrl,
  type ModelRetirementReport, type RetirementImpactRange,
} from "./modelRetirementImpactApi";

const clock = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

function UtcTime({ value }: { value: string | null }) {
  return value ? <time dateTime={value}>{clock.format(new Date(value))} UTC</time> : <>No record in this window</>;
}

export function ModelRetirementImpact({ scope, model, boundClient }: { scope: ProjectScope; model: string; boundClient?: string | null }) {
  const [open, setOpen] = useState(false);
  return <details open={open} onToggle={event => setOpen(event.currentTarget.open)} className="mt-3 rounded-lg border border-border">
    <summary className="flex min-h-10 cursor-pointer items-center gap-2 px-3 py-2 text-sm font-medium">
      <ClipboardList className="size-4 shrink-0 text-brand" aria-hidden /> Review project impact
    </summary>
    {open && <ImpactReview scope={scope} model={model} boundClient={boundClient} />}
  </details>;
}

function ImpactReview({ scope, model, boundClient }: { scope: ProjectScope; model: string; boundClient?: string | null }) {
  const [range, setRange] = useState<RetirementImpactRange>("30d");
  const [clientDraft, setClientDraft] = useState(boundClient ?? "");
  const [filter, setFilter] = useState({ range: "30d" as RetirementImpactRange, client: boundClient ?? "", revision: 0 });
  const refresh = () => setFilter(previous => ({ ...previous, revision: previous.revision + 1 }));
  const clientRef = parseClientReference(clientDraft);
  return <div className="space-y-3 border-t border-border p-3">
    <form className="flex flex-wrap items-end gap-2" aria-label="Retirement impact filters" onSubmit={event => {
      event.preventDefault();
      if (clientRef === undefined) return;
      setFilter(previous => ({ range, client: clientRef, revision: previous.revision + 1 }));
    }}>
      <label className="min-w-32 space-y-1 text-xs font-medium">Window
        <Select value={range} onValueChange={value => { if (value === "7d" || value === "30d") setRange(value); }}>
          <option value="7d">7 UTC days</option>
          <option value="30d">30 UTC days</option>
        </Select>
      </label>
      <label className="min-w-0 space-y-1 text-xs font-medium">Client reference
        <Input value={clientDraft} readOnly={Boolean(boundClient)} autoComplete="off" autoCapitalize="none"
          maxLength={64} placeholder="All project clients" aria-invalid={clientRef === undefined || undefined}
          onChange={event => setClientDraft(event.target.value)} />
      </label>
      <Button type="submit" size="sm" variant="outline" disabled={clientRef === undefined}>Read impact</Button>
    </form>
    {clientRef === undefined && <p className="text-xs text-muted">Enter a client identifier or clear the field.</p>}
    <ImpactReading key={JSON.stringify([scope.account_id, scope.project_id, model, filter])}
      scope={scope} model={model} range={filter.range} clientRef={filter.client} refresh={refresh} />
  </div>;
}

function ImpactReading({ scope, model, range, clientRef, refresh }: {
  scope: ProjectScope; model: string; range: RetirementImpactRange; clientRef: string; refresh: () => void;
}) {
  const [report, setReport] = useState<ModelRetirementReport>();
  const [error, setError] = useState("");
  const { account_id, project_id } = scope;
  useEffect(() => {
    const controller = new AbortController();
    readRetirementImpact({ account_id, project_id }, model, range, clientRef, controller.signal)
      .then(value => { if (!controller.signal.aborted) setReport(value); })
      .catch((cause: unknown) => { if (!controller.signal.aborted) setError(retirementImpactError(cause)); });
    return () => controller.abort();
  }, [account_id, clientRef, model, project_id, range]);

  if (error) return <div className="space-y-2">
    <p role="alert" className="text-sm text-muted">{error}</p>
    <Button type="button" size="sm" variant="ghost" onClick={refresh}>Retry impact</Button>
  </div>;
  if (!report) return <p role="status" className="text-sm text-muted">Reading recent model activity…</p>;

  const { retirement, requests, send_authorized_requests, last_admitted_at, last_send_authorized_at, truncated } = report;
  return <div className="min-w-0 space-y-3">
    <p role="status" className="wrap-anywhere text-xs text-muted">
      {report.client_ref ? `Client ${report.client_ref}` : "All project clients"} · {report.from} through {shiftDate(report.to, -1)} UTC · Observed <UtcTime value={report.as_of} />
    </p>
    <dl className="grid gap-2 sm:grid-cols-2">
      <div className="space-y-1 rounded-md bg-surface2 p-2">
        <dt className="text-xs text-muted">Matching requests</dt>
        <dd className="text-lg font-semibold tabular-nums">{requests.toLocaleString()}{truncated ? "+" : ""}</dd>
      </div>
      <div className="space-y-1 rounded-md bg-surface2 p-2">
        <dt className="text-xs text-muted">Latest matching admission</dt>
        <dd className="text-sm font-medium"><UtcTime value={last_admitted_at} /></dd>
      </div>
      <div className="space-y-1 rounded-md bg-surface2 p-2">
        <dt className="text-xs text-muted">Recorded send authorizations</dt>
        <dd className="text-sm font-medium">{send_authorized_requests?.toLocaleString() ?? "Unavailable at this volume"}</dd>
      </div>
      <div className="space-y-1 rounded-md bg-surface2 p-2">
        <dt className="text-xs text-muted">Latest send authorization</dt>
        <dd className="text-sm font-medium">{truncated ? "Unavailable at this volume" : <UtcTime value={last_send_authorized_at} />}</dd>
      </div>
    </dl>
    <p className="text-xs text-muted">
      Counts use the recorded current or final concrete model, including requests that never reached a provider.
      Send authorizations record when the gateway allowed an outbound attempt.
      {truncated && " Choose a shorter window for an exact count below the report limit."}
    </p>
    {!requests && <p className="text-sm text-muted">No matching requests in this window.</p>}
    <div className="min-w-0 space-y-1 text-sm">
      <p className="wrap-anywhere text-muted">{retirement.aliases.length ? <>Current aliases · <code>{retirement.aliases.join(", ")}</code></> : "No current aliases point to this release."}</p>
      {retirement.replacement_model ? <>
        <p className="wrap-anywhere text-muted">Reviewed replacement · <code className="text-fg">{retirement.replacement_model}</code></p>
        <Link className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline"
          to={replacementUrl(scope, retirement.replacement_model)}>
          Compare reviewed replacement <ArrowUpRight className="size-3.5" aria-hidden />
        </Link>
        {report.client_ref && <p className="text-xs text-muted">The comparison opens the project’s catalog and quote view.</p>}
      </> : <p className="text-muted">No reviewed replacement is visible in this scope.</p>}
    </div>
    {requests > 0 && <Link className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline"
      to={retirementRequestUrl(report)}>
      Open matching requests <ArrowUpRight className="size-3.5" aria-hidden />
    </Link>}
  </div>;
}
