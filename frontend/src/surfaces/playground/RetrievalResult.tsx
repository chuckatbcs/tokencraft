import { useCallback, useEffect, useState } from "react";
import { ArrowUpRight, Download } from "lucide-react";
import { Link } from "react-router-dom";
import { Badge, Button, Card, Select } from "@/components/ui";
import { parseRetentionDeadline, scheduleDeadline } from "@/lib/deadline";
import { downloadBlob } from "@/lib/download";
import { errorMessage, readGatewayWithBackoff, withProject, type ProjectScope } from "@/lib/gateway";
import { useScopedPolling } from "@/lib/useScopedPolling";
import { formatNanoUsd, providerLabel, usd } from "@/surfaces/comparison/api";
import { statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import { requestCostLabels } from "@/surfaces/requests/requestCost";
import { retrievalApi, type RetrievalDraft, type RetrievalOutput } from "./retrievalApi";

const expiresLabel = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
type VectorSet = Extract<RetrievalOutput, { type: "embeddings" }>;
type Ranking = Extract<RetrievalOutput, { type: "rerank" }>;
type WebSearch = Extract<RetrievalOutput, { type: "web_search" }>;
type WebFetch = Extract<RetrievalOutput, { type: "web_fetch" }>;

function measured(value: number) {
  return Number(value.toPrecision(7)).toString();
}

function snippet(text: string | undefined) {
  if (!text) return undefined;
  return text.length <= 100 ? text : `${text.slice(0, 100)}…`;
}

export function cosineSimilarity(first: number[], second: number[]) {
  const firstMagnitude = Math.hypot(...first);
  const secondMagnitude = Math.hypot(...second);
  if (firstMagnitude === 0 || secondMagnitude === 0) return null;
  const sum = first.reduce((total, value, index) => total + (value / firstMagnitude) * (second[index] / secondMagnitude), 0);
  return Math.max(-1, Math.min(1, sum));
}

function RankingPreview({ output, draft }: { output: Ranking; draft?: RetrievalDraft }) {
  const mixed = draft?.documents.some((document) => typeof document !== "string");
  return <div className="space-y-2">
    <p className="text-sm font-medium">Provider ranking · {output.ranking.length} {mixed ? "documents" : output.ranking.length === 1 ? "passage" : "passages"}</p>
    <ol aria-label={mixed ? "Provider-ranked documents" : "Provider-ranked passages"} className="divide-y divide-border border border-border">
      {output.ranking.map(({ index, score }, rank) => {
        const document = draft?.documents[index];
        const image = typeof document === "object" ? document : undefined;
        const text = snippet(typeof document === "string" ? document : document?.text);
        return <li key={index} className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 px-3 py-2 text-sm">
          <div className="min-w-0"><p className="font-medium">{rank + 1}. {image ? "Image document" : "Passage"} {index + 1}</p>
            {text && <p className="wrap-anywhere text-xs text-muted">{text}</p>}
          </div>
          <span className="max-w-28 break-all text-right font-mono tabular-nums" title={String(score)}>{measured(score)}<span className="sr-only"> provider score</span></span>
        </li>;
      })}
    </ol>
  </div>;
}

function SearchPreview({ output }: { output: WebSearch }) {
  if (!output.results.length) return <p className="text-sm text-muted">No sources matched this search.</p>;
  return <ol aria-label="Search sources" className="divide-y divide-border border-y border-border">
    {output.results.map(({ url, title, highlights }) => <li key={url} className="min-w-0 space-y-1 py-3">
      <a className="inline-flex items-center gap-1 wrap-anywhere text-sm font-semibold text-brand underline"
        href={url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
        {title ?? url}<ArrowUpRight className="size-3 shrink-0" aria-hidden />
      </a>
      {title && <p className="wrap-anywhere text-xs text-muted">{new URL(url).hostname}</p>}
      {highlights.map((highlight, index) => <p key={index} className="wrap-anywhere text-sm text-muted">{highlight}</p>)}
    </li>)}
  </ol>;
}

function FetchPreview({ output }: { output: WebFetch }) {
  const page = output.page;
  if (!page) return <p className="text-sm text-muted">The provider had no cached text for this exact page.</p>;
  return <section aria-label="Cached page" className="min-w-0 space-y-2">
    <a className="inline-flex items-center gap-1 wrap-anywhere text-sm font-semibold text-brand underline"
      href={page.url} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">
      {page.title ?? page.url}<ArrowUpRight className="size-3 shrink-0" aria-hidden />
    </a>
    <p className="wrap-anywhere text-xs text-muted">{new URL(page.url).hostname} · {page.truncated ? "Cached text excerpt" : "Cached page text"}</p>
    <p className="max-h-96 overflow-auto whitespace-pre-wrap wrap-anywhere border border-border p-3 text-sm">{page.text}</p>
  </section>;
}

function EmbeddingPreview({ output, draft }: { output: VectorSet; draft?: RetrievalDraft }) {
  const [reference, setReference] = useState(0);
  const { embeddings } = output;
  const width = embeddings[0].length;
  const hasQuery = Boolean(draft?.query);
  const at = Math.min(reference, embeddings.length - 1);
  function label(index: number) {
    if (!draft) return `Vector ${index + 1}`;
    if (hasQuery && index === 0) return "Query";
    return `Passage ${hasQuery ? index : index + 1}`;
  }
  const similarities = embeddings.flatMap((vector, index) => index === at ? [] : [{ index, score: cosineSimilarity(embeddings[at], vector) }])
    .sort((a, b) => (b.score ?? -Infinity) - (a.score ?? -Infinity) || a.index - b.index);

  return <div className="space-y-3">
    <p className="text-sm font-medium">{embeddings.length} {embeddings.length === 1 ? "vector" : "vectors"} · {width.toLocaleString()} dimensions</p>
    <label className="block space-y-1.5 text-sm font-medium">Reference vector
      <Select aria-label="Reference vector" value={String(at)} onValueChange={(value) => setReference(Number(value))}>
        {embeddings.map((_, index) => <option value={String(index)} key={index}>{label(index)}</option>)}
      </Select>
    </label>
    <div className="space-y-2" aria-label="Vector preview">
      <p className="text-xs text-muted">Showing {Math.min(8, width)} of {width.toLocaleString()} components for {label(at)}</p>
      <p className="wrap-anywhere border border-border bg-surface2 px-3 py-2 font-mono text-xs">{embeddings[at].slice(0, 8).map(measured).join(", ")}</p>
    </div>
    {similarities.length > 0 && <div className="space-y-2">
      <p className="text-sm font-medium">Cosine similarity to {label(at)}</p>
      <ol aria-label="Cosine similarities" className="divide-y divide-border border border-border">
        {similarities.map(({ index, score }) => <li key={index} className="flex justify-between gap-3 px-3 py-2 text-sm">
          <span>{label(index)}</span><span className="font-mono tabular-nums">{score === null ? "Undefined · zero vector" : measured(score)}</span>
        </li>)}
      </ol>
    </div>}
  </div>;
}

export function RetrievalResult({ scope, id, clientRef, draft }: { scope: ProjectScope; id: string; clientRef: string; draft?: RetrievalDraft }) {
  const { account_id, project_id } = scope;
  const read = useCallback((scope: ProjectScope, id: string, signal: AbortSignal, validator: string | null) =>
    retrievalApi.status(scope, clientRef, id, signal, validator), [clientRef]);
  const observed = useScopedPolling(scope, id, read, { timeoutMessage: "Timed out reading retrieval status." });
  const { data: run } = observed;
  const [result, setResult] = useState<{ expires: number; output: RetrievalOutput }>();
  const [resultError, setResultError] = useState("");
  const [retry, setRetry] = useState(0);
  const [expired, setExpired] = useState(false);
  const terms = run?.quote.input.workload;
  const known = run?.upstream?.result_expires_at;
  const knownCutoff = parseRetentionDeadline(known);
  const cutoff = result ? Math.min(result.expires, knownCutoff || Infinity) : knownCutoff;
  const outOfRetention = expired || (cutoff > 0 && cutoff <= Date.now());
  const canRead = run?.status === "succeeded" && !run.content_removed_at && !outOfRetention;
  const expiresAt = result?.expires;
  const contentRemoved = run?.content_removed_at;
  const operation = terms?.operation;
  const units = terms?.units;
  const results = terms?.results;
  const dimensions = terms?.dimensions;

  useEffect(() => {
    if (!cutoff) return;
    return scheduleDeadline(cutoff, () => { setExpired(true); setResult(undefined); });
  }, [cutoff]);

  useEffect(() => {
    if (contentRemoved) setResult(undefined);
  }, [contentRemoved]);

  useEffect(() => {
    if (!canRead || !operation || units === undefined || results === undefined) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    setResultError("");
    const bounds = { kind: "inference" as const, operation, units, results, dimensions };
    void readGatewayWithBackoff(() => retrievalApi.result({ account_id, project_id }, clientRef, id, bounds, signal), {
      backoff: { current: undefined }, expiresAt: performance.now() + 10_000, signal,
    }).then(({ expiresAt, output }) => {
      signal.throwIfAborted();
      const expires = parseRetentionDeadline(expiresAt);
      if (expires <= Date.now()) setExpired(true);
      else setResult({ expires, output });
    }).catch((failure) => { if (!controller.signal.aborted) setResultError(errorMessage(failure)); });
    return () => controller.abort();
  }, [account_id, canRead, clientRef, dimensions, id, operation, project_id, results, retry, units]);

  const output = canRead && result && result.expires > Date.now() ? result.output : undefined;
  const estimate = run?.active_estimated_usd_nanos ?? run?.quote.candidates.find(({ offer_id }) => offer_id === run.quote.selected_offer_id)?.estimated_usd_nanos;
  const reported = run?.upstream?.reported_usd_nanos;
  const settled = run?.supplier_settlement?.amount_usd_nanos;
  const tokens = output?.type === "embeddings" ? output.usage?.prompt_tokens ?? run?.upstream?.input_tokens : undefined;
  const receipt = `${withProject(`/dashboard/${account_id}/requests`, project_id)}&request_id=${id}`;

  function exportResult() {
    if (!output || !expiresAt || expiresAt <= Date.now()) return;
    downloadBlob(new Blob([JSON.stringify(output)], { type: "application/json" }), `tokencraft-${output.type}-${id}.json`);
  }

  return <Card className="min-w-0 space-y-4 p-4 sm:p-5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold">Retrieval result</h3>
      {run && <Badge tone={run.status === "succeeded" ? "green" : run.status === "failed" ? "red" : "muted"}>{statusNames[run.status]}</Badge>}
    </div>
    {observed.loading && <p role="status" className="text-sm text-muted">Loading request status…</p>}
    {observed.error && <div className="flex flex-wrap items-center gap-2">
      <p role="alert" className="text-sm text-muted">{observed.error}</p>
      <Button type="button" variant="outline" size="sm" onClick={observed.refresh}>Refresh status</Button>
    </div>}
    {run && <dl className="grid gap-2 border-b border-border pb-3 text-sm sm:grid-cols-2">
      <div><dt className="text-xs text-muted">Model</dt><dd className="wrap-anywhere">{run.active_model ?? run.quote.resolved_model ?? run.quote.input.model}</dd></div>
      <div><dt className="text-xs text-muted">Provider</dt><dd>{providerLabel(run.provider)}</dd></div>
      {estimate != null && <div><dt className="text-xs text-muted">{requestCostLabels.estimated}</dt><dd className="font-mono">{usd(estimate)}</dd></div>}
      {reported && /^\d+$/.test(reported) && <div><dt className="text-xs text-muted">{requestCostLabels.provider_reported}</dt><dd className="font-mono">{formatNanoUsd(reported)}</dd></div>}
      {settled && /^\d+$/.test(settled) && <div><dt className="text-xs text-muted">{requestCostLabels.supplier_settled}</dt><dd className="font-mono">{formatNanoUsd(settled)}</dd></div>}
      {tokens != null && Number.isSafeInteger(tokens) && tokens >= 0 && <div><dt className="text-xs text-muted">Provider-reported input tokens</dt><dd className="font-mono">{tokens.toLocaleString()}</dd></div>}
    </dl>}
    {run?.upstream?.error_code && <p className="text-sm text-muted">{run.upstream.error_code.replaceAll("_", " ")}</p>}
    {(outOfRetention || contentRemoved) && <p role="status" className="text-sm text-muted">{contentRemoved ? "Stored retrieval output was removed." : "The retained retrieval result expired."}</p>}
    {canRead && !output && (resultError ? <div className="flex flex-wrap items-center gap-2">
      <p className="text-sm text-muted" role="alert">{resultError}</p>
      <Button type="button" size="sm" variant="outline" onClick={() => setRetry((value) => value + 1)}>Retry result</Button>
    </div> : <p className="text-sm text-muted" role="status">Reading retained retrieval output…</p>)}
    {output && (output.type === "web_search" ? <SearchPreview output={output} />
      : output.type === "web_fetch" ? <FetchPreview output={output} />
      : output.type === "rerank" ? <RankingPreview output={output} draft={draft} /> : <EmbeddingPreview output={output} draft={draft} />)}
    <div className="flex flex-wrap items-center gap-3">
      {output && <Button type="button" variant="outline" size="sm" onClick={exportResult}><Download className="size-4" aria-hidden /> Download result JSON</Button>}
      <Link to={receipt} className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline">
        Open request receipt <ArrowUpRight className="size-4" aria-hidden />
      </Link>
    </div>
    {output && expiresAt && <p className="text-xs text-muted">Output available until <time dateTime={new Date(expiresAt).toISOString()}>{expiresLabel.format(expiresAt)}</time>.</p>}
  </Card>;
}
