import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { Badge, Button, Checkbox, Input, Select } from "@/components/ui";
import { ApiError, isDefiniteClientRejection } from "@/lib/api";
import { useAuth } from "@/lib/auth";
import { errorMessage, type ProjectScope } from "@/lib/gateway";
import { keyScopes } from "./api";
import {
  clearManagementKeyIntent, managementClientReference, managementKeyScopes, managementKeysApi, managementKeyStorage,
  readManagementKeyIntent, stageManagementKey, validManagementKeyName, type ManagementAccess, type ManagementKey, type ManagementKeyInput,
  type ManagementPurpose, type ManagementScope, type PendingManagementKey,
} from "./managementKeysApi";
import { OneTimeSecret } from "./OneTimeSecret";

const timeout = 15_000;
const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const accessLabel: Record<ManagementAccess, string> = { read_only: "Read only", read_write: "Read and write" };
const purposeLabel: Record<ManagementPurpose, string> = { inference_credentials: "Inference credentials", chat_presets: "Chat presets" };

export function ProjectManagementKeys({ scope }: { scope: ProjectScope }) {
  const { user } = useAuth();
  const [params, setParams] = useSearchParams();
  const credential = params.get("credential_id") ?? undefined;
  if (!user) return <p role="status" className="text-sm text-muted">Loading administrator session…</p>;
  const storageKey = managementKeyStorage(user.id, scope);
  return <ManagementPanel key={JSON.stringify([storageKey, credential])} scope={scope} storageKey={storageKey} credential={credential}
    onClear={() => setParams(current => {
      const next = new URLSearchParams(current);
      next.delete("credential_id");
      return next;
    })} />;
}

function ManagementPanel({ scope, storageKey, credential, onClear }: {
  scope: ProjectScope; storageKey: string; credential?: string; onClear: () => void;
}) {
  const { account_id, project_id } = scope;
  const [creating, setCreating] = useState(false);
  const [pending, setPending] = useState(() => readManagementKeyIntent(storageKey));
  const [keys, setKeys] = useState<ManagementKey[]>();
  const [before, setBefore] = useState<string>();
  const [older, setOlder] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [readError, setReadError] = useState("");
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [issued, setIssued] = useState<{ key: ManagementKey; token: string }>();
  const [recovered, setRecovered] = useState<ManagementKey>();
  const [confirm, setConfirm] = useState<string>();
  const [working, setWorking] = useState<"create" | "revoke">();
  const active = useRef<AbortController | null>(null);
  const formId = useId();

  useEffect(() => () => active.current?.abort(), []);

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]);
    setReadError("");
    managementKeysApi.list({ account_id, project_id }, signal, before, credential).then((page) => {
      if (controller.signal.aborted) return;
      setKeys(page.keys);
      setOlder(page.next_before);
    }).catch((cause: unknown) => {
      if (!controller.signal.aborted) setReadError(errorMessage(cause));
    });
    return () => controller.abort();
  }, [account_id, project_id, revision, before, credential]);

  function firstPage() {
    setBefore(undefined);
    setRevision((value) => value + 1);
  }

  function dismissRecovery() {
    clearManagementKeyIntent(storageKey);
    setPending(undefined);
    setCreating(false);
    setError("");
    setNotice("Recovery dismissed. Review the key list before issuing a replacement.");
    firstPage();
  }

  function begin(action: "create" | "revoke") {
    if (active.current || issued) return;
    const controller = new AbortController();
    active.current = controller;
    setWorking(action);
    setError("");
    setNotice("");
    return controller;
  }

  function end(controller: AbortController) {
    if (active.current === controller) active.current = null;
    if (!controller.signal.aborted) setWorking(undefined);
  }

  async function issue(intent: PendingManagementKey) {
    const controller = begin("create");
    if (!controller) return;
    setRecovered(undefined);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]);
    try {
      const result = await managementKeysApi.create(scope, intent, signal);
      if (controller.signal.aborted) return;
      clearManagementKeyIntent(storageKey);
      setPending(undefined);
      setCreating(false);
      if (result.token) {
        setIssued({ key: result.key, token: result.token });
        setNotice(`${result.key.name} issued.`);
      } else {
        setRecovered(result.key);
      }
      firstPage();
    } catch (cause) {
      if (controller.signal.aborted) return;
      const rejected = isDefiniteClientRejection(cause, signal);
      if (rejected && [400, 422].includes(cause.status)) {
        clearManagementKeyIntent(storageKey);
        setPending(undefined);
      }
      setError(rejected ? cause.message : "Issuance is unconfirmed. Retry the original request to check its outcome.");
    } finally {
      end(controller);
    }
  }

  async function revoke(id: string) {
    const controller = begin("revoke");
    if (!controller) return;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(timeout)]);
    try {
      await managementKeysApi.revoke(scope, id, signal);
      if (controller.signal.aborted) return;
      setConfirm(undefined);
      if (recovered?.id === id) setRecovered(undefined);
      setNotice("Management key revoked.");
      firstPage();
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(cause instanceof ApiError && cause.status >= 400 && cause.status < 500
          ? cause.message : "Revocation is unconfirmed. Refresh the list or retry revocation.");
        firstPage();
      }
    } finally {
      end(controller);
    }
  }

  const disabled = Boolean(working || issued);
  return (
    <div className="min-w-0 space-y-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-2xl space-y-1">
          <h2 id="project-management-keys-title" className="font-display text-xl font-semibold">Management keys</h2>
          <p className="text-sm text-muted">Give scripts scoped access to inference credentials or project chat presets.</p>
        </div>
        {credential ? <Button type="button" variant="ghost" size="sm" onClick={onClear}>Show all management keys</Button>
          : <Button type="button" variant="outline" size="sm" aria-expanded={creating || Boolean(pending)}
          aria-controls={creating || pending ? formId : undefined} disabled={disabled || Boolean(pending) || !keys}
          onClick={() => setCreating(!creating)}>
          {creating ? "Close form" : "New management key"}
        </Button>}
      </div>
      {(creating || pending) && <div id={formId} className="rounded-lg border border-border bg-surface2/40 p-3 sm:p-4">
        {pending ? <div className="space-y-2">
          <p className="text-sm font-medium">Pending issuance · {pending.input.name}</p>
          <p className="text-xs text-muted">{purposeLabel[pending.input.purpose ?? "inference_credentials"]} · {accessLabel[pending.input.access]} · {pending.input.purpose === "chat_presets" ? "Project-wide" : pending.input.client_ref || "Unattributed"} · {pending.input.expires_in_days} days</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" disabled={disabled}
              onClick={() => void issue(pending)}>{working === "create" ? "Checking issuance…" : "Retry original issuance"}</Button>
            <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={dismissRecovery}>Dismiss recovery</Button>
          </div>
        </div> : <CreateManagementKey disabled={disabled} submit={(input) => {
          const intent = stageManagementKey(storageKey, input);
          setPending(intent);
          void issue(intent);
        }} />}
      </div>}
      {issued && <OneTimeSecret label={`${issued.key.name} management token`} noun="token" value={issued.token}
        metadata={`Expires ${date.format(new Date(issued.key.expires_at))}`} dismiss={() => setIssued(undefined)} />}
      {recovered && <div role="status" className="space-y-1 rounded-lg border border-border p-3 text-sm">
        <p className="font-medium">Issuance confirmed for {recovered.name}.</p>
        <p className="text-muted">If the original token is unavailable, revoke this key and issue a replacement.</p>
      </div>}
      {notice && <p role="status" className="text-sm text-muted">{notice}</p>}
      {error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{error}</p>}
      {readError ? <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
        {readError} <Button type="button" variant="outline" size="sm" onClick={firstPage}>Retry list</Button>
      </div> : !keys ? <p role="status" className="text-sm text-muted">Loading management keys…</p> :
        keys.length === 0 ? <p className="text-sm text-muted">{credential
          ? "This management credential is unavailable in the current project."
          : "No management keys issued for this project."}</p> : null}
      {keys && keys.length > 0 && <ul aria-label="Project management keys" className="divide-y divide-border rounded-lg border border-border">
        {keys.map((key) => {
          const state = key.revoked_at ? "Revoked" : Date.parse(key.expires_at) <= Date.now() ? "Expired" : "Active";
          return <li key={key.id} className="space-y-2 p-3 sm:p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="wrap-anywhere text-sm font-semibold">{key.name}</span>
                  <Badge tone={state === "Active" ? "green" : "muted"}>{state}</Badge>
                </div>
                <p className="wrap-anywhere text-sm text-muted">{purposeLabel[key.purpose]} · {accessLabel[key.access]} · {key.purpose === "chat_presets" ? "Project-wide" : key.client_ref ? `Client ${key.client_ref}` : "Unattributed"}</p>
                <p className="text-xs text-muted"><code>{key.key_prefix}…</code> · Expires <time dateTime={key.expires_at}>{date.format(new Date(key.expires_at))}</time></p>
              </div>
              {state === "Active" && confirm !== key.id && <Button type="button" variant="outline" size="sm" disabled={disabled}
                aria-label={`Revoke ${key.name}`} onClick={() => setConfirm(key.id)}>Revoke</Button>}
            </div>
            {key.allowed_scopes.length > 0 && <p className="text-xs text-muted">{key.allowed_scopes.map((permission) => keyScopes[permission]).join(" · ")}</p>}
            {confirm === key.id && state === "Active" && <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2">
              <p className="mr-auto text-sm">Revoke {key.name}? Scripts using this token will lose management access.</p>
              <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => setConfirm(undefined)}>Keep key</Button>
              <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => void revoke(key.id)}>
                {working === "revoke" ? "Revoking…" : "Confirm revocation"}
              </Button>
            </div>}
          </li>;
        })}
      </ul>}
      {(before || older) && <div className="flex gap-2">
        {before && <Button type="button" variant="outline" size="sm" onClick={firstPage}>Newest keys</Button>}
        {older && <Button type="button" variant="outline" size="sm" onClick={() => setBefore(older)}>Older keys</Button>}
      </div>}
      <p className="text-sm text-muted">Send the bearer token to <code>/v1/management/inference-keys</code> or <code>/v1/management/presets</code> according to its purpose. <Link to="/docs/api" className="text-brand hover:underline">API reference</Link></p>
    </div>
  );
}

function CreateManagementKey({ disabled, submit }: { disabled: boolean; submit: (input: ManagementKeyInput) => void }) {
  const [name, setName] = useState("");
  const [client, setClient] = useState("");
  const [access, setAccess] = useState<ManagementAccess>("read_only");
  const [purpose, setPurpose] = useState<ManagementPurpose>("inference_credentials");
  const [days, setDays] = useState("30");
  const [scopes, setScopes] = useState<ManagementScope[]>([]);
  const [issue, setIssue] = useState("");

  function create(event: FormEvent) {
    event.preventDefault();
    if (disabled) return;
    const label = name.trim();
    const presets = purpose === "chat_presets";
    const client_ref = presets ? undefined : client.trim() || undefined;
    const expiry = Number(days);
    if (!validManagementKeyName(label)
        || (client_ref !== undefined && !managementClientReference.test(client_ref))
        || !Number.isInteger(expiry) || expiry < 1 || expiry > 365) {
      setIssue("Enter a key name, an optional valid client reference, and a lifetime of 1 to 365 days.");
      return;
    }
    if (!presets && access === "read_write" && scopes.length === 0) {
      setIssue("Choose the inference permissions this key may delegate.");
      return;
    }
    setIssue("");
    submit({
      name: label, access, client_ref, expires_in_days: expiry,
      ...(presets && { purpose }),
      allowed_scopes: !presets && access === "read_write" ? managementKeyScopes.filter((permission) => scopes.includes(permission)) : [],
    });
  }

  return <form className="space-y-3" aria-label="Issue management key" onSubmit={create}>
    <fieldset disabled={disabled} className="grid gap-3 sm:grid-cols-2">
      <label className="space-y-1 text-sm font-medium">Key name
        <Input value={name} onChange={(event) => setName(event.target.value)} required maxLength={160} />
      </label>
      <label className="space-y-1 text-sm font-medium">Key purpose
        <Select aria-label="Key purpose" value={purpose} onValueChange={(value) => setPurpose(value as ManagementPurpose)}>
          <option value="inference_credentials">Inference credentials</option><option value="chat_presets">Chat presets</option>
        </Select>
      </label>
      <label className="space-y-1 text-sm font-medium">Management access
        <Select aria-label="Management access" value={access} onValueChange={(value) => setAccess(value as ManagementAccess)}>
          <option value="read_only">Read only</option><option value="read_write">Read and write</option>
        </Select>
      </label>
      {purpose === "inference_credentials" && <label className="space-y-1 text-sm font-medium">Client reference (optional)
        <Input value={client} onChange={(event) => setClient(event.target.value)} maxLength={64} />
        <span className="block text-xs font-normal text-muted">Leave blank to manage unattributed inference credentials.</span>
      </label>}
      <label className="space-y-1 text-sm font-medium">Expires in days
        <Input type="number" min={1} max={365} required value={days} onChange={(event) => setDays(event.target.value)} />
      </label>
    </fieldset>
    {purpose === "chat_presets" && <p className="text-sm text-muted">Access covers chat presets throughout this project.</p>}
    {purpose === "inference_credentials" && access === "read_write" && <fieldset disabled={disabled} className="space-y-2">
      <legend className="text-sm font-medium">Delegated inference permissions</legend>
      <div className="flex flex-wrap gap-3">
        {managementKeyScopes.map((permission) => <label key={permission} className="flex items-center gap-1.5 text-sm">
          <Checkbox checked={scopes.includes(permission)} onCheckedChange={(checked) => setScopes((values) =>
            checked ? [...new Set([...values, permission])] : values.filter((value) => value !== permission))} />
          {keyScopes[permission]}
        </label>)}
      </div>
    </fieldset>}
    {issue && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{issue}</p>}
    <Button type="submit" size="sm" disabled={disabled}>Issue management key</Button>
  </form>;
}
