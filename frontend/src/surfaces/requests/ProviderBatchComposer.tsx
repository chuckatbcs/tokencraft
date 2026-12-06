import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Plus, X } from "lucide-react";
import { Badge, Button, Card, Input, Select, Textarea } from "@/components/ui";
import { ApiError, isDefiniteClientRejection } from "@/lib/api";
import { parseRetentionDeadline, scheduleDeadline } from "@/lib/deadline";
import { errorMessage, type ProjectScope } from "@/lib/gateway";
import { parseDollarCap } from "@/lib/routing-policy";
import { clearTabReceipt, pendingTabReceipt, storeTabReceipt, type TabReceipt } from "@/lib/tabReceipts";
import { providerLabel, usd, type ModelCatalog } from "@/surfaces/comparison/api";
import { offerReasonLabel } from "@/surfaces/comparison/OfferComparison";
import { QuoteExpiry, useDeadlineClock } from "@/surfaces/comparison/QuoteExpiry";
import { createProviderBatchDraft, providerBatchApi, providerBatchLimits, providerBatchOffer, type ProviderBatchDraft, type ProviderBatchQuote } from "./providerBatchApi";

const field = "block min-w-0 space-y-1 text-sm font-medium";
const timeoutMs = 15_000;
type DraftRow = { key: number; id: string; prompt: string; output: string };
type Review = { draft: ProviderBatchDraft; quote: ProviderBatchQuote; body: string; stale?: boolean };
type Pending = { receipt: TabReceipt; review?: Review };

function blankRow(key: number): DraftRow { return { key, id: `row-${key}`, prompt: "", output: "256" }; }

export function ProviderBatchComposer({ scope, clientRef, actor, onCreated }: {
  scope: ProjectScope; clientRef: string; actor: string; onCreated: (id: string) => void;
}) {
  const heading = useId();
  const { account_id, project_id } = scope;
  const storageKey = `tokencraft:provider-batch:${JSON.stringify([actor, account_id, project_id, clientRef])}`;
  const [models, setModels] = useState<ModelCatalog["models"]>();
  const [modelChoice, setModelChoice] = useState("");
  const [catalogError, setCatalogError] = useState("");
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [rows, setRows] = useState(() => [blankRow(1)]);
  const [cap, setCap] = useState("");
  const [review, setReview] = useState<Review>();
  const [pending, setPending] = useState<Pending | undefined>(() => {
    const receipt = pendingTabReceipt(storageKey);
    return receipt && { receipt };
  });
  const [phase, setPhase] = useState<"quote" | "submit">();
  const [error, setError] = useState("");
  const [retryAt, setRetryAt] = useState(0);
  const [lookupMissing, setLookupMissing] = useState(false);
  const sequence = useRef(1);
  const active = useRef<AbortController | undefined>(undefined);

  useEffect(() => {
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(timeoutMs);
    setCatalogError("");
    providerBatchApi.models({ account_id, project_id }, AbortSignal.any([controller.signal, deadline])).then((available) => {
      if (!controller.signal.aborted) setModels(available);
    }).catch((failure) => {
      if (!controller.signal.aborted) setCatalogError(deadline.aborted
        ? "Timed out reading provider batch models." : errorMessage(failure));
    });
    return () => controller.abort();
  }, [account_id, project_id, catalogRevision]);
  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    if (retryAt) return scheduleDeadline(retryAt, () => setRetryAt(0));
  }, [retryAt]);

  const model = models?.some(({ id }) => id === modelChoice) ? modelChoice : models?.[0]?.id ?? "";
  const offer = providerBatchOffer(review?.quote);
  const rateExpiry = offer?.rate_evidence?.valid_until;
  const now = useDeadlineClock([review?.quote.expires_at, rateExpiry]);
  const quoteValid = Boolean(review && !review.stale && parseRetentionDeadline(review.quote.expires_at) > now
    && (!rateExpiry || parseRetentionDeadline(rateExpiry) > now));

  async function prepare(existing: ProviderBatchDraft | undefined) {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setPhase("quote");
    setError("");
    try {
      let draft = existing;
      if (!draft) {
        const nanos = parseDollarCap(cap);
        if (typeof nanos !== "number") throw new Error("Enter a maximum estimated cost in USD with up to nine decimal places.");
        draft = await createProviderBatchDraft(model, nanos, rows.map(({ id, prompt, output }) => ({
          custom_id: id, prompt, max_output_tokens: Number(output),
        })));
      }
      const quote = await providerBatchApi.quote(scope, clientRef, draft, controller.signal);
      controller.signal.throwIfAborted();
      setReview({ draft, quote, body: JSON.stringify({ ...draft.body, quote_id: quote.id }) });
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "Couldn’t prepare the provider batch.");
    } finally {
      active.current = undefined;
      if (!controller.signal.aborted) setPhase(undefined);
    }
  }

  function clearPending(key: string) {
    if (pendingTabReceipt(storageKey)?.key === key) clearTabReceipt(storageKey);
    setPending(undefined);
    setRetryAt(0);
    setLookupMissing(false);
  }

  async function send(intent: Pending, firstSend = false) {
    if (active.current || retryAt > Date.now()) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([controller.signal, timeout]);
    active.current = controller;
    setPhase("submit");
    setError("");
    setLookupMissing(false);
    try {
      let id: string;
      if (intent.review) {
        id = await providerBatchApi.submit(scope, clientRef, intent.review.body, intent.receipt.key, signal);
      } else {
        const receipt = await providerBatchApi.lookup(scope, intent.receipt.key, signal);
        signal.throwIfAborted();
        if (receipt.state !== "found") {
          setLookupMissing(receipt.state === "missing");
          setError(receipt.state === "missing" ? "No receipt was visible when the gateway checked."
            : "Receipt lookup is unavailable. You can also check Requests for the original batch.");
          return;
        }
        id = receipt.id;
        const observed = await providerBatchApi.status(scope, clientRef, id, signal, null);
        if (!observed.data || observed.data.client_ref !== (clientRef || null)) {
          throw new ApiError(404, "provider_batch_receipt_unavailable", "No provider batch matches this receipt and client scope.");
        }
      }
      signal.throwIfAborted();
      clearPending(intent.receipt.key);
      setRows([blankRow(++sequence.current)]);
      onCreated(id);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (intent.review && isDefiniteClientRejection(failure, signal) && failure.status !== 429
          && (firstSend || failure.code === "quote_stale")) {
        clearPending(intent.receipt.key);
        if (failure.code === "quote_stale") setReview({ ...intent.review, stale: true });
        setError(failure.message);
      } else {
        if (failure instanceof ApiError && failure.retryAfterMs) setRetryAt(Math.min(Date.now() + failure.retryAfterMs, Number.MAX_SAFE_INTEGER));
        setError(timeout.aborted ? "Timed out waiting for the provider batch receipt." : errorMessage(failure));
      }
    } finally {
      active.current = undefined;
      if (!controller.signal.aborted) setPhase(undefined);
    }
  }

  function submit() {
    if (!review || !offer || !quoteValid || pending || active.current) return;
    const existing = pendingTabReceipt(storageKey);
    if (existing) {
      setReview(undefined);
      setPending({ receipt: existing });
      return;
    }
    const receipt = storeTabReceipt(storageKey, { key: crypto.randomUUID(), stagedAt: Date.now() });
    const intent = { receipt, review };
    setPending(intent);
    setReview(undefined);
    void send(intent, true);
  }

  function edit(key: number, patch: Partial<DraftRow>) {
    setRows((current) => current.map((row) => row.key === key ? { ...row, ...patch } : row));
  }

  function reviewForm(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (model && !review && !pending) void prepare(undefined);
  }

  return <section aria-labelledby={heading}>
    <Card className="min-w-0 space-y-4 p-4 sm:p-5">
      <div>
        <h3 id={heading} className="font-display text-lg font-semibold">New provider batch</h3>
        <p className="mt-1 text-sm text-muted">Send ordered prompts to one provider’s batch endpoint under a single TokenCraft receipt.</p>
      </div>
      {error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{error}</p>}
      {!review && !pending && (model ? <form aria-label="Prepare provider batch" className="space-y-4" onSubmit={reviewForm}>
        <fieldset disabled={Boolean(phase)} className="min-w-0 space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={field}>Provider batch model
              <Select value={model} disabled={Boolean(phase)} onValueChange={setModelChoice}>
                {models?.map(({ id }) => <option key={id} value={id}>{id}</option>)}
              </Select>
            </label>
            <label className={field}>Maximum estimated cost (USD)
              <Input value={cap} onChange={(event) => setCap(event.target.value)} maxLength={18} required inputMode="decimal" placeholder="e.g. 0.25" />
            </label>
          </div>
          <div className="space-y-2">
            {rows.map((row, index) => <fieldset key={row.key} className="min-w-0 space-y-2 rounded-lg border border-border px-3 pb-3 pt-1">
              <legend className="px-1 text-sm font-semibold">Row {index + 1}</legend>
              <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
                <label className={field}>Custom ID
                  <Input value={row.id} required maxLength={64} spellCheck={false} onChange={(event) => edit(row.key, { id: event.target.value })} />
                </label>
                <label className={field}>Maximum output tokens
                  <Input value={row.output} type="number" min={1} max={providerBatchLimits.outputTokens} step={1}
                    required onChange={(event) => edit(row.key, { output: event.target.value })} />
                </label>
                {rows.length > 1 && <Button type="button" size="sm" variant="outline" aria-label={`Remove row ${index + 1}`}
                  onClick={() => setRows((current) => current.filter((item) => item.key !== row.key))}><X className="size-4" aria-hidden /></Button>}
              </div>
              <label className={field}>Prompt
                <Textarea value={row.prompt} rows={2} maxLength={providerBatchLimits.promptBytes} required
                  onChange={(event) => edit(row.key, { prompt: event.target.value })} />
              </label>
            </fieldset>)}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" size="sm" variant="outline" disabled={rows.length >= providerBatchLimits.rows || Boolean(phase)} onClick={() => {
              const row = blankRow(++sequence.current);
              setRows((current) => [...current, row]);
            }}><Plus className="size-4" aria-hidden /> Add row</Button>
            <span className="text-xs text-muted">{rows.length} of {providerBatchLimits.rows} rows</span>
          </div>
        </fieldset>
        <Button type="submit" disabled={Boolean(phase)}>{phase === "quote" ? "Checking estimate…" : "Review provider batch"}</Button>
      </form> : <div className="space-y-2">
        <p role={catalogError ? "alert" : "status"} className="text-sm text-muted">
          {catalogError || (models ? "No models in this project declare provider batch support." : "Loading scoped provider batch models…")}
        </p>
        {catalogError && <Button type="button" size="sm" variant="outline" onClick={() => setCatalogRevision((value) => value + 1)}>Reload models</Button>}
      </div>)}
      {review && <section aria-label="Review provider batch" className="min-w-0 space-y-3 border-t border-border pt-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h4 className="font-semibold">Review provider batch</h4>
          {offer && quoteValid && <Badge tone="green">Eligible offer</Badge>}
        </div>
        <dl className="grid gap-2 text-sm sm:grid-cols-2">
          <div><dt className="text-xs text-muted">Reviewed cost cap</dt><dd className="font-mono">{usd(review.draft.body.max_total_usd_nanos)}</dd></div>
          <div><dt className="text-xs text-muted">Rows and budget units</dt><dd>{review.draft.workload.results} rows · {review.draft.workload.units.toLocaleString()} units</dd></div>
          {offer && <>
            <div><dt className="text-xs text-muted">Provider</dt><dd className="wrap-anywhere">{providerLabel(offer.provider)}</dd></div>
            <div><dt className="text-xs text-muted">Quoted estimate</dt><dd className="font-mono">{usd(offer.estimated_usd_nanos)}</dd></div>
          </>}
        </dl>
        {offer && <p className="text-xs text-muted">The cap limits the admission estimate. Final provider cost can differ.</p>}
        {!offer && <div className="space-y-1 text-sm text-muted">
          <p>No matching provider batch offer fit the reviewed workload and cap.</p>
          <ul className="text-xs">{review.quote.candidates.map((item) => <li key={item.offer_id}>{providerLabel(item.provider)} · {offerReasonLabel(item.reason)}</li>)}</ul>
        </div>}
        <p className="text-xs text-muted"><QuoteExpiry expiresAt={review.quote.expires_at} stale={Boolean(review.stale)} expired={!review.stale && !quoteValid} /></p>
        <details className="min-w-0 text-xs">
          <summary className="cursor-pointer font-medium">Exact request JSON</summary>
          <pre className="mt-2 max-h-56 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-lg border border-border p-2">
            {JSON.stringify({ ...review.draft.body, quote_id: review.quote.id }, null, 2)}
          </pre>
        </details>
        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={!offer || !quoteValid || Boolean(phase)} onClick={submit}>Submit provider batch</Button>
          <Button type="button" size="sm" variant="outline" disabled={Boolean(phase)} onClick={() => void prepare(review.draft)}>Refresh estimate</Button>
          <Button type="button" size="sm" variant="ghost" disabled={Boolean(phase)} onClick={() => { setReview(undefined); setError(""); }}>Back to rows</Button>
        </div>
      </section>}
      {pending && <div className="space-y-3 border-t border-border pt-3">
        <p role="status" className="text-sm text-muted">{phase === "submit" ? "Waiting for the provider batch receipt…"
          : pending.review ? "Recover the original submission with the same idempotency key." : "Look up the existing receipt in this scope."}</p>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" disabled={Boolean(phase || retryAt)} onClick={() => void send(pending)}>
            {pending.review ? "Recover provider batch" : "Look up provider batch receipt"}
          </Button>
          {retryAt > 0 && <p className="text-xs text-muted">The gateway requested a short wait before retrying.</p>}
          {!pending.review && lookupMissing && <Button type="button" variant="ghost" onClick={() => {
            clearPending(pending.receipt.key);
            setError("");
          }}>Clear receipt recovery</Button>}
        </div>
      </div>}
    </Card>
  </section>;
}
