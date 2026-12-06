import { useId, useMemo, useState } from "react";
import { ChevronDown, RefreshCw } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { Button, Card } from "@/components/ui";
import { withProject, type ProjectScope } from "@/lib/gateway";
import { useOrg } from "@/lib/org";
import { providerLabel, type HistoryFilters, type Trace } from "@/surfaces/comparison/api";
import { ProjectStatus, useProject } from "@/surfaces/projects/ProjectScope";
import { sectionLinkClass, sectionNavClass } from "@/surfaces/dashboard/WorkspacePage";
import { InputAssetLibrary } from "./InputAssetLibrary";
import { ChatHistoryPanel } from "./ChatHistoryPanel";
import { RequestHistoryError } from "./RequestHistoryError";
import { RequestResult } from "./RequestResult";
import { catalogModelName } from "./modelOptions";
import { useRequestHistory } from "./useRequestHistory";

const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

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
  const filters = useMemo<HistoryFilters>(() => ({ status: "succeeded", client_ref: boundClient ?? undefined }), [boundClient]);
  const library = useRequestHistory(scope, filters);
  const [expanded, setExpanded] = useState<string>();
  const rows = library.rows.filter((row) => row.status === "succeeded" && row.upstream);
  const historyUrl = withProject(withScope("/requests"), scope.project_id);
  const paginated = library.page > 1 || Boolean(library.history?.next_after);

  return (
    <section aria-labelledby="request-library-title" className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id="request-library-title" className="font-display text-xl font-semibold">Generated results</h2>
        <Button type="button" variant="outline" size="sm" disabled={library.loading} onClick={library.refresh}>
          <RefreshCw className="h-4 w-4" aria-hidden /> Refresh
        </Button>
      </div>
      {library.error && <RequestHistoryError error={library.error} showingPrevious={Boolean(library.history)} onRetry={library.refresh} />}
      {library.loading && <p role="status" className="text-sm text-muted">Loading results…</p>}
      {!library.loading && !library.error && rows.length === 0 && (
        <p role="status" className="text-sm text-muted">{paginated ? "No generated results on this page." : "No generated results to show."}</p>
      )}
      {rows.length > 0 && (
        <ul aria-busy={library.loading} className="space-y-2">
          {rows.map((row) => <li key={row.id}>
            <ResultCard row={row} scope={scope} historyUrl={historyUrl} expanded={expanded === row.id}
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

function ResultCard({ row, scope, historyUrl, expanded, onToggle }: {
  row: Trace; scope: ProjectScope; historyUrl: string; expanded: boolean; onToggle: () => void;
}) {
  const panel = useId();
  return (
    <Card className="overflow-hidden">
      <button type="button" aria-expanded={expanded} aria-controls={panel} onClick={onToggle}
        className="flex w-full items-center justify-between gap-4 px-4 py-3 text-left hover:bg-surface2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-brand">
        <span className="min-w-0">
          <span className="block wrap-break-word text-sm font-semibold">{catalogModelName(row.model) ?? row.model}</span>
          <span className="block wrap-break-word text-xs text-muted">
            {providerLabel(row.provider)} · <time dateTime={row.created_at}>{dateFormat.format(new Date(row.created_at))}</time> · {row.id}
            {row.content_removed_at && " · Output unavailable"}
          </span>
        </span>
        <ChevronDown className={`h-4 w-4 shrink-0 ${expanded ? "rotate-180" : ""}`} aria-hidden />
      </button>
      <div id={panel} hidden={!expanded} className="space-y-3 border-t border-border p-4">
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
  const retained = <ChatHistoryPanel scope={scope} id={row.id} status={row.status} outputOnly
    fallback={<p role="status" className="text-sm text-muted">This result is no longer available.</p>} />;
  const expiresAt = row.upstream?.result_expires_at;
  return expiresAt ? <RequestResult scope={scope} id={row.id} expiresAt={expiresAt} autoLoad expiredFallback={retained} /> : retained;
}
