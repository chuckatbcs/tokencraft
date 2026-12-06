import { Link, NavLink, Outlet, useMatch } from "react-router-dom";
import { ArrowUpRight } from "lucide-react";
import { withProject } from "@/lib/gateway";
import { useOrg } from "@/lib/org";
import { useProject } from "@/surfaces/projects/ProjectScope";
import { WorkspaceHeader, sectionLinkClass, sectionNavClass } from "./WorkspacePage";

export default function GatewayRequestsLayout() {
  const { withScope } = useOrg();
  const { project, scope } = useProject();
  const history = useMatch("/dashboard/:accountId?/requests");

  return (
    <div className="mx-auto max-w-7xl space-y-5">
      <WorkspaceHeader title="Requests" actions={history && scope && project?.role !== "billing_viewer" && (
        <Link className="inline-flex min-h-8 items-center gap-1 text-sm font-medium text-muted hover:text-brand hover:underline"
          to={withProject("/routing", scope.project_id, scope.account_id)}>
          Routing diagnostics <ArrowUpRight className="h-3 w-3" aria-hidden />
        </Link>
      )} />
      <nav aria-label="Requests navigation" className={sectionNavClass}>
        <NavLink to={withProject(withScope("/requests"), project?.id)} end className={sectionLinkClass}>History</NavLink>
        {project && project.role !== "billing_viewer" && (
          <NavLink to={withProject(withScope("/requests/compare"), project.id)} end className={sectionLinkClass}>Compare</NavLink>
        )}
        {project?.role !== "billing_viewer" && (
          <NavLink to={withProject(withScope("/requests/sessions"), project?.id)} end className={sectionLinkClass}>Sessions</NavLink>
        )}
        {project && project.role !== "billing_viewer" && (
          <NavLink to={withProject(withScope("/requests/upstream"), project.id)} end className={sectionLinkClass}>Upstream Requests</NavLink>
        )}
        {project && project.role !== "billing_viewer" && (
          <NavLink to={withProject(withScope("/requests/routers"), project.id)} end className={sectionLinkClass}>Router activity</NavLink>
        )}
        {project?.role !== "billing_viewer" && (
          <NavLink to={withProject(withScope("/requests/library"), project?.id)} end className={sectionLinkClass}>Library</NavLink>
        )}
        {project && project.role !== "billing_viewer" && (
          <NavLink to={withProject(withScope("/requests/media"), project.id)} end className={sectionLinkClass}>Media comparison</NavLink>
        )}
        {project && project.role !== "billing_viewer" && (
          <NavLink to={withProject(withScope("/requests/videos"), project.id)} end className={sectionLinkClass}>Videos</NavLink>
        )}
        {project?.role !== "billing_viewer" && (
          <NavLink to={withProject(withScope("/requests/batches"), project?.id)} end className={sectionLinkClass}>Chat batches</NavLink>
        )}
        {project?.role === "admin" && (
          <NavLink to={withProject(withScope("/requests/exports"), project.id)} end className={sectionLinkClass}>Exports</NavLink>
        )}
        <NavLink to={withProject(withScope("/requests/generation"), project?.id)} end className={sectionLinkClass}>Generation jobs</NavLink>
      </nav>
      <Outlet />
    </div>
  );
}
