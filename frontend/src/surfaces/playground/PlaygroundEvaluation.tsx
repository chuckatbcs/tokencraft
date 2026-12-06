import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, ClipboardCheck, Download } from "lucide-react";
import { Link } from "react-router-dom";
import { Badge, Button, Card, Input, Textarea } from "@/components/ui";
import { ApiError, isDefiniteClientRejection } from "@/lib/api";
import { scheduleDeadline } from "@/lib/deadline";
import { downloadBlob } from "@/lib/download";
import { errorMessage, withProject, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import { useScopedPolling } from "@/lib/useScopedPolling";
import { formatNanoUsd, usd } from "@/surfaces/comparison/api";
import { parseClientReference } from "@/surfaces/comparison/modelSubmission";
import { chatBatchesApi, type ChatBatch } from "@/surfaces/requests/chatBatchesApi";
import { durationLabel } from "@/surfaces/requests/traceTiming";
import { evaluationAppRef, evaluationExample, evaluationMatches, evaluationPlan, matchEvaluationBatch, type EvaluationPlan } from "./evaluationSuite";
import { EvaluationFrontier } from "./EvaluationFrontier";
import { EvaluationSavedSuites } from "./EvaluationSavedSuites";
import type { SavedEvaluationSuite } from "./evaluationSuitesApi";
import { panelOutput } from "./panelReviewApi";

type Score = { id: string | null; label: string; pass?: boolean; elapsedMs?: number; reportedUsdNanos?: string };

export function PlaygroundEvaluation({ scope, client, models, loading, catalogError, active, canSaveSuites, onReload }: {
  scope: ProjectScope; client: string; models: string[]; loading: boolean; catalogError: string; active: boolean;
  canSaveSuites: boolean; onReload: () => void;
}) {
  const [raw, setRaw] = useState("");
  const [chosen, setChosen] = useState<string[]>();
  const [output, setOutput] = useState("256");
  const [budget, setBudget] = useState("");
  const [clientDraft, setClientDraft] = useState("");
  const [suite, setSuite] = useState<SavedEvaluationSuite>();
  const [plan, setPlan] = useState<EvaluationPlan>();
  const [initial, setInitial] = useState<ChatBatch>();
  const [sent, setSent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retryAt, setRetryAt] = useState(0);
  const write = useRef<AbortController | null>(null);
  const backoff = useRef<GatewayReadBackoff["current"]>(undefined);
  const selected = (chosen ?? models.slice(0, 2)).filter((model) => models.includes(model));
  const clientRef = parseClientReference(client || clientDraft);
  const loadedSuite = suite && clientRef === (suite.client_ref ?? "") ? suite : undefined;
  const batchPath = useCallback((id: string) => `/v1/chat/batches/${id}?${new URLSearchParams(scope)}`,
    [scope.account_id, scope.project_id]);
  const read = useCallback(async (current: ProjectScope, id: string, signal: AbortSignal) => {
    if (!plan) throw new Error("The reviewed evaluation is unavailable.");
    const value = await chatBatchesApi.detail(current, id, plan.clientRef, backoff, signal);
    matchEvaluationBatch(value, plan, batchPath(id), id);
    return { data: value, validator: null, delay: value.status === "completed" ? null : 2500 };
  }, [plan, batchPath]);
  const observed = useScopedPolling(scope, active ? initial?.id ?? null : null, read, { timeoutMessage: "Timed out reading the evaluation batch." });
  const batch = observed.failureStatus && !observed.retrying ? undefined : observed.data ?? initial;

  useEffect(() => () => write.current?.abort(), []);
  useEffect(() => {
    if (observed.data) setInitial((current) => current?.id === observed.data?.id ? observed.data : current);
  }, [observed.data]);
  useEffect(() => {
    if (retryAt) return scheduleDeadline(retryAt, () => setRetryAt(0));
  }, [retryAt]);

  function review(event: FormEvent) {
    event.preventDefault();
    setError("");
    try {
      const reviewed = evaluationPlan(raw, selected, output, budget, client || clientDraft);
      if (loadedSuite && JSON.stringify(loadedSuite.cases) === JSON.stringify(reviewed.cases)) {
        reviewed.suite = { slug: loadedSuite.slug, revision: loadedSuite.revision };
        reviewed.input.evaluation_suite = reviewed.suite;
      }
      setPlan(reviewed);
    }
    catch (cause) { setError(cause instanceof Error ? cause.message : "Review the evaluation cases."); }
  }

  async function run() {
    if (!plan || write.current || retryAt > Date.now()) return;
    if (!sent && !plan.models.every((model) => models.includes(model))) {
      setError("A reviewed model is unavailable. Update the case plan.");
      return;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    write.current = controller;
    setSent(true);
    setBusy(true);
    setError("");
    try {
      const result = await chatBatchesApi.create(scope, plan.clientRef, plan.input, plan.key, signal,
        { appRef: evaluationAppRef(plan.suite), maxCostNanos: plan.cap });
      signal.throwIfAborted();
      matchEvaluationBatch(result, plan, batchPath(result?.id), initial?.id);
      setInitial(result);
      if (initial) observed.replace(result);
    } catch (cause) {
      if (controller.signal.aborted) return;
      const retryableConflict = cause instanceof ApiError && ["quote_stale", "managed_credits_paused"].includes(cause.code);
      if (!initial && isDefiniteClientRejection(cause, signal) && cause.status !== 429 && !retryableConflict) {
        setSent(false);
        setError(cause.message);
      } else {
        if (cause instanceof ApiError && cause.retryAfterMs) setRetryAt(Math.min(Date.now() + cause.retryAfterMs, Number.MAX_SAFE_INTEGER));
        setError("The evaluation receipt could not be confirmed. Retry the original batch to check its admission.");
      }
    } finally {
      if (write.current === controller) write.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function reset() {
    setInitial(undefined);
    setPlan(undefined);
    setSent(false);
    setError("");
    setRetryAt(0);
    backoff.current = undefined;
  }

  const history = withProject(`/dashboard/${encodeURIComponent(scope.account_id)}/requests/batches`, scope.project_id);
  return <section aria-label="Model evaluations" className="min-w-0 space-y-4">
    <Card className="space-y-4 p-4 sm:p-6">
      <h2 className="flex items-center gap-2 text-lg font-semibold"><ClipboardCheck className="size-4 text-brand" aria-hidden /> Model evaluations</h2>
      <p className="text-sm text-muted">Run the same cases across concrete chat models and grade their retained outputs against deterministic checks.</p>
      {error && <p role="alert" className="text-sm text-muted">{error}</p>}
      {!plan && <>
        <label className="block max-w-sm space-y-1.5 text-sm font-medium">Client reference (optional)
          <Input maxLength={64} value={client || clientDraft} readOnly={Boolean(client)} onChange={event => {
            const value = event.target.value;
            if (suite && parseClientReference(value) !== (suite.client_ref ?? "")) {
              setSuite(undefined);
              setRaw("");
            }
            setClientDraft(value);
          }} />
        </label>
        <label className="block space-y-1.5 text-sm font-medium">Case suite JSON
          <Textarea rows={8} maxLength={65536} value={raw} className="font-mono text-xs" onChange={event => setRaw(event.target.value)} />
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" onClick={() => setRaw(evaluationExample)}>Load example cases</Button>
          {loadedSuite && <Badge tone="muted">Loaded {loadedSuite.slug} · revision {loadedSuite.revision}</Badge>}
        </div>
        <EvaluationSavedSuites scope={scope} clientRef={clientRef} active={active} canSave={canSaveSuites}
          raw={raw} loaded={loadedSuite} onLoad={(saved, replacedDraft) => {
            setSuite(saved);
            setRaw(current => current === replacedDraft ? JSON.stringify(saved.cases, null, 2) : current);
          }} />
      </>}
      {!plan && (models.length < 2 ? <div className="space-y-2">
        <p role={catalogError ? "alert" : "status"} className="text-sm text-muted">
          {catalogError || (loading ? "Loading chat models…" : "This project needs two available concrete chat models.")}
        </p>
        {catalogError && <Button type="button" size="sm" variant="outline" onClick={onReload}>Reload models</Button>}
      </div> : <form className="space-y-4" aria-label="Evaluation setup" onSubmit={review}>
        <fieldset>
          <legend className="mb-1 text-sm font-medium">Models</legend>
          <div className="grid max-h-44 gap-x-3 gap-y-1 overflow-auto sm:grid-cols-2">
            {models.map((model) => <label key={model} className="flex min-w-0 items-start gap-2 text-sm">
              <input type="checkbox" className="mt-0.5" checked={selected.includes(model)} disabled={!selected.includes(model) && selected.length >= 4}
                onChange={() => setChosen(selected.includes(model) ? selected.filter((id) => id !== model) : [...selected, model])} />
              <span className="wrap-anywhere">{model}</span>
            </label>)}
          </div>
        </fieldset>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="block space-y-1.5 text-sm font-medium">Estimated cap per request (USD)
            <Input required inputMode="decimal" value={budget} onChange={(event) => setBudget(event.target.value)} />
          </label>
          <label className="block space-y-1.5 text-sm font-medium">Max output tokens
            <Input required type="number" min={1} max={64000} value={output} onChange={(event) => setOutput(event.target.value)} />
          </label>
        </div>
        <Button type="submit">Review evaluation</Button>
      </form>)}
      {plan && <section className="space-y-3" aria-label="Reviewed evaluation">
        <h3 className="font-semibold">{plan.cases.length} cases × {plan.models.length} models</h3>
        <p className="text-sm text-muted">{plan.input.requests.length} requests · {usd(plan.cap)} estimated cap per request · {usd(plan.input.requests.length * plan.cap)} combined estimate cap</p>
        {plan.clientRef && <p className="wrap-anywhere text-sm text-muted">Client · {plan.clientRef}</p>}
        {plan.suite && <p className="wrap-anywhere text-sm text-muted">Saved suite · {plan.suite.slug} · revision {plan.suite.revision}</p>}
        <p className="text-xs text-muted">{plan.suite
          ? "Prompts go to the models you select. Expected answers stay in the encrypted suite and are used in this tab for grading."
          : "Prompts go to the models you select. Expected answers are used in this tab for grading."}</p>
        <ul className="flex flex-wrap gap-2 text-xs" aria-label="Reviewed models">
          {plan.models.map((model) => <li key={model}><Badge tone="muted">{model}</Badge></li>)}
        </ul>
        <ol className="space-y-2 text-sm" aria-label="Reviewed cases">
          {plan.cases.map((item) => <li key={item.name}><details>
            <summary className="cursor-pointer font-medium">{item.name}</summary>
            <p className="mt-1 whitespace-pre-wrap wrap-anywhere">{item.prompt}</p>
            <code className="whitespace-pre-wrap wrap-anywhere text-xs">{JSON.stringify(item.check)}</code>
          </details></li>)}
        </ol>
        <div className="flex flex-wrap items-center gap-2">
          {(!batch || batch.status === "submitting") && <Button type="button" disabled={busy || Boolean(retryAt)} onClick={() => void run()}>
            {busy ? "Submitting…" : sent ? "Retry original evaluation" : "Run reviewed evaluation"}
          </Button>}
          {!busy && (!sent || batch?.status === "completed") && <Button type="button" variant="outline" onClick={reset}>
            {sent ? "Edit cases for a new run" : "Back to cases"}
          </Button>}
          {initial && <Link className="inline-flex items-center gap-1 text-sm font-semibold text-brand hover:underline" to={`${history}&batch_id=${initial.id}`}>
            Open batch <ArrowUpRight className="size-3.5" aria-hidden />
          </Link>}
        </div>
        {batch && <p role="status" className="text-sm text-muted">{batch.status === "completed" ? "The evaluation batch finished." :
          batch.status === "submitting" ? "Admission is still in progress." : "The evaluation batch is running."}</p>}
        {observed.error && <p role="alert" className="text-sm text-muted">{observed.error}</p>}
      </section>}
    </Card>
    {plan && batch?.status === "completed" && <EvaluationScores key={batch.id} scope={scope} client={plan.clientRef} plan={plan} batch={batch} active={active} />}
  </section>;
}

function EvaluationScores({ scope, client, plan, batch, active }: {
  scope: ProjectScope; client: string; plan: EvaluationPlan; batch: ChatBatch; active: boolean;
}) {
  const [scores, setScores] = useState<Record<number, Score>>({});
  const [grading, setGrading] = useState(false);
  const gradeRequest = useRef<AbortController | null>(null);
  useEffect(() => {
    if (!active) gradeRequest.current?.abort();
    return () => gradeRequest.current?.abort();
  }, [active]);

  async function grade() {
    if (gradeRequest.current) return;
    const controller = new AbortController();
    gradeRequest.current = controller;
    setGrading(true);
    setScores({});
    const queue = batch.items.slice();
    async function read() {
      for (let item = queue.shift(); item && !controller.signal.aborted; item = queue.shift()) {
        const ordinal = item.ordinal;
        const model = plan.models[ordinal % plan.models.length];
        const check = plan.cases[Math.floor(ordinal / plan.models.length)].check;
        let score: Score = { id: item.request_id, label: item.error_code ? "Request failed" : "No completed output" };
        if (item.status === "succeeded") {
          const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]);
          try {
            const result = await panelOutput(scope, client, item, signal, model);
            signal.throwIfAborted();
            if (result.resolved !== model) throw new Error("The request completed with a different model release.");
            const pass = evaluationMatches(result.text, check);
            score = { id: result.id, label: pass ? "Pass" : "Fail", pass, elapsedMs: result.elapsedMs,
              reportedUsdNanos: result.reportedUsdNanos };
          } catch (cause) {
            score.label = cause instanceof ApiError ? errorMessage(cause) :
              cause instanceof Error && cause.name === "Error" ? cause.message : "Retained output could not be graded.";
          }
        }
        if (!controller.signal.aborted) setScores((current) => ({ ...current, [ordinal]: score }));
      }
    }
    try { await Promise.all([read(), read()]); }
    finally {
      if (gradeRequest.current === controller) {
        gradeRequest.current = null;
        setGrading(false);
      }
    }
  }

  const completed = Object.keys(scores).length;
  const history = withProject(`/dashboard/${encodeURIComponent(scope.account_id)}/requests`, scope.project_id);
  const cells = plan.cases.map(({ name }, row) => ({ name, models: plan.models.map((model, col) => ({
    model, result: scores[row * plan.models.length + col] ?? null,
  })) }));
  return <Card className="min-w-0 space-y-4 p-4 sm:p-6">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold">Evaluation results</h3>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" disabled={grading} onClick={() => void grade()}>
          {grading ? "Grading retained outputs…" : completed ? "Regrade retained outputs" : "Grade retained outputs"}
        </Button>
        <Button type="button" variant="outline" disabled={completed !== batch.item_count || grading} onClick={() =>
          downloadBlob(new Blob([JSON.stringify({ batch_id: batch.id, scope, client_ref: client || null, suite: plan.suite, cases: cells }, null, 2)],
            { type: "application/json" }), `tokencraft-evaluation-${batch.id}.json`)}>
          <Download className="size-4" aria-hidden /> Download evaluation report
        </Button>
      </div>
    </div>
    <p role="status" className="text-sm text-muted">{completed} of {batch.item_count} results reviewed</p>
    {completed === batch.item_count && !grading && <EvaluationFrontier series={plan.models.map((model, index) => ({
      model, cases: cells.map((row) => row.models[index].result),
    }))} />}
    <div className="max-w-full overflow-x-auto">
      <table className="w-full border-collapse text-left text-sm">
        <caption className="sr-only">Pass and fail by model and evaluation case</caption>
        <thead className="border-b border-border">
          <tr><th scope="col" className="p-2">Case</th>{plan.models.map((model) => <th key={model} scope="col" className="min-w-28 p-2">
            <span className="wrap-anywhere">{model}</span>
          </th>)}</tr>
        </thead>
        <tbody>{cells.map((row) => <tr key={row.name} className="border-b border-border">
          <th scope="row" className="min-w-24 p-2 font-medium">{row.name}</th>
          {row.models.map(({ model, result }) => <td key={model} className="space-y-1 p-2 align-top">
            {result ? <>
              {result.pass === undefined ? <p className="wrap-anywhere text-xs text-muted">{result.label}</p> :
                <Badge tone={result.pass ? "green" : "red"}>{result.label}</Badge>}
              {result.elapsedMs !== undefined && <p className="text-xs text-muted">{durationLabel(result.elapsedMs)} to completion</p>}
              {result.reportedUsdNanos !== undefined && <p className="text-xs text-muted">{formatNanoUsd(result.reportedUsdNanos)} provider reported</p>}
              {result.id && <Link className="block text-xs font-medium text-brand hover:underline" to={`${history}&request_id=${encodeURIComponent(result.id)}`}>Request receipt</Link>}
            </> : <span className="text-xs text-muted">Awaiting grade</span>}
          </td>)}
        </tr>)}</tbody>
        <tfoot><tr><th scope="row" className="p-2">Passed</th>{plan.models.map((model, col) => {
          const grades = cells.map((row) => row.models[col].result).filter((result) => result?.pass !== undefined);
          return <td key={model} className="p-2">{grades.filter((result) => result?.pass).length} / {grades.length} graded</td>;
        })}</tr></tfoot>
      </table>
    </div>
  </Card>;
}
