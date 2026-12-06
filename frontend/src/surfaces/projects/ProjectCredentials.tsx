import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { KeyRound, Plus } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { Badge, Button, Checkbox, Input, Select } from "@/components/ui";
import { isDefiniteClientRejection } from "@/lib/api";
import type { ProjectScope } from "@/lib/gateway";
import { maxMonthlyBudget, parseDollarCap } from "@/lib/routing-policy";
import { BudgetAlertHistory } from "@/surfaces/dashboard/usage/BudgetAlertHistory";
import { keyScopes, projectsApi, type Credentials, type IssuedKey, type KeyScope } from "./api";
import { OneTimeSecret } from "./OneTimeSecret";
import { MonthlyBudgetEditor, budgetPeriods, type BudgetPeriod } from "./MonthlyBudgetEditor";
import { ProjectDisclosure } from "./ProjectDisclosure";
import { PrincipalGuardrailEditor } from "./PrincipalGuardrailEditor";

const lifetime = 90;
const keyRequestTimeoutMs = 15_000;
const date = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const scopeOptions = Object.keys(keyScopes) as KeyScope[];
const requestScopes: KeyScope[] = ["requests:submit", "requests:read"];

export function ProjectCredentials({ scope, isDefault }: { scope: ProjectScope; isDefault: boolean }) {
  const [params, setParams] = useSearchParams();
  const credentialId = params.get("credential_id");
  const editorId = useId();
  const [creating, setCreating] = useState(false);
  const [data, setData] = useState<Credentials>();
  const [revision, setRevision] = useState(0);
  const [error, setError] = useState("");
  const [readError, setReadError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);
  const [issued, setIssued] = useState<{ key: IssuedKey; name: string }>();
  const activeWrite = useRef<AbortController | null>(null);
  const { account_id, project_id } = scope;

  useEffect(() => () => activeWrite.current?.abort(), []);

  function refresh() {
    setReadError("");
    setRevision((value) => value + 1);
  }

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(keyRequestTimeoutMs)]);
    projectsApi.credentials({ account_id, project_id }, signal).then((value) => {
      if (!signal.aborted) setData(value);
    }).catch((failure) => {
      if (!controller.signal.aborted) {
        setReadError(isDefiniteClientRejection(failure, signal) ? failure.message : "Couldn’t load project keys.");
      }
    });
    return () => controller.abort();
  }, [account_id, project_id, revision]);

  async function change(action: (signal: AbortSignal) => Promise<void | IssuedKey>, message: string, issuedName?: string) {
    if (activeWrite.current || issued) return false;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(keyRequestTimeoutMs)]);
    activeWrite.current = controller;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      const key = await action(signal);
      if (issuedName) {
        if (!key || typeof key.token !== "string" || !key.token || !Number.isFinite(Date.parse(key.expires_at))) {
          throw new Error("Incomplete key issuance response");
        }
        setIssued({ key, name: issuedName });
      }
      setNotice(message);
      refresh();
      return true;
    } catch (failure) {
      if (controller.signal.aborted) return false;
      if (isDefiniteClientRejection(failure, signal)) {
        setError(failure.message);
      } else {
        setError("Couldn’t confirm the key change. Check the key list and token history before trying again.");
        refresh();
      }
      return false;
    } finally {
      activeWrite.current = null;
      setBusy(false);
    }
  }

  const disabled = busy || Boolean(issued);
  const attached = data?.principals.find((principal) => principal.id === data.attached_principal_id);
  const now = Date.now();
  const liveKeys = new Set<string>();
  const keyHistory = new Map<string, Credentials["keys"]>();
  for (const key of data?.keys ?? []) {
    const history = keyHistory.get(key.principal_id);
    if (history) history.push(key);
    else keyHistory.set(key.principal_id, [key]);
    if (!key.revoked_at && !key.lifetime_policy_blocked && Date.parse(key.expires_at) > now) liveKeys.add(key.principal_id);
  }
  const setupDefault = data && !attached && isDefault && !data.principals.some((principal) => !principal.revoked_at);
  const exact = credentialId ? data?.keys.find(key => key.id === credentialId) : undefined;
  const shownPrincipals = data?.principals.filter(principal => !credentialId || principal.id === exact?.principal_id);
  const defaultKey = () => change((signal) => projectsApi.createPrincipal(scope, {
    name: "Default",
    scopes: requestScopes,
    client_ref: null,
    expires_in_days: lifetime,
    bootstrap_default: true,
    attach: true,
  }, signal), "Default is attached to this project.", "Default");

  return (
    <div className="min-w-0 space-y-4">
      {credentialId && <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border px-3 py-2 text-sm">
        <p className="font-medium">Exact project token</p>
        <Button type="button" variant="ghost" size="sm" onClick={() => setParams(current => {
          const next = new URLSearchParams(current);
          next.delete("credential_id");
          return next;
        })}>Show all project keys</Button>
      </div>}
      {credentialId && <BudgetAlertHistory scope={scope} revision={String(revision)} credentialId={credentialId} />}
      {!credentialId && <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-surface2/45 p-3.5 sm:p-4">
        <div className="flex min-w-0 items-start gap-3">
          <span className="grid h-9 w-9 shrink-0 place-items-center rounded-lg border border-border bg-surface text-brand">
            <KeyRound className="h-4 w-4" aria-hidden />
          </span>
          <div className="min-w-0">
            <p className="text-xs font-medium text-muted">Attached key</p>
            <p className="mt-0.5 wrap-break-word font-semibold">{attached?.name ?? (setupDefault ? "Default" : data ? "No key attached" : readError ? "Keys unavailable" : "Loading…")}</p>
            {attached && <p className="mt-1 text-xs text-muted">{liveKeys.has(attached.id) ? attached.scopes.map((permission) => keyScopes[permission]).join(" · ") : "No active token. Rotate this key or attach another one."}</p>}
            {setupDefault && <p className="mt-1 text-xs text-muted">Issue the first key for the Default project.</p>}
          </div>
        </div>
        <div className="flex flex-wrap gap-2">
          {setupDefault && <Button type="button" size="sm" disabled={disabled} onClick={() => void defaultKey()}>Create Default key</Button>}
          <Button type="button" variant={setupDefault ? "ghost" : "outline"} size="sm" disabled={disabled || !data}
            aria-expanded={creating} aria-controls={editorId} onClick={() => setCreating((value) => !value)}>
            {!creating && <Plus size={15} aria-hidden />}
            {creating ? "Close form" : setupDefault ? "Create custom key" : "Create key"}
          </Button>
        </div>
      </div>}
      <div id={editorId} hidden={!creating}>
        {creating && !credentialId && <CreateKey disabled={disabled} onCreate={async (input) => {
          if (await change((signal) => projectsApi.createPrincipal(scope, input, signal),
            input.attach ? `${input.name} is attached to this project.` : `${input.name} was created.`, input.name)) {
            setCreating(false);
          }
        }} />}
      </div>
      {issued && <OneTimeSecret key={issued.key.id} label={`${issued.name} token`} noun="token" value={issued.key.token}
        metadata={`Expires ${date.format(new Date(issued.key.expires_at))}`} dismiss={() => setIssued(undefined)} />}
      {notice && <p role="status" className="text-sm text-muted">{notice}</p>}
      {error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{error}</p>}
      {readError && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{readError}</p>}
      {(error || readError) && <button type="button" className="text-sm text-muted underline" onClick={() => {
        setError("");
        refresh();
      }}>Refresh keys</button>}
      {data && credentialId && !shownPrincipals?.length && <p role="status" className="text-sm text-muted">This token is unavailable in the current project.</p>}
      {shownPrincipals && shownPrincipals.length > 0 && (
        <ul className="divide-y divide-border rounded-xl border border-border">
          {shownPrincipals.map((principal) => {
            const selected = attached?.id === principal.id;
            const tokens = (keyHistory.get(principal.id) ?? []).filter(key => !credentialId || key.id === credentialId);
            return (
              <li key={principal.id} className="space-y-3 p-3.5 sm:p-4">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <p className="wrap-break-word text-sm font-semibold">{principal.name}</p>
                      {selected && <Badge tone="brand">Attached</Badge>}
                      {principal.revoked_at && <Badge>Revoked</Badge>}
                    </div>
                    {principal.client_ref && <p className="mt-1 wrap-break-word text-xs text-muted">Client {principal.client_ref}</p>}
                    {!selected && <p className="mt-1 wrap-break-word text-xs text-muted">{principal.scopes.map((permission) => keyScopes[permission]).join(" · ")}</p>}
                  </div>
                  {!credentialId && !principal.revoked_at && <div className="flex flex-wrap gap-1.5">
                    {!selected && liveKeys.has(principal.id) && <Button type="button" variant="outline" size="sm" disabled={disabled}
                      onClick={() => void change((signal) => projectsApi.attachKey(scope, principal.id, signal), `${principal.name} is attached to this project.`)}>
                      Attach key
                    </Button>}
                    <Button type="button" variant="ghost" size="sm" disabled={disabled}
                      onClick={() => void change((signal) => projectsApi.rotateKey(scope, principal.id, lifetime, signal), "New token issued.", principal.name)}>
                      Issue another token
                    </Button>
                  </div>}
                </div>
                {!credentialId && !principal.revoked_at && <ProjectDisclosure title="Spending limit" description="Cap estimated spend across all tokens for this principal" defer>
                  <MonthlyBudgetEditor target="key" disabled={disabled}
                    path={`/v1/projects/${encodeURIComponent(scope.project_id)}/service-principals/${encodeURIComponent(principal.id)}/budget?${new URLSearchParams({ account_id: scope.account_id })}`} />
                </ProjectDisclosure>}
                {!credentialId && !principal.revoked_at && <ProjectDisclosure title="Routing guardrail" description="Constrain models, providers, and data handling" defer>
                  <PrincipalGuardrailEditor disabled={disabled}
                    path={`/v1/projects/${encodeURIComponent(scope.project_id)}/service-principals/${encodeURIComponent(principal.id)}/guardrail?${new URLSearchParams({ account_id: scope.account_id })}`} />
                </ProjectDisclosure>}
                <details key={credentialId ?? "all"} open={credentialId ? true : undefined} className="rounded-lg bg-surface2/45 p-2.5 text-xs text-muted">
                  <summary className="cursor-pointer font-medium">Token history and revocation</summary>
                  {principal.scopes.includes("usage:read") && liveKeys.has(principal.id) && <p className="mt-2">
                    <Link to="/docs/api/get/v1/key" className="font-medium text-brand hover:underline">Credential usage API</Link>
                  </p>}
                  <ul className="mt-2 divide-y divide-border">
                    {tokens.map((key) => {
                      const current = !principal.revoked_at && !key.revoked_at;
                      const active = current && Date.parse(key.expires_at) > now;
                      const budgetPath = `/v1/projects/${encodeURIComponent(scope.project_id)}/keys/${encodeURIComponent(key.id)}/budget?${new URLSearchParams({ account_id: scope.account_id })}`;
                      return (
                        <li key={key.id} className="space-y-2 py-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="wrap-anywhere">
                              <code className="font-medium text-fg">{key.key_prefix}…</code>{" · "}
                              {key.workload_binding && <span className="font-medium text-fg">Workload {key.workload_binding} · </span>}
                              {key.revoked_at ? "Revoked" : active ? "Expires" : "Expired"} {date.format(new Date(key.revoked_at ?? key.expires_at))}
                              {active && key.lifetime_policy_blocked && <span className="block text-xs text-muted">Blocked by lifetime policy</span>}
                            </span>
                            <div className="flex flex-wrap gap-1">
                              {current && !key.workload_binding && <Button type="button" variant="ghost" size="sm" disabled={disabled}
                                onClick={() => void change((signal) => projectsApi.rotateKey(scope, principal.id, lifetime, signal, key.id),
                                  "Replacement token issued.", principal.name)}>Rotate token</Button>}
                              {active && <Button type="button" variant="ghost" size="sm" disabled={disabled}
                                onClick={() => {
                                  if (window.confirm(`Revoke this token for ${principal.name}?`)) {
                                    void change((signal) => projectsApi.revokeKey(scope, key.id, signal), "Token revoked.");
                                  }
                                }}>Revoke token</Button>}
                            </div>
                          </div>
                          {active && (credentialId ? <div className="space-y-2 rounded-lg border border-border p-3">
                            <p className="font-medium text-fg">Exact token spending limit</p>
                            <MonthlyBudgetEditor target="credential" disabled={disabled} path={budgetPath} />
                          </div> : <ProjectDisclosure title="Token spending limit" description="Cap this token’s estimated spend" defer>
                            <MonthlyBudgetEditor target="credential" disabled={disabled}
                              path={budgetPath} />
                          </ProjectDisclosure>)}
                        </li>
                      );
                    })}
                  </ul>
                  {!credentialId && !principal.revoked_at && <Button type="button" variant="ghost" size="sm" disabled={disabled}
                    onClick={() => {
                      if (window.confirm(`Revoke every token for ${principal.name}?`)) {
                        void change((signal) => projectsApi.revokePrincipal(scope, principal.id, signal), `${principal.name} was revoked.`);
                      }
                    }}>Revoke all tokens</Button>}
                </details>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

type KeyInput = Parameters<typeof projectsApi.createPrincipal>[1];

function CreateKey({ disabled, onCreate }: { disabled: boolean; onCreate: (input: KeyInput) => Promise<void> }) {
  const [name, setName] = useState("");
  const [client, setClient] = useState("");
  const [expires, setExpires] = useState(String(lifetime));
  const [scopes, setScopes] = useState<KeyScope[]>(requestScopes);
  const [attach, setAttach] = useState(true);
  const [budget, setBudget] = useState("");
  const [period, setPeriod] = useState<BudgetPeriod>("monthly");
  const limit = parseDollarCap(budget, maxMonthlyBudget);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!name.trim() || !scopes.length || disabled || limit === undefined) return;
    await onCreate({ name: name.trim(), scopes, client_ref: client.trim() || null, expires_in_days: Number(expires), attach,
      ...(limit !== null && { budget: { limit_usd_nanos: limit, period } }),
    });
  }

  return (
    <form onSubmit={submit} className="rounded-xl border border-border bg-surface p-3.5 sm:p-4">
      <fieldset disabled={disabled} className="min-w-0 space-y-4">
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block min-w-0 space-y-1 text-sm font-medium">
            Key name
            <Input value={name} required maxLength={80} onChange={(event) => setName(event.target.value)} placeholder="e.g. Video worker" />
          </label>
          <label className="block min-w-0 space-y-1 text-sm font-medium">
            Client reference
            <Input value={client} maxLength={64} onChange={(event) => setClient(event.target.value)} placeholder="Optional" />
          </label>
          <label className="block min-w-0 space-y-1 text-sm font-medium">
            Expiration in days
            <Input type="number" min={1} max={365} required value={expires} onChange={(event) => setExpires(event.target.value)} />
          </label>
        </div>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="block min-w-0 space-y-1 text-sm font-medium">
            Token budget (USD)
            <Input value={budget} onChange={(event) => setBudget(event.target.value)} inputMode="decimal"
              aria-invalid={limit === undefined} maxLength={17} placeholder="Unlimited" />
          </label>
          <label className="block min-w-0 space-y-1 text-sm font-medium">
            Reset schedule
            <Select value={period} onValueChange={(value) => setPeriod(value as BudgetPeriod)} disabled={disabled || limit === null}>
              {Object.entries(budgetPeriods).map(([id, label]) => <option key={id} value={id}>{label}</option>)}
            </Select>
          </label>
        </div>
        {limit === undefined && <p role="alert" className="text-xs text-rose-600 dark:text-rose-300">
          Enter a budget from $0 to $1,000,000 with up to nine decimal places.
        </p>}
        <fieldset>
          <legend className="mb-2 text-sm font-medium">Permissions</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {scopeOptions.map((permission) => (
              <label key={permission} className="flex min-w-0 cursor-pointer items-start gap-2.5 rounded-lg border border-border p-2.5 text-sm has-checked:bg-brand/5">
                <Checkbox className="mt-0.5" checked={scopes.includes(permission)} onCheckedChange={(checked) => {
                  setScopes((items) => checked ? [...items, permission] : items.filter((item) => item !== permission));
                }} />
                <span>{keyScopes[permission]}
                  {permission === "requests:cancel" && <span className="block text-xs text-muted">Available before paid inference starts</span>}
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <label className="flex cursor-pointer items-center gap-2.5 text-sm">
          <Checkbox checked={attach} onCheckedChange={setAttach} />
          Attach as project key
        </label>
        <Button type="submit" disabled={!name.trim() || !scopes.length || limit === undefined}>Issue key</Button>
      </fieldset>
    </form>
  );
}
