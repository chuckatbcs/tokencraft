import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, ListChecks } from "lucide-react";
import { Link } from "react-router-dom";
import { Badge, Button, Card, Input, Select, Textarea } from "@/components/ui";
import { ApiError, isDefiniteClientRejection } from "@/lib/api";
import { scheduleDeadline } from "@/lib/deadline";
import { errorMessage, withProject, type ProjectScope } from "@/lib/gateway";
import { parseDollarCap } from "@/lib/routing-policy";
import { clearTabReceipt, pendingTabReceipt, storeTabReceipt, type TabReceipt } from "@/lib/tabReceipts";
import { useScopedPolling } from "@/lib/useScopedPolling";
import { comparisonApi, formatNanoUsd, providerLabel, scopedModelCatalog, type ModelCatalog } from "@/surfaces/comparison/api";
import { statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import { catalogModelName } from "@/surfaces/requests/modelOptions";
import { requestCostLabels } from "@/surfaces/requests/requestCost";
import { decisionIdPattern, decisionsApi, type AnswerSpec, type DecisionAnswer, type DecisionInput } from "./decisionsApi";

const field = "block min-w-0 space-y-1.5 text-sm font-medium";
const identifier = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const byteLength = (value: string) => new TextEncoder().encode(value).length;
const answerNames: Record<AnswerSpec["type"], string> = { choice: "Choice", boolean: "Boolean", score: "Integer score" };
type PendingDecision = { receipt: TabReceipt; original?: DecisionInput };

export function PlaygroundDecisions({ scope, actor, clientRef, active, requestId, onAccepted }: {
  scope: ProjectScope; actor: string; clientRef: string; active: boolean; requestId: string | null; onAccepted: (id: string) => void;
}) {
  const { account_id, project_id } = scope;
  const storageKey = `tokencraft.decisions.receipt/${JSON.stringify([actor, account_id, project_id, clientRef])}`;
  const [catalog, setCatalog] = useState<ModelCatalog>();
  const [catalogError, setCatalogError] = useState("");
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [selected, setSelected] = useState("");
  const [answerType, setAnswerType] = useState<AnswerSpec["type"]>("choice");
  const [review, setReview] = useState<DecisionInput>();
  const [pending, setPending] = useState<PendingDecision | undefined>(() => {
    const receipt = pendingTabReceipt(storageKey);
    return receipt && { receipt };
  });
  const [sending, setSending] = useState(false);
  const [retryAt, setRetryAt] = useState(0);
  const [error, setError] = useState("");
  const writer = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    scopedModelCatalog({ account_id, project_id }, signal).then((result) => {
      signal.throwIfAborted();
      if (!Array.isArray(result.models)) throw new ApiError(0, "invalid_model_catalog", "The gateway did not return a scoped model catalog.");
      setCatalog(result);
      setCatalogError("");
    }).catch((cause) => { if (!controller.signal.aborted) setCatalogError(errorMessage(cause)); });
    return () => controller.abort();
  }, [account_id, project_id, catalogRevision]);

  useEffect(() => () => writer.current?.abort(), []);
  useEffect(() => {
    if (retryAt) return scheduleDeadline(retryAt, () => setRetryAt(0));
  }, [retryAt]);

  const models = (catalog?.models ?? []).filter(({ id, text }) => text && identifier.test(id) && !["auto", "advise", "auto-code", "zero-rated"].includes(id));
  const model = models.some(({ id }) => id === selected) ? selected : models[0]?.id ?? "";
  const formLocked = Boolean(review || pending || sending);

  function discard(key: string) {
    if (pendingTabReceipt(storageKey)?.key === key) clearTabReceipt(storageKey);
    setPending(undefined);
    setRetryAt(0);
  }

  async function send(intent: PendingDecision) {
    if (writer.current || retryAt > Date.now()) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(15_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    writer.current = controller;
    setSending(true);
    setError("");
    try {
      let id: string;
      if (intent.original) {
        id = (await decisionsApi.create(scope, intent.original, intent.receipt.key, signal)).id;
      } else {
        const lookup = await comparisonApi.lookupReceipt(scope, intent.receipt.key, signal);
        signal.throwIfAborted();
        if (lookup.state !== "found") {
          setError(lookup.state === "missing" ? "No receipt was visible when the gateway checked. Check Requests before starting another decision."
            : "Receipt lookup is unavailable in this scope. Check Requests before starting another decision.");
          return;
        }
        id = lookup.id;
      }
      signal.throwIfAborted();
      discard(intent.receipt.key);
      onAccepted(id);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (intent.original && isDefiniteClientRejection(cause, signal) && cause.status !== 429
          && !["quote_stale", "managed_credits_paused"].includes(cause.code)) {
        discard(intent.receipt.key);
        setError(cause.message);
      } else {
        if (cause instanceof ApiError && cause.retryAfterMs) setRetryAt(Math.min(Date.now() + cause.retryAfterMs, Number.MAX_SAFE_INTEGER));
        setError(timeout.aborted ? "Timed out waiting for the decision receipt." : errorMessage(cause));
      }
    } finally {
      writer.current = null;
      if (!controller.signal.aborted) setSending(false);
    }
  }

  function reviewDecision(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (formLocked || !model) return;
    const form = new FormData(event.currentTarget);
    const question = String(form.get("question") ?? "").trim();
    const input = String(form.get("state") ?? "");
    const cap = parseDollarCap(String(form.get("cost") ?? ""));
    if (!input.trim() || byteLength(input) > 4_096 || !question || byteLength(question) > 512) {
      setError("Enter source state up to 4,096 UTF-8 bytes and a question up to 512 UTF-8 bytes.");
      return;
    }
    if (cap === undefined) {
      setError("Enter a nonnegative USD estimate cap with up to nine decimal places.");
      return;
    }
    let answer: AnswerSpec = { type: "boolean" };
    if (answerType === "choice") {
      const options = String(form.get("options") ?? "").split(/\r?\n/).map((name) => name.trim()).filter(Boolean);
      if (options.length < 2 || options.length > 16 || options.some((name) => !identifier.test(name)) || new Set(options).size !== options.length) {
        setError("Enter 2–16 distinct choice IDs, one per line, using letters, numbers, dots, colons, underscores, or hyphens.");
        return;
      }
      answer = { type: "choice", options };
    } else if (answerType === "score") {
      const min = Number(form.get("min"));
      const max = Number(form.get("max"));
      if (!Number.isSafeInteger(min) || !Number.isSafeInteger(max) || min < -10_000 || max > 10_000 || min >= max) {
        setError("Enter whole-number score bounds between −10,000 and 10,000, with the minimum below the maximum.");
        return;
      }
      answer = { type: "score", min, max };
    }
    setError("");
    setReview({ model, input, question, answer, app_ref: "playground-decisions", ...(clientRef && { client_ref: clientRef }),
      ...(cap !== null && { max_total_usd_nanos: cap }) });
  }

  function confirm() {
    if (!review || pending || writer.current) return;
    const previous = pendingTabReceipt(storageKey);
    if (previous) {
      setReview(undefined);
      setPending({ receipt: previous });
      return;
    }
    const receipt = storeTabReceipt(storageKey, { key: crypto.randomUUID(), stagedAt: Date.now() });
    const intent = { receipt, original: review };
    setReview(undefined);
    setPending(intent);
    void send(intent);
  }

  return <section aria-label="Decisions workspace" className="space-y-4">
    <div className="space-y-1 border-b border-border pb-3">
      <h2 className="flex items-center gap-2 text-lg font-semibold"><ListChecks className="size-4 text-brand" aria-hidden /> Decisions</h2>
      <p className="text-sm text-muted">Ask one question about source state and get a choice, boolean, or bounded score.</p>
    </div>
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <Card className="min-w-0 space-y-3 p-4 sm:p-5">
        <h3 className="font-semibold">Define a decision</h3>
        {error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{error}</p>}
        {!catalog ? <div className="space-y-2">
          <p role={catalogError ? "alert" : "status"} className="text-sm text-muted">{catalogError || "Loading scoped chat models…"}</p>
          {catalogError && <Button type="button" size="sm" variant="outline" onClick={() => { setCatalogError(""); setCatalogRevision((value) => value + 1); }}>Reload models</Button>}
        </div> : !models.length ? <p className="text-sm text-muted">This project has no available chat models.</p> : (
          <form aria-label="Define decision" className="space-y-3" onSubmit={reviewDecision}>
            <fieldset className="min-w-0 space-y-3" disabled={formLocked}>
              <legend className="sr-only">Decision inputs</legend>
              <label className={field}>Model
                <Select aria-label="Decision model" value={model} disabled={formLocked} onValueChange={setSelected}>
                  {models.map(({ id }) => <option key={id} value={id}>{catalogModelName(id) ?? id}</option>)}
                </Select>
              </label>
              <label className={field}>Source state
                <Textarea name="state" required rows={5} maxLength={4_096} placeholder="Paste the notes or JSON state the model should evaluate." />
              </label>
              <label className={field}>Question
                <Input name="question" required maxLength={512} placeholder="What should the model decide?" />
              </label>
              <label className={field}>Answer type
                <Select aria-label="Answer type" value={answerType} disabled={formLocked} onValueChange={(value) => setAnswerType(value as AnswerSpec["type"])}>
                  {Object.entries(answerNames).map(([type, name]) => <option key={type} value={type}>{name}</option>)}
                </Select>
              </label>
              {answerType === "choice" && <label className={field}>Choice IDs, one per line
                <Textarea name="options" rows={3} required maxLength={1_040} spellCheck={false} placeholder={"routine\nneeds_review"} />
              </label>}
              {answerType === "score" && <div className="grid grid-cols-2 gap-3">
                <label className={field}>Minimum score<Input name="min" type="number" step={1} min={-10_000} max={10_000} required defaultValue={0} /></label>
                <label className={field}>Maximum score<Input name="max" type="number" step={1} min={-10_000} max={10_000} required defaultValue={10} /></label>
              </div>}
              <label className={`${field} max-w-xs`}>Maximum estimated cost (USD)
                <Input name="cost" inputMode="decimal" placeholder="Optional per-decision cap" />
              </label>
            </fieldset>
            {!review && !pending && <Button type="submit">Review decision</Button>}
          </form>
        )}
        {review && <section aria-label="Review decision request" className="space-y-3 border-t border-border pt-3">
          <h4 className="font-semibold">Review request JSON</h4>
          <Textarea aria-label="Reviewed decision JSON" value={JSON.stringify(review, null, 2)} readOnly rows={9} className="font-mono text-xs" />
          <p className="text-xs text-muted">This runs one model request at the project’s normal rate.</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" onClick={confirm}>Submit decision</Button>
            <Button type="button" variant="ghost" onClick={() => setReview(undefined)}>Back to draft</Button>
          </div>
        </section>}
        {pending && <div className="space-y-2 border-t border-border pt-3">
          <p role="status" className="text-sm text-muted">{sending ? "Waiting for the decision receipt…" : pending.original
            ? "Recovery resends the reviewed request with its original key." : "Recovery checks for the original receipt in this project."}</p>
          {!sending && <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" disabled={Boolean(retryAt)} onClick={() => void send(pending)}>
              {pending.original ? "Retry original decision" : "Recover decision receipt"}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => { discard(pending.receipt.key); setError(""); }}>Dismiss recovery</Button>
          </div>}
        </div>}
      </Card>
      {active && (requestId && decisionIdPattern.test(requestId)
        ? <DecisionResult key={requestId} scope={scope} clientRef={clientRef} id={requestId} />
        : <Card className="min-w-0 space-y-2 p-4 sm:p-5">
          <h3 className="font-semibold">Decision result</h3>
          <p role={requestId ? "alert" : undefined} className="text-sm text-muted">{requestId ? "The decision receipt ID is invalid." : "Submit a reviewed decision to see its result and receipt."}</p>
        </Card>)}
    </div>
  </section>;
}

function displayAnswer(answer: DecisionAnswer) {
  if (answer.type === "boolean") return answer.value ? "True" : "False";
  return String(answer.value);
}

function nanos(value: string | undefined) {
  return typeof value === "string" && /^\d+$/.test(value) ? formatNanoUsd(value) : undefined;
}

function DecisionResult({ scope, clientRef, id }: { scope: ProjectScope; clientRef: string; id: string }) {
  const read = useCallback((scope: ProjectScope, id: string, signal: AbortSignal, validator: string | null) =>
    decisionsApi.read(scope, clientRef, id, signal, validator), [clientRef]);
  const observed = useScopedPolling(scope, id, read, { timeoutMessage: "Timed out reading decision status." });
  const result = observed.data;
  const answer = result?.status === "succeeded" ? result.answer : undefined;
  const estimate = nanos(result?.estimated_usd_nanos);
  const reported = nanos(result?.provider_reported_usd_nanos);
  const requestLink = `${withProject(`/dashboard/${scope.account_id}/requests`, scope.project_id)}&request_id=${id}`;
  return <Card className="min-w-0 space-y-3 p-4 sm:p-5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold">Decision result</h3>
      {result && <Badge tone={result.status === "succeeded" ? "green" : result.status === "failed" ? "red" : "muted"}>{statusNames[result.status]}</Badge>}
    </div>
    {observed.loading && <p role="status" className="text-sm text-muted">Loading decision status…</p>}
    {observed.error && <div className="flex flex-wrap items-center gap-2">
      <p role="alert" className="text-sm text-muted">{observed.failureStatus === 410 ? "This decision result is no longer retained." : observed.error}</p>
      {observed.failureStatus !== 410 && <Button type="button" size="sm" variant="outline" onClick={observed.refresh}>Refresh status</Button>}
    </div>}
    {answer && <div className="space-y-1 border border-border bg-surface2/55 p-4">
      <p className="text-xs font-medium text-muted">{answerNames[answer.type]}</p>
      <p className="wrap-anywhere font-mono text-xl font-semibold">{displayAnswer(answer)}</p>
      <details className="text-xs">
        <summary className="cursor-pointer font-medium text-muted">Answer JSON</summary>
        <pre className="mt-1 whitespace-pre-wrap wrap-anywhere">{JSON.stringify(answer, null, 2)}</pre>
      </details>
    </div>}
    {result?.error_code && <p className="text-sm text-muted">{result.error_code.replaceAll("_", " ")}</p>}
    {result && <dl className="grid gap-x-4 gap-y-2 border-t border-border pt-3 text-sm sm:grid-cols-2">
      <div><dt className="text-xs text-muted">Model</dt><dd className="wrap-anywhere">{result.model}</dd></div>
      <div><dt className="text-xs text-muted">Provider</dt><dd>{providerLabel(result.provider)}</dd></div>
      {estimate && <div><dt className="text-xs text-muted">{requestCostLabels.estimated}</dt><dd className="font-mono">{estimate}</dd></div>}
      {reported && <div><dt className="text-xs text-muted">{requestCostLabels.provider_reported}</dt><dd className="font-mono">{reported}</dd></div>}
      {result.usage?.input_tokens != null && <div><dt className="text-xs text-muted">Input tokens</dt><dd className="font-mono">{result.usage.input_tokens.toLocaleString()}</dd></div>}
      {result.usage?.output_tokens != null && <div><dt className="text-xs text-muted">Output tokens</dt><dd className="font-mono">{result.usage.output_tokens.toLocaleString()}</dd></div>}
    </dl>}
    <Link to={requestLink} className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline">
      Open request receipt <ArrowUpRight className="size-4" aria-hidden />
    </Link>
  </Card>;
}
