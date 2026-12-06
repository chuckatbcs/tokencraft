import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Activity, Download, RefreshCw } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { Badge, Button, Card, Select, buttonClass } from "@/components/ui";
import { downloadBlob } from "@/lib/download";
import {
  errorMessage, isGatewayEndpointUnavailable, readGatewayWithBackoff,
  withProject, type GatewayReadBackoff, type ProjectScope,
} from "@/lib/gateway";
import { useOrg } from "@/lib/org";
import { serviceTierLabels } from "@/lib/service-tier";
import { providerLabel } from "@/surfaces/comparison/api";
import { WorkspaceHeader } from "@/surfaces/dashboard/WorkspacePage";
import { ProjectStatus, useProject } from "@/surfaces/projects/ProjectScope";
import { PerformanceTable } from "./PerformanceTable";
import { PerformanceTrend } from "./PerformanceTrend";
import {
  bucketFor, comparisonLimit, latencyClocks, modelIdentifier, performanceCsv, performanceMetrics, performanceRanges,
  readPerformanceEndpoints, readProviderPerformance, type EndpointDescriptor, type LatencyBasis,
  type PerformanceMetric, type PerformanceRange, type ProviderPerformance,
} from "./providerPerformance";

const fieldClass = "block min-w-0 space-y-1.5 text-xs font-medium";
const readTimeout = 12_000;
const timestamp = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "medium", timeZone: "UTC" });
type Read<T> = { key: string; data?: T; error?: string };
type Outcome = { result: "ready"; report: ProviderPerformance } | { result: "error"; error: string };

export default function ProviderPerformancePage() {
  const { scope, project } = useProject();
  const { withScope } = useOrg();
  if (!scope || !project) return <div className="mx-auto max-w-7xl space-y-5"><WorkspaceHeader title="Provider performance" /><ProjectStatus /></div>;
  const usage = withProject(withScope("/usage"), scope.project_id);
  if (project.role === "billing_viewer") return <div className="mx-auto max-w-7xl space-y-5">
    <PerformanceHeader usage={usage} />
    <p className="text-sm text-muted">Your billing viewer role can read project usage. Provider performance requires project request access.</p>
  </div>;
  return <PerformanceWorkspace key={JSON.stringify([scope, project.role, project.client_ref])} scope={scope}
    client={project.client_ref} usage={usage} />;
}

function PerformanceHeader({ usage, onRefresh }: { usage: string; onRefresh?: () => void }) {
  return <WorkspaceHeader title="Provider performance"
    description="Compare real provider endpoint observations from requests in this project."
    actions={<>
      <Link to={usage} className={buttonClass({ variant: "outline" })}><ArrowLeft className="size-4" aria-hidden /> Usage</Link>
      {onRefresh && <Button type="button" variant="outline" onClick={onRefresh}><RefreshCw className="size-4" aria-hidden /> Refresh observations</Button>}
    </>} />;
}

function PerformanceWorkspace({ scope, client, usage }: { scope: ProjectScope; client: string | null; usage: string }) {
  const { account_id, project_id } = scope;
  const [params, setParams] = useSearchParams();
  const requestedModel = params.get("model") ?? "";
  const pinned = params.get("offer") ?? "";
  const requestedRange = params.get("range");
  const range = requestedRange && Object.hasOwn(performanceRanges, requestedRange) ? requestedRange as PerformanceRange : "7d";
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<{ revision: number; endpoints: EndpointDescriptor[] }>();
  const [inventoryError, setInventoryError] = useState("");
  const inventory = snapshot?.endpoints;
  const models = useMemo(() => [...new Set(inventory?.map(({ model }) => model))].sort(), [inventory]);
  const model = requestedModel ? (modelIdentifier.test(requestedModel) ? requestedModel : "") : models[0] ?? "";
  const offers = useMemo(() => inventory?.filter((offer) => offer.model === model) ?? [], [inventory, model]);

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(readTimeout)]);
    setInventoryError("");
    readPerformanceEndpoints({ account_id, project_id }, client, signal).then((data) => {
      signal.throwIfAborted();
      setSnapshot({ revision, endpoints: data });
    }).catch((cause) => {
      if (controller.signal.aborted) return;
      setSnapshot(undefined);
      setInventoryError(signal.aborted ? "Reading provider endpoints timed out." : isGatewayEndpointUnavailable(cause)
        ? "This gateway does not support project endpoint history." : errorMessage(cause));
    });
    return () => controller.abort();
  }, [account_id, client, project_id, revision]);

  function selectModel(modelId: string) {
    const query = new URLSearchParams(params);
    query.set("model", modelId);
    query.delete("offer");
    setParams(query);
  }
  function selectRange(value: string) {
    const query = new URLSearchParams(params);
    query.set("range", value);
    setParams(query);
  }

  return <div className="mx-auto min-w-0 max-w-7xl space-y-5">
    <PerformanceHeader usage={usage} onRefresh={() => setRevision((value) => value + 1)} />
    <Card className="min-w-0 space-y-3 p-4 sm:p-5">
      <div className="grid gap-3 md:grid-cols-2">
        <div className={fieldClass}>
          <p>Model</p>
          <Select aria-label="Performance model" value={model} onValueChange={selectModel}
            options={models.map((id) => ({ value: id, label: id }))}
            placeholder="Choose a project model" />
        </div>
        <div className={fieldClass}>
          <p>Observation window</p>
          <Select aria-label="Observation window" value={range} onValueChange={selectRange}
            options={Object.entries(performanceRanges).map(([value, { label }]) => ({ value, label }))} />
        </div>
      </div>
      {client && <p className="wrap-anywhere text-xs text-muted">Client scope · {client}</p>}
    </Card>

    {snapshot?.revision !== revision && !inventoryError && <p role="status" className="text-sm text-muted">Reading project endpoints…</p>}
    {inventoryError && <p role="alert" className="text-sm text-muted">{inventoryError}</p>}
    {inventory && offers.length === 0 && <p role="status" className="text-sm text-muted">
      {pinned ? <>The linked endpoint{modelIdentifier.test(pinned) ? <> <code>{pinned}</code></> : ""} is unavailable in this project.</>
        : inventory.length > 0 ? "The linked model has no visible endpoint history. Choose a project model." : "This project has no eligible provider endpoints."}
    </p>}
    {snapshot && !!offers.length && <PerformanceComparison key={JSON.stringify([model, pinned])}
      scope={scope} client={client} model={model} pinned={pinned} offers={offers} range={range} revision={snapshot.revision} />}
  </div>;
}

function PerformanceComparison({ scope, client, model, pinned, offers, range, revision }: {
  scope: ProjectScope; client: string | null; model: string; pinned: string;
  offers: EndpointDescriptor[]; range: PerformanceRange; revision: number;
}) {
  const { account_id, project_id } = scope;
  const [selected, setSelected] = useState(() => {
    if (!pinned) return offers.slice(0, 3).map(({ offer_id }) => offer_id);
    const existing = offers.find((offer) => offer.offer_id === pinned);
    return existing ? [existing.offer_id] : [];
  });
  const [metric, setMetric] = useState<PerformanceMetric>("p90");
  const [basis, setBasis] = useState<LatencyBasis>();
  const [bucket, setBucket] = useState<number>();
  const [results, setResults] = useState<Read<Record<string, Outcome>>>();
  const backoff = useRef<GatewayReadBackoff["current"]>(undefined);
  // The current selection is derived from visible offers. Refreshes can withdraw any offer.
  const selectedOffers = useMemo(() => offers.filter((offer) => selected.includes(offer.offer_id)), [offers, selected]);
  const cohort = JSON.stringify(selectedOffers);
  const key = `${account_id}/${project_id}/${model}/${range}/${revision}/${cohort}`;
  const result = results?.key === key ? results.data : undefined;
  const endpoints = selectedOffers.flatMap((offer) => {
    const current = result?.[offer.offer_id];
    return current?.result === "ready" ? [{ offer, report: current.report }] : [];
  });

  useEffect(() => {
    if (!selectedOffers.length) return;
    const controller = new AbortController();
    const pending = [...selectedOffers];
    function store(id: string, outcome: Outcome) {
      if (controller.signal.aborted) return;
      setResults((previous) => ({
        key, data: { ...(previous?.key === key ? previous.data : {}), [id]: outcome },
      }));
    }
    async function loadEndpoints() {
      for (let endpoint = pending.shift(); endpoint && !controller.signal.aborted; endpoint = pending.shift()) {
        const target = endpoint;
        const id = target.offer_id;
        const timeout = AbortSignal.timeout(readTimeout);
        const signal = AbortSignal.any([controller.signal, timeout]);
        const read = () => readProviderPerformance({ account_id, project_id }, client, target, range, signal);
        try {
          const report = await readGatewayWithBackoff(read, { signal, backoff, expiresAt: performance.now() + readTimeout });
          store(id, { result: "ready", report });
        } catch (cause) {
          store(id, { result: "error", error: timeout.aborted ? "Endpoint read timed out."
            : isGatewayEndpointUnavailable(cause) ? "This gateway does not support endpoint history." : errorMessage(cause) });
        }
      }
    }
    // The gateway history lane accepts two concurrent readers.
    void loadEndpoints();
    void loadEndpoints();
    return () => controller.abort();
  }, [account_id, client, key, project_id, range, selectedOffers]);

  const clocks = [...new Set(endpoints.map(({ report }) => report.latency_basis))];
  const activeBasis = basis && clocks.includes(basis) ? basis : clocks[0];
  const comparable = endpoints.filter(({ report }) => report.latency_basis === activeBasis);
  const times = [...new Set(comparable.flatMap(({ report }) => report.buckets.map(({ start }) => Date.parse(start))))].sort((a, b) => a - b);
  const active = bucket !== undefined && times.includes(bucket) ? bucket
    : times.slice().reverse().find((time) => comparable.some(({ report }) => (bucketFor(report, time)?.samples ?? 0) > 0)) ?? times.at(-1);
  const latestRead = endpoints.length ? Math.max(...endpoints.map(({ report }) => Date.parse(report.observed_at))) : null;

  function toggle(id: string) {
    setSelected((previous) => previous.includes(id) ? previous.filter((value) => value !== id)
      : previous.filter((value) => offers.some((offer) => offer.offer_id === value)).length < comparisonLimit
        ? [...previous.filter((value) => offers.some((offer) => offer.offer_id === value)), id] : previous);
  }

  return <>
    <Card className="min-w-0 space-y-3 p-4 sm:p-5">
      <div className="flex flex-wrap justify-between gap-2">
        <h2 className="flex items-center gap-2 font-semibold"><Activity className="size-4 text-brand" aria-hidden /> Provider endpoints</h2>
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="muted">{selectedOffers.length} of {comparisonLimit} selected</Badge>
          <Button type="button" size="sm" variant="outline" disabled={!endpoints.length || endpoints.length !== selectedOffers.length}
            onClick={() => downloadBlob(new Blob([performanceCsv(scope, client, endpoints)], { type: "text/csv;charset=utf-8" }),
              `tokencraft-provider-performance-${range}.csv`)}>
            <Download className="size-4" aria-hidden /> Download performance CSV
          </Button>
        </div>
      </div>
      {pinned && !offers.some((offer) => offer.offer_id === pinned) && <p role="status" className="wrap-anywhere text-sm text-muted">
        The linked endpoint{modelIdentifier.test(pinned) ? <> <code>{pinned}</code></> : ""} is unavailable in this project.
      </p>}
      <ul className="grid min-w-0 gap-2 sm:grid-cols-2 xl:grid-cols-3">
        {offers.map((offer) => {
          const checked = selected.includes(offer.offer_id);
          const read = result?.[offer.offer_id];
          return <li key={offer.offer_id} className="min-w-0 space-y-1.5 rounded-lg border border-border p-2.5">
            <label className="flex cursor-pointer items-start gap-2">
              <input type="checkbox" className="mt-0.5" checked={checked} disabled={!checked && selectedOffers.length >= comparisonLimit}
                onChange={() => toggle(offer.offer_id)} aria-label={`Compare endpoint ${offer.offer_id}`} />
              <span className="min-w-0">
                <span className="block wrap-anywhere text-sm font-medium">{providerLabel(offer.provider)}{offer.service_tier && offer.service_tier !== "default"
                  && <span className="text-xs font-normal text-muted"> · {serviceTierLabels[offer.service_tier]}</span>}</span>
                <code className="block wrap-anywhere text-xs text-muted">{offer.offer_id}</code>
              </span>
            </label>
            {checked && !read && <p role="status" className="text-xs text-muted">Reading endpoint history…</p>}
            {checked && read?.result === "error" && <p role="alert" className="text-xs text-rose-600 dark:text-rose-300">{read.error}</p>}
            {checked && read?.result === "ready" && <p className="text-xs text-muted">{latencyClocks[read.report.latency_basis]}</p>}
          </li>;
        })}
      </ul>
      {!selectedOffers.length && <p role="status" className="text-sm text-muted">Select up to {comparisonLimit} endpoints.</p>}
    </Card>

    {activeBasis && active !== undefined && <>
      <div className="grid gap-3 md:grid-cols-2">
        <div className={fieldClass}><p>Trend metric</p>
          <Select aria-label="Trend metric" value={metric} onValueChange={(value) => setMetric(value as PerformanceMetric)}
            options={Object.entries(performanceMetrics).map(([value, { label }]) => ({ value, label }))} />
        </div>
        {clocks.length > 1 && <div className={fieldClass}><p>Latency clock</p>
          <Select aria-label="Latency clock" value={activeBasis} onValueChange={(value) => { setBasis(value as LatencyBasis); setBucket(undefined); }}
            options={clocks.map((value) => ({ value, label: latencyClocks[value] }))} />
        </div>}
      </div>
      <PerformanceTrend endpoints={comparable} times={times} metric={metric} active={active} onSelect={setBucket} />
      <PerformanceTable endpoints={comparable} active={active} basis={activeBasis} />
      <details className="space-y-2 rounded-lg border border-border p-3 text-sm">
        <summary className="cursor-pointer font-medium">How these observations are measured</summary>
        <ul className="ml-4 list-disc space-y-1 text-xs leading-relaxed text-muted">
          <li>The current offer binding determines which historical runs are comparable. Dates use UTC request admission time.</li>
          <li>Observed success is the share of sampled terminal acknowledged attempts that completed successfully. Failed and unconfirmed outcomes are listed separately.</li>
          <li>Chat completion uses provider send to result observation. Queued providers use provider acceptance to result observation. Each chart uses one clock.</li>
          <li>First saved output uses the first durable stream payload after provider send. Output rate uses provider-reported completion tokens divided by send-to-completion time.</li>
          <li>Percentiles require their own eligible samples. Capped buckets use a limited sample. A gap means the metric was unavailable for that bucket.</li>
          <li>Tool-call validity uses a separate sample of complete chat replies whose tool contract could be evaluated. A rate needs 20 evaluated replies in the bucket.</li>
        </ul>
        {latestRead !== null && <p className="text-xs text-muted">Latest observation read <time dateTime={new Date(latestRead).toISOString()}>{timestamp.format(latestRead)} UTC</time>.</p>}
      </details>
    </>}
  </>;
}
