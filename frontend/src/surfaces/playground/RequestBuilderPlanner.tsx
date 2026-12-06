import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight } from "lucide-react";
import { Link } from "react-router-dom";
import { Button, Card, Checkbox, Input, Select, Textarea } from "@/components/ui";
import { ApiError, isDefiniteClientRejection } from "@/lib/api";
import { parseRetentionDeadline, scheduleDeadline } from "@/lib/deadline";
import { errorMessage, gatewayRequest, readGatewayWithBackoff, withProject, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import { parseDollarCap } from "@/lib/routing-policy";
import { useScopedPolling } from "@/lib/useScopedPolling";
import { formatNanoUsd, type ProviderResult } from "@/surfaces/comparison/api";
import { batchIdPattern, chatBatchesApi, type BatchInput, type ChatBatch } from "@/surfaces/requests/chatBatchesApi";
import { parseDraft, type BuilderCatalog, type BuilderDraft } from "./builderDraft";
import type { BuilderModel } from "./RequestBuilderForm";

type Plan = { key: string; input: BatchInput; targets: string[]; cap: number };
type LoadedPlan = Pick<Plan, "targets"> & { id: string };
const maxTargets = 4;
const planRow = "request-plan";
const allowedPlanFields = new Set(["model", "messages", "max_completion_tokens", "temperature", "top_p", "response_format"]);
const plannerRole = [
  "Prepare a JSON object containing requests for TokenCraft buffered text chat.",
  "Use this exact shape: {\"requests\":[{\"custom_id\":\"request-1\",\"body\":{\"model\":\"example\",\"messages\":[{\"role\":\"user\",\"content\":\"task\"}]}}]}.",
  "Write one useful request per target model in the supplied order. Use only those exact model aliases and a unique custom_id for each row.",
  "Only include model, messages, max_completion_tokens, temperature, top_p, and response_format in request bodies. Every request needs a user message with nonempty text.",
  "Your response is a draft for human review. Return the JSON object alone.",
].join(" ");

function onePlannerRow(batch: ChatBatch, scope: ProjectScope, expectedId?: string) {
  const url = `/v1/chat/batches/${batch?.id}?${new URLSearchParams(scope)}`;
  if (!batchIdPattern.test(batch?.id) || (expectedId && expectedId !== batch.id) || batch.status_url !== url || batch.item_count !== 1
      || batch.items?.length !== 1 || batch.items[0].custom_id !== planRow || batch.items[0].ordinal !== 0) {
    throw new Error("The gateway did not return a matching planner receipt.");
  }
  return batch;
}

export function RequestBuilderPlanner({ scope, clientRef, options, catalog, active, onPlan }: {
  scope: ProjectScope; clientRef: string; options: BuilderModel[]; catalog: BuilderCatalog; active: boolean; onPlan: (draft: BuilderDraft) => void;
}) {
  const { account_id, project_id } = scope;
  const [planner, setPlanner] = useState("");
  const [targets, setTargets] = useState<string[]>([]);
  const [cap, setCap] = useState("");
  const [attempt, setAttempt] = useState<Plan>();
  const [receipt, setReceipt] = useState<ChatBatch>();
  const [pendingResult, setPendingResult] = useState<LoadedPlan>();
  const [resultRevision, setResultRevision] = useState(0);
  const [resultError, setResultError] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [retryAt, setRetryAt] = useState(0);
  const request = useRef<AbortController | null>(null);
  const readBackoff = useRef<GatewayReadBackoff["current"]>(undefined);

  const read = useCallback(async (scope: ProjectScope, id: string, signal: AbortSignal) => {
    const data = onePlannerRow(await chatBatchesApi.detail(scope, id, clientRef, readBackoff, signal), scope, id);
    return { data, validator: null, delay: data.status === "completed" ? null : 1_500 };
  }, [clientRef]);
  const observed = useScopedPolling(scope, active && attempt ? receipt?.id ?? null : null, read, { timeoutMessage: "Timed out reading planner progress." });
  const batch = observed.failureStatus === 401 || observed.failureStatus === 403 || observed.failureStatus === 404 ? undefined : observed.data ?? receipt;
  const item = batch?.items[0];
  const ended = item?.status === "failed" || item?.status === "canceled";
  const loadedId = pendingResult?.id;

  useEffect(() => () => request.current?.abort(), []);
  useEffect(() => {
    if (retryAt) return scheduleDeadline(retryAt, () => setRetryAt(0));
  }, [retryAt]);
  useEffect(() => {
    if (!attempt || item?.status !== "succeeded" || !item.request_id || loadedId === item.request_id) return;
    if (!/^req_[0-9a-hjkmnp-tv-z]{26}$/.test(item.request_id)) {
      setResultError("The planner receipt did not identify a valid request.");
      return;
    }
    setPendingResult({ id: item.request_id, targets: attempt.targets });
  }, [attempt, item?.request_id, item?.status, loadedId]);

  useEffect(() => {
    if (!active || !pendingResult) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    const path = `/v1/requests/${pendingResult.id}/result?${new URLSearchParams({ account_id, project_id })}`;
    void readGatewayWithBackoff(() => gatewayRequest<ProviderResult & { request_id?: string }>(path, {
      cache: "no-store", redirect: "error", signal,
      headers: clientRef ? { "X-TokenCraft-Client-Ref": clientRef } : undefined,
    }), {
      backoff: { current: undefined }, expiresAt: performance.now() + 10_000, signal,
    }).then((result) => {
      signal.throwIfAborted();
      if (result.request_id !== undefined && result.request_id !== pendingResult.id) {
        throw new ApiError(0, "planner_result_mismatch", "The planner result did not match the admitted request.");
      }
      if (!("text" in result.result) || typeof result.result.text !== "string" || parseRetentionDeadline(result.expires_at) <= Date.now()) {
        throw new ApiError(0, "planner_result_unavailable", "The planner did not return a retained text result.");
      }
      let draft: BuilderDraft;
      try { draft = parseDraft(result.result.text, catalog); }
      catch { throw new ApiError(0, "planner_invalid_draft", "The planner returned invalid request JSON. The draft was not applied."); }
      if (draft.requests.length !== pendingResult.targets.length || draft.requests.some(({ body }, index) => body.model !== pendingResult.targets[index])) {
        throw new ApiError(0, "planner_target_mismatch", "The planner did not keep the selected target models in order. The draft was not applied.");
      }
      if (draft.requests.some(({ body }) => Object.keys(body).some((field) => !allowedPlanFields.has(field)))) {
        throw new ApiError(0, "planner_field_unsupported", "The planner included unsupported fields. The draft was not applied.");
      }
      setAttempt(undefined);
      setPendingResult(undefined);
      setResultError("");
      onPlan(draft);
    }).catch((failure) => { if (!controller.signal.aborted) setResultError(errorMessage(failure)); });
    return () => controller.abort();
  }, [account_id, active, catalog, clientRef, onPlan, pendingResult, project_id, resultRevision]);

  async function dispatch(plan: Plan, expectedId?: string) {
    if (request.current || retryAt > Date.now()) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    request.current = controller;
    setBusy(true);
    setError("");
    try {
      const next = await chatBatchesApi.create(scope, clientRef, plan.input, plan.key, signal, {
        appRef: "request-builder-planner", maxCostNanos: plan.cap,
      });
      signal.throwIfAborted();
      setReceipt(onePlannerRow(next, scope, expectedId));
      if (expectedId === next.id) observed.replace(next);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (isDefiniteClientRejection(failure, signal) && failure.status !== 429
          && !["quote_stale", "managed_credits_paused"].includes(failure.code)) {
        setAttempt(undefined);
        setError(failure.message);
      } else {
        if (failure instanceof ApiError && failure.retryAfterMs) setRetryAt(Math.min(Date.now() + failure.retryAfterMs, Number.MAX_SAFE_INTEGER));
        setError("The planner receipt could not be confirmed. Retry to recover the same request.");
      }
    } finally {
      request.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function plan(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (attempt || request.current) return;
    const instructions = String(new FormData(event.currentTarget).get("instructions") ?? "").trim();
    const max = parseDollarCap(cap);
    const userMessage = JSON.stringify({ target_models: targets, instructions });
    if (!instructions || new TextEncoder().encode(instructions).length > 3_000 || !catalog.models.has(planner)
        || new TextEncoder().encode(plannerRole + userMessage).length + 16 > 6_000 || targets.length < 1 || targets.length > maxTargets
        || targets.some((id) => !catalog.models.has(id)) || max == null) {
      setError("Choose a planner model, 1–4 target models, instructions up to 3,000 bytes, and a valid estimated USD cap.");
      return;
    }
    const next: Plan = { key: crypto.randomUUID(), cap: max, targets: [...targets], input: { requests: [{ custom_id: planRow, body: {
      model: planner, max_completion_tokens: 2_048, response_format: { type: "json_object" }, messages: [
        { role: "system", content: plannerRole }, { role: "user", content: userMessage },
      ],
    } }] } };
    setReceipt(undefined);
    setPendingResult(undefined);
    setResultError("");
    setAttempt(next);
    void dispatch(next);
  }

  function reset() {
    setAttempt(undefined);
    setReceipt(undefined);
    setPendingResult(undefined);
    setResultError("");
    setError("");
  }

  const batchHistory = withProject(`/dashboard/${account_id}/requests/batches`, project_id);
  const max = parseDollarCap(cap);

  return <Card className="space-y-4 p-4 sm:p-5">
    <h3 className="font-semibold">Plan requests with a chat model</h3>
    <p className="text-sm text-muted">Run one planner request at your project’s normal model rate. Generated requests need separate review before execution.</p>
    <form aria-label="Plan requests with AI" onSubmit={plan} className="space-y-3">
      <fieldset className="space-y-3" disabled={Boolean(attempt)}>
        <legend className="sr-only">Planner settings</legend>
        <label className="block space-y-1.5 text-sm font-medium">Planner model
          <Select aria-label="Planner model" value={planner} disabled={Boolean(attempt)} onValueChange={setPlanner}>
            <option value="" disabled>Choose a planner</option>
            {options.map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
          </Select>
        </label>
        <fieldset className="space-y-1">
          <legend className="text-sm font-medium">Target models</legend>
          <div className="grid max-h-44 gap-1 overflow-auto rounded-sm border border-border p-2 sm:grid-cols-2">
            {options.map(({ id, label }) => <label key={id} className="flex min-w-0 items-center gap-2 text-sm">
              <Checkbox checked={targets.includes(id)} disabled={Boolean(attempt) || (targets.length === maxTargets && !targets.includes(id))}
                onCheckedChange={(include) => setTargets((previous) => include ? [...previous, id] : previous.filter((model) => model !== id))} />
              <span className="wrap-anywhere">{label}</span>
            </label>)}
          </div>
        </fieldset>
        <label className="block space-y-1.5 text-sm font-medium">Planning instructions
          <Textarea name="instructions" required rows={4} maxLength={3_000} placeholder="Describe the requests you want to draft." />
        </label>
        <label className="block max-w-xs space-y-1.5 text-sm font-medium">Maximum estimated planner cost (USD)
          <Input value={cap} onChange={(event) => setCap(event.target.value)} inputMode="decimal" required placeholder="0.01" />
        </label>
      </fieldset>
      {!attempt && <Button type="submit" disabled={!planner || !targets.length || max == null}>Generate request plan</Button>}
    </form>
    {attempt && <div className="space-y-2 border-t border-border pt-3 text-sm">
      <p className="text-muted">Planner estimate cap · {formatNanoUsd(String(attempt.cap))}</p>
      {busy ? <p role="status">Submitting planner request…</p> : !batch || batch.status === "submitting" ? <>
        <p role="status">Planner admission is pending.</p>
        <Button type="button" size="sm" variant="outline" disabled={Boolean(retryAt)} onClick={() => void dispatch(attempt, receipt?.id)}>Retry planner request</Button>
      </> : !ended && !resultError && <p role="status">{item?.status === "succeeded" ? "Reading the generated request plan…" : "Waiting for the planner result…"}</p>}
      {ended && <p role="alert" className="text-rose-600 dark:text-rose-300">{item.status === "failed" ? "The planner request failed." : "The planner request was canceled."} {item.error_code?.replaceAll("_", " ")}</p>}
      {observed.error && <div className="space-y-2"><p role="alert">{observed.error}</p>
        <Button type="button" size="sm" variant="outline" onClick={observed.refresh}>Refresh planner status</Button></div>}
      {resultError && <div className="space-y-2"><p role="alert" className="text-rose-600 dark:text-rose-300">{resultError}</p>
        {pendingResult && <Button type="button" size="sm" variant="outline" onClick={() => { setResultError(""); setResultRevision((value) => value + 1); }}>Read planner result again</Button>}</div>}
      {(ended || resultError) && <Button type="button" size="sm" variant="ghost" onClick={reset}>Start another plan</Button>}
    </div>}
    {error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{error}</p>}
    {receipt && <Link to={`${batchHistory}&batch_id=${receipt.id}`} className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline">
      Open planner batch <ArrowUpRight className="size-3.5" aria-hidden />
    </Link>}
  </Card>;
}
