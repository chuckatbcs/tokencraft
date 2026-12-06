import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowDown, ArrowUpRight, Film, RefreshCw, X } from "lucide-react";
import { Link } from "react-router-dom";
import { Badge, Button, Card, Input, Select } from "@/components/ui";
import { parseRetentionDeadline, scheduleDeadline } from "@/lib/deadline";
import { errorMessage, gatewayRequest, readGatewayWithBackoff, withProject, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import { useOrg } from "@/lib/org";
import { useScopedPolling } from "@/lib/useScopedPolling";
import { formatNanoUsd, formatProviderCharge, providerLabel, type Trace } from "@/surfaces/comparison/api";
import { statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import { recentWindow } from "@/surfaces/dashboard/usage/usageData";
import { ProjectStatus, useProject } from "@/surfaces/projects/ProjectScope";
import { dateRangeError, shiftDate } from "./historyDiagnostics";
import { TimedMediaResult } from "./RequestResult";
import { operationLabel, readVideoJob, validVideoJob, videoJobPath, videoRequestId, type VideoDetail, type VideoJob, type VideoPage } from "./videoHistory";

type Filters = { model?: string; status?: string; client_ref?: string; from?: string; to?: string };
const fieldClass = "block min-w-0 space-y-1.5 text-xs font-medium";
const utc = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

export default function RequestVideos() {
  const { scope, project } = useProject();
  const { withScope } = useOrg();
  if (!scope || !project) return <ProjectStatus />;
  if (project.role === "billing_viewer") {
    return <p className="text-sm text-muted">Your billing viewer role can read project usage.</p>;
  }
  return <VideoHistory key={JSON.stringify([scope, project.role, project.client_ref])} scope={scope}
    boundClient={project.client_ref} history={withProject(withScope("/requests"), scope.project_id)} />;
}

function VideoHistory({ scope, boundClient, history }: { scope: ProjectScope; boundClient: string | null; history: string }) {
  const [filters, setFilters] = useState<Filters>(() => recentWindow(7));
  const [cursors, setCursors] = useState<string[]>([]);
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState<VideoJob>();
  const [read, setRead] = useState<{ key: string; page?: VideoPage; issue?: string }>();
  const backoff = useRef<GatewayReadBackoff["current"]>(undefined);
  const client = boundClient ?? filters.client_ref;
  const query = new URLSearchParams(scope);
  for (const [name, value] of Object.entries({ ...filters, client_ref: client, after: cursors.at(-1) })) {
    if (value) query.set(name, value);
  }
  const path = `/v1/videos?${query}`;
  const key = `${path}/${revision}`;
  const current = read?.key === key ? read : undefined;
  const { project_id } = scope;
  const readSelected = useCallback((currentScope: ProjectScope, id: string, signal: AbortSignal, validator: string | null) =>
    readVideoJob(currentScope, id, signal, validator, selected?.client_ref), [selected?.client_ref]);
  const detail = useScopedPolling(scope, selected?.id ?? null, readSelected, { timeoutMessage: "Reading video status timed out." });

  useEffect(() => {
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    void readGatewayWithBackoff(
      () => gatewayRequest<VideoPage>(path, { signal, cache: "no-store", redirect: "error" }),
      { signal, backoff, expiresAt: performance.now() + 10_000 },
    ).then((page) => {
      signal.throwIfAborted();
      if (!Array.isArray(page?.videos) || (page.next_after !== null && !videoRequestId.test(page.next_after))
          || page.videos.some((row) => !validVideoJob(row, project_id, client))) {
        setRead({ key, issue: "The gateway did not return a matching video page." });
        return;
      }
      setRead({ key, page });
    }).catch((cause) => {
      if (!controller.signal.aborted) setRead({ key, issue: timeout.aborted ? "Loading video history timed out." : errorMessage(cause) });
    });
    return () => controller.abort();
  }, [client, key, path, project_id]);

  function changePage(next: string[]) {
    setSelected(undefined);
    setCursors(next);
  }

  function apply(next: Filters) {
    changePage([]);
    setFilters(next);
  }

  const page = current?.page;
  const next = page?.next_after;
  return <div className="space-y-4">
    <Card className="min-w-0 space-y-4 p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 font-display text-xl font-bold"><Film className="size-5 text-brand" aria-hidden /> Videos</h2>
          <p className="mt-1 text-sm text-muted">Inspect video jobs and play or download retained MP4s.</p>
        </div>
        <Button size="sm" variant="outline" onClick={() => setRevision((value) => value + 1)} disabled={!current}>
          <RefreshCw className="size-4" aria-hidden /> Refresh videos
        </Button>
      </div>
      <VideoFilters key={JSON.stringify(filters)} filters={filters} boundClient={boundClient} onApply={apply} />
    </Card>
    {current?.issue && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{current.issue}</p>}
    {!current && <p role="status" className="text-sm text-muted">Loading video history…</p>}
    {page && <Card className="min-w-0 overflow-hidden">
      {!page.videos.length ? <p className="p-5 text-sm text-muted">No videos match the selected filters.</p>
        : <ul aria-label="Video jobs" className="divide-y divide-border">
          {page.videos.map((row) => {
            const open = selected?.id === row.id;
            const observed = open && detail.data ? detail.data : row;
            return <li key={row.id} className="min-w-0">
              <div className="grid min-w-0 items-center gap-2 p-3 sm:grid-cols-[minmax(0,1.25fr)_minmax(0,1fr)_minmax(0,0.8fr)_auto] sm:px-5">
                <div className="min-w-0 space-y-1">
                  <p className="wrap-anywhere text-sm font-semibold">{row.model}</p>
                  <p className="wrap-anywhere font-mono text-xs text-muted">{row.id}</p>
                </div>
                <div className="min-w-0 space-y-1 text-sm">
                  <p>{row.operation ? operationLabel[row.operation] : "Video generation"} · {row.duration_seconds} s · {row.resolution}</p>
                  <p className="wrap-anywhere text-xs text-muted">{providerLabel(observed.provider)} · <VideoTime seconds={row.created} /></p>
                </div>
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <JobStatus status={observed.status} />
                  <span className="font-mono text-muted">{observed.estimated_usd_nanos === undefined ? "Estimate unavailable" :
                    `${formatNanoUsd(observed.estimated_usd_nanos)} estimated`}</span>
                </div>
                <Button size="sm" variant="outline" className="justify-self-start sm:justify-self-end"
                  aria-expanded={open} aria-controls={open ? "selected-video-job" : undefined}
                  aria-label={`${open ? "Close" : "Inspect"} video ${row.id}`}
                  onClick={() => setSelected(open ? undefined : row)}>
                  {open ? <><X className="size-4" aria-hidden /> Close</> : <><ArrowDown className="size-4" aria-hidden /> Inspect</>}
                </Button>
              </div>
              {open && <section id="selected-video-job" aria-label="Selected video job" className="space-y-4 border-t border-border bg-surface2/40 p-4 sm:px-5">
                <VideoEvidence job={observed} />
                {detail.loading && <p role="status" className="text-sm text-muted">Checking video status…</p>}
                {detail.error && <div className="flex flex-wrap items-center gap-2">
                  <p className="text-sm text-rose-600 dark:text-rose-300" role="alert">{detail.error}</p>
                  <Button variant="outline" size="sm" onClick={detail.refresh}>Retry status</Button>
                </div>}
                {detail.data && <VideoPlayback scope={scope} detail={detail.data} />}
                <Link to={`${history}&request_id=${encodeURIComponent(row.id)}`}
                  className="inline-flex items-center gap-1 text-sm font-semibold text-brand hover:underline">
                  Open full receipt <ArrowUpRight className="size-4" aria-hidden />
                </Link>
              </section>}
            </li>;
          })}
        </ul>}
      {(cursors.length > 0 || next) && <nav aria-label="Video pages" className="flex gap-2 border-t border-border p-3 sm:px-5">
        <Button size="sm" variant="outline" disabled={!cursors.length} onClick={() => changePage(cursors.slice(0, -1))}>Previous page</Button>
        <Button size="sm" variant="outline" disabled={!next} onClick={() => { if (next) changePage([...cursors, next]); }}>Next page</Button>
      </nav>}
    </Card>}
  </div>;
}

function VideoFilters({ filters, boundClient, onApply }: {
  filters: Filters; boundClient: string | null; onApply: (filters: Filters) => void;
}) {
  const [status, setStatus] = useState(filters.status ?? "");
  const [issue, setIssue] = useState("");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const from = String(form.get("from") ?? "");
    const through = String(form.get("through") ?? "");
    const to = shiftDate(through, 1);
    const error = dateRangeError({ from, to });
    setIssue(error);
    if (error) return;
    onApply({ model: String(form.get("model") ?? "").trim(), status, from, to,
      client_ref: boundClient ? undefined : String(form.get("client_ref") ?? "").trim() });
  }
  return <form aria-label="Filter videos" onSubmit={submit} className="grid min-w-0 items-end gap-3 sm:grid-cols-2 lg:grid-cols-5">
    <label className={fieldClass}>From (UTC)<Input type="date" name="from" defaultValue={filters.from} /></label>
    <label className={fieldClass}>Through (UTC)<Input type="date" name="through" defaultValue={shiftDate(filters.to ?? "", -1)} /></label>
    <label className={fieldClass}>Model ID<Input name="model" maxLength={64} defaultValue={filters.model} placeholder="All models" /></label>
    <label className={fieldClass}>Status<Select aria-label="Video status" value={status} onValueChange={setStatus}>
      <option value="">All statuses</option>
      {Object.entries(statusNames).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
    </Select></label>
    {boundClient ? <p className="wrap-anywhere text-xs text-muted">Client scope · {boundClient}</p>
      : <label className={fieldClass}>Client reference<Input name="client_ref" maxLength={64} defaultValue={filters.client_ref} placeholder="All clients" /></label>}
    <div className="flex flex-wrap gap-2 sm:col-span-2 lg:col-span-5">
      <Button type="submit" size="sm" variant="outline">Apply video filters</Button>
      <Button type="button" size="sm" variant="ghost" onClick={() => onApply({ ...filters, from: undefined, to: undefined })}>All time</Button>
      <Button type="button" size="sm" variant="ghost" onClick={() => onApply({ ...filters, ...recentWindow(7) })}>Last 7 days</Button>
    </div>
    {issue && <p className="text-sm text-rose-600 dark:text-rose-300 sm:col-span-2 lg:col-span-5" role="alert">{issue}</p>}
  </form>;
}

function JobStatus({ status }: { status: Trace["status"] }) {
  return <Badge tone={status === "failed" ? "red" : status === "succeeded" ? "green" : status === "awaiting_reconciliation" ? "amber" : "muted"}>
    {statusNames[status]}
  </Badge>;
}

function VideoTime({ seconds }: { seconds: number }) {
  const date = new Date(seconds * 1000);
  return <time dateTime={date.toISOString()}>{utc.format(date)} UTC</time>;
}

function VideoEvidence({ job }: { job: VideoJob }) {
  const facts = [
    ["Client", job.client_ref ?? "Unattributed"],
    ["App", job.app_ref ?? "Unattributed"],
    ["Requested ratio", job.requested_aspect_ratio],
    ["Applied ratio", job.applied_aspect_ratio ?? "Unavailable"],
    ...(Number.isInteger(job.requested_seed) ? [["Requested seed", String(job.requested_seed)]] : []),
    ["Estimated cost", formatNanoUsd(job.estimated_usd_nanos ?? null)],
    ["Provider-reported USD", formatNanoUsd(job.provider_reported_usd_nanos ?? null)],
    ["Provider-reported charge", job.provider_charge ? formatProviderCharge(job.provider_charge) : "Unavailable"],
    ["Supplier settlement", formatNanoUsd(job.supplier_settlement?.amount_usd_nanos ?? null)],
  ];
  return <>
    <dl className="grid gap-3 text-xs sm:grid-cols-2 lg:grid-cols-4">
      {facts.map(([label, value]) => <div key={label} className="min-w-0">
        <dt className="text-muted">{label}</dt><dd className="mt-1 wrap-anywhere font-mono">{value}</dd>
      </div>)}
    </dl>
    {job.error_code && <p className="text-sm text-muted">Recorded error <code className="wrap-anywhere">{job.error_code}</code></p>}
  </>;
}

function VideoPlayback({ scope, detail }: { scope: ProjectScope; detail: VideoDetail }) {
  const deadline = parseRetentionDeadline(detail.expires_at);
  const [expiredAt, setExpiredAt] = useState(0);
  useEffect(() => deadline ? scheduleDeadline(deadline, () => setExpiredAt(deadline)) : undefined, [deadline]);
  if (detail.status !== "succeeded") return null;
  const video = detail.video;
  if (detail.content_status !== "available" || !video || video.content_type !== "video/mp4" || video.artifact?.slot !== 0
      || deadline <= Date.now() || expiredAt === deadline) {
    return <p className="text-sm text-muted" role="status">Retained video is unavailable.</p>;
  }
  const expiry = new Date(deadline);
  const path = videoJobPath(scope, detail.id, detail.client_ref ?? undefined, true);
  return <div className="max-w-2xl space-y-2">
    <p className="text-xs text-muted">Available until <time dateTime={expiry.toISOString()}>{utc.format(expiry)} UTC</time></p>
    <TimedMediaResult key={`${path}/${video.artifact.sha256}/${deadline}`} media={video} path={path} />
  </div>;
}
