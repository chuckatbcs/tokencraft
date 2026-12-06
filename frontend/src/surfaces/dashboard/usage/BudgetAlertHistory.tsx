import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { Badge, Button } from "@/components/ui";
import { errorMessage, gatewayRequest, readGatewayWithBackoff, type GatewayReadBackoff } from "@/lib/gateway";
import { useOrg } from "@/lib/org";
import { formatNanoUsd } from "@/surfaces/comparison/api";

const labels = { organization: "Organization", project: "Project", client: "Client", principal: "Service principal", credential: "API key" } as const;
const utc = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
export const credentialAlertsAnchor = "credential-budget-alerts";
const exactCredential = /^p?key_[0-9a-z]{26}$/;

type Alert = {
  id: string;
  project_id: string | null;
  scope: keyof typeof labels;
  subject_ref: string | null;
  budget_revision?: number;
  credential_client_ref?: string;
  period: "daily" | "weekly" | "monthly" | "lifetime";
  resets_at: string | null;
  threshold_percent: 80 | 100;
  limit_usd_nanos: number;
  reserved_usd_nanos: string;
  recorded_at: string;
};
type Scope = { account_id: string; project_id?: string };
type AlertPage = { account_id: string; project_id: string | null; credential_id?: string; alerts: Alert[]; next_before: string | null };

function matchesAlert(alert: Alert, project?: string, credential?: string) {
  if (!alert || !Object.hasOwn(labels, alert.scope)) return false;
  if (alert.scope === "credential") {
    if (!alert.subject_ref || !exactCredential.test(alert.subject_ref) || (credential && alert.subject_ref !== credential)
      || typeof alert.project_id !== "string" || (project ? alert.project_id !== project : !alert.subject_ref.startsWith("key_"))
      || !Number.isSafeInteger(alert.budget_revision) || (alert.budget_revision ?? 0) <= 0
      || (alert.credential_client_ref !== undefined && (!alert.subject_ref.startsWith("pkey_")
        || typeof alert.credential_client_ref !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(alert.credential_client_ref)))) return false;
  } else if (credential || (alert.scope === "organization" ? alert.project_id !== null : alert.project_id !== project)) {
    return false;
  }
  return ["daily", "weekly", "monthly", "lifetime"].includes(alert.period)
    && (alert.threshold_percent === 80 || alert.threshold_percent === 100)
    && Number.isSafeInteger(alert.limit_usd_nanos) && alert.limit_usd_nanos > 0
    && /^\d{1,16}$/.test(alert.reserved_usd_nanos) && Number.isFinite(Date.parse(alert.recorded_at))
    && (alert.period === "lifetime" ? alert.resets_at === null : Boolean(alert.resets_at && Number.isFinite(Date.parse(alert.resets_at))));
}

export function BudgetAlertHistory({ scope, revision, credentialId }: { scope: Scope; revision: string; credentialId?: string }) {
  const { hash } = useLocation();
  const exact = Boolean(credentialId && exactCredential.test(credentialId));
  const linked = exact && hash === `#${credentialAlertsAnchor}`;
  const [open, setOpen] = useState(linked);
  useEffect(() => { if (linked) setOpen(true); }, [linked]);
  if (credentialId && !exact) return null;
  return <details id={exact ? credentialAlertsAnchor : undefined} open={open}
    onToggle={(event) => setOpen(event.currentTarget.open)} className="border-t border-border pt-2">
    <summary className="cursor-pointer text-sm font-medium">{exact ? "Exact-key budget alert history" : "Budget alert history"}</summary>
    {open && <AlertFeed key={JSON.stringify([scope.account_id, scope.project_id, revision, credentialId])} scope={scope} credentialId={credentialId} />}
  </details>;
}

function AlertFeed({ scope: { account_id, project_id }, credentialId }: { scope: Scope; credentialId?: string }) {
  const { withScope } = useOrg();
  const [before, setBefore] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const [read, setRead] = useState<{ before: string | null; reload: number; page?: AlertPage; issue?: string }>();
  const backoff = useRef<GatewayReadBackoff["current"]>(undefined);
  const matching = read?.before === before && read.reload === reload ? read : undefined;

  useEffect(() => {
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    const params = new URLSearchParams({ account_id });
    if (project_id) params.set("project_id", project_id);
    if (credentialId) params.set("credential_id", credentialId);
    if (before) params.set("before", before);
    const load = async () => {
      const page = await gatewayRequest<AlertPage>(`/v1/usage/budget-alerts?${params}`, { signal, cache: "no-store", redirect: "error" });
      if (page.account_id !== account_id || page.project_id !== (project_id ?? null) || page.credential_id !== credentialId
        || !Array.isArray(page.alerts) || !page.alerts.every((alert) => matchesAlert(alert, project_id, credentialId))
        || (page.next_before !== null && typeof page.next_before !== "string")) {
        throw new Error("The gateway returned alerts for a different scope or in an unexpected format.");
      }
      return page;
    };
    void readGatewayWithBackoff(load, { signal, backoff, expiresAt: performance.now() + 10_000 })
      .then((page) => { if (!controller.signal.aborted) setRead({ before, reload, page }); })
      .catch((failure) => {
        if (!controller.signal.aborted) setRead({ before, reload, issue: timeout.aborted ? "Budget alert history timed out." : errorMessage(failure) });
      });
    return () => controller.abort();
  }, [account_id, project_id, credentialId, before, reload]);

  function credentialLink(alert: Alert) {
    if (credentialId || alert.scope !== "credential" || !alert.subject_ref) return undefined;
    const accountKey = alert.subject_ref.startsWith("key_");
    const params = new URLSearchParams({ credential_id: alert.subject_ref });
    if (!accountKey && alert.project_id) params.set("project_id", alert.project_id);
    return `${withScope(accountKey ? "/keys" : "/projects/keys")}?${params}#${credentialAlertsAnchor}`;
  }

  return <section aria-label="Recorded budget thresholds" className="mt-2 space-y-2" aria-busy={!matching}>
    {!matching && <p role="status" className="text-sm text-muted">Loading budget alerts…</p>}
    {matching?.issue && <div className="flex flex-wrap items-center gap-2">
      <p role="alert" className="text-sm text-muted">{matching.issue}</p>
      <Button type="button" size="sm" variant="outline" onClick={() => setReload((value) => value + 1)}>Retry alerts</Button>
    </div>}
    {matching?.page && (matching.page.alerts.length ? <ul className="divide-y divide-border rounded-sm border border-border">
      {matching.page.alerts.map((alert) => {
        const exactLink = credentialLink(alert);
        return <li key={alert.id} className="space-y-1 px-3 py-2">
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <Badge tone={alert.threshold_percent === 100 ? "red" : "amber"}>{alert.threshold_percent}% reached</Badge>
            <span className="wrap-anywhere font-medium">{labels[alert.scope]}{alert.subject_ref && ` · ${alert.subject_ref}`}</span>
            <time className="text-xs text-muted" dateTime={alert.recorded_at}>{utc.format(new Date(alert.recorded_at))} UTC</time>
          </div>
          <p className="text-xs text-muted">{formatNanoUsd(alert.reserved_usd_nanos)} reserved of {formatNanoUsd(String(alert.limit_usd_nanos))}
            {alert.resets_at ? <> · {alert.period} reset <time dateTime={alert.resets_at}>{utc.format(new Date(alert.resets_at))} UTC</time></> : " · lifetime budget"}
          </p>
          {alert.scope === "credential" && <div className="flex flex-wrap gap-x-3 text-xs text-muted">
            <span>Cap revision {alert.budget_revision}{alert.credential_client_ref && ` · Client ${alert.credential_client_ref}`}</span>
            {exactLink && <Link className="font-medium text-brand hover:underline" to={exactLink}>Open exact-key alerts</Link>}
          </div>}
        </li>;
      })}
    </ul> : <p className="text-sm text-muted">No budget alerts recorded.</p>)}
    {(before || matching?.page?.next_before) && <div className="flex flex-wrap gap-2">
      {before && <Button type="button" variant="ghost" size="sm" onClick={() => setBefore(null)}>Newest alerts</Button>}
      {matching?.page?.next_before && <Button type="button" variant="outline" size="sm"
        onClick={() => setBefore(matching.page?.next_before ?? null)}>Older alerts</Button>}
    </div>}
  </section>;
}
