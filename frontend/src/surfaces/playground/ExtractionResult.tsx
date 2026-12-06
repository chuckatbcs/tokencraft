import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUpRight, Download } from "lucide-react";
import { Link } from "react-router-dom";
import { Badge, Button, Card } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { downloadBlob } from "@/lib/download";
import { errorMessage, withProject, type ProjectScope } from "@/lib/gateway";
import { useScopedPolling } from "@/lib/useScopedPolling";
import { formatNanoUsd, providerLabel } from "@/surfaces/comparison/api";
import { statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import { requestCostLabels } from "@/surfaces/requests/requestCost";
import { extractionsApi, scalarTypes, type ExtractionValue, type FieldEvidence, type SourceSpan } from "./extractionsApi";

function DisplaySpan({ span }: { span: SourceSpan | null | undefined }) {
  if (span === undefined) return null;
  return span === null ? <p className="text-xs text-muted">No exact source excerpt</p> : (
    <figure className="mt-1 border-l-2 border-brand/45 pl-2">
      <blockquote className="whitespace-pre-wrap wrap-anywhere text-sm">{span.excerpt}</blockquote>
      <figcaption className="font-sans text-xs text-muted">Unicode offsets [{span.start}, {span.end})</figcaption>
    </figure>
  );
}

function DisplayValue({ value, evidence }: { value: ExtractionValue; evidence?: FieldEvidence }) {
  if (value === null) return <span className="text-muted"><code>null</code> · No value established</span>;
  if (!Array.isArray(value)) return <>
    <span className="whitespace-pre-wrap wrap-anywhere font-mono">{value === "" ? '""' : String(value)}</span>
    <DisplaySpan span={!Array.isArray(evidence) ? evidence : undefined} />
  </>;
  return value.length ? <ol className="list-inside list-decimal space-y-1 font-mono">
    {value.map((entry, index) => <li key={index} className="whitespace-pre-wrap wrap-anywhere">
      {entry === "" ? '""' : String(entry)}
      <DisplaySpan span={Array.isArray(evidence) ? evidence[index] : undefined} />
    </li>)}
  </ol> : <span className="text-muted"><code>[]</code> · Empty list</span>;
}

function cost(value: string | undefined) {
  return typeof value === "string" && /^\d+$/.test(value) ? formatNanoUsd(value) : undefined;
}

export function ExtractionResult({ scope, clientRef, id }: { scope: ProjectScope; clientRef: string; id: string }) {
  const read = useCallback((scope: ProjectScope, id: string, signal: AbortSignal, validator: string | null) =>
    extractionsApi.read(scope, clientRef, id, signal, validator), [clientRef]);
  const { data, loading, error, failureStatus, refresh } = useScopedPolling(scope, id, read, { timeoutMessage: "Timed out reading extraction status." });
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");
  const [expired, setExpired] = useState(false);
  const active = useRef<AbortController | null>(null);
  const values = !expired && data?.status === "succeeded" ? data.values : undefined;
  const estimated = cost(data?.estimated_usd_nanos);
  const reported = cost(data?.provider_reported_usd_nanos);
  const requestLink = `${withProject(`/dashboard/${scope.account_id}/requests`, scope.project_id)}&request_id=${id}`;

  useEffect(() => () => active.current?.abort(), []);

  async function download() {
    if (active.current || !values) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    active.current = controller;
    setExporting(true);
    setExportError("");
    try {
      const output = await extractionsApi.read(scope, clientRef, id, signal, null);
      signal.throwIfAborted();
      if (output.data?.status !== "succeeded" || !output.data.values || output.raw === null) {
        setExpired(true);
        throw new Error("The extraction is no longer available for export.");
      }
      downloadBlob(new Blob([output.raw], { type: "application/json" }), `tokencraft-extraction-${id}.json`);
    } catch (failure) {
      if (!controller.signal.aborted) {
        if (failure instanceof ApiError && [401, 403, 404, 410].includes(failure.status)) { setExpired(true); refresh(); }
        setExportError(failure instanceof Error ? failure.message : errorMessage(failure));
      }
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setExporting(false);
    }
  }

  return <Card className="min-w-0 space-y-3 p-4 sm:p-5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold">Extraction result</h3>
      {data && <Badge tone={data.status === "succeeded" ? "green" : data.status === "failed" ? "red" : "muted"}>{statusNames[data.status]}</Badge>}
    </div>
    {loading && <p role="status" className="text-sm text-muted">Loading extraction status…</p>}
    {error && <div className="flex flex-wrap items-center gap-2">
      <p role="alert" className="text-sm text-muted">{failureStatus === 410 ? "This extraction result is no longer retained." : error}</p>
      {failureStatus !== 410 && <Button type="button" size="sm" variant="outline" onClick={() => { setExpired(false); refresh(); }}>Refresh status</Button>}
    </div>}
    {data && <dl className="grid min-w-0 gap-2 border-b border-border pb-3 text-sm sm:grid-cols-2">
      <div><dt className="text-xs text-muted">Model</dt><dd className="wrap-anywhere">{data.model}</dd></div>
      <div><dt className="text-xs text-muted">Provider</dt><dd>{providerLabel(data.provider)}</dd></div>
      {estimated && <div><dt className="text-xs text-muted">{requestCostLabels.estimated}</dt><dd className="font-mono">{estimated}</dd></div>}
      {reported && <div><dt className="text-xs text-muted">{requestCostLabels.provider_reported}</dt><dd className="font-mono">{reported}</dd></div>}
      {data.usage?.input_tokens != null && <div><dt className="text-xs text-muted">Input tokens</dt><dd className="font-mono">{data.usage.input_tokens.toLocaleString()}</dd></div>}
      {data.usage?.output_tokens != null && <div><dt className="text-xs text-muted">Output tokens</dt><dd className="font-mono">{data.usage.output_tokens.toLocaleString()}</dd></div>}
    </dl>}
    {data?.error_code && <p className="text-sm text-muted">{data.error_code.replaceAll("_", " ")}</p>}
    {values && <dl aria-label="Extracted fields" className="divide-y divide-border border border-border text-sm">
      {Object.entries(data?.fields ?? {}).map(([name, spec]) => <div key={name} className="grid min-w-0 gap-2 px-3 py-2 sm:grid-cols-[minmax(0,.8fr)_minmax(0,1.2fr)]">
        <dt className="min-w-0"><span className="block wrap-anywhere font-semibold">{name}</span>
          <span className="text-xs text-muted">{spec.type === "list" ? `List of ${scalarTypes[spec.items].toLowerCase()} values` : scalarTypes[spec.type]}</span></dt>
        <dd className="min-w-0"><DisplayValue value={values[name]} evidence={data?.source_evidence?.[name]} /></dd>
      </div>)}
    </dl>}
    {exportError && <p role="alert" className="text-sm text-muted">{exportError}</p>}
    <div className="flex flex-wrap items-center gap-3">
      {values && <Button type="button" size="sm" variant="outline" disabled={exporting} onClick={() => void download()}>
        <Download className="size-4" aria-hidden /> {exporting ? "Checking result…" : "Download result JSON"}
      </Button>}
      <Link to={requestLink} className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline">
        Open request receipt <ArrowUpRight className="size-4" aria-hidden />
      </Link>
    </div>
  </Card>;
}
