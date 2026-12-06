import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowUpRight, CalendarRange, RefreshCw } from "lucide-react";
import { Button, Card, buttonClass } from "@/components/ui";
import { withProject, type GatewayReadBackoff, type ProjectScope } from "@/lib/gateway";
import { useOrg } from "@/lib/org";
import { useKeyAttribution } from "@/lib/useKeyAttribution";
import { ProjectStatus, useProject } from "@/surfaces/projects/ProjectScope";
import { comparisonApi, providerChoices, type Catalog, type UsageGroupBy, type UsageReport } from "@/surfaces/comparison/api";
import { shiftDate } from "@/surfaces/requests/historyDiagnostics";
import { SupplierSettlements } from "./SupplierSettlements";
import { usageRequestsLink } from "./usageRequestsLink";
import { BudgetWatch } from "./usage/BudgetWatch";
import { ResponseCacheActivity } from "./usage/ResponseCacheActivity";
import { SavedUsageReports } from "./usage/SavedUsageReports";
import { applyReport, type ReportSpec } from "./usage/analyticsReports";
import { UsageBreakdown } from "./usage/UsageBreakdown";
import { UsageChangeDrivers } from "./usage/UsageChangeDrivers";
import { UsageComparison } from "./usage/UsageComparison";
import { UsageControls } from "./usage/UsageControls";
import { UsageModels } from "./usage/UsageModels";
import { PromptCacheUsage, UsageCharges, UsageSummary } from "./usage/UsageSummary";
import { UsageTrend, type Interval } from "./usage/UsageTrend";
import { previousWindow, recentWindow, type MetricId, type UsageSelection } from "./usage/usageData";
import { downloadUsagePage, useUsageDownload } from "./usage/usageDownload";
import { useUsageReport } from "./usage/useUsageReport";
import { WorkspaceHeader } from "./WorkspacePage";
import { performanceLink } from "./performance/providerPerformance";

const refreshedAt = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

export default function Usage() {
  const { scope, project, reload } = useProject();
  if (!scope || !project) return <div className="mx-auto max-w-7xl space-y-5"><WorkspaceHeader title="Usage" /><ProjectStatus /></div>;
  return <UsageWorkspace key={JSON.stringify([scope, project.client_ref, project.role])} scope={scope}
    boundClient={project.client_ref} canSettle={project.role === "admin"}
    canReadRequests={project.role !== "billing_viewer"} reloadProjects={reload} />;
}

function UsageWorkspace({ scope, boundClient, canSettle, canReadRequests, reloadProjects }: {
  scope: ProjectScope; boundClient: string | null; canSettle: boolean; canReadRequests: boolean;
  reloadProjects: () => void;
}) {
  const { current: organization, withScope } = useOrg();
  const canWatchBudget = !boundClient && (organization?.role === "owner" || organization?.role === "admin");
  const [query, setQuery] = useState<UsageSelection>(() => ({
    ...recentWindow(7), provider: "", model: "", client_ref: "", app_ref: "", api_key_ref: "", credential_id: "",
  }));
  const [groupBy, setGroupBy] = useState<UsageGroupBy>("model");
  const [secondaryGroupBy, setSecondaryGroupBy] = useState<UsageGroupBy | undefined>();
  const [cursors, setCursors] = useState<string[]>([]);
  const [metric, setMetric] = useState<MetricId>("requests");
  const [interval, setInterval] = useState<Interval>("auto");
  const [revision, setRevision] = useState(0);
  const [compare, setCompare] = useState(false);
  const comparisonId = useId();
  // Keep the server's retry window across filter changes in this project.
  const backoff = useRef<GatewayReadBackoff["current"]>(undefined);
  const [offers, setOffers] = useState<Catalog["offers"]>([]);
  const after = cursors.at(-1) ?? null;
  const { from, to, provider, client_ref, app_ref, api_key_ref, credential_id } = query;
  const attribution = useKeyAttribution();
  const canLinkRequests = canReadRequests && (!(api_key_ref || credential_id) || attribution.history);

  useEffect(() => {
    const controller = new AbortController();
    comparisonApi.catalog(controller.signal).then(({ offers }) => {
      if (!controller.signal.aborted) setOffers(offers);
    }).catch(() => {
      // Historical models and manual IDs remain available if the catalog is down.
    });
    return () => controller.abort();
  }, []);

  const dayFilters = useMemo(() => ({ ...query, group_by: "day" as const }), [query]);
  const modelFilters = useMemo(() => ({
    from, to, provider, client_ref, app_ref, api_key_ref, credential_id, model: "", group_by: "model" as const,
  }), [from, to, provider, client_ref, app_ref, api_key_ref, credential_id]);
  const groupFilters = useMemo(() => ({ ...query, group_by: groupBy, secondary_group_by: secondaryGroupBy }),
    [query, groupBy, secondaryGroupBy]);
  const csvDownload = useUsageDownload(scope, groupFilters, backoff);
  const modelFirstPage = !secondaryGroupBy && groupBy === "model" && !query.model && !after;
  // The regular breakdown keeps its page size while a long chart can read its entire window.
  const timelineLimit = to > shiftDate(from, 50) ? 92 : undefined;
  const dayFirstPage = !secondaryGroupBy && groupBy === "day" && !after && timelineLimit === undefined;

  const timelineRequest = useUsageReport(scope, dayFilters, null, revision, { backoff, allDays: true, limit: timelineLimit });
  const modelRequest = useUsageReport(scope, modelFilters, null, revision, { backoff });
  const groupRequest = useUsageReport(scope, groupFilters, after, revision, { backoff, enabled: !modelFirstPage && !dayFirstPage });
  const breakdownRequest = modelFirstPage ? modelRequest : dayFirstPage ? timelineRequest : groupRequest;
  const timeline = timelineRequest.result;
  const modelActivity = modelRequest.result;
  const breakdown = breakdownRequest.result;
  const report = timeline?.report;
  const chartError = timeline?.error ?? timeline?.seriesError;
  const current = report ?? breakdown?.report;
  const comparisonFilters = useMemo(() => {
    const window = previousWindow(dayFilters);
    return window && { ...dayFilters, ...window };
  }, [dayFilters]);
  const comparison = useUsageReport(scope, comparisonFilters ?? dayFilters, null, revision, {
    backoff, enabled: Boolean(compare && current && comparisonFilters), limit: 1,
  });
  const denial = [timeline, modelActivity, breakdown, comparison.result].find((result) => result?.denied);
  const modelChoices = new Set(offers.map((offer) => offer.model));
  const providers = providerChoices([
    query.provider,
    ...offers.map((offer) => offer.provider),
    ...dimensionKeys(breakdown?.report, "provider"),
  ]);
  for (const row of modelActivity?.report?.groups ?? []) if (row.key) modelChoices.add(row.key);
  for (const key of dimensionKeys(breakdown?.report, "model")) if (key) modelChoices.add(key);
  if (query.model) modelChoices.add(query.model);

  function changeFilters(next: UsageSelection) {
    setCursors([]);
    setQuery(next);
  }

  const applySaved = useCallback((spec: ReportSpec) => {
    setCursors([]);
    setQuery(applyReport(spec));
    setGroupBy(spec.group_by);
    setSecondaryGroupBy(spec.secondary_group_by ?? undefined);
    setMetric(spec.chart.metric);
    setInterval(spec.chart.interval);
    setCompare(spec.chart.compare_previous);
  }, []);

  const { from: _from, to: _to, ...draftFilters } = query;
  const draft: ReportSpec = {
    window: { type: "fixed", from, to },
    filters: Object.fromEntries(Object.entries(draftFilters).filter(([, value]) => value)),
    group_by: groupBy, secondary_group_by: secondaryGroupBy,
    chart: { metric, interval, compare_previous: compare },
  };

  function refresh() {
    if (attribution.failed) attribution.retry();
    setCursors([]);
    setRevision((value) => value + 1);
  }

  if (denial) return (
    <Card className="space-y-3 p-5">
      <div role="alert">
        <h1 className="text-lg font-semibold">Usage unavailable</h1>
        <p className="text-sm text-muted">{denial.error}</p>
      </div>
      <Button type="button" size="sm" variant="outline" onClick={reloadProjects}>Retry usage</Button>
    </Card>
  );

  return (
    <div className="mx-auto min-w-0 max-w-7xl space-y-5">
      <WorkspaceHeader title="Usage" actions={<>
          <Link className={buttonClass({ variant: "outline" })} to={withProject(withScope("/usage/rankings"), scope.project_id)}>
            Project rankings <ArrowUpRight className="h-4 w-4" aria-hidden />
          </Link>
          {canReadRequests && <Link className={buttonClass({ variant: "outline" })} to={performanceLink(scope)}>
            Provider performance <ArrowUpRight className="h-4 w-4" aria-hidden />
          </Link>}
          {canLinkRequests && current && <Link className={buttonClass({ variant: "outline" })} to={usageRequestsLink(scope, current)}>
            Matching requests <ArrowUpRight className="h-4 w-4" aria-hidden />
          </Link>}
          <Button type="button" variant="outline" className="size-control px-0 touch:size-control-touch" aria-label="Refresh usage" title="Refresh usage" onClick={refresh}>
            <RefreshCw className="h-4 w-4" aria-hidden />
          </Button>
      </>} />

      <UsageControls query={query} boundClient={boundClient} models={[...modelChoices].sort()} providers={providers}
        keyAttribution={attribution.usage} onChange={changeFilters} />
      <SavedUsageReports scope={scope} bound={Boolean(boundClient)} draft={draft} onApply={applySaved} />

      {current && <UsageSummary report={current} />}
      {canWatchBudget && <BudgetWatch scope={scope} clientFilter={client_ref} revision={revision}
        projectSettings={withScope("/projects/routing")} organizationSettings={withScope("/organization/routing-policy")} />}
      {current && comparisonFilters && <Button type="button" variant="outline" size="sm" aria-expanded={compare}
        aria-controls={compare ? comparisonId : undefined} onClick={() => setCompare((value) => !value)}>
        <CalendarRange className="h-4 w-4" aria-hidden /> {compare ? "Hide period comparison" : "Compare previous period"}
      </Button>}
      {compare && comparisonFilters && <>
        {current && <UsageComparison id={comparisonId} current={current} previous={comparison.result} window={comparisonFilters}
          onRetry={comparison.retry} requestLink={canLinkRequests ? (entry) => usageRequestsLink(scope, entry) : undefined} />}
        <UsageChangeDrivers scope={scope} query={query} previous={comparisonFilters} boundClient={boundClient}
          backoff={backoff} revision={revision} canLink={canLinkRequests} />
      </>}
      <div className="grid min-w-0 items-start gap-4 xl:grid-cols-[minmax(0,2.6fr)_minmax(15rem,1fr)]">
        {report && timeline.groups ? (
          <UsageTrend report={report} groups={timeline.groups} metric={metric} interval={interval} onMetric={setMetric} onInterval={setInterval}
            requestLink={canLinkRequests ? (window) => usageRequestsLink(scope, { ...report, window }) : undefined} />
        ) : (
          <Card className="grid min-h-64 place-items-center p-5 text-center">
            {chartError ? <div role="alert">
              <p className="font-semibold">Usage chart unavailable</p>
              <p className="mt-1 text-sm text-muted">{chartError}</p>
              <Button type="button" size="sm" variant="outline" className="mt-3 rounded-md" onClick={timelineRequest.retry}>Retry usage</Button>
            </div> : <p className="text-sm text-muted" role="status">Loading usage chart…</p>}
          </Card>
        )}
        <UsageModels result={modelActivity} report={current} model={query.model} onRetry={modelRequest.retry}
          onModel={(model) => changeFilters({ ...query, model })} />
      </div>

      {current && <>
        <ResponseCacheActivity scope={scope} filters={query} revision={revision} backoff={backoff} />
        <PromptCacheUsage report={current} /><UsageCharges report={current} />
      </>}
      <UsageBreakdown result={breakdown} groupBy={groupBy} secondaryGroupBy={secondaryGroupBy}
        page={cursors.length + 1} keyAttribution={attribution.usage}
        onGroup={(group) => {
          setGroupBy(group);
          if (group === secondaryGroupBy) setSecondaryGroupBy(undefined);
          setCursors([]);
        }}
        onSecondaryGroup={(group) => { setSecondaryGroupBy(group); setCursors([]); }}
        onPrevious={() => setCursors((pages) => pages.slice(0, -1))}
        onNext={(cursor) => setCursors((pages) => [...pages, cursor])}
        onDownload={downloadUsagePage} csvDownload={csvDownload}
        onRetry={breakdownRequest.retry} onKeyFilter={(api_key_ref) => changeFilters({ ...query, api_key_ref })}
        requestLink={canLinkRequests && ((groupBy !== "api_key" && secondaryGroupBy !== "api_key") || attribution.history)
          ? (entry, group) => usageRequestsLink(scope, entry, group) : undefined} />

      {current && <p className="text-xs text-muted">Usage is grouped by request acceptance. Updated {refreshedAt.format(new Date(current.as_of))} UTC.</p>}
      {canSettle && <SupplierSettlements scope={scope} onRecorded={refresh} />}
    </div>
  );
}

function dimensionKeys(report: UsageReport | undefined, dimension: UsageGroupBy) {
  if (report?.group_by === dimension) return report.groups.map((row) => row.key);
  if (report?.secondary_group_by === dimension) return report.groups.map((row) => row.secondary_key);
  return [];
}
