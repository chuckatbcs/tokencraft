import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useMatch } from "react-router-dom";
import { Plus } from "lucide-react";
import { Button, Input } from "@/components/ui";
import { errorMessage, withProject, type ProjectScope } from "@/lib/gateway";
import { useOrg } from "@/lib/org";
import { WorkspaceHeader, sectionLinkClass, sectionNavClass } from "@/surfaces/dashboard/WorkspacePage";
import { projectsApi, type Project } from "./api";
import { ProjectStatus, useProject } from "./ProjectScope";
import { ProjectGrants } from "./ProjectGrants";
import { ProjectCredentials } from "./ProjectCredentials";
import { ProjectManagementKeys } from "./ProjectManagementKeys";
import { ProjectInferenceApps } from "./ProjectInferenceApps";
import { ProjectWebhooks } from "./ProjectWebhooks";
import { ProjectRouting } from "./ProjectRouting";
import { ProjectRoutingGuardrails } from "./ProjectRoutingGuardrails";
import { ProjectPolicyPromotion } from "./ProjectPolicyPromotion";
import { ProjectPresets } from "./ProjectPresets";
import { ProjectClassifiers } from "./ProjectClassifiers";
import { ProjectClientBudgets } from "./ProjectClientBudgets";
import { PolicyInfo, ProjectDisclosure } from "./ProjectDisclosure";
import { ProjectProviderAccess } from "./providers/ProviderAccess";

const sections = [
  { id: "keys", label: "API keys", path: "/projects/keys" },
  { id: "management-keys", label: "Management keys", path: "/projects/management-keys" },
  { id: "inference-apps", label: "Inference apps", path: "/projects/inference-apps" },
  { id: "routing", label: "Routing and access", path: "/projects/routing" },
  { id: "providers", label: "Provider access", path: "/projects/providers" },
  { id: "presets", label: "Chat presets", path: "/projects/presets" },
  { id: "classifiers", label: "Request classifiers", path: "/projects/classifiers" },
] as const;
type ProjectView = (typeof sections)[number]["id"];

export default function Projects() {
  const { current } = useOrg();
  const { project, scope } = useProject();
  const canManage = current?.role === "owner" || current?.role === "admin";
  const { hash } = useLocation();
  const match = useMatch("/dashboard/:accountId?/projects/:section");
  const view = sections.find(({ id }) => id === match?.params.section?.toLowerCase())?.id
    ?? (hash === "#project-controls" ? "routing" : hash === "#project-providers" ? "providers" : "keys");

  return (
    <div className="mx-auto max-w-7xl space-y-5">
      <WorkspaceHeader title="Project settings"
        actions={canManage && <CreateProject key={current.account_id} accountId={current.account_id} />} />
      {!project || !scope ? <ProjectStatus /> : !canManage ? (
        <p className="text-sm text-muted">Organization owners and admins can manage project settings.</p>
      ) : <ProjectSettings key={`${scope.account_id}:${project.id}`} project={project} scope={scope} view={view} />}
    </div>
  );
}

function ProjectSettings({ view, scope, project }: { view: ProjectView; scope: ProjectScope; project: Project }) {
  const { withScope } = useOrg();
  const [routingVersion, setRoutingVersion] = useState(0);
  // Keep visited sections mounted so switching sections preserves edits and one-time tokens.
  const [visited, setVisited] = useState<ReadonlySet<ProjectView>>(() => new Set([view]));
  useEffect(() => {
    setVisited((sections) => sections.has(view) ? sections : new Set([...sections, view]));
  }, [view]);

  const panelClass = "min-w-0 scroll-mt-20 space-y-3 border border-border bg-surface p-4 sm:p-5";

  return (
    <div className="space-y-4">
      <nav aria-label="Project settings" className={sectionNavClass}>
        {sections.map(({ id, path, label }) => <Link key={id} to={withProject(withScope(path), project.id)}
          aria-current={view === id ? "page" : undefined} className={sectionLinkClass}>{label}</Link>)}
      </nav>
      {(view === "keys" || visited.has("keys")) && (
        <section id="project-keys" hidden={view !== "keys"} aria-labelledby="project-keys-title" className={panelClass}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id="project-keys-title" className="font-display text-xl font-semibold">Project API keys</h2>
            <Link to={withProject(withScope("/keys"), project.id)} className="text-sm font-medium text-brand hover:underline">Organization API keys</Link>
          </div>
          <ProjectCredentials scope={scope} isDefault={project.is_default} />
        </section>
      )}
      {view === "management-keys" && (
        <section aria-labelledby="project-management-keys-title" className={panelClass}>
          <ProjectManagementKeys scope={scope} />
        </section>
      )}
      {view === "inference-apps" && <section aria-labelledby="project-inference-apps-title" className={panelClass}>
        <ProjectInferenceApps scope={scope} />
      </section>}
      {(view === "routing" || visited.has("routing")) && (
        <section id="project-controls" hidden={view !== "routing"} aria-labelledby="project-controls-title" className={panelClass}>
          <h2 id="project-controls-title" className="font-display text-xl font-semibold">Routing and access</h2>
          <div className="space-y-2">
            <ProjectDisclosure title="Routing policy" description="Provider allowlist, route preferences, and limits" defer>
              <ProjectRouting key={routingVersion} scope={scope} />
            </ProjectDisclosure>
            <ProjectDisclosure title="Named routing guardrails" description="Reusable restrictions for service principals and API keys" defer>
              <ProjectRoutingGuardrails scope={scope} />
            </ProjectDisclosure>
            <ProjectDisclosure title="Promote routing preferences" description="Review changes from another project" defer>
              <ProjectPolicyPromotion scope={scope} targetName={project.name} onApplied={() => setRoutingVersion((value) => value + 1)} />
            </ProjectDisclosure>
            <ProjectDisclosure title="Per-client spending" description="Estimate caps by client and budget window" defer
              help={<PolicyInfo title="per-client spending" topic="policy-spending-capacity">
                A matching client budget applies in addition to the project and organization monthly budgets.
              </PolicyInfo>}>
              <ProjectClientBudgets scope={scope} />
            </ProjectDisclosure>
            {!project.is_default && <ProjectDisclosure title="Project access" description="People with access to this project" defer>
              <ProjectGrants scope={scope} />
            </ProjectDisclosure>}
            <ProjectDisclosure title="Delivery" description="Request and workflow webhooks, OpenTelemetry traces" defer>
              <ProjectWebhooks scope={scope} />
            </ProjectDisclosure>
          </div>
        </section>
      )}
      {(view === "providers" || visited.has("providers")) && (
        <div id="project-providers" hidden={view !== "providers"} className={panelClass}>
          <ProjectProviderAccess scope={scope} onSaved={() => setRoutingVersion((value) => value + 1)} />
        </div>
      )}
      {(view === "presets" || visited.has("presets")) && (
        <section hidden={view !== "presets"} aria-labelledby="project-presets-title" className={panelClass}>
          <ProjectPresets scope={scope} />
        </section>
      )}
      {(view === "classifiers" || visited.has("classifiers")) && (
        <section hidden={view !== "classifiers"} aria-labelledby="project-classifiers-title" className={panelClass}>
          <ProjectClassifiers scope={scope} />
        </section>
      )}
    </div>
  );
}

function CreateProject({ accountId }: { accountId: string }) {
  const { select, reload } = useProject();
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  async function create(event: FormEvent) {
    event.preventDefault();
    if (saving || !name.trim()) return;
    setSaving(true);
    setError("");
    try {
      const project = await projectsApi.create(accountId, name.trim());
      if (!mounted.current) return;
      dialog.current?.close();
      reload();
      select(project.id);
    } catch (error) {
      if (mounted.current) setError(errorMessage(error));
    } finally {
      if (mounted.current) setSaving(false);
    }
  }

  return (
    <>
      <Button type="button" variant="outline" aria-haspopup="dialog" aria-label="New project"
        className="shrink-0 rounded-md px-3" onClick={() => dialog.current?.showModal()}>
        <Plus className="h-4 w-4 text-brand" aria-hidden />
        New project
      </Button>
      <dialog ref={dialog} aria-labelledby={titleId}
        className="fixed inset-0 m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-sm overflow-y-auto rounded-xl border border-border bg-surface p-5 text-fg shadow-xl backdrop:bg-black/60 sm:p-6"
        onCancel={(event) => { if (saving) event.preventDefault(); }}
        onClose={() => { setName(""); setError(""); }}>
        <h2 id={titleId} className="font-display text-xl font-semibold">Create project</h2>
        <form className="mt-4 space-y-4" onSubmit={create}>
          <label className="block space-y-1.5 text-sm font-medium">Project name
            <Input value={name} maxLength={80} required disabled={saving} onChange={(event) => setName(event.target.value)} placeholder="e.g. Studio video" />
          </label>
          {error && <p className="text-sm text-rose-600 dark:text-rose-300" role="alert">{error}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" className="rounded-md" disabled={saving} onClick={() => dialog.current?.close()}>Cancel</Button>
            <Button type="submit" className="rounded-md" disabled={saving || !name.trim()}>{saving ? "Creating…" : "Create project"}</Button>
          </div>
        </form>
      </dialog>
    </>
  );
}
