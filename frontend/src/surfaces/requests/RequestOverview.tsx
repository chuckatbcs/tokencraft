import { ArrowDown, ArrowRight } from "lucide-react";
import { Button } from "@/components/ui";
import { formatNanoUsd, providerLabel, type CostState, type Trace } from "@/surfaces/comparison/api";
import { catalogModelName } from "./modelOptions";
import { costDifference, requestCost, requestCostLabels } from "./requestCost";

const created = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

export function RequestOverview({ trace, onRelated, onOutput }: {
  trace: Trace; onRelated: () => void; onOutput?: () => void;
}) {
  const cost = requestCost(trace);
  const stages: { state: CostState; value: string | undefined }[] = [
    { state: "estimated", value: cost.estimate },
    cost.fixture != null ? { state: "mock_reported", value: cost.fixture } : { state: "provider_reported", value: cost.observation },
    { state: "supplier_settled", value: cost.settlement },
  ];
  const time = Date.parse(trace.created_at);

  return (
    <section aria-label="Request overview" className="tc-request-overview mb-4">
      <div className="flex flex-wrap items-start justify-between gap-3 p-4">
        <div className="min-w-0">
          <h3 className="wrap-break-word font-display text-xl font-bold tracking-tight">{catalogModelName(trace.model) ?? trace.model}</h3>
          <p className="mt-1 flex flex-wrap gap-x-2 text-xs text-muted">
            <span>Gateway route via {providerLabel(trace.provider)}</span>
            {Number.isFinite(time) && <time dateTime={trace.created_at}>{created.format(time)}</time>}
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          {onOutput && <Button type="button" variant="outline" size="sm" onClick={onOutput}>
            <ArrowDown className="h-3.5 w-3.5" aria-hidden /> Output
          </Button>}
          <Button type="button" variant="ghost" size="sm" onClick={onRelated}>
            Same model <ArrowRight className="h-3.5 w-3.5" aria-hidden />
          </Button>
        </div>
      </div>
      <dl aria-label="Request cost lifecycle in USD" className="tc-request-cost-stages">
        {stages.map(({ state, value }) => (
          <div key={state} data-latest={value != null && cost.state === state} className="min-w-0 p-3">
            <dt className="text-xs text-muted">{state === "estimated" && trace.funding?.mode === "provider_account" ? "Provider estimate" : requestCostLabels[state]}</dt>
            <dd className="mt-1 wrap-break-word font-mono text-base font-semibold tabular-nums">{formatNanoUsd(value ?? null)}</dd>
            {state === "supplier_settled" && trace.supplier_settlement && (
              <dd className="mt-1 text-xs text-muted">
                Revision {trace.supplier_settlement.revision}
                {cost.estimate != null && value != null && <> · {costDifference(cost.estimate, value)}</>}
              </dd>
            )}
          </div>
        ))}
      </dl>
    </section>
  );
}
