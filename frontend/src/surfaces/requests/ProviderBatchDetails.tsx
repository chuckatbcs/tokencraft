import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, Download } from "lucide-react";
import { Badge, Button, Card } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { parseRetentionDeadline, scheduleDeadline } from "@/lib/deadline";
import { downloadBlob } from "@/lib/download";
import { errorMessage, withProject, type ProjectScope } from "@/lib/gateway";
import { useScopedPolling } from "@/lib/useScopedPolling";
import { providerLabel } from "@/surfaces/comparison/api";
import { statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import { providerBatchApi, type ProviderBatchResultRow, type ProviderBatchStatus } from "./providerBatchApi";

const readTimeout = 10_000;
const rowLabels = { succeeded: "Succeeded", failed: "Failed", canceled: "Canceled", expired: "Expired at provider" };
const failureLabels = { provider_rejected: "The provider rejected this row.", provider_failed: "The provider could not complete this row.",
  result_unavailable: "The provider did not return a usable result for this row." };
const finishLabels = { stop: "Completed", length: "Output limit reached", content_filter: "Provider content filter" };

function requestLink(scope: ProjectScope, id: string, client?: string | null) {
  const query = new URLSearchParams({ request_id: id, ...(client && { client_ref: client }) });
  return `${withProject(`/dashboard/${scope.account_id}/requests`, scope.project_id)}&${query}`;
}

export function ProviderBatchDetails({ scope, clientRef, id }: {
  scope: ProjectScope; clientRef: string; id: string;
}) {
  const read = useCallback((target: ProjectScope, request: string, signal: AbortSignal, validator: string | null) =>
    providerBatchApi.status(target, clientRef, request, signal, validator), [clientRef]);
  const status = useScopedPolling(scope, id, read, { timeoutMessage: "Timed out reading the provider batch receipt." });
  const request = status.data;
  const expiresAt = parseRetentionDeadline(request?.upstream?.result_expires_at);
  return <Card className="min-w-0 space-y-3 p-4 sm:p-5">
    <section aria-label="Provider batch receipt" className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="font-display text-lg font-semibold">Provider batch receipt</h3>
          <p className="wrap-anywhere font-mono text-xs text-muted">{id}</p>
        </div>
        {request && <Link className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline"
          to={requestLink(scope, id, request.client_ref)}>Open request <ArrowUpRight className="size-3.5" aria-hidden /></Link>}
      </div>
      {status.loading && <p role="status" className="text-sm text-muted">Reading provider batch status…</p>}
      {status.error && <div className="flex flex-wrap items-center gap-2">
        <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{status.error}</p>
        <Button type="button" size="sm" variant="outline" onClick={status.refresh}>Refresh provider status</Button>
      </div>}
      {request && <>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={request.status === "succeeded" ? "green" : "muted"}>{statusNames[request.status]}</Badge>
          <p className="wrap-anywhere text-sm text-muted">
            {request.quote.resolved_model ?? request.quote.input.model} · {providerLabel(request.provider)} · {request.quote.input.workload.results} rows
          </p>
        </div>
        {(request.status === "queued" || request.status === "running" || request.status === "awaiting_reconciliation")
          && <p role="status" className="text-sm text-muted">Row outcomes appear when the provider returns the batch.</p>}
        {request.status === "failed" && request.upstream?.error_code && <p className="break-all text-sm text-muted">
          {request.upstream.error_code.replaceAll("_", " ")}
        </p>}
        {request.status === "succeeded" && (request.content_removed_at || !expiresAt
          ? <p className="text-sm text-muted">No retained provider batch result is available.</p>
          : <ResultRows key={JSON.stringify([id, request.quote.input.workload.batch_order_sha256, expiresAt])}
            scope={scope} clientRef={clientRef} request={request} deadline={expiresAt} />)}
      </>}
    </section>
  </Card>;
}

function ResultRows({ scope, clientRef, request, deadline }: {
  scope: ProjectScope; clientRef: string; request: ProviderBatchStatus; deadline: number;
}) {
  const { account_id, project_id } = scope;
  const [result, setResult] = useState<Awaited<ReturnType<typeof providerBatchApi.result>>>();
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const [expired, setExpired] = useState(() => deadline <= Date.now());
  const [exporting, setExporting] = useState(false);
  const download = useRef<AbortController | undefined>(undefined);
  const { id } = request;
  const { units, results, batch_order_sha256 } = request.quote.input.workload;
  const resultDeadline = Math.min(result?.expiresAt ?? deadline, deadline);

  useEffect(() => () => download.current?.abort(), []);
  useEffect(() => scheduleDeadline(resultDeadline, () => {
    download.current?.abort();
    setExpired(true);
    setResult(undefined);
  }), [resultDeadline]);

  useEffect(() => {
    if (expired) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(readTimeout);
    const signal = AbortSignal.any([controller.signal, timeout]);
    setError("");
    providerBatchApi.result({ account_id, project_id }, clientRef, id, {
      units, results, batch_order_sha256, kind: "inference", operation: "chat_batch",
    }, signal).then((value) => {
      if (!controller.signal.aborted) setResult(value);
    }).catch((failure) => {
      if (controller.signal.aborted) return;
      setError(timeout.aborted ? "Timed out reading provider batch results." : errorMessage(failure));
    });
    return () => controller.abort();
  }, [account_id, project_id, clientRef, id, units, results, batch_order_sha256, expired, revision]);

  async function exportJsonl() {
    if (!result || download.current || expired || resultDeadline <= Date.now()) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(readTimeout);
    const signal = AbortSignal.any([controller.signal, timeout]);
    download.current = controller;
    setExporting(true);
    setError("");
    try {
      const current = await providerBatchApi.result(scope, clientRef, id, request.quote.input.workload, signal);
      if (Math.min(resultDeadline, current.expiresAt) <= Date.now()) return;
      signal.throwIfAborted();
      downloadBlob(new Blob(current.rows.map((row) => `${JSON.stringify(row)}\n`), { type: "application/x-ndjson" }), `${id}-provider-batch.jsonl`);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (failure instanceof ApiError && [401, 403, 404, 410].includes(failure.status)) setResult(undefined);
      setError(timeout.aborted ? "Timed out confirming the results for export." : errorMessage(failure));
    } finally {
      download.current = undefined;
      if (!controller.signal.aborted) setExporting(false);
    }
  }

  if (expired || resultDeadline <= Date.now()) return <p className="text-sm text-muted">The retained provider batch results expired.</p>;
  return <section aria-label="Provider batch results" className="min-w-0 space-y-3 border-t border-border pt-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h4 className="font-semibold">Provider batch results</h4>
      {result && <Button type="button" size="sm" variant="outline" disabled={exporting} onClick={() => void exportJsonl()}>
        <Download className="size-4" aria-hidden /> {exporting ? "Confirming results…" : "Download provider results JSONL"}
      </Button>}
    </div>
    {!result && !error && <p role="status" className="text-sm text-muted">Reading retained row outcomes…</p>}
    {error && <div className="flex flex-wrap items-center gap-2">
      <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{error}</p>
      {!result && <Button type="button" size="sm" variant="outline" onClick={() => setRevision((value) => value + 1)}>Retry results</Button>}
    </div>}
    {result && <ol className="min-w-0 divide-y divide-border rounded-lg border border-border">
      {result.rows.map((row) => <BatchOutcome key={row.custom_id} row={row} />)}
    </ol>}
  </section>;
}

function BatchOutcome({ row }: { row: ProviderBatchResultRow }) {
  return <li className="min-w-0 space-y-2 p-3">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <p className="wrap-anywhere font-mono text-sm font-medium">{row.custom_id}</p>
      <Badge tone={row.status === "succeeded" ? "green" : "muted"}>{rowLabels[row.status]}</Badge>
    </div>
    {row.status === "failed" && <p className="text-xs text-muted">{failureLabels[row.code]}</p>}
    {row.status === "succeeded" && <>
      <p className="text-xs text-muted">{finishLabels[row.finish_reason]}</p>
      <pre className="max-h-56 overflow-auto whitespace-pre-wrap wrap-anywhere rounded-lg bg-surface2/45 p-2 text-sm">
        {row.text || "No text returned."}
      </pre>
    </>}
  </li>;
}
