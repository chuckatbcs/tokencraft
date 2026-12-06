import { useEffect, useRef, useState, type FormEvent } from "react";
import { Badge, Button, Input, Select, ToggleChips } from "@/components/ui";
import { isDefiniteClientRejection } from "@/lib/api";
import { errorMessage, gatewayRequest, type ProjectScope } from "@/lib/gateway";
import { projectsApi, type Credentials } from "./api";
import { guardrailDraft, guardrailInput, RoutingGuardrailFields, type Guardrail } from "./RoutingGuardrailFields";

type GuardrailView = {
  revision: number;
  guardrails: {
    definitions: Record<string, Guardrail>;
    assignments: Record<string, string>;
    key_assignments?: Record<string, string>;
  };
};

type Change =
  | { action: "save"; name: string; guardrail: Guardrail }
  | { action: "delete"; name: string }
  | { action: "assign"; principal_id: string; name: string }
  | { action: "unassign"; principal_id: string }
  | { action: "assign_key"; key_id: string; name: string }
  | { action: "unassign_key"; key_id: string };

type TargetKind = "principal" | "key";

function assignedName(view: GuardrailView, kind: TargetKind, id: string) {
  return (kind === "key" ? view.guardrails.key_assignments?.[id] : view.guardrails.assignments[id]) ?? "";
}

const requestTimeoutMs = 15_000;
const field = "block min-w-0 space-y-1 text-sm font-medium";

export function ProjectRoutingGuardrails({ scope }: { scope: ProjectScope }) {
  const path = `/v1/projects/${encodeURIComponent(scope.project_id)}/routing-guardrails?${new URLSearchParams({ account_id: scope.account_id })}`;
  const [view, setView] = useState<GuardrailView>();
  const [credentials, setCredentials] = useState<Credentials>({ principals: [], keys: [] });
  const [editing, setEditing] = useState("");
  const [name, setName] = useState("");
  const [draft, setDraft] = useState(() => guardrailDraft());
  const [kind, setKind] = useState<TargetKind>("principal");
  const [target, setTarget] = useState("");
  const [assignment, setAssignment] = useState("");
  const [busy, setBusy] = useState(false);
  const [reload, setReload] = useState(0);
  const [issue, setIssue] = useState("");
  const [notice, setNotice] = useState("");
  const lifetime = useRef<AbortController>(null);
  const definitions = new Map(Object.entries(view?.guardrails.definitions ?? {}));
  const assignments = [
    ...Object.entries(view?.guardrails.assignments ?? {}).map(([id, name]) => ({ id, name, kind: "principal" as const })),
    ...Object.entries(view?.guardrails.key_assignments ?? {}).map(([id, name]) => ({ id, name, kind: "key" as const })),
  ];
  const occupied = editing ? assignments.filter(({ name }) => name === editing).length : 0;
  const principalById = new Map(credentials.principals.map((entry) => [entry.id, entry]));
  const now = Date.now();
  const targets = [
    ...credentials.principals.map((entry) => ({
      id: entry.id, label: entry.name, note: entry.client_ref, kind: "principal" as const, state: entry.revoked_at ? "Revoked" : "",
    })),
    ...credentials.keys.map((key) => {
      const principal = principalById.get(key.principal_id);
      const state = key.revoked_at || principal?.revoked_at ? "Revoked" : !principal ? "Unavailable"
        : Date.parse(key.expires_at) <= now ? "Expired" : "";
      return { id: key.id, label: `${key.key_prefix}…`, note: principal?.name, kind: "key" as const, state };
    }),
  ];
  const byId = new Map(targets.map((entry) => [entry.id, entry]));
  const available = targets.filter((entry) => entry.kind === kind && !entry.state);
  const selectedTarget = available.some((entry) => entry.id === target);

  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    setView(undefined);
    setIssue("");
    setNotice("");
    setBusy(false);
    const deadline = AbortSignal.timeout(requestTimeoutMs);
    const signal = AbortSignal.any([controller.signal, deadline]);
    Promise.all([
      gatewayRequest<GuardrailView>(path, { signal, cache: "no-store" }),
      projectsApi.credentials(scope, signal),
    ]).then(([settings, inventory]) => {
      if (controller.signal.aborted) return;
      setView(settings);
      setCredentials(inventory);
      if (editing) {
        const saved = Object.hasOwn(settings.guardrails.definitions, editing)
          ? settings.guardrails.definitions[editing] : undefined;
        setDraft(guardrailDraft(saved));
        if (!saved) {
          setEditing("");
          setName("");
        }
      }
      setAssignment(assignedName(settings, kind, target));
    }).catch((error) => {
      if (!controller.signal.aborted) setIssue(deadline.aborted ? "Couldn’t load project guardrails in time." : errorMessage(error));
    });
    return () => controller.abort();
  }, [path, reload]);

  function edit(next: string) {
    setEditing(next);
    setName(next);
    setDraft(guardrailDraft(definitions.get(next)));
    setIssue("");
    setNotice("");
  }

  async function change(input: Change, confirmation: string) {
    const controller = lifetime.current;
    if (!view || busy || !controller) return;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(requestTimeoutMs)]);
    setBusy(true);
    setNotice("");
    setIssue("");
    try {
      const result = await gatewayRequest<GuardrailView>(path, { method: "PUT", signal,
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expected_revision: view.revision, change: input }),
      });
      if (controller.signal.aborted) return;
      setView(result);
      setNotice(confirmation);
      if (input.action === "save") {
        setEditing(input.name);
        setDraft(guardrailDraft(result.guardrails.definitions[input.name]));
      } else if (input.action === "delete") {
        setEditing("");
        setName("");
        setDraft(guardrailDraft());
      }
      setAssignment(assignedName(result, kind, target));
    } catch (error) {
      if (!controller.signal.aborted) setIssue(isDefiniteClientRejection(error, signal)
        ? errorMessage(error) : "Couldn’t confirm the guardrail change. Reload to see the current revision.");
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const id = editing || name.trim();
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || id.length > 48) {
      setIssue("Use 1 to 48 lowercase letters, digits, and single hyphens.");
      return;
    }
    if (!editing && definitions.has(id)) {
      setIssue("This name is already in use. Select it to edit its rules.");
      return;
    }
    const guardrail = guardrailInput(draft, definitions.get(editing));
    if (typeof guardrail === "string") {
      setIssue(guardrail);
      return;
    }
    void change({ action: "save", name: id, guardrail }, `Guardrail ${id} saved.`);
  }

  return <div className="space-y-4 text-sm">
    {!view && !issue && <p role="status" className="text-muted">Loading project guardrails…</p>}
    {view && <>
      <div className="flex flex-wrap items-start justify-between gap-2 text-muted">
        <p className="max-w-prose">Assign reusable routing rules to service principals and exact project API credentials. Each request must satisfy all its applicable rules.</p>
        <Badge>Routing revision {view.revision}</Badge>
      </div>
      <form aria-label="Named guardrail rules" className="space-y-3 rounded-lg border border-border p-3 sm:p-4" onSubmit={save}>
        <label className={field}>Named guardrail
          <Select value={editing} disabled={busy} onValueChange={edit}>
            <option value="">Create a guardrail</option>
            {[...definitions.keys()].map((id) => <option key={id} value={id}>{id}</option>)}
          </Select>
        </label>
        {!editing && <label className={field}>Guardrail name
          <Input value={name} disabled={busy} maxLength={48} required autoComplete="off" placeholder="e.g. limited-retention"
            onChange={(event) => setName(event.target.value)} />
        </label>}
        <RoutingGuardrailFields value={draft} disabled={busy} onChange={setDraft} />
        {occupied > 0 && <p className="text-xs text-muted">Saving updates {occupied} {occupied === 1 ? "assignment" : "assignments"}.</p>}
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm" disabled={busy}>Save named guardrail</Button>
          {editing && <Button type="button" size="sm" variant="outline" disabled={busy || occupied > 0}
            onClick={() => void change({ action: "delete", name: editing }, `Guardrail ${editing} deleted.`)}>Delete guardrail</Button>}
        </div>
      </form>
      <form aria-label="Guardrail assignment" className="space-y-3" onSubmit={(event) => {
        event.preventDefault();
        if (!selectedTarget || !assignment) return;
        const input = kind === "key" ? { action: "assign_key" as const, key_id: target, name: assignment }
          : { action: "assign" as const, principal_id: target, name: assignment };
        void change(input, "Guardrail assigned.");
      }}>
        <h3 className="font-semibold">Guardrail assignments</h3>
        <ToggleChips label="Assignment type" look="segmented" value={kind}
          items={[{ value: "principal", label: "Service principal", disabled: busy }, { value: "key", label: "Exact API credential", disabled: busy }]}
          onValueChange={(value) => {
            setKind(value === "key" ? "key" : "principal");
            setTarget("");
            setAssignment("");
          }} />
        {kind === "key" && <p className="text-xs text-muted">Rotating a selected key copies its assignment. Issuing an independent key starts without an exact assignment.</p>}
        {!available.length ? <p className="text-muted">{kind === "key" ? "There are no active project API credentials to assign."
          : "Create a service principal under API keys to assign a guardrail."}</p>
          : !definitions.size ? <p className="text-muted">Save a named guardrail to make an assignment.</p>
          : <div className="grid items-end gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
            <label className={field}>{kind === "key" ? "API credential" : "Service principal"}
              <Select value={selectedTarget ? target : ""} disabled={busy} onValueChange={(id) => {
                setTarget(id);
                setAssignment(assignedName(view, kind, id));
              }}>
                <option value="">{kind === "key" ? "Select a key" : "Select a principal"}</option>
                {available.map((entry) => <option key={entry.id} value={entry.id}>
                  {entry.label}{entry.note && ` · ${entry.note}`}
                </option>)}
              </Select>
            </label>
            <label className={field}>Assign guardrail
              <Select value={assignment} disabled={!selectedTarget || busy} onValueChange={setAssignment}>
                <option value="">Select a guardrail</option>
                {[...definitions.keys()].map((id) => <option key={id} value={id}>{id}</option>)}
              </Select>
            </label>
            <Button type="submit" size="sm" disabled={!selectedTarget || !assignment || busy}>Assign</Button>
          </div>}
      </form>
      {assignments.length > 0 && <ul aria-label="Current guardrail assignments" className="divide-y divide-border rounded-lg border border-border">
        {assignments.map(({ id, name: assigned, kind: assignedKind }) => {
          const entry = byId.get(id);
          const label = entry?.label ?? id;
          const state = entry?.state ?? "Unavailable";
          return <li key={id} className="flex flex-wrap items-center justify-between gap-2 p-3">
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="wrap-anywhere font-medium">{label}</span>
                {assignedKind === "key" && <Badge>Exact key</Badge>}
                {state && <Badge>{state}</Badge>}
              </div>
              <p className="wrap-anywhere text-xs text-muted">{assigned}</p>
              {assignedKind === "key" && entry && <p className="wrap-anywhere text-xs text-muted">{entry.note} · <code>{id}</code></p>}
            </div>
            <Button type="button" size="sm" variant="outline" disabled={busy} aria-label={`Unassign ${label}`}
              onClick={() => void change(assignedKind === "key" ? { action: "unassign_key", key_id: id }
                : { action: "unassign", principal_id: id }, "Guardrail unassigned.")}>Unassign</Button>
          </li>;
        })}
      </ul>}
    </>}
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setReload((value) => value + 1)}>
        Reload guardrails
      </Button>
      {issue && <p role="alert" className="text-rose-600 dark:text-rose-300">{issue}</p>}
      {notice && <p role="status" className="text-muted">{notice}</p>}
    </div>
  </div>;
}
