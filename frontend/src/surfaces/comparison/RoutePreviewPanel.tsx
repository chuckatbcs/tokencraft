import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { GitCompareArrows, RefreshCw } from "lucide-react";
import { Button, Input, Checkbox } from "@/components/ui";
import type { ProjectScope } from "@/lib/gateway";
import { parseDollarCap } from "@/lib/routing-policy";
import { comparisonApi, errorMessage, providerLabel, usd, type Candidate, type Quote, type RoutePreview } from "./api";
import { OfferComparison, offerReasonLabel } from "./OfferComparison";

const observedTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", second: "2-digit" });

export function RoutePreviewPanel({ scope, requestId }: { scope: ProjectScope; requestId: string }) {
  const heading = useId();
  const request = useRef<AbortController | null>(null);
  const [result, setResult] = useState<RoutePreview>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => () => request.current?.abort(), []);

  async function preview(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (request.current) return;
    const form = new FormData(event.currentTarget);
    const cap = parseDollarCap(String(form.get("cost-cap") ?? ""));
    if (cap === undefined) {
      setError("Enter a cost from $0 to $1,000 with up to nine decimal places.");
      return;
    }
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setError("");
    setResult(undefined);
    try {
      const options = {
        max_total_usd_nanos: cap ?? undefined,
        preferred_providers: form.has("estimated-price") ? [] : undefined,
      };
      setResult(await comparisonApi.previewRoute(scope, requestId, options, controller.signal));
    } catch (cause) {
      if (!controller.signal.aborted) setError(errorMessage(cause));
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setPending(false);
    }
  }

  return (
    <section aria-labelledby={heading} className="mb-3 min-w-0 border-b border-border pb-3">
      <form onSubmit={preview} className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h4 id={heading} className="flex items-center gap-2 text-sm font-bold">
              <GitCompareArrows className="h-4 w-4 text-brand" aria-hidden /> Routing preview
            </h4>
            <p className="mt-1 text-xs text-muted">Compare the saved route with a current quote.</p>
          </div>
          <Button type="submit" size="sm" variant="outline" disabled={pending}>
            {result && <RefreshCw className="h-3.5 w-3.5" aria-hidden />}
            {result ? "Refresh preview" : "Preview routing"}
          </Button>
        </div>
        <details className="text-xs">
          <summary className="cursor-pointer text-muted">Preview settings</summary>
          <fieldset disabled={pending} className="mt-2 flex flex-wrap items-end gap-3">
            <label className="min-w-0 text-xs font-medium">Cost cap (USD)
              <Input name="cost-cap" className="mt-1" inputMode="decimal" maxLength={15} placeholder="Saved cap" />
            </label>
            <label className="flex items-center gap-2 pb-2 text-xs">
              <Checkbox name="estimated-price" />
              Use estimated price order
            </label>
          </fieldset>
        </details>
      </form>
      <div aria-live="polite" aria-busy={pending}>
        {pending && <p className="mt-3 text-xs text-muted" role="status">Calculating current quote…</p>}
        {error && <p className="mt-3 text-xs text-rose-600 dark:text-rose-300" role="alert">{error}</p>}
        {result && <PreviewResult result={result} />}
      </div>
    </section>
  );
}

function PreviewResult({ result }: { result: RoutePreview }) {
  const { recorded, current } = result;
  const guardrails = routingGuardrails.filter(([key]) => recorded.routing?.[key] === true || current?.routing?.[key] === true);
  const outcome = !current ? "Current quote unavailable" : current.selected_offer_id
    ? current.selected_offer_id === recorded.selected_offer_id ? "Same selected offer" : "Selected offer changed"
    : "Current quote has no eligible offer";
  return (
    <div className="mt-3 space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs font-semibold">{outcome}</p>
        <p className="text-xs text-muted">Checked <time dateTime={result.observed_at}>{observedTime.format(new Date(result.observed_at))}</time></p>
      </div>
      <div className="grid min-w-0 gap-2 sm:grid-cols-2">
        <Decision title="At admission" quote={recorded} guardrails={guardrails} />
        <Decision title="Current quote" quote={current} guardrails={guardrails} />
      </div>
      {!recorded.profile && <p className="text-xs text-muted">This older request uses the native offer profile for preview.</p>}
      {result.unavailable_reason && <p className="text-xs text-muted">
        {result.unavailable_reason === "pinned_offer_unavailable" ? "The saved offer pin is unavailable in the current catalog." : "The current catalog has no offer for this workload."}
      </p>}
      {current && <OfferChanges recorded={recorded} current={current} />}
      {current && <details className="min-w-0">
        <summary className="cursor-pointer text-xs font-medium text-brand">Current eligible offers and exclusions</summary>
        <div className="mt-2 overflow-x-auto"><OfferComparison quote={current} loading={false} /></div>
      </details>}
    </div>
  );
}

type FieldChange = { label: string; before: string; after: string };
type OfferChange = { id: string; provider: string; fields: FieldChange[] };

function candidateChanges(before: Candidate | undefined, after: Candidate | undefined): FieldChange[] {
  if (!before || !after) return [{ label: "Eligibility",
    before: before ? offerReasonLabel(before.reason) : "Absent from saved quote",
    after: after ? offerReasonLabel(after.reason) : "Absent from current quote" }];
  const fields: FieldChange[] = [];
  if (before.reason !== after.reason) fields.push({ label: "Eligibility", before: offerReasonLabel(before.reason), after: offerReasonLabel(after.reason) });
  if (before.estimated_usd_nanos !== after.estimated_usd_nanos) fields.push({ label: "Estimate",
    before: usd(before.estimated_usd_nanos), after: usd(after.estimated_usd_nanos) });
  if (before.preference_rank !== after.preference_rank) fields.push({ label: "Provider priority",
    before: String(before.preference_rank ?? "No preference"), after: String(after.preference_rank ?? "No preference") });
  return fields;
}

function OfferChanges({ recorded, current }: { recorded: Quote; current: Quote }) {
  const saved = new Map(recorded.candidates.map((offer) => [offer.offer_id, offer]));
  const fresh = new Map(current.candidates.map((offer) => [offer.offer_id, offer]));
  const selections = [recorded.selected_offer_id, current.selected_offer_id].filter((id): id is string => id !== null);
  const changes: OfferChange[] = [];
  for (const id of new Set([...selections, ...saved.keys(), ...fresh.keys()])) {
    const before = saved.get(id);
    const after = fresh.get(id);
    const offer = after ?? before;
    if (!offer) continue;
    const fields = candidateChanges(before, after);
    if (fields.length) changes.push({ id, provider: offer.provider, fields });
  }
  const selectionChanges = changes.filter(({ id }) => selections.includes(id));
  const remaining = changes.filter(({ id }) => !selections.includes(id));

  return (
    <section aria-label="Offer changes" className="space-y-2 rounded-md border border-border bg-surface2/50 p-3">
      <h5 className="text-xs font-semibold">Offer changes</h5>
      {changes.length === 0 && <p className="text-xs text-muted">Offer eligibility, estimates, and provider priorities matched the saved quote.</p>}
      {selectionChanges.length > 0 && <ChangedOffers changes={selectionChanges} />}
      {remaining.length > 0 && <details open={selectionChanges.length === 0}>
        <summary className="cursor-pointer text-xs text-brand">{remaining.length} {selectionChanges.length > 0 ? "other " : ""}{remaining.length === 1 ? "changed offer" : "changed offers"}</summary>
        <div className="mt-2"><ChangedOffers changes={remaining} /></div>
      </details>}
    </section>
  );
}

function ChangedOffers({ changes }: { changes: OfferChange[] }) {
  return <ul className="divide-y divide-border">
    {changes.map(({ id, provider, fields }) => (
      <li key={id} className="py-2 first:pt-0 last:pb-0">
        <p className="wrap-break-word text-xs font-semibold">{providerLabel(provider)} <code className="font-normal text-muted">{id}</code></p>
        <dl className="mt-1 grid gap-x-2 gap-y-1 text-xs sm:grid-cols-[auto_minmax(0,1fr)]">
          {fields.map(({ label, before, after }) => (
            <div key={label} className="contents">
              <dt className="text-muted">{label}</dt>
              <dd className="wrap-break-word"><span className="sr-only">At admission </span>{before}
                <span aria-hidden> → </span><span className="sr-only">. Current quote </span><strong className="font-medium">{after}</strong></dd>
            </div>
          ))}
        </dl>
      </li>
    ))}
  </ul>;
}

const routingGuardrails = [
  ["principal_guardrail", "Service principal guardrail"],
  ["credential_guardrail", "Exact API credential guardrail"],
] as const;

function Decision({ title, quote, guardrails }: {
  title: string; quote: Quote | null; guardrails: readonly (typeof routingGuardrails)[number][];
}) {
  const selected = quote?.candidates.find(candidate => candidate.offer_id === quote.selected_offer_id);
  const renderedShape = selected?.output_size
    ? `${selected.output_size.width} × ${selected.output_size.height} px`
    : selected?.applied_aspect_ratio;
  return (
    <section aria-label={title} className="min-w-0 space-y-2 rounded-md border border-border bg-surface2/50 p-3">
      <h5 className="text-xs font-semibold">{title}</h5>
      {selected && <p className="wrap-break-word text-sm font-semibold">
        {providerLabel(selected.provider)} <code className="break-all text-xs font-normal text-muted">{selected.offer_id}</code>
      </p>}
      {quote && <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted">Estimate</dt><dd className="font-mono">{usd(selected?.estimated_usd_nanos ?? null)}</dd>
        {renderedShape && <><dt className="text-muted">Output</dt><dd className="font-mono">{renderedShape}</dd></>}
        <dt className="text-muted">Policy</dt>
        <dd className="font-mono">Org {quote.routing?.organization_revision ?? 0} · Project {quote.routing?.project_revision ?? 0}</dd>
        {guardrails.map(([key, label]) => <div key={key} className="contents">
          <dt className="text-muted">{label}</dt>
          <dd>{quote.routing?.[key] === true ? "Applied" : "No evidence recorded"}</dd>
        </div>)}
        <dt className="text-muted">Catalog</dt><dd className="truncate font-mono" title={quote.catalog_revision}>{quote.catalog_revision.slice(0, 12)}</dd>
      </dl>}
      {!quote && <p className="text-xs text-muted">Unavailable</p>}
    </section>
  );
}
