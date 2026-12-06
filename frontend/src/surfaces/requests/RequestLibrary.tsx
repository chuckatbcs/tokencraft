import { useId, useMemo, useState } from "react";
import { ChevronDown, Grid2X2, List, RefreshCw } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { Button, Card, skeleton, ToggleChips } from "@/components/ui";
import { cn } from "@/lib/cn";
import { withProject, type ProjectScope } from "@/lib/gateway";
import { outputSettingsSummary } from "@/lib/operation";
import { useOrg } from "@/lib/org";
import { formatNanoUsd, providerLabel, type HistoryFilters, type Trace } from "@/surfaces/comparison/api";
import { ProjectStatus, useProject } from "@/surfaces/projects/ProjectScope";
import { sectionLinkClass, sectionNavClass } from "@/surfaces/dashboard/WorkspacePage";
import { InputAssetLibrary } from "./InputAssetLibrary";
import { ChatHistoryPanel } from "./ChatHistoryPanel";
import { createLibraryPreviewReader, LibraryThumbnail } from "./LibraryThumbnail";
import { RequestHistoryError } from "./RequestHistoryError";
import { RequestResult } from "./RequestResult";
import { catalogModelName } from "./modelOptions";
import { requestCost, requestCostLabels } from "./requestCost";
import { useRequestHistory } from "./useRequestHistory";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const countFormat = new Intl.NumberFormat();
const layouts = [
  { value: "grid", label: <><Grid2X2 className="size-4" aria-hidden /> Grid</> },
  { value: "list", label: <><List className="size-4" aria-hidden /> List</> },
] as const;
type Layout = typeof layouts[number]["value"];

export default function RequestLibrary() {
  const { project, scope } = useProject();
  const [params] = useSearchParams();
  if (!scope || !project) return <ProjectStatus />;
  if (project.role === "billing_viewer") return <p className="text-sm text-muted">Your billing viewer role can read usage for this project.</p>;
  const canManageInput = project.role === "admin" || project.role === "developer";
  const inputs = params.get("library_view") === "inputs";
  const viewLink = (showInput: boolean) => {
    const target = new URLSearchParams(params);
    if (showInput) target.set("library_view", "inputs");
    else target.delete("library_view");
    return `?${target}`;
  };
  const key = JSON.stringify([scope.account_id, scope.project_id, project.role, project.client_ref]);
  return <div className="space-y-4">
    {canManageInput && <nav aria-label="Library sections" className={sectionNavClass}>
      <Link to={viewLink(false)} className={sectionLinkClass} aria-current={!inputs ? "page" : undefined}>Results</Link>
      <Link to={viewLink(true)} className={sectionLinkClass} aria-current={inputs ? "page" : undefined}>Input assets</Link>
    </nav>}
    {inputs ? canManageInput ? <InputAssetLibrary key={key} scope={scope} boundClient={project.client_ref} />
      : <p className="text-sm text-muted">Input assets require permission to submit and read requests in this project.</p>
      : <Library key={key} scope={scope} boundClient={project.client_ref} />}
  </div>;
}

function Library({ scope, boundClient }: { scope: ProjectScope; boundClient: string | null }) {
  const { withScope } = useOrg();
  const [params, setParams] = useSearchParams();
  const filters = useMemo<HistoryFilters>(() => ({ status: "succeeded", client_ref: boundClient ?? undefined }), [boundClient]);
  const library = useRequestHistory(scope, filters);
  const [expanded, setExpanded] = useState<string>();
  const [previewRevision, setPreviewRevision] = useState(0);
  const { account_id, project_id } = scope;
  const readPreview = useMemo(() => createLibraryPreviewReader({ account_id, project_id }), [account_id, project_id]);
  const layout: Layout = params.get("layout") === "list" ? "list" : "grid";
  const grid = layout === "grid";
  const resultLayout = grid ? "grid items-start gap-list sm:grid-cols-2 xl:grid-cols-3" : "space-y-2";
  const rows = library.rows.filter((row) => row.status === "succeeded" && row.upstream);
  const historyUrl = withProject(withScope("/requests"), scope.project_id);
  const paginated = library.page > 1 || Boolean(library.history?.next_after);

  function setLayout(next: Layout) {
    const target = new URLSearchParams(params);
    if (next === "list") target.set("layout", next);
    else target.delete("layout");
    setParams(target, { replace: true });
  }

  function refresh() {
    setPreviewRevision((version) => version + 1);
    library.refresh();
  }

  return (
    <section aria-labelledby="request-library-title" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="request-library-title" className="font-display text-xl font-semibold">Generated results</h2>
        <div className="flex flex-wrap items-center gap-2">
          <ToggleChips label="Results layout" look="segmented" items={layouts} value={layout} onValueChange={setLayout} />
          <Button type="button" variant="outline" size="sm" disabled={library.loading} onClick={refresh}>
            <RefreshCw className="size-4" aria-hidden /> Refresh
          </Button>
        </div>
      </div>
      {library.error && <RequestHistoryError error={library.error} showingPrevious={Boolean(library.history)} onRetry={refresh} />}
      {library.loading && <div role="status">
        <span className="sr-only">Loading results…</span>
        {!rows.length && <div aria-hidden className={resultLayout}>
          {[1, 2, 3].map((index) => <Card key={index} className={cn(!grid && "flex items-center")}>
            <div className={cn(skeleton, grid ? "aspect-[16/10]" : "m-2 size-16 shrink-0 sm:size-20")} />
            <div className="flex-1 space-y-2 p-card">
              <div className={cn(skeleton, "h-4 w-2/3")} />
              <div className={cn(skeleton, "h-3 w-1/2")} />
            </div>
          </Card>)}
        </div>}
      </div>}
      {!library.loading && !library.error && rows.length === 0 && (
        <p role="status" className="text-sm text-muted">{paginated ? "No generated results on this page." : "No generated results to show."}</p>
      )}
      {rows.length > 0 && (
        <ul aria-label="Generated results" role="list" aria-busy={library.loading} className={resultLayout}>
          {rows.map((row) => <li key={row.id} className="min-w-0">
            <ResultCard row={row} scope={scope} historyUrl={historyUrl} expanded={expanded === row.id} grid={grid}
              readPreview={readPreview} previewRevision={previewRevision}
              onToggle={() => setExpanded(expanded === row.id ? undefined : row.id)} />
          </li>)}
        </ul>
      )}
      {paginated && (
        <nav aria-label="Library pages" className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" disabled={!library.hasNewer}
            onClick={() => { setExpanded(undefined); library.newer(); }}>Newer</Button>
          <span className="px-1 text-sm text-muted">Page {library.page}</span>
          <Button type="button" variant="outline" size="sm" disabled={!library.hasOlder}
            onClick={() => { setExpanded(undefined); library.older(); }}>Older</Button>
        </nav>
      )}
    </section>
  );
}

function ResultCard({ row, scope, historyUrl, expanded, grid, readPreview, previewRevision, onToggle }: {
  row: Trace; scope: ProjectScope; historyUrl: string; expanded: boolean; grid: boolean;
  readPreview: ReturnType<typeof createLibraryPreviewReader>; previewRevision: number; onToggle: () => void;
}) {
  const panel = useId();
  const model = catalogModelName(row.model) ?? row.model;
  const expiresAt = row.upstream?.result_expires_at;
  const applied = outputSettingsSummary(row.applied_output);
  const cost = requestCost(row);
  const input = row.upstream?.input_tokens ?? row.upstream?.image_usage?.input_tokens;
  const output = row.upstream?.output_tokens ?? row.upstream?.image_usage?.output_tokens;
  const usage = [input != null && `${countFormat.format(input)} in`, output != null && `${countFormat.format(output)} out`]
    .filter(Boolean).join(" · ");
  const metadata = [
    { label: "Applied output", value: applied },
    { label: "Tokens", value: usage },
    { label: requestCostLabels[cost.state], value: cost.amount != null ? formatNanoUsd(cost.amount) : undefined },
    { label: "Application", value: row.app_ref },
    { label: "Client", value: row.client_ref },
  ].filter(({ value }) => value);

  return (
    <Card className="h-full">
      <div className={cn(!grid && "flex items-start")}>
        <LibraryThumbnail key={`${previewRevision}-${expiresAt}-${row.content_removed_at}`} id={row.id}
          scope={scope} expiresAt={expiresAt} removed={Boolean(row.content_removed_at)} model={model} grid={grid} read={readPreview} />
        <div className="min-w-0 flex-1">
          <Button type="button" variant="ghost" aria-expanded={expanded} aria-controls={panel} onClick={onToggle}
            className="w-full justify-between gap-2 px-card py-3 text-left font-sans font-normal tracking-normal whitespace-normal text-fg normal-case aria-expanded:bg-active focus-visible:-outline-offset-2">
            <span className="min-w-0">
              <span className="block wrap-anywhere text-sm font-semibold">{model}</span>
              <span className="block text-xs text-muted">
                {providerLabel(row.provider)} · <time dateTime={row.created_at}>{dateFormat.format(new Date(row.created_at))}</time>
                {row.content_removed_at && " · Output unavailable"}
              </span>
            </span>
            <ChevronDown className={cn("size-4 shrink-0", expanded && "rotate-180")} aria-hidden />
          </Button>
          <p className="px-card pb-2 font-mono text-xs wrap-anywhere text-muted">{row.id}</p>
          {metadata.length > 0 && <dl className="flex flex-wrap gap-x-4 gap-y-2 px-card pb-card text-xs">
            {metadata.map(({ label, value }) => <div key={label} className="min-w-0">
              <dt className="text-muted">{label}</dt>
              <dd className="wrap-anywhere font-medium">{value}</dd>
            </div>)}
          </dl>}
        </div>
      </div>
      <div id={panel} hidden={!expanded} className="space-y-3 border-t border-border p-card">
        {expanded && <>
          <LibraryOutput key={row.upstream?.result_expires_at} row={row} scope={scope} />
          <Link className="text-sm font-medium text-brand hover:underline"
            to={`${historyUrl}&request_id=${encodeURIComponent(row.id)}`}>View request</Link>
        </>}
      </div>
    </Card>
  );
}

function LibraryOutput({ row, scope }: { row: Trace; scope: ProjectScope }) {
  if (row.content_removed_at) {
    return <p role="status" className="text-sm text-muted">The saved output expired or was removed.</p>;
  }
  const retained = <ChatHistoryPanel scope={scope} id={row.id} status={row.status} outputOnly previewImages
    fallback={<p role="status" className="text-sm text-muted">This result is no longer available.</p>} />;
  const expiresAt = row.upstream?.result_expires_at;
  return expiresAt ? <RequestResult scope={scope} id={row.id} expiresAt={expiresAt} autoLoad expiredFallback={retained} /> : retained;
}
