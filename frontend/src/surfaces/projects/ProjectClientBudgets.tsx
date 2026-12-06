import { useEffect, useState, type FormEvent } from "react";
import { Button, Card, Input } from "@/components/ui";
import { errorMessage, gatewayRequest, type ProjectScope } from "@/lib/gateway";
import { usd } from "@/surfaces/comparison/api";
import { additionalClientPeriods, clientBudgetPeriods, type ClientBudgetLimits } from "./clientBudgetPeriods";
import { MonthlyBudgetEditor } from "./MonthlyBudgetEditor";

type BudgetSetting = ClientBudgetLimits & {
  client_ref: string;
  revision: number;
  limit_usd_nanos: number | null;
};
type BudgetPage = { budgets: BudgetSetting[]; next_after: string | null };
const label = "block min-w-0 space-y-1 text-sm font-medium";
const errorClass = "text-sm text-rose-600 dark:text-rose-300";
const clientRefPattern = "[A-Za-z0-9][A-Za-z0-9_.:\\-]{0,63}";

export function ProjectClientBudgets({ scope }: { scope: ProjectScope }) {
  const [client, setClient] = useState("");
  const [ref, setRef] = useState("");
  const [after, setAfter] = useState<string>();
  const [page, setPage] = useState<BudgetPage>();
  const [issue, setIssue] = useState("");
  const [reload, setReload] = useState(0);
  const path = `/v1/projects/${encodeURIComponent(scope.project_id)}/client-budgets`;
  const organization = new URLSearchParams({ account_id: scope.account_id }).toString();

  useEffect(() => {
    const controller = new AbortController();
    const query = new URLSearchParams(organization);
    if (after) query.set("after", after);
    gatewayRequest<BudgetPage>(`${path}?${query}`, { signal: controller.signal }).then((result) => {
      setPage(result);
      setIssue("");
    }).catch((error) => {
      if (!controller.signal.aborted) setIssue(errorMessage(error));
    });
    return () => controller.abort();
  }, [after, organization, path, reload]);

  function select(value: string) {
    setRef(value);
    setClient(value);
  }

  function open(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (ref.trim()) select(ref.trim());
  }

  function paginate(cursor?: string) {
    setPage(undefined);
    setIssue("");
    setAfter(cursor);
  }

  return (
    <Card className="space-y-4 p-4 sm:p-5">
      <div>
        <h2 className="font-display text-xl font-semibold">Client budgets</h2>
        <p className="mt-1 text-sm text-muted">Cap estimated spend for an exact client reference across this project’s keys.</p>
      </div>
      <form onSubmit={open} className="flex flex-wrap items-end gap-3">
        <label className={`${label} w-full max-w-xs`}>Client reference
          <Input value={ref} onChange={(event) => setRef(event.target.value)}
            placeholder="e.g. customer-42" pattern={clientRefPattern} maxLength={64} required />
        </label>
        <Button type="submit" variant="outline">Open budget</Button>
      </form>
      {issue && <p role="alert" className={errorClass}>{issue}</p>}
      {page && !page.budgets.length && !after && <p className="text-sm text-muted">No client budgets configured.</p>}
      {!!page?.budgets.length && (
        <ul className="flex flex-wrap gap-2" aria-label="Configured client budgets">
          {page.budgets.map((budget) => (
            <li key={budget.client_ref} className="min-w-0">
              <Button type="button" size="sm" variant="outline" aria-pressed={client === budget.client_ref}
                className="h-auto max-w-full flex-wrap whitespace-normal break-all" onClick={() => select(budget.client_ref)}>
                {budget.client_ref}
                {budget.limit_usd_nanos !== null && <span>Monthly {usd(budget.limit_usd_nanos)}</span>}
                {additionalClientPeriods.map((period) => {
                  const { label, field } = clientBudgetPeriods[period];
                  const cap = budget[field];
                  return cap == null ? null : <span key={period}>{label} {usd(cap)}</span>;
                })}
              </Button>
            </li>
          ))}
        </ul>
      )}
      {(after || page?.next_after) && (
        <div className="flex flex-wrap gap-2">
          {after && <Button type="button" size="sm" variant="outline" onClick={() => paginate()}>Back to first</Button>}
          {page?.next_after && <Button type="button" size="sm" variant="outline" onClick={() => paginate(page.next_after!)}>More budgets</Button>}
        </div>
      )}
      {client && <div className="border-t border-border pt-4"><MonthlyBudgetEditor key={client} title={client} target="client" path={`${path}/${encodeURIComponent(client)}?${organization}`}
        onSave={() => setReload((value) => value + 1)} /></div>}
    </Card>
  );
}
