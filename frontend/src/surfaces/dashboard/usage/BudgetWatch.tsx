import { useEffect, useId, useRef, useState } from "react";
import { Activity, RefreshCw } from "lucide-react";
import { Link } from "react-router-dom";
import { Badge, Button, Card } from "@/components/ui";
import { scheduleDeadline } from "@/lib/deadline";
import { errorMessage, gatewayRequest, readGatewayWithBackoff, withProject, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import { scopeBudgetPeriods, type PolicyRevision, type ScopeBudgetPeriod, type ScopeBudgetWindow } from "@/lib/routing-policy";
import { formatNanoUsd } from "@/surfaces/comparison/api";
import { clientBudgetPeriods, type ClientBudgetLimits } from "@/surfaces/projects/clientBudgetPeriods";
import { BudgetAlertHistory } from "./BudgetAlertHistory";

type BudgetSnapshot = { reserved_usd_nanos: string; limit_usd_nanos: number | null; resets_at: string | null };
type BudgetObservation = { monthly: BudgetSnapshot | null; periods: ScopeBudgetWindow[] };
type BudgetResult = { budget: BudgetObservation } | { error: string };
const clientPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const utcDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

function readBudget(snapshot: BudgetSnapshot | undefined, resets = true) {
  if (!snapshot || typeof snapshot.reserved_usd_nanos !== "string" || !/^\d{1,40}$/.test(snapshot.reserved_usd_nanos)
      || (snapshot.limit_usd_nanos !== null && (!Number.isSafeInteger(snapshot.limit_usd_nanos) || snapshot.limit_usd_nanos < 0))
      || (resets ? !snapshot.resets_at || !(Date.parse(snapshot.resets_at) > Date.now()) : snapshot.resets_at !== null)) {
    throw new Error("The gateway did not return a current budget window.");
  }
  return snapshot;
}

function readWindows(windows: ScopeBudgetWindow[] | undefined, capFor: (period: ScopeBudgetPeriod) => number | null | undefined) {
  const result = windows ?? [];
  if (!Array.isArray(result) || result.length > scopeBudgetPeriods.length) {
    throw new Error("The gateway returned unexpected budget windows.");
  }
  const seen = new Set<ScopeBudgetPeriod>();
  for (const window of result) {
    if (!window || !scopeBudgetPeriods.includes(window.period) || seen.has(window.period)
        || window.limit_usd_nanos == null || window.limit_usd_nanos !== capFor(window.period)) {
      throw new Error("The reservation snapshot did not match the configured cap.");
    }
    readBudget(window, window.period !== "lifetime");
    seen.add(window.period);
  }
  if (scopeBudgetPeriods.some((period) => capFor(period) != null && !seen.has(period))) {
    throw new Error("The reservation snapshot did not match the configured cap.");
  }
  return result;
}

async function loadBudget(path: string, clientRef: string | undefined, signal: AbortSignal) {
  const options = { signal, cache: "no-store", redirect: "error" } as const;
  if (clientRef) {
    const snapshot = await gatewayRequest<BudgetSnapshot & ClientBudgetLimits & { client_ref: string; periods?: ScopeBudgetWindow[] }>(path, options);
    if (snapshot?.client_ref !== clientRef) throw new Error("The gateway returned a different client budget.");
    return { monthly: readBudget(snapshot), periods: readWindows(snapshot.periods, (period) => snapshot[clientBudgetPeriods[period].field]) };
  }
  const report = await gatewayRequest<PolicyRevision>(path, options);
  if (!report?.policy || !Number.isSafeInteger(report.revision)) throw new Error("The gateway did not return its routing policy.");
  const cap = report.policy.monthly_estimated_budget_usd_nanos ?? null;
  const monthly = cap === null && !report.monthly_budget ? null : readBudget(report.monthly_budget);
  if (cap !== (monthly?.limit_usd_nanos ?? null)) throw new Error("The reservation snapshot did not match the configured cap.");
  return { monthly, periods: readWindows(report.budget_windows, (period) => report.policy.periodic_estimated_budgets_usd_nanos?.[period]) };
}

/** Compute threshold boundaries in whole nanos, including caps that aren't divisible by five. */
function pressure(reserved: bigint, cap: bigint) {
  const warning = (cap * 4n + 4n) / 5n;
  const state = reserved >= cap ? "reached" : reserved >= warning ? "approaching" : "under";
  const remaining = reserved >= cap ? 0n : cap - reserved;
  const percent = cap === 0n ? null : reserved * 1000n / cap;
  const used = percent === null || percent >= 1000n ? 100 : Number(percent) / 10;
  const percentText = percent === null ? null : `${(percent / 10n).toLocaleString()}${percent % 10n ? `.${percent % 10n}` : ""}%`;
  return { state, remaining, used, percentText, toWarning: state === "under" ? warning - reserved : null };
}

function BudgetPressure({ budget, title }: { budget: BudgetSnapshot | null; title: string }) {
  const cap = budget?.limit_usd_nanos ?? null;
  const amount = cap === null || !budget ? undefined : pressure(BigInt(budget.reserved_usd_nanos), BigInt(cap));
  return <>
    <div className="flex flex-wrap items-center justify-between gap-1.5 text-sm">
      {amount ? <Badge tone={amount.state === "reached" ? "red" : amount.state === "approaching" ? "amber" : "green"}>
        {amount.state === "reached" ? "Cap reached" : amount.state === "approaching" ? "Approaching cap" : "Below 80%"}
      </Badge> : <Badge tone="muted">No monthly cap</Badge>}
      {amount?.percentText && <span className="font-mono tabular-nums">{amount.percentText} reserved</span>}
    </div>
    {amount && <div role="meter" aria-label={`${title} reservation pressure`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={amount.used}
      aria-valuetext={amount.percentText ? `${amount.percentText} reserved` : "Zero cap"} className="relative h-2 overflow-hidden rounded-full bg-surface2">
      <div className={`h-full ${amount.state === "reached" ? "bg-rose-600" : amount.state === "approaching" ? "bg-amber-500" : "bg-brand"}`} style={{ width: `${amount.used}%` }} />
      <div aria-hidden className="absolute inset-y-0 left-[80%] w-px bg-fg/60" />
    </div>}
    {budget && <dl className="grid min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)] items-baseline gap-x-3 gap-y-1.5 text-sm">
      <dt className="text-muted">Reserved</dt><dd className="wrap-anywhere text-right font-mono">{formatNanoUsd(budget.reserved_usd_nanos)}</dd>
      {cap !== null && <><dt className="text-muted">Cap</dt><dd className="wrap-anywhere text-right font-mono">{formatNanoUsd(String(cap))}</dd></>}
      {amount && <><dt className="text-muted">Remaining</dt><dd className="wrap-anywhere text-right font-mono">{formatNanoUsd(String(amount.remaining))}</dd></>}
    </dl>}
    {amount?.toWarning != null && <p className="wrap-anywhere text-xs text-muted">{formatNanoUsd(String(amount.toWarning))} until the 80% threshold.</p>}
    {budget?.resets_at && <p className="text-xs text-muted">Resets <time dateTime={budget.resets_at}>{utcDate.format(new Date(budget.resets_at))} UTC</time></p>}
    {budget?.resets_at === null && <p className="text-xs text-muted">Lifetime total</p>}
  </>;
}

function BudgetTile({ title, clientRef, path, revision }: { title: string; clientRef?: string; path: string; revision: string }) {
  const id = useId();
  const [windowVersion, setWindowVersion] = useState(0);
  const [observation, setObservation] = useState<{ key: string; result: BudgetResult }>();
  const backoff = useRef<GatewayReadBackoff["current"]>(undefined);
  const key = JSON.stringify([path, revision, windowVersion]);
  const result = observation?.key === key ? observation.result : undefined;
  const budget = result && "budget" in result ? result.budget : undefined;
  const periods = budget?.periods ?? [];
  const resets = [budget?.monthly?.resets_at, ...periods.map((window) => window.resets_at)].filter((value): value is string => Boolean(value));
  const reset = resets.length ? Math.min(...resets.map((value) => Date.parse(value))) : undefined;

  useEffect(() => {
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    void readGatewayWithBackoff(() => loadBudget(path, clientRef, signal), { signal, backoff, expiresAt: performance.now() + 10_000 })
      .then((budget) => setObservation({ key, result: { budget } }))
      .catch((failure) => {
        if (!controller.signal.aborted) setObservation({ key, result: { error: timeout.aborted ? "Budget check timed out." :
          failure instanceof Error && failure.message ? failure.message : errorMessage(failure) } });
      });
    return () => controller.abort();
  }, [clientRef, key, path]);

  useEffect(() => {
    if (reset) return scheduleDeadline(reset, () => setWindowVersion((version) => version + 1));
  }, [reset]);

  return <section aria-labelledby={id} className="min-w-0 space-y-2 border border-border p-3">
    <h3 id={id} className="wrap-anywhere text-sm font-semibold">{title}{clientRef && <span className="ml-2 font-mono text-xs font-medium text-muted">{clientRef}</span>}</h3>
    {!result ? <p role="status" className="text-sm text-muted">Loading budget…</p>
      : "error" in result ? <div className="space-y-1 text-sm"><p className="font-medium">Budget unavailable</p><p className="wrap-anywhere text-xs text-muted">{result.error}</p></div>
        : <>
          {(result.budget.monthly || periods.length === 0) && <>
            {periods.length > 0 && <h4 className="text-xs font-medium">Monthly</h4>}
            <BudgetPressure budget={result.budget.monthly} title={title} />
          </>}
          {periods.map((window) => <div key={window.period} className="space-y-2 border-t border-border pt-2">
            <h4 className="text-xs font-medium">{clientBudgetPeriods[window.period].label}</h4>
            <BudgetPressure budget={window} title={`${clientBudgetPeriods[window.period].label} ${title.toLowerCase()}`} />
          </div>)}
        </>}
  </section>;
}

export function BudgetWatch({ scope, clientFilter, revision, projectSettings, organizationSettings }: {
  scope: ProjectScope; clientFilter: string; revision: number; projectSettings: string; organizationSettings: string;
}) {
  const id = useId();
  const [reload, setReload] = useState(0);
  const organization = new URLSearchParams({ account_id: scope.account_id });
  const client = clientPattern.test(clientFilter) ? clientFilter : undefined;
  const clientPath = client && `/v1/projects/${encodeURIComponent(scope.project_id)}/client-budgets/${encodeURIComponent(client)}?${organization}`;
  const requestVersion = `${revision}:${reload}`;
  return <Card className="min-w-0 space-y-3 p-4 sm:p-5">
    <section aria-labelledby={id} className="space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="space-y-1">
          <h2 id={id} className="flex items-center gap-2 text-base font-semibold"><Activity className="size-4 text-brand" aria-hidden /> Budget Watch</h2>
          <p className="text-xs text-muted">Estimated reservations for each budget window in UTC. Usage dates, models, and provider filters do not change these totals.</p>
        </div>
        <Button type="button" size="sm" variant="outline" onClick={() => setReload((version) => version + 1)}>
          <RefreshCw className="size-3.5" aria-hidden /> Refresh budgets
        </Button>
      </div>
      <div className={`grid gap-2 sm:grid-cols-2 ${clientPath ? "xl:grid-cols-3" : ""}`}>
        <BudgetTile title="Project budget" path={`/v1/routing-policy?${new URLSearchParams(scope)}`} revision={requestVersion} />
        <BudgetTile title="Organization budget" path={`/v1/routing-policy?${organization}`} revision={requestVersion} />
        {clientPath && <BudgetTile key={clientPath} title="Client budget" clientRef={client} path={clientPath} revision={requestVersion} />}
      </div>
      <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs font-medium text-brand">
        <Link to={withProject(projectSettings, scope.project_id)} className="hover:underline">Project and client budget settings</Link>
        <Link to={withProject(organizationSettings, scope.project_id)} className="hover:underline">Organization budget settings</Link>
      </div>
      <BudgetAlertHistory scope={scope} revision={requestVersion} />
    </section>
  </Card>;
}
