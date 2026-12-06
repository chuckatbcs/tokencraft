import { useEffect, useRef, useState } from "react";
import { ArrowUpRight, X } from "lucide-react";
import { Link } from "react-router-dom";
import { ArtifactButton } from "@/components/ArtifactButton";
import { ArtifactImagePreview } from "@/components/ArtifactImagePreview";
import { Badge, Button, Card, Select } from "@/components/ui";
import { errorMessage, type ProjectScope } from "@/lib/gateway";
import { outputSettingsSummary } from "@/lib/operation";
import { formatNanoUsd, providerLabel } from "@/surfaces/comparison/api";
import { useDeadlineClock } from "@/surfaces/comparison/QuoteExpiry";
import { catalogModelName } from "./modelOptions";
import { eventAt, mediaArtifactPath, mediaKinds, mediaMetrics, modelOf, retrieveMediaArchive,
  type MediaFile, type MediaKind, type MediaRun, type RetainedMedia } from "./mediaComparisonApi";
import { requestCostLabels } from "./requestCost";
import { durationLabel } from "./traceTiming";

const localTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function VerifiedPreview({ file, path, kind, label }: { file: MediaFile; path: string; kind: MediaKind; label: string }) {
  const [source, setSource] = useState("");
  useEffect(() => () => { if (source) URL.revokeObjectURL(source); }, [source]);
  return <div className="min-w-0 space-y-2 border border-border bg-surface2/50">
    {kind === "image" && <ArtifactImagePreview path={path} reference={file.reference} contentType={file.contentType} alt={label} />}
    {source && (kind === "video" ? <video aria-label={label} className="aspect-video w-full bg-black object-contain" controls playsInline src={source} />
      : <audio aria-label={label} className="w-full" controls src={source} />)}
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 px-3 pb-3 pt-1.5 text-xs">
      <span className="wrap-anywhere text-muted">
        {file.width && file.height ? `${file.width} × ${file.height} · ` : ""}
        {file.sampleRate && file.channels ? `${file.sampleRate / 1000} kHz · ${file.channels === 1 ? "Mono" : `${file.channels} channels`} · ` : ""}
        {file.duration !== undefined ? `${durationLabel(file.duration)} · ` : ""}{file.contentType}
      </span>
      <div className="flex flex-wrap gap-2">
        {kind !== "image" && !source && <ArtifactButton path={path} label={`Preview ${kind}`} reference={file.reference}
          contentType={file.contentType} onPreview={(blob) => setSource(URL.createObjectURL(blob))} />}
        <ArtifactButton path={path} label={`Download ${kind}`} filename={`tokencraft-comparison-${kind}`}
          reference={file.reference} contentType={file.contentType} />
      </div>
    </div>
  </div>;
}

export function MediaComparisonCard({ scope, id, run, history, issue, loading, onRetry, onRemove }: {
  scope: ProjectScope; id: string; run?: MediaRun; history: string; issue?: string; loading: boolean; onRetry?: () => void; onRemove: () => void;
}) {
  const [archive, setArchive] = useState<RetainedMedia>();
  const [archiveIssue, setArchiveIssue] = useState("");
  const [retrieving, setRetrieving] = useState(false);
  const [slot, setSlot] = useState(0);
  const active = useRef<AbortController | null>(null);
  const candidate = run?.media ?? (run?.archiveAvailable ? archive : undefined);
  const now = useDeadlineClock([candidate && new Date(candidate.deadline).toISOString()]);
  const media = candidate && candidate.deadline > now ? candidate : undefined;
  const file = media?.files.find(({ reference }) => reference.slot === slot) ?? media?.files[0];
  const model = run && modelOf(run.receipt);
  const metrics = run && mediaMetrics(run.receipt);
  const picked = run?.receipt.quote.input.operation;
  const applied = metrics?.applied && outputSettingsSummary(metrics.applied);
  const requestedRatio = run?.receipt.quote.input.workload.aspect_ratios?.join(", ");
  const accepted = run && eventAt(run.receipt, "accepted");

  useEffect(() => () => active.current?.abort(), []);

  async function retrieve() {
    if (!run?.archiveAvailable || active.current) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    active.current = controller;
    setRetrieving(true);
    setArchiveIssue("");
    try {
      const next = await retrieveMediaArchive(scope, id, run.kind, signal);
      signal.throwIfAborted();
      setArchive(next);
    } catch (failure) {
      if (!controller.signal.aborted) setArchiveIssue(errorMessage(failure));
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setRetrieving(false);
    }
  }

  return <article aria-label={model ? `Media run ${model}` : `Media run ${id}`} className="min-w-0">
    <Card className="space-y-3 p-3 sm:p-4">
      <div className="flex min-w-0 flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <h3 className="wrap-anywhere font-semibold">{model ? catalogModelName(model) ?? model : "Selected receipt"}</h3>
          <p className="wrap-anywhere font-mono text-xs text-muted">{id}</p>
          {run && <p className="text-xs text-muted">{providerLabel(run.receipt.provider)}{accepted && Number.isFinite(Date.parse(accepted))
            && <> · <time dateTime={accepted}>{localTime.format(new Date(accepted))}</time></>}</p>}
        </div>
        <div className="flex items-center gap-1.5">
          {run && <Badge tone="muted">{mediaKinds[run.kind]}</Badge>}
          <Button type="button" size="sm" variant="ghost" aria-label={`Remove ${id}`} onClick={onRemove}><X className="size-4" aria-hidden /></Button>
        </div>
      </div>
      {loading && !run && <p role="status" className="text-sm text-muted">Loading receipt and artifact metadata…</p>}
      {issue && <div className="space-y-1"><p role="alert" className="text-sm text-muted">{issue}</p>
        {onRetry && <Button type="button" size="sm" variant="outline" onClick={onRetry}>Retry receipt</Button>}
      </div>}
      {run && file && media && <>
        {media.files.length > 1 && <label className="block space-y-1 text-xs font-medium">Output
          <Select aria-label={`Output for ${id}`} value={String(file.reference.slot)} onValueChange={(value) => setSlot(Number(value))}>
            {media.files.map((item, index) => <option key={item.reference.slot} value={item.reference.slot}>Output {index + 1}</option>)}
          </Select>
        </label>}
        <VerifiedPreview key={`${media.archived ? "archive" : "warm"}/${file.reference.slot}/${file.reference.sha256}`} file={file}
          label={`${mediaKinds[run.kind]} from ${model}`} kind={run.kind} path={mediaArtifactPath(scope, id, file, Boolean(media.archived))} />
        <p className="text-xs text-muted">Available until <time dateTime={new Date(media.deadline).toISOString()}>{localTime.format(new Date(media.deadline))}</time></p>
      </>}
      {run && !media && <div className="space-y-2">
        <p className="text-sm text-muted">{run.archiveAvailable ? "Verified media can be read from the retained archive." : run.unavailable ?? "The retained media expired."}</p>
        {run.archiveAvailable && <Button type="button" size="sm" variant="outline" disabled={retrieving} onClick={() => void retrieve()}>
          {retrieving ? "Reading archive…" : "Read archived output"}
        </Button>}
        {archiveIssue && <p role="alert" className="text-sm text-muted">{archiveIssue}</p>}
      </div>}
      {metrics && <dl className="grid min-w-0 gap-2 text-xs sm:grid-cols-2">
        <div><dt className="text-muted">Request acceptance to completion</dt><dd className="font-mono">{metrics.elapsed === undefined ? "Unavailable" : durationLabel(metrics.elapsed)}</dd></div>
        {metrics.observation !== undefined && <div><dt className="text-muted">Dispatch marker to observed result</dt><dd className="font-mono">{durationLabel(metrics.observation)}</dd></div>}
        {metrics.estimate !== undefined && <div><dt className="text-muted">{requestCostLabels.estimated}</dt><dd className="wrap-anywhere font-mono">{formatNanoUsd(metrics.estimate)}</dd></div>}
        {metrics.reported !== undefined && <div><dt className="text-muted">{requestCostLabels.provider_reported}</dt><dd className="wrap-anywhere font-mono">{formatNanoUsd(metrics.reported)}</dd></div>}
        {metrics.settled !== undefined && <div><dt className="text-muted">{requestCostLabels.supplier_settled}</dt><dd className="wrap-anywhere font-mono">{formatNanoUsd(metrics.settled)}</dd></div>}
        {applied && <div><dt className="text-muted">Applied output settings</dt><dd>{applied}</dd></div>}
        {requestedRatio && <div><dt className="text-muted">Requested aspect ratio</dt><dd>{requestedRatio}</dd></div>}
        {picked?.assets?.length ? <div><dt className="text-muted">Scoped source assets</dt><dd>{picked.assets.length}</dd></div> : null}
      </dl>}
      <Link to={`${history}&request_id=${id}`} className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline">
        Open request receipt <ArrowUpRight className="size-4" aria-hidden />
      </Link>
    </Card>
  </article>;
}
