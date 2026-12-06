import { useEffect, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { Badge, Button, Card, Input, Select } from "@/components/ui";
import { errorMessage, gatewayRequest } from "@/lib/gateway";
import { useAuth } from "@/lib/auth";
import { useOrg } from "@/lib/org";
import { dollarText } from "@/lib/routing-policy";
import { useProject } from "@/surfaces/projects/ProjectScope";
import { OrganizationKeyLifetime } from "./OrganizationKeyLifetime";
import { OrganizationKeyNetworks } from "./OrganizationKeyNetworks";
import { WorkspaceHeader } from "./WorkspacePage";
import { credentialAlertsAnchor } from "./usage/BudgetAlertHistory";

type Kind = "account" | "project" | "management";
type Status = "active" | "expired" | "revoked";
type Review = "" | "older_observation" | "no_activity_evidence" | "expiring" | "no_expiry" | "no_budget" | "lifetime_blocked";
type Credential = {
  id: string;
  kind: Kind;
  status: Status;
  label: string;
  key_prefix: string;
  project_id: string | null;
  project_name: string | null;
  client_ref: string | null;
  management_purpose: "inference_credentials" | "chat_presets" | null;
  management_access: "read_write" | "read_only" | null;
  created_at: string;
  expires_at: string | null;
  revoked_at: string | null;
  principal_revoked_at: string | null;
  lifetime_policy_blocked?: boolean;
  activity_source: "account_key_stamp" | "gateway_admission" | "management_operation_stamp" | "unavailable";
  activity_recency?: "observed_recently" | "older_observation" | "no_evidence";
  last_activity_at: string | null;
  budget: { revision: number; period: "daily" | "weekly" | "monthly" | "lifetime"; limit_usd_nanos: number | null } | null;
};
type Page = { credentials: Credential[]; next_before: string | null; as_of?: string; inactive_before?: string; expiry_review_through?: string };
type Filters = {
  kind: "" | Kind;
  project_id: string;
  status: "" | Status;
  expires_before: string;
  has_budget: "" | "true" | "false";
  review: Review;
  inactivity_days: string;
  expiry_days: string;
};
const defaultFilters: Filters = { kind: "", project_id: "", status: "", expires_before: "", has_budget: "", review: "", inactivity_days: "", expiry_days: "" };
const kindLabels: Record<Kind, string> = { account: "Organization key", project: "Project inference key", management: "Management key" };
const statusLabels: Record<Status, string> = { active: "Active", expired: "Expired", revoked: "Revoked" };
const dateTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });
const linkClass = "text-sm font-medium text-brand hover:underline";
const fieldClass = "block min-w-0 space-y-1 text-xs font-medium text-muted";
const reviewChoices = [
  ["", "All credentials"],
  ["older_observation", "Older activity observed"],
  ["no_activity_evidence", "No activity evidence"],
  ["expiring", "Expiring soon"],
  ["no_expiry", "No expiry"],
  ["no_budget", "No exact-key cap"],
  ["lifetime_blocked", "Blocked by lifetime policy"],
] as const;
const activitySources: Record<Credential["activity_source"], string> = {
  account_key_stamp: "Best-effort key stamp",
  gateway_admission: "Exact-key gateway admission",
  management_operation_stamp: "Successful management operation · best-effort stamp",
  unavailable: "Activity unavailable",
};

export default function CredentialInventory() {
  const { user } = useAuth();
  const { current, loading, withScope } = useOrg();
  return (
    <div className="mx-auto max-w-7xl space-y-5">
      <WorkspaceHeader title="Credential inventory"
        description="Review key expiry, observed activity, and exact-key budget coverage across this organization."
        actions={<Link to={withScope("/keys")} className={linkClass}>Organization API keys</Link>} />
      {loading ? <p role="status" className="text-sm text-muted">Loading organization…</p>
        : user && current && (current.role === "owner" || current.role === "admin")
          ? <Inventory key={`${user.id}/${current.account_id}`} account={current.account_id} />
          : <p className="text-sm text-muted">A direct organization owner or administrator session is required.</p>}
    </div>
  );
}

function Inventory({ account }: { account: string }) {
  const { projects } = useProject();
  const [filters, setFilters] = useState(defaultFilters);
  const [cursors, setCursors] = useState<(string | null)[]>([null]);
  const [refresh, setRefresh] = useState(0);
  const [result, setResult] = useState<{ key: string; page?: Page; error?: string }>();
  const [inactivityDraft, setInactivityDraft] = useState("90");
  const [expiryDraft, setExpiryDraft] = useState("30");
  const parameters = new URLSearchParams(Object.entries(filters).filter(([, value]) => value !== ""));
  const before = cursors.at(-1);
  if (before) parameters.set("before", before);
  const path = `/v1/organizations/${encodeURIComponent(account)}/credential-inventory?${parameters}`;
  const requestKey = `${path}#${refresh}`;
  const current = result?.key === requestKey ? result : undefined;

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8_000)]);
    gatewayRequest<Page>(path, { cache: "no-store", redirect: "error", signal }).then((page) => {
      signal.throwIfAborted();
      if (!Array.isArray(page?.credentials) || (page.next_before !== null && typeof page.next_before !== "string")) {
        throw new Error("Invalid credential inventory page.");
      }
      setResult({ key: requestKey, page });
    }).catch((error) => {
      if (!controller.signal.aborted) setResult({ key: requestKey, error: errorMessage(error) });
    });
    return () => controller.abort();
  }, [path, requestKey]);

  function change<K extends keyof Filters>(key: K, value: Filters[K]) {
    setCursors([null]);
    setFilters((current) => ({ ...current, [key]: value }));
  }

  function review(value: Review) {
    setCursors([null]);
    setFilters(current => ({ ...current, review: value, status: value ? "active" : current.review ? "" : current.status }));
  }

  function applyWindows(event: FormEvent) {
    event.preventDefault();
    const valid = (value: string) => /^\d{1,3}$/.test(value) && Number(value) >= 1 && Number(value) <= 365;
    if (!valid(inactivityDraft) || !valid(expiryDraft)) return;
    setCursors([null]);
    setFilters(current => ({ ...current, inactivity_days: String(Number(inactivityDraft)), expiry_days: String(Number(expiryDraft)) }));
  }

  return (
    <div className="space-y-4">
      <OrganizationKeyLifetime account={account} onSaved={() => {
        setCursors([null]);
        setRefresh((value) => value + 1);
      }} />
      <OrganizationKeyNetworks account={account} />
      <Card className="space-y-3 p-4">
        <h2 className="font-display font-semibold">Review active credential safety</h2>
        <div role="group" aria-label="Credential safety review" className="flex flex-wrap gap-2">
          {reviewChoices.map(([value, label]) => <Button key={value} type="button" size="sm"
            variant={filters.review === value ? "secondary" : "outline"} aria-pressed={filters.review === value}
            onClick={() => review(value)}>{label}</Button>)}
        </div>
        <form aria-label="Credential review windows" className="flex flex-wrap items-end gap-2" onSubmit={applyWindows}>
          <label className={`${fieldClass} w-35`}>Inactivity window (days)
            <Input type="number" required min={1} max={365} value={inactivityDraft} onChange={event => setInactivityDraft(event.target.value)} />
          </label>
          <label className={`${fieldClass} w-35`}>Expiry window (days)
            <Input type="number" required min={1} max={365} value={expiryDraft} onChange={event => setExpiryDraft(event.target.value)} />
          </label>
          <Button type="submit" variant="outline" size="sm">Apply review windows</Button>
        </form>
        <p className="text-xs text-muted">An older observation can still belong to an active integration. Verify dependencies before changing a credential.</p>
        {current?.page?.as_of && current.page.inactive_before && current.page.expiry_review_through &&
          <p className="text-xs text-muted">
            Observed at <Timestamp date={current.page.as_of} /> · Activity cutoff <Timestamp date={current.page.inactive_before} /> · Expiry through <Timestamp date={current.page.expiry_review_through} />
          </p>}
      </Card>
      <Card className="space-y-3 p-4">
        <h2 className="font-display font-semibold">Filter credentials</h2>
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-5">
          <label className={fieldClass}>Key type
            <Select aria-label="Key type" value={filters.kind} onValueChange={(value) => change("kind", value as Filters["kind"])}>
              <option value="">All key types</option>
              {Object.entries(kindLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </Select>
          </label>
          <label className={fieldClass}>Project
            <Select aria-label="Filter by project" value={filters.project_id} onValueChange={(value) => change("project_id", value)}>
              <option value="">Whole organization</option>
              {projects.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </Select>
          </label>
          <label className={fieldClass}>Lifecycle status
            <Select aria-label="Lifecycle status" value={filters.status} onValueChange={(value) => {
              setCursors([null]);
              setFilters(current => ({ ...current, status: value as Filters["status"], review: value === "active" ? current.review : "" }));
            }}>
              <option value="">All statuses</option>
              {Object.entries(statusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </Select>
          </label>
          <label className={fieldClass}>Expires before (UTC)
            <Input type="date" value={filters.expires_before} onChange={(event) => change("expires_before", event.target.value)} />
          </label>
          <label className={fieldClass}>Exact-key cap
            <Select aria-label="Exact-key cap" value={filters.has_budget} onValueChange={(value) => change("has_budget", value as Filters["has_budget"])}>
              <option value="">All credentials</option>
              <option value="true">Configured</option>
              <option value="false">Not configured</option>
            </Select>
          </label>
        </div>
        {Object.values(filters).some(Boolean) && <Button type="button" variant="ghost" size="sm"
          onClick={() => {
            setFilters(defaultFilters); setCursors([null]); setInactivityDraft("90"); setExpiryDraft("30");
          }}>Clear filters</Button>}
      </Card>

      {!current ? <p role="status" className="text-sm text-muted">Loading credential inventory…</p>
        : current.error ? <div className="space-y-2">
          <p role="alert" className="text-sm text-rose-500">{current.error}</p>
          <Button type="button" size="sm" variant="outline" onClick={() => setRefresh((value) => value + 1)}>Retry inventory</Button>
        </div>
        : current.page?.credentials.length ? <InventoryTable credentials={current.page.credentials} expiryThrough={current.page.expiry_review_through} />
        : <p role="status" className="text-sm text-muted">No credentials match these filters.</p>}
      {(cursors.length > 1 || current?.page?.next_before) && <nav aria-label="Credential inventory pages" className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="outline" size="sm" disabled={cursors.length === 1} onClick={() => setCursors((list) => list.slice(0, -1))}>
          Previous page
        </Button>
        <span className="text-sm text-muted">Page {cursors.length}</span>
        <Button type="button" variant="outline" size="sm" disabled={!current?.page?.next_before} onClick={() => {
          if (current?.page?.next_before) setCursors([...cursors, current.page.next_before]);
        }}>Next page</Button>
      </nav>}
      <p className="max-w-4xl text-xs leading-5 text-muted">
        Project activity comes from retained admissions. Organization and management keys use best-effort stamps.
        Organization, project, principal, and client limits can apply alongside an exact-key cap.
      </p>
    </div>
  );
}

function Timestamp({ date }: { date: string }) {
  return <time dateTime={date} className="whitespace-nowrap">{dateTime.format(new Date(date))} UTC</time>;
}

function InventoryTable({ credentials, expiryThrough }: { credentials: Credential[]; expiryThrough?: string }) {
  const { withScope } = useOrg();
  return (
    <Card className="overflow-hidden">
      <div role="region" aria-label="Credential inventory results" tabIndex={0} className="scrollbar-thin overflow-x-auto">
        <table className="w-full text-left text-sm">
          <thead className="border-b border-border text-muted">
            <tr>{["Credential", "Scope", "Lifecycle", "Last observed activity", "Exact-key cap"].map((label) => (
              <th key={label} scope="col" className="px-4 py-3 font-medium">{label}</th>
            ))}</tr>
          </thead>
          <tbody className="divide-y divide-border">
            {credentials.map((key) => {
              const destination = key.project_id
                ? withScope(key.kind === "management" ? "/projects/management-keys" : "/projects/keys") : withScope("/keys");
              const settings = `${destination}?${new URLSearchParams({
                credential_id: key.id, ...(key.project_id ? { project_id: key.project_id } : {}),
              })}`;
              const history = key.kind === "project" && key.project_id && key.last_activity_at
                ? `${withScope("/requests")}?${new URLSearchParams({ project_id: key.project_id, credential_id: key.id })}`
                : undefined;
              return <tr key={key.id} className="align-top">
                <td className="px-4 py-3">
                  <div className="wrap-anywhere font-semibold">{key.label}</div>
                  <div className="whitespace-nowrap text-xs text-muted">{kindLabels[key.kind]}</div>
                  <div className="whitespace-nowrap font-mono text-xs text-muted">{key.key_prefix}…</div>
                  <div className="flex flex-wrap gap-x-2">
                    <Link to={settings} className={linkClass} aria-label={`Open key settings for ${key.label}`}>Key settings</Link>
                    {key.kind !== "management" && <Link to={`${settings}#${credentialAlertsAnchor}`} className={linkClass}
                      aria-label={`Open budget alerts for ${key.label}`}>Budget alerts</Link>}
                  </div>
                </td>
                <td className="px-4 py-3">
                  <div className="wrap-anywhere">{key.project_name ?? "Organization-wide"}</div>
                  {key.client_ref && <div className="wrap-anywhere text-xs text-muted">Client {key.client_ref}</div>}
                  {key.management_purpose && <div className="text-xs text-muted">
                    {key.management_purpose === "chat_presets" ? "Chat presets" : "Inference credentials"}
                    {key.management_access === "read_write" ? " · Read/write" : " · Read-only"}
                  </div>}
                </td>
                <td className="min-w-41 px-4 py-3">
                  <Badge tone={key.status === "active" ? "green" : "muted"}>{statusLabels[key.status]}</Badge>
                  {key.lifetime_policy_blocked && <Badge className="ml-1" tone="amber">Blocked by lifetime policy</Badge>}
                  {key.status === "active" && key.expires_at && expiryThrough && Date.parse(key.expires_at) <= Date.parse(expiryThrough)
                    && <Badge className="ml-1" tone="amber">Expiring soon</Badge>}
                  <div className="mt-1 text-xs text-muted">{key.expires_at
                    ? <>Expires <Timestamp date={key.expires_at} /></> : "No expiry configured"}</div>
                  {key.revoked_at ? <div className="text-xs text-muted">Revoked <Timestamp date={key.revoked_at} /></div>
                    : key.principal_revoked_at && <div className="text-xs text-muted">Principal revoked <Timestamp date={key.principal_revoked_at} /></div>}
                  <div className="text-xs text-muted">Created <Timestamp date={key.created_at} /></div>
                </td>
                <td className="min-w-38 px-4 py-3">
                  {key.last_activity_at ? <Timestamp date={key.last_activity_at} />
                    : key.activity_source === "unavailable" ? "Activity unavailable" : "No observation recorded"}
                  {key.activity_recency === "older_observation" && <Badge className="mt-1" tone="amber">Before cutoff</Badge>}
                  {key.activity_source !== "unavailable" && <div className="text-xs text-muted">
                    {activitySources[key.activity_source]}
                  </div>}
                  {history && <Link to={history} className={linkClass} aria-label={`View exact-key requests for ${key.label}`}>View requests</Link>}
                </td>
                <td className="min-w-31 px-4 py-3">
                  {key.budget === null ? "Not applicable"
                    : key.budget.limit_usd_nanos === null
                      ? "No exact-key cap"
                      : <div className="whitespace-nowrap">${dollarText(key.budget.limit_usd_nanos)} <span className="text-xs text-muted">{key.budget.period}</span></div>}
                  {key.budget && <div className="text-xs text-muted">Revision {key.budget.revision}</div>}
                </td>
              </tr>;
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
