import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { ArrowLeft, ArrowUpRight, BarChart3, RefreshCw } from "lucide-react";
import { Link } from "react-router-dom";
import { Badge, Button, Card, Input, Select, ToggleChips, buttonClass } from "@/components/ui";
import { errorMessage, gatewayRequest, withProject, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import { useOrg } from "@/lib/org";
import type { ModelCatalog, UsageFilters, UsageReport } from "@/surfaces/comparison/api";
import { customWindow, recentWindow, usageModelName, windowLabel, type UsageWindow } from "@/surfaces/dashboard/usage/usageData";
import { usageRequestsLink } from "@/surfaces/dashboard/usageRequestsLink";
import { WorkspaceHeader } from "@/surfaces/dashboard/WorkspacePage";
import { ProjectStatus, useProject } from "@/surfaces/projects/ProjectScope";
import { shiftDate } from "@/surfaces/requests/historyDiagnostics";
import { ProjectRankingTrend } from "./ProjectRankingTrend";
import { modelModalities, orderRanks, rankingMetrics, rankingModalities, rankShare, useRankingsReport,
  type RankingMetric, type RankingModality } from "./projectRankingData";

const periods = [{ value: "7", label: "7 days" }, { value: "30", label: "30 days" }, { value: "90", label: "90 days" }, { value: "custom", label: "Custom" }] as const;
type Period = typeof periods[number]["value"];
const label = "block min-w-0 space-y-1.5 text-xs font-medium";
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const rowsPerPage = 15;

export default function ProjectRankings() {
  const { scope, project } = useProject();
  const { withScope } = useOrg();
  if (!scope || !project) return <div className="mx-auto max-w-7xl space-y-4"><WorkspaceHeader title="Project rankings" /><ProjectStatus /></div>;
  return <Rankings key={JSON.stringify([scope, project.client_ref, project.role])} scope={scope} clientRef={project.client_ref ?? ""}
    canReadRequests={project.role !== "billing_viewer"} usage={withProject(withScope("/usage"), scope.project_id)} />;
}

function Rankings({ scope, clientRef, canReadRequests, usage }: { scope: ProjectScope; clientRef: string; canReadRequests: boolean; usage: string }) {
  const { account_id, project_id } = scope;
  const [window, setWindow] = useState(() => recentWindow(7));
  const [period, setPeriod] = useState<Period>("7");
  const [metric, setMetric] = useState<RankingMetric>("requests");
  const [modality, setModality] = useState<RankingModality | "">("");
  const [search, setSearch] = useState("");
  const [selectedModel, setSelectedModel] = useState("");
  const [revision, setRevision] = useState(0);
  const [page, setPage] = useState(0);
  const [catalog, setCatalog] = useState<ModelCatalog>();
  const [catalogError, setCatalogError] = useState("");
  const backoff = useRef<GatewayReadBackoff["current"]>(undefined);
  const trendSection = useRef<HTMLDivElement>(null);
  const filters = useMemo<UsageFilters>(() => ({ ...window, group_by: "model", client_ref: clientRef,
    app_ref: "", provider: "", model: "", api_key_ref: "", credential_id: "" }), [window, clientRef]);
  const { data, issue, loading } = useRankingsReport(scope, filters, backoff, revision);
  const catalogModels = useMemo(() => new Map(catalog?.models.map((model) => [model.id, model])), [catalog]);
  const visible = (data?.rows ?? []).filter(({ key }) => typeof key === "string" && key.length > 0
    && (!modality || modelModalities(catalogModels.get(key)).includes(modality))
    && (!search || key.toLowerCase().includes(search) || usageModelName(key).toLowerCase().includes(search)));
  const ordered = orderRanks(visible, metric);
  const total = ordered.reduce((sum, row) => sum + (row.value ?? 0n), 0n);
  const routed = ordered.reduce((sum, row) => sum + row.row.requests, 0);
  const reported = ordered.filter(({ value }) => value !== undefined).length;
  const trend = ordered.find(({ model }) => model === selectedModel)?.model ?? ordered[0]?.model;
  const shownPage = Math.min(page, Math.max(0, Math.ceil(ordered.length / rowsPerPage) - 1));
  const offset = shownPage * rowsPerPage;

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    const params = new URLSearchParams({ account_id, project_id, output_modalities: "all" });
    void gatewayRequest<ModelCatalog>(`/v1/catalog/models/scoped?${params}`, { cache: "no-store", redirect: "error", signal }).then((result) => {
      signal.throwIfAborted();
      if (!Array.isArray(result?.models)) throw new Error("The gateway did not return its model catalog.");
      setCatalog(result);
      setCatalogError("");
    }).catch((failure) => { if (!controller.signal.aborted) setCatalogError(errorMessage(failure)); });
    return () => controller.abort();
  }, [account_id, project_id, revision]);

  function choosePeriod(value: Period) {
    setPeriod(value);
    if (value !== "custom") { setWindow(recentWindow(Number(value))); setPage(0); }
  }

  function find(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSearch(String(new FormData(event.currentTarget).get("search") ?? "").trim().toLowerCase());
    setPage(0);
  }

  function showTrend(model: string) {
    setSelectedModel(model);
    trendSection.current?.focus({ preventScroll: true });
    trendSection.current?.scrollIntoView({ block: "nearest" });
  }

  return <div className="mx-auto min-w-0 max-w-7xl space-y-4">
    <WorkspaceHeader title="Project rankings" description="Observed usage for the selected project and time window." actions={<>
      <Link to={usage} className={buttonClass({ variant: "outline" })}><ArrowLeft className="size-4" aria-hidden /> Usage</Link>
      <Button type="button" variant="outline" aria-label="Refresh rankings" onClick={() => setRevision((value) => value + 1)}><RefreshCw className="size-4" aria-hidden /></Button>
    </>} />
    <Card className="min-w-0 space-y-3 p-4 sm:p-5">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <ToggleChips look="segmented" label="Ranking period" items={periods} value={period} onValueChange={choosePeriod} />
        <p className="text-xs text-muted">{windowLabel(window)} · UTC</p>
      </div>
      {period === "custom" && <CustomDates key={`${window.from}/${window.to}`} window={window} onApply={(next) => { setWindow(next); setPage(0); }} />}
      <div className="grid min-w-0 items-end gap-3 border-t border-border pt-3 sm:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.6fr)]">
        <label className={label}>Rank by<Select aria-label="Rank by" value={metric} onValueChange={(value) => {
          if (Object.hasOwn(rankingMetrics, value)) { setMetric(value as RankingMetric); setPage(0); }
        }}>{Object.entries(rankingMetrics).map(([value, definition]) => <option key={value} value={value}>{definition.label}</option>)}</Select></label>
        <label className={label}>Catalog modality<Select aria-label="Catalog modality" value={modality} disabled={!catalog} onValueChange={(value) => {
          if (!value || Object.hasOwn(rankingModalities, value)) { setModality(value as RankingModality | ""); setPage(0); }
        }}><option value="">Any modality</option>
          {Object.entries(rankingModalities).map(([value, name]) => <option value={value} key={value}>{name}</option>)}
        </Select></label>
        <form onSubmit={find} className="flex min-w-0 flex-wrap items-end gap-2 sm:col-span-2 xl:col-span-1">
          <label className={`${label} flex-1 basis-36`}>Model search<Input name="search" maxLength={64} placeholder="Model name or ID" /></label>
          <Button type="submit" size="sm" variant="outline">Find models</Button>
        </form>
      </div>
      {clientRef && <p className="wrap-anywhere text-xs text-muted">Client scope · {clientRef}</p>}
      {modality && <p className="text-xs text-muted">This filter selects models with the declared catalog modality. Counts include every request for each selected model.</p>}
      {catalogError && <p className="text-xs text-muted">The scoped catalog is unavailable. Model search and observed Usage totals are available.</p>}
    </Card>
    {loading && <Card className="p-4"><p role="status" className="text-sm text-muted">Loading complete model rankings…</p></Card>}
    {issue && <Card className="space-y-2 p-4"><p role="alert" className="text-sm text-muted">{issue}</p>
      <Button type="button" size="sm" variant="outline" onClick={() => setRevision((value) => value + 1)}>Retry rankings</Button>
    </Card>}
    {data && <>
      <Card className="min-w-0 space-y-3 p-4 sm:p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h2 className="flex items-center gap-2 font-semibold"><BarChart3 className="size-4 text-brand" aria-hidden /> Model leaderboard</h2>
          <Badge tone={data.report.source !== "provider" && data.report.totals.requests > 0 ? "amber" : "muted"}>
            {data.report.totals.requests === 0 ? "No usage in window" : data.report.source === "mixed" ? "Provider and fixture requests"
              : data.report.source === "mock_provider" ? "Fixture requests" : "Provider-backed requests"}
          </Badge>
        </div>
        <p className="text-xs text-muted">{routed.toLocaleString()} accepted requests across {ordered.length.toLocaleString()} matching models · {reported.toLocaleString()} models with this metric</p>
        <p className="text-xs text-muted">{rankingMetrics[metric].detail} Latest Usage read {dateTime.format(new Date(data.updated))} UTC.</p>
        {!ordered.length ? <p className="text-sm text-muted">No observed models match these filters.</p> : <ol aria-label="Ranked project models" start={offset + 1} className="divide-y divide-border border-y border-border">
          {ordered.slice(offset, offset + rowsPerPage).map(({ model, row, value }, index) => <RankingRow key={model} model={model} row={row} value={value}
            rank={offset + index + 1} metric={metric} total={total} selected={model === trend} onTrend={() => showTrend(model)}
            href={canReadRequests ? usageRequestsLink(scope, data.report, { key: model }) : undefined} />)}
        </ol>}
        {ordered.length > rowsPerPage && <div className="flex flex-wrap items-center gap-2">
          <Button type="button" size="sm" variant="outline" disabled={!shownPage} onClick={() => setPage(shownPage - 1)}>Previous models</Button>
          <span className="text-xs text-muted">Page {shownPage + 1}</span>
          <Button type="button" size="sm" variant="outline" disabled={offset + rowsPerPage >= ordered.length} onClick={() => setPage(shownPage + 1)}>More models</Button>
        </div>}
      </Card>
      {trend && <div ref={trendSection} className="min-w-0" tabIndex={-1}>
        <ProjectRankingTrend key={`${trend}/${revision}`} model={trend} metric={metric} scope={scope} window={window}
          clientRef={clientRef} backoff={backoff} canReadRequests={canReadRequests} />
      </div>}
    </>}
  </div>;
}

function RankingRow({ model, row, value, rank, metric, total, selected, onTrend, href }: {
  model: string; row: UsageReport["groups"][number]; value: bigint | undefined; rank: number; metric: RankingMetric; total: bigint;
  selected: boolean; onTrend: () => void; href?: string;
}) {
  const title = usageModelName(model);
  return <li className="grid min-w-0 gap-2 py-3 sm:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)_auto]">
    <div className="flex min-w-0 items-start gap-2">
      <span className="w-7 shrink-0 font-mono text-xs text-muted" aria-label={value === undefined ? "Unranked" : `Rank ${rank}`}>{value === undefined ? "—" : rank}</span>
      <div className="min-w-0"><p className="wrap-anywhere font-medium">{title}</p>{title !== model && <p className="wrap-anywhere font-mono text-xs text-muted">{model}</p>}
        <p className="text-xs text-muted">{row.requests.toLocaleString()} requests · {row.succeeded.toLocaleString()} completed</p></div>
    </div>
    <div className="min-w-0 space-y-1 sm:text-right">
      <p className="wrap-anywhere font-mono text-sm font-semibold tabular-nums">{value === undefined ? "No recorded evidence" : rankingMetrics[metric].format(value)}</p>
      {value !== undefined && metric !== "latency" && total > 0n && <p className="text-xs text-muted">{rankShare(value, total)} of ranked total</p>}
      {metric === "reported" && row.provider_reports_missing_cost > 0 && <p className="text-xs text-muted">{row.provider_reports_missing_cost.toLocaleString()} usage observations without USD</p>}
      {metric === "settled" && row.supplier_settled_requests != null && <p className="text-xs text-muted">{row.supplier_settled_requests.toLocaleString()} settled requests</p>}
      {metric === "tokens" && <p className="text-xs text-muted">{row.provider_requests.toLocaleString()} provider-backed requests</p>}
    </div>
    <div className="flex flex-wrap items-start gap-1.5 sm:justify-end">
      <Button type="button" size="sm" variant={selected ? "secondary" : "ghost"} aria-pressed={selected} aria-label={`Show trend for ${model}`} onClick={onTrend}>Trend</Button>
      {href && <Link to={href} className={buttonClass({ variant: "ghost", size: "sm" })} aria-label={`View requests for ${model}`}>Requests <ArrowUpRight className="size-3.5" aria-hidden /></Link>}
    </div>
  </li>;
}

function CustomDates({ window, onApply }: { window: UsageWindow; onApply: (window: UsageWindow) => void }) {
  const [issue, setIssue] = useState("");
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const selection = customWindow(String(data.get("from") ?? ""), String(data.get("through") ?? ""));
    setIssue(selection.error);
    if (!selection.error) onApply(selection.window);
  }
  return <form onSubmit={submit} className="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
    <label className={label}>From (UTC)<Input name="from" type="date" required defaultValue={window.from} /></label>
    <label className={label}>Through (UTC)<Input name="through" type="date" required defaultValue={shiftDate(window.to, -1)} /></label>
    <Button type="submit" size="sm" variant="outline" className="justify-self-start">Apply dates</Button>
    {issue && <p role="alert" className="text-sm text-muted sm:col-span-3">{issue}</p>}
  </form>;
}
