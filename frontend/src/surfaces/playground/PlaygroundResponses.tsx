import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ListChecks } from "lucide-react";
import { Link } from "react-router-dom";
import { Button, Card, Checkbox, Input, Select, Textarea } from "@/components/ui";
import { ApiError, isDefiniteClientRejection } from "@/lib/api";
import { scheduleDeadline } from "@/lib/deadline";
import { errorMessage, withProject, type ProjectScope } from "@/lib/gateway";
import { parseDollarCap } from "@/lib/routing-policy";
import { clearTabReceipt, pendingTabReceipt, storeTabReceipt, type TabReceipt } from "@/lib/tabReceipts";
import { useScopedPolling } from "@/lib/useScopedPolling";
import { usd } from "@/surfaces/comparison/api";
import { useDeadlineClock } from "@/surfaces/comparison/QuoteExpiry";
import { ReceiptRecovery } from "@/surfaces/comparison/ReceiptRecovery";
import { ResultSources } from "@/surfaces/requests/ResultSources";
import { RequestMetadataField } from "./RequestMetadataField";
import { parseRequestLabels } from "./requestLabels";
import { backgroundModels, backgroundStatus, cancelBackground, recoverBackground, responseIdPattern, submitBackground,
  type Job, type ResponseInput } from "./backgroundResponseApi";

type Review = { input: ResponseInput; cap: number };
type PendingReceipt = TabReceipt & { retainContext?: true };
type Pending = { receipt: PendingReceipt; original?: Review };
type StoredContext = { id: string; stagedAt: number };
const contextWindowMs = 60 * 60 * 1000;
const field = "block min-w-0 space-y-1.5 text-sm font-medium";
const labels = { queued: "Queued", in_progress: "In progress", completed: "Completed", incomplete: "Incomplete",
  failed: "Failed", cancelled: "Canceled" };
const encoder = new TextEncoder();

function savedContext(key: string): StoredContext | undefined {
  try {
    const stored: unknown = JSON.parse(sessionStorage.getItem(key) ?? "null");
    if (stored && typeof stored === "object" && "id" in stored && "stagedAt" in stored
      && typeof stored.id === "string" && responseIdPattern.test(stored.id)
      && typeof stored.stagedAt === "number" && Number.isFinite(stored.stagedAt)
      && stored.stagedAt <= Date.now() && stored.stagedAt + contextWindowMs > Date.now()) {
      return { id: stored.id, stagedAt: stored.stagedAt };
    }
    sessionStorage.removeItem(key);
  } catch {
    // The live view can still use receipts confirmed in memory.
  }
}

export function PlaygroundResponses({ scope, actor, client, responseClient, active, selectedId, onAccepted }: {
  scope: ProjectScope; actor: string; client: string; responseClient: string; active: boolean; selectedId: string | null; onAccepted: (id: string) => void;
}) {
  const { account_id, project_id } = scope;
  const scopeKey = JSON.stringify([actor, account_id, project_id, client]);
  const key = `tokencraft.responses.pending/${scopeKey}`;
  const contextKey = `tokencraft.responses.stored/${scopeKey}`;
  const [catalog, setCatalog] = useState<{ models?: string[]; error?: string }>();
  const [version, setVersion] = useState(0);
  const [review, setReview] = useState<Review>();
  const [pending, setPending] = useState<Pending | undefined>(() => {
    const receipt = pendingTabReceipt(key);
    return receipt && { receipt };
  });
  const [busy, setBusy] = useState(false);
  const [retryAt, setRetryAt] = useState(0);
  const [error, setError] = useState("");
  const [store, setStore] = useState(false);
  const [previous, setPrevious] = useState("");
  const [knownContext, setKnownContext] = useState<StoredContext | undefined>(() => savedContext(contextKey));
  const writing = useRef<AbortController | null>(null);
  const composer = useRef<HTMLFormElement>(null);
  const contextPanel = useRef<HTMLDetailsElement>(null);
  const prompt = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(10_000);
    void backgroundModels({ account_id, project_id }, AbortSignal.any([controller.signal, timeout])).then((models) => {
      if (!controller.signal.aborted) setCatalog({ models });
    }).catch((cause) => {
      if (!controller.signal.aborted) setCatalog({ error: timeout.aborted ? "Reading compatible models timed out." : errorMessage(cause) });
    });
    return () => controller.abort();
  }, [account_id, project_id, active, version]);
  useEffect(() => () => writing.current?.abort(), []);
  useEffect(() => {
    if (retryAt) return scheduleDeadline(retryAt, () => setRetryAt(0));
  }, [retryAt]);

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (review || pending || busy) return;
    const form = new FormData(event.currentTarget);
    const get = (name: string) => String(form.get(name) ?? "");
    const model = get("model");
    const input = get("input");
    const instructions = get("instructions");
    const previousId = previous.trim();
    const output = Number(get("output"));
    const budget = get("reasoningBudget").trim();
    const reasoningTokens = Number(budget);
    const cap = parseDollarCap(get("cap"));
    if (!catalog?.models?.includes(model) || !input.trim() || input.includes("\0") || instructions.includes("\0")
        || encoder.encode(input).length + encoder.encode(instructions).length > 16_384) {
      setError("Choose a compatible model and enter a prompt and instructions up to 16 KiB combined.");
    } else if (previousId && !responseIdPattern.test(previousId)) {
      setError("Enter a TokenCraft response ID that starts with resp_.");
    } else if ((store || previousId) && encoder.encode(input).length + 8
      + (instructions.trim() ? encoder.encode(instructions).length + 8 : 0) > 6_000) {
      setError("Keep the new text and instructions within the 6,000-byte conversation input limit.");
    } else if (!Number.isInteger(output) || output < 1 || output > 64_000 || cap == null) {
      setError("Enter 1 to 64,000 output tokens and a valid estimated cost cap in USD.");
    } else if (budget && (!Number.isInteger(reasoningTokens) || reasoningTokens < 1 || reasoningTokens >= output)) {
      setError("The reasoning budget must be a whole number below the total output token limit.");
    } else {
      try {
        const metadata = parseRequestLabels(get("metadata"));
        setError("");
        setReview({ cap, input: { model, input, ...(instructions.trim() && { instructions }),
          max_output_tokens: output, background: true, store, ...(previousId && { previous_response_id: previousId }),
          ...(metadata && { metadata }), ...(budget && { reasoning: { max_tokens: reasoningTokens } }) } });
      } catch (cause) {
        setError(cause instanceof Error ? cause.message : "Enter valid request metadata.");
      }
    }
  }

  function clear(receipt: TabReceipt) {
    if (pendingTabReceipt(key)?.key === receipt.key) clearTabReceipt(key);
    setPending(undefined);
    setRetryAt(0);
  }

  function replaceContext(pointer?: StoredContext) {
    setKnownContext(pointer);
    try {
      if (pointer) sessionStorage.setItem(contextKey, JSON.stringify(pointer));
      else sessionStorage.removeItem(contextKey);
    } catch {
      // The scope-bound pointer remains available in memory.
    }
  }

  function continueFrom(id: string) {
    if (review || pending || busy || id !== knownContext?.id || responseClient !== client) return;
    setPrevious(id);
    setError("");
    if (contextPanel.current) contextPanel.current.open = true;
    prompt.current?.focus();
  }

  async function send(intent: Pending) {
    if (writing.current || retryAt > Date.now()) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(20_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    writing.current = controller;
    setBusy(true);
    setError("");
    try {
      let id: string;
      if (intent.original) {
        id = await submitBackground(scope, client, intent.original.input, intent.original.cap, intent.receipt.key, signal);
      } else {
        const recovered = await recoverBackground(scope, client, intent.receipt.key, signal);
        signal.throwIfAborted();
        if (recovered.state !== "found") {
          setError(recovered.state === "missing" ? "The gateway has no receipt for this key yet." : "Receipt recovery is unavailable in this scope.");
          return;
        }
        id = recovered.id;
      }
      signal.throwIfAborted();
      if (intent.receipt.retainContext === true && Date.now() < intent.receipt.stagedAt + contextWindowMs) {
        replaceContext({ id, stagedAt: intent.receipt.stagedAt });
      }
      clear(intent.receipt);
      if (intent.receipt.retainContext === true || intent.original?.input.previous_response_id) {
        composer.current?.reset();
      }
      setPrevious("");
      setStore(false);
      onAccepted(id);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (intent.original && isDefiniteClientRejection(cause, signal) && cause.status !== 429 && cause.code !== "managed_credits_paused") {
        clear(intent.receipt);
      } else if (cause instanceof ApiError && cause.retryAfterMs) {
        setRetryAt(Math.min(Date.now() + cause.retryAfterMs, Number.MAX_SAFE_INTEGER));
      }
      const rejectedParent = intent.original?.input.previous_response_id;
      if (rejectedParent && cause instanceof ApiError && cause.status === 404 && cause.message === "previous response context is unavailable") {
        if (knownContext?.id === rejectedParent) replaceContext();
        setError("That conversation is unavailable. Choose another response ID or clear the field to start a new conversation.");
        if (contextPanel.current) contextPanel.current.open = true;
      } else {
        setError(timeout.aborted ? "The background receipt timed out. Recover it before submitting another job." : errorMessage(cause));
      }
    } finally {
      if (writing.current === controller) writing.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function enqueue() {
    if (!review || pending || writing.current) return;
    const existing = pendingTabReceipt(key);
    if (existing) {
      setPending({ receipt: existing });
      setReview(undefined);
      return;
    }
    const receipt = storeTabReceipt<PendingReceipt>(key, {
      key: crypto.randomUUID(), stagedAt: Date.now(), ...(review.input.store && { retainContext: true }),
    });
    const intent = { receipt, original: review };
    setPending(intent);
    setReview(undefined);
    void send(intent);
  }

  return <div className="grid min-w-0 items-start gap-4 lg:grid-cols-2">
    <Card className="min-w-0 space-y-4 p-4 sm:p-6">
      <h2 className="flex items-center gap-2 text-lg font-semibold"><ListChecks className="size-4 text-brand" aria-hidden /> Background Responses</h2>
      {error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{error}</p>}
      {!catalog?.models ? <div className="space-y-2">
        <p role={catalog?.error ? "alert" : "status"} className="text-sm text-muted">{catalog?.error ?? "Loading compatible models…"}</p>
        {catalog?.error && <Button type="button" size="sm" variant="outline" onClick={() => { setCatalog(undefined); setVersion((n) => n + 1); }}>Reload models</Button>}
      </div> : catalog.models.length ? <form ref={composer} className="space-y-3" onSubmit={prepare}>
        <fieldset className="min-w-0 space-y-3" disabled={Boolean(review || pending || busy)}>
          <legend className="sr-only">Response inputs</legend>
          <label className={field}>Model<Select name="model" aria-label="Response model" defaultValue={catalog.models[0]} required disabled={Boolean(review || pending || busy)}>
            {catalog.models.map((model) => <option key={model} value={model}>{model}</option>)}
          </Select></label>
          <label className={field}>Input<Textarea ref={prompt} name="input" rows={5} maxLength={16_384} required /></label>
          <label className={field}>Instructions (optional)<Textarea name="instructions" rows={2} maxLength={16_384} /></label>
          <details ref={contextPanel} className="space-y-2 border border-border p-3">
            <summary className="cursor-pointer text-sm font-medium">Conversation context</summary>
            <label className={field}>Previous response ID (optional)
              <Input value={previous} onChange={(event) => setPrevious(event.target.value)} maxLength={64}
                spellCheck={false} placeholder="resp_…" />
            </label>
            <label className="flex items-center gap-2 text-sm">
              <Checkbox checked={store} onCheckedChange={(checked) => setStore(checked === true)} /> Keep this turn for future responses
            </label>
            <p className="text-xs text-muted">Stored turns can be used in this scope for up to one hour. TokenCraft checks the whole conversation when you submit.</p>
          </details>
          <RequestMetadataField />
          <details className="space-y-2 border border-border p-3">
            <summary className="cursor-pointer text-sm font-medium">Reasoning</summary>
            <label className={field}>Reasoning token budget
              <Input name="reasoningBudget" type="number" min={1} max={63_999} step={1} placeholder="Provider default" />
              <span className="block text-xs text-muted">Requires a compatible offer. Use a budget below the total output token limit.</span>
            </label>
          </details>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={field}>Maximum output tokens<Input name="output" type="number" min={1} max={64_000} defaultValue={1024} required /></label>
            <label className={field}>Maximum estimated cost (USD)<Input name="cap" inputMode="decimal" placeholder="Required per job" required /></label>
          </div>
        </fieldset>
        {!review && !pending && <Button type="submit">Review background job</Button>}
      </form> : <p className="text-sm text-muted">This project has no compatible text models.</p>}
      {review && <section aria-label="Review background job" className="space-y-3 border-t border-border pt-3">
        <h3 className="font-semibold">Review background job</h3>
        <p className="wrap-anywhere text-sm text-muted">{review.input.model} · {review.input.max_output_tokens.toLocaleString()} output tokens max · {usd(review.cap)} estimated cost cap</p>
        {review.input.previous_response_id && <p className="wrap-anywhere text-sm text-muted">Continue from <code>{review.input.previous_response_id}</code>.</p>}
        {review.input.store && <p className="text-sm text-muted">Keep this turn for up to one hour.</p>}
        <details className="text-sm">
          <summary className="cursor-pointer font-medium">Exact request JSON</summary>
          <pre className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap wrap-anywhere rounded bg-surface2 p-3 text-xs">{JSON.stringify(review.input, null, 2)}</pre>
        </details>
        <div className="flex flex-wrap gap-2">
          <Button type="button" onClick={enqueue}>Submit background job</Button>
          <Button type="button" variant="outline" onClick={() => setReview(undefined)}>Back to input</Button>
        </div>
      </section>}
      {pending && (busy ? <p role="status" className="text-sm text-muted">Waiting for the background receipt…</p>
        : <ReceiptRecovery sending={Boolean(retryAt)} hasOriginal={Boolean(pending.original)}
          retry={() => void send(pending)} dismiss={() => { clear(pending.receipt); setError(""); }} />)}
    </Card>
    <ResponseOutput key={JSON.stringify([selectedId, responseClient])} scope={scope} client={responseClient} id={active ? selectedId : null}
      knownContext={responseClient === client && knownContext?.id === selectedId ? knownContext : undefined}
      canContinue={!review && !pending && !busy && Boolean(catalog?.models?.length)} onContinue={continueFrom} />
  </div>;
}

function ResponseOutput({ scope, client, id, knownContext, canContinue, onContinue }: {
  scope: ProjectScope; client: string; id: string | null; knownContext?: StoredContext; canContinue: boolean; onContinue: (id: string) => void;
}) {
  const read = useCallback((scope: ProjectScope, id: string, signal: AbortSignal, validator: string | null) =>
    backgroundStatus(scope, client, id, signal, validator), [client]);
  const status = useScopedPolling(scope, id && responseIdPattern.test(id) ? id : null, read, {
    timeoutMessage: "Reading the background response timed out.",
  });
  const [cancelError, setCancelError] = useState("");
  const [canceling, setCanceling] = useState(false);
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);
  const job = status.data;
  const contextDeadline = knownContext ? knownContext.stagedAt + contextWindowMs : 0;
  const now = useDeadlineClock([job?.result_expires_at, contextDeadline ? new Date(contextDeadline).toISOString() : undefined]);
  const hasResult = !status.error && job?.result_status === "available" && Date.parse(job.result_expires_at ?? "") > now;
  const canReuse = knownContext && contextDeadline > now && hasResult && job.status === "completed" && job.request_status === "succeeded"
    && job.output.every((output) => output.type === "message")
    && job.output.some((output) => output.type === "message" && output.content.some(({ text }) => text.trim()));

  async function cancel(observed: Job) {
    if (operation.current || !observed.can_cancel) return;
    const controller = new AbortController();
    operation.current = controller;
    setCanceling(true);
    setCancelError("");
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
    try {
      const result = await cancelBackground(scope, client, observed.id, signal);
      signal.throwIfAborted();
      status.replace(result);
    } catch (cause) {
      if (!controller.signal.aborted) setCancelError(errorMessage(cause));
    } finally {
      operation.current = null;
      if (!controller.signal.aborted) {
        setCanceling(false);
        status.refresh();
      }
    }
  }

  return <Card className="min-w-0 space-y-3 p-4 sm:p-6">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-lg font-semibold">Response job</h2>
      {job && <Link className="text-sm text-brand hover:underline"
        to={`${withProject(`/dashboard/${encodeURIComponent(scope.account_id)}/requests`, scope.project_id)}&request_id=${encodeURIComponent(job.request_id)}`}>Open request details</Link>}
    </div>
    {!id && <p className="text-sm text-muted">Submit a background job to follow its status and retained output.</p>}
    {id && !responseIdPattern.test(id) && <p role="alert" className="text-sm text-muted">The background response ID is invalid.</p>}
    {status.loading && <p role="status" className="text-sm text-muted">Reading response job…</p>}
    {(status.error || cancelError) && <div className="space-y-2">
      <p role="alert" className="text-sm text-muted">{cancelError || status.error}</p>
      {status.error && <Button type="button" variant="outline" size="sm" onClick={status.refresh}>Retry status</Button>}
    </div>}
    {job && <>
      <div className="flex flex-wrap items-center gap-2">
        <p role="status" className="text-sm">{job.request_status === "awaiting_reconciliation" ? "Outcome unconfirmed" : labels[job.status]} · {job.model}</p>
        {job.can_cancel && !status.error && <Button type="button" variant="outline" size="sm" disabled={canceling}
          onClick={() => void cancel(job)}>{canceling ? "Canceling…" : "Cancel job"}</Button>}
      </div>
      {job.error?.message && <p className="text-sm text-muted">{job.error.message}</p>}
      {canReuse && <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={!canContinue} onClick={() => onContinue(job.id)}>Continue conversation</Button>
        <p className="text-xs text-muted">Adds this response ID to the input form.</p>
      </div>}
      {job.incomplete_details?.reason && <p className="text-sm text-muted">Stop reason · {job.incomplete_details.reason}</p>}
      {!status.error && (job.status === "completed" || job.status === "incomplete") && !hasResult &&
        <p className="text-sm text-muted">The retained output is unavailable.</p>}
      {hasResult && <div className="space-y-3" aria-label="Retained background response">
        {job.output.map((output) => output.type === "message" ? <div key={output.id} className="space-y-3">
          {output.content.map(({ text, annotations }, index) => <div key={index} className="space-y-2">
            <pre className="max-h-96 overflow-auto whitespace-pre-wrap wrap-anywhere rounded border border-border bg-surface2/60 p-3 text-sm">{text}</pre>
            <ResultSources text={text} citations={Array.isArray(annotations) ? annotations.filter((annotation) => annotation?.type === "url_citation") : undefined} />
          </div>)}
        </div> : <details key={output.id} className="rounded border border-border p-3 text-sm">
          <summary className="cursor-pointer wrap-anywhere">Function call · {output.name}</summary>
          <pre className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap wrap-anywhere text-xs">{output.arguments}</pre>
        </details>)}
        {job.usage && <p className="text-xs text-muted">
          {[["Input", job.usage.input_tokens], ["Output", job.usage.output_tokens]].flatMap(([name, count]) =>
            typeof count === "number" && Number.isSafeInteger(count) && count >= 0 ? [`${name} · ${count.toLocaleString()} tokens`] : []).join(" · ")}
        </p>}
      </div>}
    </>}
  </Card>;
}
