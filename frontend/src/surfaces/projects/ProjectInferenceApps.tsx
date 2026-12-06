import { useEffect, useRef, useState, type FormEvent } from "react";
import { Button, Input } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { errorMessage, gatewayRequest, withProject, type ProjectScope } from "@/lib/gateway";

const permissions = {
  "requests:submit": "Submit inference",
  "requests:read": "Read requests and outputs",
  "requests:cancel": "Cancel requests",
  "usage:read": "Read usage",
} as const;
type Permission = keyof typeof permissions;
type App = {
  client_id: string;
  name: string;
  redirect_uri: string;
  client_ref: string | null;
  scopes: Permission[];
  key_ttl_hours: number;
  revoked_at: string | null;
};
type Page = { apps: App[]; next_after: string | null };
const field = "block space-y-1 text-sm font-medium";

export function ProjectInferenceApps({ scope }: { scope: ProjectScope }) {
  const [page, setPage] = useState<Page>();
  const [after, setAfter] = useState<string>();
  const [revision, setRevision] = useState(0);
  const [unavailable, setUnavailable] = useState(false);
  const [issue, setIssue] = useState("");
  const [notice, setNotice] = useState("");
  const [confirm, setConfirm] = useState<string>();
  const [busy, setBusy] = useState(false);
  const mutation = useRef<AbortController | null>(null);
  const base = `/v1/projects/${encodeURIComponent(scope.project_id)}/inference-apps`;
  const path = withProject(base, undefined, scope.account_id);

  useEffect(() => () => mutation.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    gatewayRequest<Page>(path + (after ? `&after=${encodeURIComponent(after)}` : ""), {
      signal: controller.signal, cache: "no-store", redirect: "error",
    }).then((value) => {
      if (controller.signal.aborted) return;
      setPage(value);
      setUnavailable(false);
      setIssue("");
    }).catch((error) => {
      if (controller.signal.aborted) return;
      setPage(undefined);
      if (error instanceof ApiError && error.status === 404) setUnavailable(true);
      else setIssue(errorMessage(error));
    });
    return () => controller.abort();
  }, [after, path, revision]);

  async function change<T>(path: string, init: RequestInit, onSuccess: (result: T) => string) {
    if (mutation.current) return;
    const controller = new AbortController();
    mutation.current = controller;
    setIssue("");
    setNotice("");
    setBusy(true);
    try {
      const result = await gatewayRequest<T>(path, { ...init, signal: controller.signal, cache: "no-store", redirect: "error" });
      if (!controller.signal.aborted) {
        setNotice(onSuccess(result));
        setRevision((value) => value + 1);
      }
    } catch (error) {
      if (!controller.signal.aborted) setIssue(errorMessage(error));
    } finally {
      if (!controller.signal.aborted) setBusy(false);
      if (mutation.current === controller) mutation.current = null;
    }
  }

  function register(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const body = new FormData(form);
    void change<App>(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({
      name: String(body.get("name")).trim(), redirect_uri: String(body.get("redirect_uri")).trim(),
      client_ref: String(body.get("client_ref")).trim() || null, key_ttl_hours: Number(body.get("key_ttl_hours")),
      scopes: ["requests:submit", ...body.getAll("scope")],
    }) }, (app) => {
      form.reset();
      setAfter(undefined);
      return `Inference app registered. Client ID ${app.client_id}`;
    });
  }

  function revoke(id: string) {
    const target = withProject(`${base}/${encodeURIComponent(id)}`, undefined, scope.account_id);
    void change<void>(target, { method: "DELETE" }, () => {
      setConfirm(undefined);
      return "Inference app revoked.";
    });
  }

  function openPage(cursor?: string) {
    setPage(undefined);
    setAfter(cursor);
  }

  return <>
    <h2 id="project-inference-apps-title" className="font-display text-xl font-semibold">Inference apps</h2>
    <p className="text-sm text-muted">Register an app to request consent for a project key with fixed permissions and a limited lifetime.</p>
    {issue && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{issue}</p>}
    {notice && <p role="status" className="wrap-anywhere text-sm text-muted">{notice}</p>}
    {unavailable && <p className="text-sm text-muted">Inference app authorization is unavailable for this project.</p>}
    {!page && !issue && !unavailable && <p role="status" className="text-sm text-muted">Loading inference apps…</p>}
    {page && <>
      {page.apps.length ? <ul className="divide-y divide-border rounded-lg border border-border">
        {page.apps.map((app) => <li key={app.client_id} className="space-y-2 p-3 text-sm">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h3 className="wrap-anywhere font-semibold">{app.name}</h3>
            {app.revoked_at ? <span className="text-muted">Revoked</span> :
              <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setConfirm(app.client_id)}>Revoke app</Button>}
          </div>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-xs">
            <dt className="text-muted">Client ID</dt><dd className="wrap-anywhere font-mono">{app.client_id}</dd>
            <dt className="text-muted">Callback</dt><dd className="wrap-anywhere">{app.redirect_uri}</dd>
            <dt className="text-muted">Client reference</dt><dd className="wrap-anywhere">{app.client_ref ?? "Unattributed"}</dd>
            <dt className="text-muted">Lifetime</dt><dd>{app.key_ttl_hours} hours</dd>
            <dt className="text-muted">Permissions</dt><dd>{app.scopes.map((permission) => permissions[permission]).join(", ")}</dd>
          </dl>
          {confirm === app.client_id && !app.revoked_at && <div className="flex flex-wrap items-center gap-2">
            <p className="text-xs text-muted">Revoke this registration and its issued keys?</p>
            <Button type="button" size="sm" disabled={busy} onClick={() => revoke(app.client_id)}>Confirm revocation</Button>
            <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm(undefined)}>Cancel</Button>
          </div>}
        </li>)}
      </ul> : <p className="text-sm text-muted">No inference apps registered.</p>}
      {(after || page.next_after) && <div className="flex flex-wrap gap-2">
        {after && <Button size="sm" variant="outline" onClick={() => openPage()}>First page</Button>}
        {page.next_after && <Button size="sm" variant="outline" onClick={() => openPage(page.next_after ?? undefined)}>More apps</Button>}
      </div>}
      <form className="space-y-3 border-t border-border pt-3" onSubmit={register}>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className={field}>App name<Input name="name" maxLength={80} required /></label>
          <label className={field}>Key lifetime (hours)<Input name="key_ttl_hours" type="number" min={1} max={720} defaultValue={24} required /></label>
          <label className={`${field} sm:col-span-2`}>Exact callback URL
            <Input name="redirect_uri" type="url" maxLength={1024} placeholder="https://app.example/oauth/callback" required />
          </label>
          <label className={field}>Client reference
            <Input name="client_ref" maxLength={64} pattern={"[A-Za-z0-9][A-Za-z0-9_.:\\-]{0,63}"} />
          </label>
        </div>
        <fieldset className="space-y-1 text-sm">
          <legend className="font-semibold">Permissions</legend>
          <p>Submit inference <span className="text-xs text-muted">(required)</span></p>
          {(Object.entries(permissions) as [Permission, string][]).filter(([permission]) => permission !== "requests:submit")
            .map(([permission, label]) => <label key={permission} className="flex items-center gap-2">
              <input type="checkbox" name="scope" value={permission} /> {label}
            </label>)}
        </fieldset>
        <Button type="submit" disabled={busy}>Register inference app</Button>
      </form>
    </>}
  </>;
}
