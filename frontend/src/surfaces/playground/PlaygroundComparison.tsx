import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, Columns3, Play, Plus, X } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { Button, Card, Input, Select, Textarea } from "@/components/ui";
import { ApiError, isDefiniteClientRejection } from "@/lib/api";
import { scheduleDeadline } from "@/lib/deadline";
import { errorMessage, withProject, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import { isServiceTier, serviceTierLabels, type ServiceTier } from "@/lib/service-tier";
import { useScopedPolling } from "@/lib/useScopedPolling";
import type { ModelCatalog } from "@/surfaces/comparison/api";
import { batchIdPattern, chatBatchesApi, type BatchInput, type ChatBatch } from "@/surfaces/requests/chatBatchesApi";
import { catalogModelName } from "@/surfaces/requests/modelOptions";
import { ComparisonOutput } from "./ComparisonOutput";
import { PanelReview } from "./PanelReview";
import { PanelSynthesis } from "./PanelSynthesis";

const maxModels = 4;
const maxPromptBytes = 5_000;
const maxPerformanceTarget = 4_294_967_295;
const modelPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const routeSort = { "": "Project default", price: "Lowest estimate", latency: "First output latency", throughput: "Output throughput",
  effective_cost: "Effective cache cost" } as const;
type Attempt = { key: string; input: BatchInput };

function validBatch(batch: ChatBatch, expectedId?: string) {
  return batch && batchIdPattern.test(batch.id) && (!expectedId || batch.id === expectedId)
    && Array.isArray(batch.items) && batch.items.length === batch.item_count
    && batch.items.length >= 2 && batch.items.length <= maxModels
    && batch.items.every((item, index) => item.ordinal === index && typeof item.custom_id === "string" && modelPattern.test(item.custom_id))
    && new Set(batch.items.map(({ custom_id }) => custom_id)).size === batch.items.length;
}

export function PlaygroundComparison({ actor, scope, active, batchId, onBatch, models, catalogModels, preferred, preferredModels, loading, catalogError, onReload, clientRef }: {
  actor: string; catalogModels: ModelCatalog["models"];
  scope: ProjectScope; active: boolean; batchId: string | null; onBatch: (id: string) => void;
  models: string[]; preferred: string | null; preferredModels?: string | null; loading: boolean; catalogError: string; onReload: () => void; clientRef: string;
}) {
  const [slots, setSlots] = useState<string[]>([]);
  const [prompt, setPrompt] = useState("");
  const [tokenLimit, setTokenLimit] = useState("512");
  const [sort, setSort] = useState<keyof typeof routeSort>("");
  const [params] = useSearchParams();
  const [serviceTier, setServiceTier] = useState<ServiceTier>(() => {
    const requested = params.get("comparison_tier");
    return isServiceTier(requested) ? requested : "default";
  });
  const [latencyTarget, setLatencyTarget] = useState("");
  const [throughputTarget, setThroughputTarget] = useState("");
  const [attempt, setAttempt] = useState<Attempt>();
  const [receipt, setReceipt] = useState<ChatBatch>();
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState("");
  const [retryAt, setRetryAt] = useState(0);
  const write = useRef<AbortController | null>(null);
  const backoff = useRef<GatewayReadBackoff["current"]>(undefined);
  const linked = Array.from(new Set((preferredModels ?? "").split(","))).filter((model) => models.includes(model)).slice(0, maxModels);
  const chosen = (slots.length ? slots : linked).filter((model) => models.includes(model));
  const preferredModel = preferred && models.includes(preferred) ? [preferred] : [];
  const orderedModels = [...new Set([...preferredModel, ...models])];
  const selected = chosen.length >= 2 ? chosen : [...new Set([...chosen, ...orderedModels])].slice(0, 2);
  const validId = batchId && batchIdPattern.test(batchId) ? batchId : null;

  const read = useCallback(async (readingScope: ProjectScope, id: string, signal: AbortSignal) => {
    const batch = await chatBatchesApi.detail(readingScope, id, clientRef, backoff, signal);
    if (!validBatch(batch, id)) throw new ApiError(404, "comparison_unavailable", "This receipt does not identify a model comparison.");
    return { data: batch, validator: null, delay: batch.status === "completed" ? null : 2_500 };
  }, [clientRef]);
  const observed = useScopedPolling(scope, active ? validId : null, read, { timeoutMessage: "Timed out reading comparison progress." });
  const unavailable = observed.failureStatus === 401 || observed.failureStatus === 403 || observed.failureStatus === 404;
  const batch = unavailable ? undefined : observed.data ?? (receipt?.id === validId ? receipt : undefined);
  const locked = Boolean(attempt || submitting || observed.loading);
  const matchingAttempt = Boolean(attempt && batch && batch.items.every((item, index) =>
    item.custom_id === attempt.input.requests[index]?.custom_id));

  useEffect(() => () => write.current?.abort(), []);
  useEffect(() => {
    if (retryAt) return scheduleDeadline(retryAt, () => setRetryAt(0));
  }, [retryAt]);
  useEffect(() => {
    if (matchingAttempt && batch?.status !== "submitting" && receipt?.id === batch?.id && !submitting && !submitError) {
      setAttempt(undefined);
    }
  }, [batch?.id, batch?.status, matchingAttempt, receipt?.id, submitError, submitting]);

  async function send(pending: Attempt) {
    if (write.current || retryAt > Date.now()) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]);
    write.current = controller;
    setSubmitting(true);
    setAttempt(pending);
    setSubmitError("");
    try {
      const result = await chatBatchesApi.create(scope, clientRef, pending.input, pending.key, signal, { appRef: "playground-comparison" });
      signal.throwIfAborted();
      if (!validBatch(result) || result.items.length !== pending.input.requests.length
        || result.items.some((item, index) => item.custom_id !== pending.input.requests[index].custom_id)) {
        throw new Error("Incomplete comparison receipt.");
      }
      setReceipt(result);
      if (result.id === batchId) observed.replace(result);
      onBatch(result.id);
      if (result.status !== "submitting") setAttempt(undefined);
    } catch (failure) {
      if (controller.signal.aborted) return;
      const retryableConflict = failure instanceof ApiError && (failure.code === "quote_stale" || failure.code === "managed_credits_paused");
      if (isDefiniteClientRejection(failure, signal) && failure.status !== 429 && !retryableConflict) {
        setAttempt(undefined);
        setSubmitError(failure.message);
      } else {
        if (failure instanceof ApiError && failure.retryAfterMs) setRetryAt(Math.min(Date.now() + failure.retryAfterMs, Number.MAX_SAFE_INTEGER));
        setSubmitError(failure instanceof ApiError
          ? `${failure.message} Retry this comparison to recover its original requests.`
          : "The comparison receipt could not be confirmed. Retry to recover its original requests.");
      }
    } finally {
      write.current = null;
      if (!controller.signal.aborted) setSubmitting(false);
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (locked || selected.length < 2) return;
    const content = prompt.trim();
    const maxTokens = Number(tokenLimit);
    if (!content || new TextEncoder().encode(content).length > maxPromptBytes) {
      setSubmitError("Enter a shared prompt up to 5,000 UTF-8 bytes.");
      return;
    }
    if (!Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 64_000) {
      setSubmitError("Enter an output limit between 1 and 64,000 tokens.");
      return;
    }
    const performanceTargets = latencyTarget || throughputTarget ? {
      ...(latencyTarget ? { max_first_output_p90_ms: Number(latencyTarget) } : {}),
      ...(throughputTarget ? { min_throughput_p10_tokens_per_second: Number(throughputTarget) } : {}),
    } : undefined;
    const provider = sort || performanceTargets ? {
      ...(sort ? { sort } : {}),
      ...(performanceTargets ? { performance_targets: performanceTargets } : {}),
    } : undefined;
    const requests = selected.map((model) => ({ custom_id: model, body: {
      model, messages: [{ role: "user", content }], max_completion_tokens: maxTokens,
      ...(provider ? { provider } : {}),
      ...(serviceTier !== "default" ? { service_tier: serviceTier } : {}),
    } }));
    void send({ key: crypto.randomUUID(), input: { requests } });
  }

  const itemCount = batch?.items.length ?? 0;
  const batchHistory = withProject(`/dashboard/${scope.account_id}/requests/batches`, scope.project_id);

  return <section className="space-y-4" aria-label="Compare chat models">
    <Card>
      <div className="border-b border-border px-4 py-3 sm:px-6">
        <h2 className="flex items-center gap-2 text-lg font-semibold"><Columns3 className="h-4 w-4 text-brand" aria-hidden /> Compare chat models</h2>
        <p className="mt-1 text-sm text-muted">Send the same prompt and output limit to each model. Each run has its own request and cost.</p>
      </div>
      {!models.length && loading ? <div className="p-4 sm:p-6">
        <p role={catalogError ? "alert" : "status"} className="text-sm text-muted">{catalogError || "Loading text models…"}</p>
        {catalogError && <Button type="button" size="sm" variant="outline" className="mt-2" onClick={onReload}>Reload models</Button>}
      </div> : models.length < 2 ? <p className="p-4 text-sm text-muted sm:p-6" role="status">This project needs at least two text models to run a comparison.</p>
        : <form onSubmit={submit} aria-label="Run model comparison" className="space-y-4 p-4 sm:p-6">
          <fieldset disabled={locked} className="min-w-0 space-y-3">
            <legend className="sr-only">Models to compare</legend>
            <div className="grid gap-3 sm:grid-cols-2">
              {selected.map((model, index) => <div key={index} className="flex min-w-0 items-end gap-2">
                <label className="block min-w-0 flex-1 space-y-1.5 text-sm font-medium">
                  <span>Model {index + 1}</span>
                  <Select aria-label={`Model ${index + 1}`} value={model} onValueChange={(value) => {
                    setSlots(selected.map((item, i) => i === index ? value : item));
                  }}>
                    {models.filter((id) => id === model || !selected.includes(id)).map((id) =>
                      <option key={id} value={id}>{catalogModelName(id) ?? id}</option>)}
                  </Select>
                </label>
                {selected.length > 2 && <Button type="button" size="sm" variant="ghost" aria-label={`Remove model ${index + 1}`}
                  onClick={() => setSlots(selected.filter((_, i) => index !== i))}><X className="h-4 w-4" aria-hidden /></Button>}
              </div>)}
            </div>
            {selected.length < Math.min(maxModels, models.length) && <Button type="button" size="sm" variant="outline" onClick={() => {
              const next = models.find((id) => !selected.includes(id));
              if (next) setSlots([...selected, next]);
            }}><Plus className="h-4 w-4" aria-hidden /> Add model</Button>}
            <label className="block space-y-1.5 text-sm font-medium">
              <span>Shared prompt</span>
              <Textarea rows={4} value={prompt} required maxLength={maxPromptBytes}
                placeholder="Give the models a question or task to solve."
                onChange={(event) => setPrompt(event.target.value)} />
            </label>
          </fieldset>
          <div className="flex flex-wrap items-end gap-3">
            <label className="block max-w-44 space-y-1.5 text-sm font-medium">
              <span>Output tokens per model</span>
              <Input type="number" value={tokenLimit} onChange={(event) => setTokenLimit(event.target.value)}
                required min={1} max={64_000} disabled={locked} />
            </label>
            <label className="block max-w-56 space-y-1.5 text-sm font-medium">
              <span>Routing preference</span>
              <Select value={sort} disabled={locked} onValueChange={(value) => setSort(value as keyof typeof routeSort)}>
                {Object.entries(routeSort).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </Select>
            </label>
            <label className="block max-w-44 space-y-1.5 text-sm font-medium">
              <span>Service tier</span>
              <Select value={serviceTier} disabled={locked} onValueChange={(value) => { if (isServiceTier(value)) setServiceTier(value); }}>
                {Object.entries(serviceTierLabels).map(([tier, title]) => <option key={tier} value={tier}>{title}</option>)}
              </Select>
            </label>
          </div>
          <details className="rounded-md border border-border px-3 py-2 text-sm">
            <summary className="cursor-pointer font-medium">Performance targets</summary>
            <p className="mt-2 text-muted">Prefer routes that meet your targets using recent project measurements. Other routes remain eligible as fallbacks.</p>
            <div className="mt-3 grid max-w-xl gap-3 sm:grid-cols-2">
              <label className="block space-y-1.5 font-medium">
                <span>Maximum first-output p90 (ms)</span>
                <Input type="number" min={1} max={maxPerformanceTarget} value={latencyTarget}
                  disabled={locked} onChange={(event) => setLatencyTarget(event.target.value)} />
              </label>
              <label className="block space-y-1.5 font-medium">
                <span>Minimum throughput p10 (tokens/s)</span>
                <Input type="number" min={1} max={maxPerformanceTarget} value={throughputTarget}
                  disabled={locked} onChange={(event) => setThroughputTarget(event.target.value)} />
              </label>
            </div>
          </details>
          <Button type="submit" disabled={locked || !prompt.trim()}><Play className="h-4 w-4" aria-hidden /> Run comparison</Button>
          {submitError && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{submitError}</p>}
          {attempt && <div className="flex flex-wrap items-center gap-2" aria-label="Comparison recovery">
            {submitting ? <p role="status" className="text-sm text-muted">Submitting comparison…</p> : <>
              <Button type="button" size="sm" variant="outline" disabled={Boolean(retryAt)} onClick={() => void send(attempt)}>Retry comparison</Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => {
                setAttempt(undefined);
                setPrompt("");
                setSubmitError("");
              }}>Discard retry</Button>
            </>}
          </div>}
        </form>}
    </Card>
    {active && ((batchId && !validId) || observed.error) && <Card className="flex flex-wrap items-center justify-between gap-2 p-4">
      <p role="alert" className="text-sm text-muted">{!validId ? "The comparison ID is invalid." : observed.error}</p>
      {validId && <Button type="button" size="sm" variant="outline" onClick={observed.refresh}>Refresh comparison</Button>}
    </Card>}
    {active && observed.loading && !batch && <p role="status" className="text-sm text-muted">Loading comparison…</p>}
    {active && batch && <section className="space-y-3" aria-label="Comparison results">
      <div className="flex flex-wrap items-center justify-between gap-3 px-1">
        <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
          <h3 className="text-lg font-semibold">Results</h3>
          <p className="text-sm text-muted" role="status">{batch.status === "submitting" ? "Admitting requests"
            : `${batch.progress.succeeded} of ${itemCount} succeeded${batch.status === "in_progress" ? " · In progress" : ""}`}</p>
        </div>
        <Link to={`${batchHistory}&batch_id=${batch.id}`} className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline">
          Open batch <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
        </Link>
      </div>
      <div className={`grid gap-3 md:grid-cols-2 ${itemCount === 3 ? "xl:grid-cols-3" : itemCount === 4 ? "2xl:grid-cols-4" : ""}`}>
        {batch.items.map((item) => <ComparisonOutput key={`${batch.id}/${item.custom_id}`} scope={scope} item={item} />)}
      </div>
      {batch.status === "completed" && batch.progress.succeeded >= 2 && <>
        <PanelSynthesis key={`synthesis/${batch.id}/${clientRef}`} actor={actor} scope={scope} clientRef={clientRef} batch={batch} models={catalogModels} />
        <PanelReview key={batch.id} actor={actor} scope={scope} clientRef={clientRef} batch={batch} models={catalogModels} />
      </>}
    </section>}
  </section>;
}
