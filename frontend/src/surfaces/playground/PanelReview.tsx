import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, ListChecks } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { Badge, Button, Card, Checkbox, Input, Select, Textarea } from "@/components/ui";
import { ApiError, isDefiniteClientRejection } from "@/lib/api";
import { scheduleDeadline } from "@/lib/deadline";
import { errorMessage, withProject, type ProjectScope } from "@/lib/gateway";
import { parseDollarCap } from "@/lib/routing-policy";
import { clearTabReceipt, pendingTabReceipt, storeTabReceipt, type TabReceipt } from "@/lib/tabReceipts";
import { useScopedPolling } from "@/lib/useScopedPolling";
import { comparisonApi, formatNanoUsd, providerLabel, usd, type ModelCatalog } from "@/surfaces/comparison/api";
import { offerReasonLabel } from "@/surfaces/comparison/OfferComparison";
import { QuoteExpiry, useDeadlineClock } from "@/surfaces/comparison/QuoteExpiry";
import { statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import type { ChatBatch, ChatBatchItem } from "@/surfaces/requests/chatBatchesApi";
import { catalogModelName } from "@/surfaces/requests/modelOptions";
import { decisionIdPattern, decisionsApi, type DecisionInput } from "./decisionsApi";
import { panelDecision, panelOutput, quotePanelReview, readPanelDecision, type PanelOutput, type PanelQuote } from "./panelReviewApi";

const field = "block min-w-0 space-y-1.5 text-sm font-medium";
const judgmentLabels = { consensus: "Agreement on material points", mixed: "Partial agreement or complementary coverage",
  disagreement: "Material disagreement", insufficient: "Insufficient evidence" } as const;
type Reviewed = { body: DecisionInput; quote: PanelQuote; outputs: PanelOutput[] };
type Pending = { receipt: TabReceipt; original?: Reviewed };
type Outcome = { item: ChatBatchItem; output?: PanelOutput; issue?: string };

function expiry(review: Reviewed) {
  const rate = review.quote.candidates.find(({ offer_id }) => offer_id === review.quote.selected_offer_id)?.rate_evidence?.valid_until;
  return Math.min(Date.parse(review.quote.expires_at ?? ""), rate ? Date.parse(rate) : Infinity, ...review.outputs.map(({ expires }) => expires));
}

export function PanelReview({ actor, scope, clientRef, batch, models }: {
  actor: string; scope: ProjectScope; clientRef: string; batch: ChatBatch; models: ModelCatalog["models"];
}) {
  const [params, setParams] = useSearchParams();
  const judgeId = params.get("comparison_judge");
  const storageKey = `tokencraft.panel-review.receipt/${JSON.stringify([actor, scope.account_id, scope.project_id, clientRef, batch.id])}`;
  const [loaded, setLoaded] = useState<Outcome[]>();
  const [selected, setSelected] = useState<string[]>([]);
  const [model, setModel] = useState("");
  const [review, setReview] = useState<Reviewed>();
  const [pending, setPending] = useState<Pending | undefined>(() => {
    const receipt = pendingTabReceipt(storageKey);
    return receipt && { receipt };
  });
  const [busy, setBusy] = useState<"load" | "quote" | "send">();
  const [issue, setIssue] = useState("");
  const [retryAt, setRetryAt] = useState(0);
  const active = useRef<AbortController | null>(null);
  const history = withProject(`/dashboard/${scope.account_id}/requests`, scope.project_id);
  const selectedOutputs = (loaded ?? []).flatMap(({ output }) => output && selected.includes(output.id) ? [output] : []);
  const excluded = new Set(batch.items.flatMap(({ custom_id }) => [custom_id, models.find(({ id }) => id === custom_id)?.resolved_model]));
  for (const item of loaded ?? []) if (item.output) excluded.add(item.output.resolved);
  const judges = models.filter(({ id, resolved_model, text, capabilities }) => text && (!resolved_model || resolved_model === id)
    && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(id) && !["auto", "advise", "auto-code", "zero-rated"].includes(id) && !excluded.has(id)
    && capabilities?.some(({ kind, features }) => kind === "chat" && features?.includes("structured_output")));
  const judge = judges.some(({ id }) => id === model) ? model : judges[0]?.id ?? "";
  const selectedOffer = review?.quote.candidates.find(({ offer_id, reason }) => offer_id === review.quote.selected_offer_id && reason === "eligible");
  const now = useDeadlineClock([review?.quote.expires_at, selectedOffer?.rate_evidence?.valid_until,
    ...(review?.outputs.map(({ expires }) => new Date(expires).toISOString()) ?? [])]);
  const freshQuote = Boolean(review && expiry(review) > now && judge === review.body.model);

  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => { if (retryAt) return scheduleDeadline(retryAt, () => setRetryAt(0)); }, [retryAt]);

  async function run(task: NonNullable<typeof busy>, work: (signal: AbortSignal) => Promise<void>, handleError?: (error: unknown, signal: AbortSignal) => void) {
    if (active.current) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(15_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    active.current = controller;
    setBusy(task);
    setIssue("");
    try { await work(signal); }
    catch (failure) {
      if (!controller.signal.aborted) {
        handleError?.(failure, signal);
        setIssue(timeout.aborted ? "Timed out waiting for the gateway." : failure instanceof Error ? failure.message : errorMessage(failure));
      }
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setBusy(undefined);
    }
  }

  function load() {
    void run("load", async (signal) => {
      const outcomes = await Promise.all(batch.items.map(async (item): Promise<Outcome> => {
        try { return { item, output: await panelOutput(scope, clientRef, item, signal) }; }
        catch (failure) { return { item, issue: failure instanceof Error ? failure.message : errorMessage(failure) }; }
      }));
      signal.throwIfAborted();
      setLoaded(outcomes);
      setSelected(outcomes.flatMap(({ output }) => output ? [output.id] : []));
    });
  }

  function requestQuote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!judge || selectedOutputs.length < 2 || busy || pending) return;
    const form = new FormData(event.currentTarget);
    const rubric = String(form.get("rubric") ?? "").trim();
    const context = String(form.get("context") ?? "").trim();
    const cap = parseDollarCap(String(form.get("cap") ?? ""));
    if (!rubric || cap == null) { setIssue("Enter a rubric and a maximum estimated cost in USD."); return; }
    if (selectedOutputs.some(({ expires }) => expires <= Date.now())) { setIssue("Refresh the panel outputs before quoting."); return; }
    void run("quote", async (signal) => {
      const { body, upperInput } = panelDecision(batch.id, judge, cap, clientRef, rubric, context, selectedOutputs);
      const quote = await quotePanelReview(scope, clientRef, judge, cap, upperInput, signal);
      signal.throwIfAborted();
      setReview({ body, quote, outputs: selectedOutputs });
    });
  }

  function clear(key: string) {
    if (pendingTabReceipt(storageKey)?.key === key) clearTabReceipt(storageKey);
    setPending(undefined);
    setRetryAt(0);
  }

  function dispatch(intent: Pending) {
    if (retryAt > Date.now()) return;
    let submitted = false;
    void run("send", async (signal) => {
      let id: string;
      const { original } = intent;
      if (original) {
        if (!(expiry(original) > Date.now())) {
          setPending({ receipt: intent.receipt });
          throw new Error("The quote or evidence expired. Check whether the original judge request was admitted.");
        }
        const inputs = await Promise.all(original.outputs.map(({ item }) => panelOutput(scope, clientRef, item, signal)));
        if (inputs.some((input, index) => input.text !== original.outputs[index].text || input.resolved !== original.outputs[index].resolved)) {
          setPending({ receipt: intent.receipt });
          throw new Error("Retained panel evidence changed. Check whether the original judge request was admitted.");
        }
        if (!(expiry(original) > Date.now())) {
          setPending({ receipt: intent.receipt });
          throw new Error("The quote or evidence expired. Check whether the original judge request was admitted.");
        }
        signal.throwIfAborted();
        submitted = true;
        id = (await decisionsApi.create(scope, original.body, intent.receipt.key, signal)).id;
      } else {
        const result = await comparisonApi.lookupReceipt(scope, intent.receipt.key, signal);
        if (result.state !== "found") throw new Error("No matching judge receipt was visible. Check Requests before starting another review.");
        id = result.id;
      }
      signal.throwIfAborted();
      clear(intent.receipt.key);
      setParams((current) => {
        const next = new URLSearchParams(current);
        next.set("comparison_judge", id);
        return next;
      }, { replace: true });
    }, (failure, signal) => {
      if (failure instanceof ApiError && failure.retryAfterMs) setRetryAt(Math.min(Date.now() + failure.retryAfterMs, Number.MAX_SAFE_INTEGER));
      if (submitted && isDefiniteClientRejection(failure, signal) && failure.status !== 429 && failure.code !== "managed_credits_paused") {
        clear(intent.receipt.key);
      }
    });
  }

  function submit() {
    if (!review || !freshQuote || selectedOffer?.estimated_usd_nanos == null || pending || active.current) return;
    const existing = pendingTabReceipt(storageKey);
    if (existing) { setPending({ receipt: existing }); setReview(undefined); return; }
    const receipt = storeTabReceipt(storageKey, { key: crypto.randomUUID(), stagedAt: Date.now() });
    const intent = { receipt, original: review };
    setReview(undefined);
    setPending(intent);
    dispatch(intent);
  }

  const formLocked = Boolean(busy || pending || review);
  return <Card className="min-w-0 space-y-4 p-4 sm:p-5">
    <h3 className="flex items-center gap-2 text-lg font-semibold"><ListChecks className="size-4 text-brand" aria-hidden /> Panel review</h3>
    <p className="text-sm text-muted">Compare retained outputs against a rubric with a separate judge model. The judge receives the exact selected candidate text.</p>
    {issue && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{issue}</p>}
    {!pending && !review && <Button type="button" size="sm" variant="outline" disabled={Boolean(busy)} onClick={load}>
      {busy === "load" ? "Reading retained outputs…" : loaded ? "Refresh panel evidence" : "Load panel evidence"}
    </Button>}
    {loaded && <form onSubmit={requestQuote} aria-label="Prepare panel review" className="space-y-3">
      <fieldset disabled={formLocked} className="min-w-0 space-y-3">
        <legend className="text-sm font-semibold">Choose evidence and judge</legend>
        <ul className="space-y-1 text-sm">
          {loaded.map(({ item, output, issue }) => <li key={item.ordinal} className="flex min-w-0 flex-wrap items-start gap-2">
            {output ? <label className="flex min-w-0 items-center gap-2"><Checkbox checked={selected.includes(output.id)}
              onCheckedChange={(checked) => setSelected((values) => checked ? [...values, output.id] : values.filter((id) => id !== output.id))} />
              <span className="wrap-anywhere">Candidate {item.ordinal + 1} · {catalogModelName(item.custom_id) ?? item.custom_id}</span></label>
              : <span className="wrap-anywhere text-muted">Candidate {item.ordinal + 1} · {item.custom_id} · {issue}</span>}
            {item.request_id && decisionIdPattern.test(item.request_id) && <Link className="text-xs text-brand hover:underline" to={`${history}&request_id=${item.request_id}`}>Open candidate {item.ordinal + 1} receipt</Link>}
          </li>)}
        </ul>
        {selectedOutputs.length < 2 && <p className="text-sm text-muted">Select at least two complete retained outputs.</p>}
        {!judges.length ? <p className="text-sm text-muted">This project has no distinct concrete judge model with declared structured output support.</p> : <>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={field}>Judge model<Select aria-label="Judge model" value={judge} onValueChange={setModel}>
              {judges.map(({ id }) => <option key={id} value={id}>{catalogModelName(id) ?? id}</option>)}
            </Select></label>
            <label className={field}>Maximum estimated judge cost (USD)<Input name="cap" inputMode="decimal" required maxLength={17} /></label>
          </div>
          <label className={field}>Rubric<Textarea name="rubric" required rows={3} maxLength={1500} placeholder="What makes a response useful and accurate for this task?" /></label>
          <label className={field}>Task context (optional)<Textarea name="context" rows={2} maxLength={1500} placeholder="Add the original task when it is needed to interpret the answers." /></label>
        </>}
      </fieldset>
      {!review && !pending && judges.length > 0 && <Button type="submit" disabled={Boolean(busy) || selectedOutputs.length < 2}>
        {busy === "quote" ? "Checking judge estimate…" : "Review judge quote"}
      </Button>}
    </form>}
    {review && <section aria-label="Reviewed panel evidence" className="space-y-3 border-t border-border pt-3">
      <h4 className="font-semibold">Review the judge estimate and evidence</h4>
      {selectedOffer ? <p className="text-sm">{providerLabel(selectedOffer.provider)} · {usd(selectedOffer.estimated_usd_nanos)} estimated · {usd(review.body.max_total_usd_nanos ?? null)} maximum</p>
        : <p className="text-sm text-muted">No judge offer satisfies this input and cap.{review.quote.candidates[0] && ` ${offerReasonLabel(review.quote.candidates[0].reason)}`}</p>}
      <p className="text-xs text-muted">Admission rechecks the estimate against the cap and current routing policy.</p>
      <p className="text-xs text-muted"><QuoteExpiry expiresAt={review.quote.expires_at} expired={!freshQuote} stale={false} /></p>
      <details open><summary className="cursor-pointer text-sm font-medium">Exact judge request JSON</summary>
        <Textarea aria-label="Exact judge request JSON" className="mt-2 font-mono text-xs" value={JSON.stringify(review.body, null, 2)} readOnly rows={10} />
      </details>
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={!freshQuote || selectedOffer?.estimated_usd_nanos == null || Boolean(busy)} onClick={submit}>Submit judge request</Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => { setReview(undefined); setIssue(""); }}>Back to evidence</Button>
      </div>
    </section>}
    {pending && <div className="space-y-2 border-t border-border pt-3">
      <p className="text-sm text-muted" role="status">{busy === "send" ? "Waiting for the judge receipt…" : "Recovery uses the original submission key."}</p>
      {!busy && <div className="flex flex-wrap gap-2">
        <Button type="button" size="sm" variant="outline" disabled={Boolean(retryAt)} onClick={() => dispatch(pending)}>
          {pending.original ? "Retry original judge request" : "Recover judge receipt"}
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={() => { clear(pending.receipt.key); setIssue(""); }}>Dismiss judge recovery</Button>
      </div>}
    </div>}
    {judgeId && decisionIdPattern.test(judgeId) && <JudgeResult key={judgeId} scope={scope} batch={batch} id={judgeId} clientRef={clientRef} history={history} />}
  </Card>;
}

function JudgeResult({ scope, batch, id, clientRef, history }: { scope: ProjectScope; batch: ChatBatch; id: string; clientRef: string; history: string }) {
  const read = useCallback(async (scope: ProjectScope, id: string, signal: AbortSignal, validator: string | null) => {
    const result = await decisionsApi.read(scope, clientRef, id, signal, validator);
    if (result.data) {
      const decision = readPanelDecision(batch.id, result.data);
      if (decision.ordinals.some((ordinal) => !batch.items.some((item) => item.ordinal + 1 === ordinal && item.status === "succeeded"))) {
        throw new ApiError(404, "panel_review_mismatch", "The judge receipt does not match this comparison.");
      }
    }
    return result;
  }, [batch.id, batch.items, clientRef]);
  const observed = useScopedPolling(scope, id, read, { timeoutMessage: "Timed out reading the judge receipt." });
  const result = observed.data;
  const judgment = result && readPanelDecision(batch.id, result);
  const preferred = batch.items.find(({ ordinal }) => ordinal + 1 === judgment?.preferred);
  const amount = result?.provider_reported_usd_nanos ?? result?.estimated_usd_nanos;
  return <section aria-label="Panel judgment" className="space-y-2 border-t border-border pt-3">
    <div className="flex flex-wrap items-center gap-2"><h4 className="font-semibold">Panel judgment</h4>
      {result && <Badge tone={result.status === "succeeded" ? "green" : "muted"}>{statusNames[result.status]}</Badge>}
    </div>
    {observed.loading && <p role="status" className="text-sm text-muted">Loading judge status…</p>}
    {observed.error && <p role="alert" className="text-sm text-muted">{observed.failureStatus === 410 ? "The judge result is no longer retained." : observed.error}</p>}
    {judgment?.outcome && <div className="space-y-1 border border-border bg-surface2/55 p-3 text-sm">
      <p className="font-semibold">{judgmentLabels[judgment.outcome]}</p>
      {preferred ? <p className="wrap-anywhere">Preferred under the rubric · Candidate {preferred.ordinal + 1} · {preferred.custom_id}</p>
        : <p className="text-muted">The judge reported no preference.</p>}
      <p className="text-xs text-muted">Single judge assessment · Candidates {judgment.ordinals.join(", ")}</p>
    </div>}
    {result && <p className="wrap-anywhere text-sm text-muted">{result.model} · {providerLabel(result.provider)}
      {typeof amount === "string" && /^\d+$/.test(amount) && ` · ${formatNanoUsd(amount)} ${result.provider_reported_usd_nanos ? "provider reported" : "estimated"}`}</p>}
    {result?.error_code && <p className="text-sm text-muted">{result.error_code.replaceAll("_", " ")}</p>}
    <Link to={`${history}&request_id=${id}`} className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline">
      Open judge receipt <ArrowUpRight className="size-4" aria-hidden />
    </Link>
  </section>;
}
