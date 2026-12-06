import { Link } from "react-router-dom";
import { buttonClass } from "@/components/ui";
import { DispatchControls } from "./DispatchControls";
import { useOrg } from "@/lib/org";
import { ProviderManagement } from "@/surfaces/projects/providers/ProviderManagement";
import { ProjectProviderKeys } from "@/surfaces/projects/ProjectProviderKeys";
import { WorkspaceHeader } from "./WorkspacePage";
import { ProjectDisclosure } from "@/surfaces/projects/ProjectDisclosure";
import { useProject } from "@/surfaces/projects/ProjectScope";
import { providerDirectoryLink } from "@/surfaces/projects/providers/providerDirectoryData";

export default function Providers() {
  const { current } = useOrg();
  const { projects, project, scope: projectScope } = useProject();
  if (!current) return <div className="mx-auto max-w-7xl space-y-5"><WorkspaceHeader title="Providers" />
    <p className="text-sm text-muted">Choose an organization to manage providers.</p>
  </div>;

  const scope = { account_id: current.account_id };
  const canManage = current.role === "owner" || current.role === "admin";

  return (
    <div className="mx-auto max-w-7xl space-y-5">
      <WorkspaceHeader title="Providers" actions={projectScope && (project?.role === "admin" || project?.role === "developer") &&
        <Link className={buttonClass({ variant: "outline" })} to={providerDirectoryLink(projectScope)}>Provider data handling</Link>} />
      {canManage ? (
        <div key={current.account_id} className="space-y-3">
          <ProviderManagement scope={scope} projects={projects}>
            <ProjectDisclosure title="Provider credentials" description="Organization defaults" defer>
              <ProjectProviderKeys scope={scope} />
            </ProjectDisclosure>
          </ProviderManagement>
          <ProjectDisclosure title="Dispatch policy" description="Pause a provider or an exact offer" defer>
            <DispatchControls accountId={scope.account_id} projects={projects} />
          </ProjectDisclosure>
        </div>
      ) : <p className="text-sm text-muted">Organization owners and admins can manage providers.</p>}
    </div>
  );
}
