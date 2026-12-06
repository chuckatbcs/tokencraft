import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, Combine } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { Badge, Button, Card, Checkbox, Input, Select, Textarea } from "@/components/ui";
import { ApiError, isDefiniteClientRejection } from "@/lib/api";
import { scheduleDeadline } from "@/lib/deadline";
import { errorMessage, gatewayRequest, gatewayResponse, gatewayRoutingPreview, withProject, type ProjectScope } from "@/lib/gateway";
import { parseRetryAfter } from "@/lib/retryAfter";
import { parseDollarCap } from "@/lib/routing-policy";
import { clearTabReceipt, pendingTabReceipt, storeTabReceipt, type TabReceipt } from "@/lib/tabReceipts";
import { useScopedPolling } from "@/lib/useScopedPolling";
import { comparisonApi, formatNanoUsd, providerLabel, usd, type ModelCatalog, type Quote, type SynthesisEvidence, type Trace } from "@/surfaces/comparison/api";
import { QuoteExpiry, useDeadlineClock } from "@/surfaces/comparison/QuoteExpiry";
import { statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import type { ChatBatch } from "@/surfaces/requests/chatBatchesApi";
import { catalogModelName } from "@/surfaces/requests/modelOptions";
import { RequestResult } from "@/surfaces/requests/RequestResult";
import { decisionIdPattern } from "./decisionsApi";

type SynthesisInput = { model: string; question: string; ordinals: number[]; max_total_usd_nanos: number };
type SynthesisQuote = Quote & { synthesis: SynthesisEvidence };
type SynthesisReceipt = Pick<Trace, "status" | "provider" | "upstream" | "content_removed_at"> & {
  id: string; project_id: string; client_ref?: string | null; quote: SynthesisQuote;
};
type Review = { input: SynthesisInput; quote: SynthesisQuote };
type Attempt = { receipt: TabReceipt; review?: Review };

const field = "block min-w-0 space-y-1.5 text-sm font-medium";

function matchesEvidence(evidence: SynthesisEvidence | undefined, batch: ChatBatch, ordinals?: number[]) {
  const sources = evidence?.sources;
  return evidence?.batch_id === batch.id && Array.isArray(sources) && sources.length >= 2 && sources.length <= 4
    && (!ordinals || sources.length === ordinals.length)
    && sources.every((source, index) => (!ordinals || ordinals[index] === source.ordinal)
      && (index === 0 || source.ordinal > sources[index - 1].ordinal)
      && batch.items.some((item) => item.ordinal === source.ordinal && item.request_id === source.request_id && item.status === "succeeded"));
}

export function PanelSynthesis({ actor, scope, clientRef, batch, models }: {
  actor: string; scope: ProjectScope; clientRef: string; batch: ChatBatch; models: ModelCatalog["models"];
}) {
  const [params, setParams] = useSearchParams();
  const synthesisId = params.get("comparison_synthesis");
  const storageKey = `tokencraft.panel-synthesis.receipt/${JSON.stringify([actor, scope.account_id, scope.project_id, clientRef, batch.id])}`;
  const [selected, setSelected] = useState(() => batch.items.filter(({ status }) => status === "succeeded").map(({ ordinal }) => ordinal));
  const [chosenModel, setChosenModel] = useState("");
  const [review, setReview] = useState<Review>();
  const [attempt, setAttempt] = useState<Attempt | undefined>(() => {
    const receipt = pendingTabReceipt(storageKey);
    return receipt && { receipt };
  });
  const [busy, setBusy] = useState<"quote" | "submit">();
  const [error, setError] = useState("");
  const [retryAt, setRetryAt] = useState(0);
  const controller = useRef<AbortController | null>(null);
  const exclusions = new Set(batch.items.flatMap(({ ordinal, custom_id }) => selected.includes(ordinal)
    ? [custom_id, models.find(({ id }) => id === custom_id)?.resolved_model] : []));
  const options = models.filter(({ id, text, resolved_model }) => text && !exclusions.has(id)
    && (!resolved_model || resolved_model === id) && !["auto", "advise", "auto-code", "zero-rated"].includes(id));
  const model = options.some(({ id }) => id === chosenModel) ? chosenModel : options[0]?.id ?? "";
  const offer = review?.quote.candidates.find(({ offer_id, reason }) => reason === "eligible" && offer_id === review.quote.selected_offer_id);
  const deadline = review?.quote.expires_at;
  const now = useDeadlineClock([deadline]);
  const expired = !deadline || Date.parse(deadline) <= now;
  const path = `/v1/chat/batches/${batch.id}/synthesis`;
  const query = new URLSearchParams(scope);
  const headers = { "Content-Type": "application/json", ...(clientRef && { "X-TokenCraft-Client-Ref": clientRef }) };

  useEffect(() => () => controller.current?.abort(), []);
  useEffect(() => { if (retryAt) return scheduleDeadline(retryAt, () => setRetryAt(0)); }, [retryAt]);

  async function run(kind: NonNullable<typeof busy>, action: (signal: AbortSignal) => Promise<void>) {
    if (controller.current) return;
    const request = new AbortController();
    const timeout = AbortSignal.timeout(20_000);
    const signal = AbortSignal.any([request.signal, timeout]);
    controller.current = request;
    setBusy(kind);
    setError("");
    try { await action(signal); }
    catch (failure) {
      if (request.signal.aborted) return;
      if (failure instanceof ApiError && failure.retryAfterMs) setRetryAt(Date.now() + failure.retryAfterMs);
      setError(timeout.aborted ? "Timed out waiting for the gateway." : failure instanceof Error ? failure.message : errorMessage(failure));
    } finally {
      controller.current = null;
      if (!request.signal.aborted) setBusy(undefined);
    }
  }

  function quote(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const question = String(form.get("question") ?? "").trim();
    const cap = parseDollarCap(String(form.get("cap") ?? ""));
    if (!question || new TextEncoder().encode(question).length > 2000 || cap == null) {
      setError("Enter a task up to 2,000 UTF-8 bytes and a maximum estimated cost in USD.");
      return;
    }
    if (!model || selected.length < 2 || attempt) return;
    const input = { model, question, max_total_usd_nanos: cap, ordinals: [...selected].sort((a, b) => a - b) };
    void run("quote", async (signal) => {
      const quote = await gatewayRoutingPreview<SynthesisQuote>(`${path}/quote?${query}`, {
        method: "POST", headers, body: JSON.stringify(input), redirect: "error", cache: "no-store", signal,
      });
      signal.throwIfAborted();
      if (!matchesEvidence(quote?.synthesis, batch, input.ordinals) || quote.input?.model !== model
        || quote.input.max_total_usd_nanos !== cap || !/^quo_s1_[A-Za-z0-9_-]{96}$/.test(quote.id)
        || !quote.expires_at || !Number.isFinite(Date.parse(quote.expires_at))) {
        throw new Error("The gateway returned a different synthesis quote.");
      }
      setReview({ input, quote });
    });
  }

  function clear(key: string) {
    if (pendingTabReceipt(storageKey)?.key === key) clearTabReceipt(storageKey);
    setAttempt(undefined);
  }

  function submit(pending: Attempt) {
    if (retryAt > Date.now()) return;
    void run("submit", async (signal) => {
      const { review, receipt } = pending;
      let id: string;
      if (review) {
        try {
          const accepted = await gatewayRequest<{ id: string }>(`${path}?${query}`, {
            method: "POST", headers: { ...headers, "Idempotency-Key": receipt.key },
            body: JSON.stringify({ input: review.input, quote_id: review.quote.id }), redirect: "error", cache: "no-store", signal,
          });
          id = accepted?.id;
        } catch (failure) {
          if (isDefiniteClientRejection(failure, signal) && failure.status !== 429 && failure.code !== "managed_credits_paused") {
            clear(receipt.key);
          }
          throw failure;
        }
      } else {
        const lookup = await comparisonApi.lookupReceipt(scope, receipt.key, signal);
        if (lookup.state !== "found") throw new Error("No synthesis receipt is visible for the original submission key.");
        id = lookup.id;
      }
      signal.throwIfAborted();
      if (!decisionIdPattern.test(id)) throw new Error("The gateway did not return a complete synthesis receipt.");
      clear(receipt.key);
      setParams((current) => {
        const next = new URLSearchParams(current);
        next.set("comparison_synthesis", id);
        return next;
      }, { replace: true });
    });
  }

  return <Card className="min-w-0 space-y-4 p-4 sm:p-5">
    <h3 className="flex items-center gap-2 text-lg font-semibold"><Combine className="size-4 text-brand" aria-hidden /> Synthesize replies</h3>
    <p className="text-sm text-muted">Ask a separate model for one answer drawn from complete retained replies, with source attribution and unresolved disagreements.</p>
    <form className="space-y-3" onSubmit={quote} aria-label="Prepare a synthesis">
      <fieldset className="min-w-0 space-y-3" disabled={Boolean(review || attempt || busy)}>
        <legend className="sr-only">Synthesis evidence and model</legend>
        <div className="flex flex-wrap gap-3 text-sm">
          {batch.items.map(({ ordinal, custom_id, status }) => <label key={ordinal} className="flex min-w-0 items-center gap-2">
            <Checkbox disabled={status !== "succeeded"} checked={selected.includes(ordinal)}
              onCheckedChange={(value) => setSelected((current) => value ? [...current, ordinal] : current.filter((item) => item !== ordinal))} />
            <span className="wrap-anywhere">Candidate {ordinal + 1} · {catalogModelName(custom_id) ?? custom_id}</span>
          </label>)}
        </div>
        {options.length ? <div className="grid gap-3 sm:grid-cols-2">
          <label className={field}>Synthesis model<Select value={model} onValueChange={setChosenModel}>
            {options.map(({ id }) => <option key={id} value={id}>{catalogModelName(id) ?? id}</option>)}
          </Select></label>
          <label className={field}>Maximum estimated cost (USD)<Input name="cap" inputMode="decimal" maxLength={17} required /></label>
        </div> : <p className="text-sm text-muted">This project has no distinct synthesis model for the selected replies.</p>}
        <label className={field}>Task or follow-up question<Textarea name="question" maxLength={2000} required rows={3} /></label>
      </fieldset>
      {!review && !attempt && <Button type="submit" disabled={!model || selected.length < 2 || Boolean(busy || retryAt)}>
        {busy === "quote" ? "Checking evidence and price…" : "Review synthesis quote"}
      </Button>}
    </form>
    {error && <p className="text-sm text-rose-600 dark:text-rose-300" role="alert">{error}</p>}
    {review && <div className="space-y-2 rounded-md border border-border bg-surface2/55 px-3 py-3 text-sm">
      <p className="font-medium">Candidates {review.input.ordinals.map((ordinal) => ordinal + 1).join(", ")}</p>
      <p>{offer ? `${providerLabel(offer.provider)} · ${usd(offer.estimated_usd_nanos)} estimated` : "No offer meets this input, cost cap and data-handling requirements."}</p>
      <QuoteExpiry expiresAt={deadline} expired={expired} stale={false} />
      <div className="flex flex-wrap gap-2">
        <Button type="button" disabled={expired || offer?.estimated_usd_nanos == null || Boolean(busy || retryAt)} onClick={() => {
          if (controller.current) return;
          const recovered = pendingTabReceipt(storageKey);
          const receipt = recovered ?? storeTabReceipt(storageKey, { key: crypto.randomUUID(), stagedAt: Date.now() });
          const pending = { receipt, review: recovered ? undefined : review };
          setAttempt(pending);
          setReview(undefined);
          submit(pending);
        }}>Submit synthesis</Button>
        <Button type="button" variant="ghost" onClick={() => setReview(undefined)}>Edit synthesis</Button>
      </div>
    </div>}
    {attempt && <div className="flex flex-wrap items-center gap-2">
      {busy ? <p role="status" className="text-sm text-muted">Waiting for the synthesis receipt…</p> : <>
        <Button type="button" variant="outline" disabled={Boolean(retryAt)} onClick={() => submit(attempt)}>
          {attempt.review ? "Retry original synthesis" : "Recover synthesis receipt"}
        </Button>
        <Button type="button" variant="ghost" onClick={() => { clear(attempt.receipt.key); setError(""); }}>Dismiss recovery</Button>
      </>}
    </div>}
    {synthesisId && decisionIdPattern.test(synthesisId) && <SynthesisResult key={synthesisId} id={synthesisId} scope={scope} batch={batch} clientRef={clientRef} />}
  </Card>;
}

function SynthesisResult({ id, scope, batch, clientRef }: { id: string; scope: ProjectScope; batch: ChatBatch; clientRef: string }) {
  const read = useCallback(async (scope: ProjectScope, id: string, signal: AbortSignal, validator: string | null) => {
    const response = await gatewayResponse(`/v1/requests/${id}?${new URLSearchParams(scope)}`, {
      cache: "no-store", redirect: "error", signal, headers: validator ? { "If-None-Match": validator } : undefined,
    });
    const data = response.status === 304 ? null : await response.json() as SynthesisReceipt;
    if (data && (data.id !== id || data.project_id !== scope.project_id || (data.client_ref ?? "") !== clientRef
      || !matchesEvidence(data.quote?.synthesis, batch))) {
      throw new ApiError(404, "synthesis_receipt_mismatch", "The synthesis receipt does not match this comparison.");
    }
    return { data, validator: response.headers.get("ETag"), retryAfterMs: parseRetryAfter(response.headers.get("Retry-After")),
      delay: data && (data.status === "queued" || data.status === "running") ? 2_500 : 15_000 };
  }, [batch, clientRef]);
  const { data, error, loading } = useScopedPolling(scope, id, read, { timeoutMessage: "Timed out reading the synthesis receipt." });
  const history = `${withProject(`/dashboard/${scope.account_id}/requests`, scope.project_id)}&request_id=`;
  const expiresAt = data?.upstream?.result_expires_at;
  const cost = data?.upstream?.reported_usd_nanos;
  return <section aria-label="Synthesis result" className="space-y-3 border-t border-border pt-3">
    <div className="flex flex-wrap items-center gap-2">
      <h4 className="font-semibold">Synthesis result</h4>
      {data && <Badge tone={data.status === "succeeded" ? "green" : "muted"}>{statusNames[data.status]}</Badge>}
    </div>
    {loading && <p role="status" className="text-sm text-muted">Loading synthesis status…</p>}
    {error && <p role="alert" className="text-sm text-muted">{error}</p>}
    {data && <>
      <p className="text-sm text-muted">{catalogModelName(data.quote.input.model) ?? data.quote.input.model} · {providerLabel(data.provider)}
        {cost && /^\d+$/.test(cost) && ` · ${formatNanoUsd(cost)} provider reported`}</p>
      {data.status === "succeeded" && (data.content_removed_at || !expiresAt
        ? <p className="text-sm text-muted">The retained answer is unavailable.</p>
        : <RequestResult scope={scope} id={id} expiresAt={expiresAt} autoLoad nativeEndpoint />)}
      {data.upstream?.error_code && <p className="text-sm text-muted">{data.upstream.error_code.replaceAll("_", " ")}</p>}
      <div className="flex flex-wrap gap-3 text-xs">
        {data.quote.synthesis.sources.map(({ ordinal, model, request_id }) =>
          <Link key={ordinal} className="text-brand hover:underline" to={history + request_id}>Candidate {ordinal + 1} · {catalogModelName(model) ?? model}</Link>)}
      </div>
      <Link to={history + id} className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline">
        Open synthesis receipt <ArrowUpRight className="size-4" aria-hidden />
      </Link>
    </>}
  </section>;
}
