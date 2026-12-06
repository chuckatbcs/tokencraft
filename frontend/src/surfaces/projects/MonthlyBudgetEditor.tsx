import { useEffect, useState, type FormEvent } from "react";
import { Button, Input, Select } from "@/components/ui";
import { errorMessage, gatewayRequest } from "@/lib/gateway";
import { dollarText, maxMonthlyBudget, parseDollarCap } from "@/lib/routing-policy";
import { formatNanoUsd, usd } from "@/surfaces/comparison/api";
import { additionalClientPeriods, clientBudgetPeriods, type ClientBudgetLimits,
  type ClientBudgetPeriod, type ClientBudgetWindow } from "./clientBudgetPeriods";

type Budget = ClientBudgetLimits & {
  revision: number;
  limit_usd_nanos: number | null;
  reserved_usd_nanos: string;
  remaining_usd_nanos?: string;
  period?: BudgetPeriod;
  resets_at: string | null;
  periods?: ClientBudgetWindow[];
};
export const budgetPeriods = { daily: "Daily", weekly: "Weekly", monthly: "Monthly", lifetime: "Lifetime" } as const;
export type BudgetPeriod = keyof typeof budgetPeriods;
const date = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" });
const label = "block min-w-0 space-y-1 text-sm font-medium";
const errorClass = "text-sm text-rose-600 dark:text-rose-300";

export function MonthlyBudgetEditor({ title, target, path, onSave, disabled }: {
  title?: string; target: "client" | "key" | "credential"; path: string; onSave?: () => void; disabled?: boolean;
}) {
  const [budget, setBudget] = useState<Budget>();
  const [draft, setDraft] = useState("");
  const [clientDraft, setClientDraft] = useState<Record<ClientBudgetPeriod, string>>({ daily: "", weekly: "", lifetime: "" });
  const [draftPeriod, setDraftPeriod] = useState<BudgetPeriod>("monthly");
  const [issue, setIssue] = useState("");
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [lifetime, setLifetime] = useState<AbortController>();
  const supportsClientPeriods = target === "client" && Array.isArray(budget?.periods);
  const supportsSchedule = target !== "client" && budget?.period !== undefined;

  function populate(result: Budget) {
    setBudget(result);
    setDraft(dollarText(result.limit_usd_nanos));
    setDraftPeriod(result.period ?? "monthly");
    setClientDraft({
      daily: dollarText(result.daily_limit_usd_nanos ?? null), weekly: dollarText(result.weekly_limit_usd_nanos ?? null),
      lifetime: dollarText(result.lifetime_limit_usd_nanos ?? null),
    });
  }

  useEffect(() => {
    const controller = new AbortController();
    setLifetime(controller);
    gatewayRequest<Budget>(path, { signal: controller.signal }).then((result) => {
      if (!controller.signal.aborted) populate(result);
    }).catch((error) => {
      if (!controller.signal.aborted) setIssue(errorMessage(error));
    });
    return () => controller.abort();
  }, [path, reload]);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!budget || disabled || busy || !lifetime) return;
    const limit = parseDollarCap(draft, maxMonthlyBudget);
    const clientLimits = supportsClientPeriods ? {
      daily_limit_usd_nanos: parseDollarCap(clientDraft.daily, maxMonthlyBudget),
      weekly_limit_usd_nanos: parseDollarCap(clientDraft.weekly, maxMonthlyBudget),
      lifetime_limit_usd_nanos: parseDollarCap(clientDraft.lifetime, maxMonthlyBudget),
    } : {};
    setSaved(false);
    if (limit === undefined || Object.values(clientLimits).includes(undefined)) {
      setIssue("Enter a budget from $0 to $1,000,000 with up to nine decimal places.");
      return;
    }
    setIssue("");
    setBusy(true);
    try {
      const result = await gatewayRequest<Budget>(path, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expected_revision: budget.revision, limit_usd_nanos: limit,
          ...clientLimits,
          ...(supportsSchedule && budget.period !== draftPeriod ? { period: draftPeriod } : {}),
        }),
        signal: lifetime.signal,
      });
      if (lifetime.signal.aborted) return;
      populate(result);
      setSaved(true);
      onSave?.();
    } catch (error) {
      if (!lifetime.signal.aborted) setIssue(errorMessage(error));
    } finally {
      if (!lifetime.signal.aborted) setBusy(false);
    }
  }

  function refresh() {
    setIssue("");
    setSaved(false);
    setBudget(undefined);
    setReload((value) => value + 1);
  }

  return (
    <div className="space-y-3">
      {title && <h3 className="wrap-break-word text-sm font-semibold">{title}</h3>}
      {!budget && !issue && <p role="status" className="text-sm text-muted">Loading budget…</p>}
      {budget && <>
        <p className="text-sm text-muted">
          {formatNanoUsd(budget.reserved_usd_nanos)} reserved{budget.limit_usd_nanos !== null && ` of ${usd(budget.limit_usd_nanos)}`}
          {target === "credential" && budget.remaining_usd_nanos !== undefined && ` · ${formatNanoUsd(budget.remaining_usd_nanos)} remaining`}
          {budget.resets_at ? ` · Resets ${date.format(new Date(budget.resets_at))} UTC` : " · Lifetime total"}
        </p>
        <form onSubmit={save} className="flex flex-wrap items-end gap-3">
          <label className={`${label} w-full max-w-xs`}>{target === "client" ? "Monthly budget (USD)" : "Budget (USD)"}
            <Input inputMode="decimal" maxLength={17} value={draft} placeholder="Unlimited" disabled={busy || disabled}
              onChange={(event) => { setDraft(event.target.value); setSaved(false); }} />
          </label>
          {supportsSchedule && <label className={label}>Reset schedule
            <Select value={draftPeriod} disabled={busy || disabled} onValueChange={(value) => {
              setDraftPeriod(value as BudgetPeriod);
              setSaved(false);
            }}>
              {Object.entries(budgetPeriods).map(([period, label]) => <option key={period} value={period}>{label}</option>)}
            </Select>
          </label>}
          {supportsClientPeriods && additionalClientPeriods.map((period) => {
            const window = budget.periods?.find((window) => window.period === period);
            return <label key={period} className={`${label} w-full max-w-xs`}>{clientBudgetPeriods[period].label} budget (USD)
              <Input inputMode="decimal" maxLength={17} value={clientDraft[period]} placeholder="Unlimited" disabled={busy || disabled}
                onChange={(event) => { setClientDraft({ ...clientDraft, [period]: event.target.value }); setSaved(false); }} />
              {window && <span className="block text-xs font-normal text-muted">{formatNanoUsd(window.reserved_usd_nanos)} reserved
                {window.resets_at && ` · Resets ${date.format(new Date(window.resets_at))} UTC`}
              </span>}
            </label>;
          })}
          <Button type="submit" disabled={busy || disabled}>{busy ? "Saving…" : `Save ${target === "credential" ? "token" : target} budget`}</Button>
        </form>
        <p className="text-xs text-muted">A blank amount clears the limit. Zero blocks positive estimates.</p>
      </>}
      {issue && <div className="flex flex-wrap items-center gap-3">
        <p role="alert" className={errorClass}>{issue}</p>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={refresh}>Reload budget</Button>
      </div>}
      {saved && <p role="status" className="text-sm text-muted">{target === "client" ? "Client budgets saved." : "Spending limit saved."}</p>}
    </div>
  );
}
