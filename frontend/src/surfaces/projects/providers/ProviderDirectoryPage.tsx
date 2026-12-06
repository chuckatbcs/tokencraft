import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { Link, useSearchParams } from "react-router-dom";
import { Badge, Button, Card, Input, Select, buttonClass } from "@/components/ui";
import { ApiError } from "@/lib/api";
import {
  errorMessage, isGatewayEndpointUnavailable, readGatewayWithBackoff, withProject,
  type GatewayReadBackoff, type ProjectScope,
} from "@/lib/gateway";
import { useOrg } from "@/lib/org";
import { assuranceStatusLabels, retentionTierFor, retentionTierLabels, trainingUseLabel } from "@/lib/routing-policy";
import { serviceTierLabels } from "@/lib/service-tier";
import { providerLabel } from "@/surfaces/comparison/api";
import { WorkspaceHeader } from "@/surfaces/dashboard/WorkspacePage";
import { ConfiguredOfferDetails, readModelOffers, type ModelOffer } from "@/surfaces/models/ModelOffers";
import { ProjectStatus, useProject } from "../ProjectScope";
import { OfferAssurance } from "./OfferAssurance";
import {
  adapters, policyLabels, providerDirectoryLink, readProviderDirectory, retentionLabel, summarizeDeclarations,
  type DirectoryOffer, type DirectorySnapshot,
} from "./providerDirectoryData";

const readTimeout = 10_000;
const field = "block min-w-0 space-y-1 text-sm font-medium";

export default function ProviderDirectoryPage() {
  const { scope, project } = useProject();
  const { withScope } = useOrg();
  const providers = withProject(withScope("/providers"), scope?.project_id);
  const canRead = project?.role === "admin" || project?.role === "developer";
  return <div className="mx-auto min-w-0 max-w-7xl space-y-5">
    <WorkspaceHeader title="Provider data handling" actions={<Link className={buttonClass({ variant: "outline" })} to={providers}>
      <ArrowLeft className="size-4" aria-hidden /> Providers
    </Link>} />
    {!scope || !project ? <ProjectStatus /> : !canRead ? (
      <p className="text-sm text-muted">Provider data handling requires permission to submit requests in this project.</p>
    ) : <Directory key={JSON.stringify([scope, project.client_ref, project.role])}
      scope={scope} client={project.client_ref} projectName={project.name} />}
  </div>;
}

type Read = { revision: number; snapshot?: DirectorySnapshot; error?: string };

function Directory({ scope, client, projectName }: { scope: ProjectScope; client: string | null; projectName: string }) {
  const { account_id, project_id } = scope;
  const [params] = useSearchParams();
  const requested = params.get("offer");
  const [revision, setRevision] = useState(0);
  const [read, setRead] = useState<Read>();
  const [search, setSearch] = useState("");
  const [region, setRegion] = useState("");
  const [retention, setRetention] = useState("");
  const [purpose, setPurpose] = useState("");
  const [training, setTraining] = useState("");
  const [policy, setPolicy] = useState("");
  const [lane, setLane] = useState("");
  const [assurance, setAssurance] = useState("");
  const backoff = useRef<GatewayReadBackoff["current"]>(undefined);
  const current = read?.revision === revision ? read : undefined;
  const snapshot = current?.snapshot;
  const requirements = snapshot?.data_requirements;
  const scopedPolicy = requirements?.allowed_regions !== undefined || requirements?.max_retention_seconds !== undefined
    || requirements?.require_no_training === true || requirements?.require_abuse_prevention_only === true
    || requirements?.require_current_assurance === true;

  useEffect(() => {
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(readTimeout);
    const signal = AbortSignal.any([controller.signal, timeout]);
    void readGatewayWithBackoff(() => readProviderDirectory({ account_id, project_id }, client, signal),
      { signal, backoff, expiresAt: performance.now() + readTimeout }).then((snapshot) => {
      if (!controller.signal.aborted) setRead({ revision, snapshot });
    }).catch((error) => {
      if (!controller.signal.aborted) setRead({ revision, error: timeout.aborted ? "Reading provider declarations timed out."
        : isGatewayEndpointUnavailable(error) ? "Provider data handling is unavailable on this gateway." : errorMessage(error) });
    });
    return () => controller.abort();
  }, [account_id, client, project_id, revision]);

  const groups = useMemo(() => {
    const result = new Map<string, DirectoryOffer[]>();
    for (const offer of snapshot?.offers ?? []) {
      const group = result.get(offer.provider) ?? [];
      group.push(offer);
      result.set(offer.provider, group);
    }
    return [...result].sort(([a], [b]) => providerLabel(a).localeCompare(providerLabel(b)));
  }, [snapshot]);
  const regions = useMemo(() =>
    [...new Set(snapshot?.offers.flatMap((offer) => offer.data_handling?.processing_regions ?? []))].sort(), [snapshot]);
  const selected = requested ? snapshot?.offers.find((offer) => offer.offer_id === requested) : undefined;
  const query = search.trim().toLowerCase();
  const groupsShown = groups.map(([provider, offers]) => {
    const displayed = offers.filter((offer) => {
      const declaredRegions = offer.data_handling?.processing_regions;
      const seconds = offer.data_handling?.retention_seconds;
      return (!query || [providerLabel(provider), provider, offer.model, offer.offer_id].some((value) => value.toLowerCase().includes(query)))
        && (!region || (region === "__unknown" ? declaredRegions === undefined : declaredRegions?.includes(region)))
        && (!retention || (retention === "unknown" ? seconds === undefined : retention === "zero" ? seconds === 0 : seconds !== undefined && seconds > 0))
        && (!purpose || retentionTierFor(offer.data_handling) === purpose)
        && (!training || (offer.data_handling?.training_use ?? "unknown") === training)
        && (!policy || offer.data_policy === policy)
        && (!assurance || (offer.assurance_status ?? "missing") === assurance)
        && (!lane || (lane === "funding" ? offer.consumer_funding_required : offer.adapter === lane));
    });
    return { provider, offers, displayed };
  }).filter(({ displayed }) => displayed.length > 0);
  const shown = groupsShown.reduce((count, { displayed }) => count + displayed.length, 0);
  const filtered = Boolean(query || region || retention || purpose || training || policy || lane || assurance);

  function refresh() { setRevision((value) => value + 1); }

  return <>
    <Card className="min-w-0 space-y-4 p-4 sm:p-5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <h2 className="wrap-anywhere text-base font-semibold">{projectName}</h2>
          <p className="text-sm text-muted">Operator-declared handling of inputs and outputs along each offer’s upstream path.</p>
        </div>
        <Button type="button" size="sm" variant="outline" onClick={refresh}><RefreshCw className="size-3.5" aria-hidden /> Refresh offers</Button>
      </div>
      {!current && <p role="status" className="text-sm text-muted">Loading provider declarations…</p>}
      {current?.error && <p role="alert" className="wrap-anywhere text-sm text-rose-600 dark:text-rose-300">{current.error}</p>}
      {snapshot && <>
        <div className="flex flex-wrap gap-x-4 gap-y-1 border-y border-border py-2 text-xs text-muted">
          {snapshot.cell_processing_regions && <span className="wrap-anywhere">Cell boundary · {snapshot.cell_processing_regions.join(", ")}</span>}
          {scopedPolicy ? <>
            {requirements?.allowed_regions && <span className="wrap-anywhere">Policy regions · {requirements.allowed_regions.join(", ") || "No common regions"}</span>}
            {requirements?.max_retention_seconds !== undefined && <span>Policy retention · {requirements.max_retention_seconds === 0
              ? "Zero retention required" : retentionLabel(requirements.max_retention_seconds)}</span>}
            {requirements?.require_no_training && <span>Training policy · Declared exclusion required</span>}
            {requirements?.require_abuse_prevention_only && <span>Retention purpose policy · Zero or abuse prevention only</span>}
            {requirements?.require_current_assurance && <span>Assurance policy · Current review required</span>}
          </> : <span>No configured data handling limits</span>}
          {client && <span>Client · {client}</span>}
        </div>
        {snapshot.offers.length > 0 && <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-6">
          <label className={field}>Search offers
            <Input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Provider, model or offer" maxLength={160} />
          </label>
          <label className={field}>Processing region
            <Select value={region} onValueChange={setRegion}>
              <option value="">Any region</option>
              {regions.map((value) => <option key={value} value={value}>{value}</option>)}
              <option value="__unknown">Region unknown</option>
            </Select>
          </label>
          <label className={field}>Retention
            <Select value={retention} onValueChange={setRetention}>
              <option value="">Any retention</option>
              <option value="zero">Zero retention declared</option>
              <option value="bounded">Positive declared limit</option>
              <option value="unknown">Retention unknown</option>
            </Select>
          </label>
          <label className={field}>Training use
            <Select value={training} onValueChange={setTraining}>
              <option value="">Any declaration</option>
              <option value="not_allowed">{trainingUseLabel("not_allowed")}</option>
              <option value="allowed">{trainingUseLabel("allowed")}</option>
              <option value="unknown">Training use unknown</option>
            </Select>
          </label>
          <label className={field}>Retention purpose
            <Select value={purpose} onValueChange={setPurpose}>
              <option value="">Any retention purpose</option>
              {Object.entries(retentionTierLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </Select>
          </label>
          <label className={field}>Data policy
            <Select value={policy} onValueChange={setPolicy}>
              <option value="">All policy results</option>
              {Object.entries(policyLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </Select>
          </label>
          <label className={field}>Execution lane
            <Select value={lane} onValueChange={setLane}>
              <option value="">All lanes</option>
              {Object.entries(adapters).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              <option value="funding">Funding selection required</option>
            </Select>
          </label>
          <label className={field}>Assurance status
            <Select aria-label="Assurance status" value={assurance} onValueChange={setAssurance}>
              <option value="">Any review status</option>
              {Object.entries(assuranceStatusLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </Select>
          </label>
        </div>}
        <p role="status" className="text-xs text-muted">{shown} of {snapshot.offers.length} offers · {groupsShown.length} of {groups.length} providers</p>
      </>}
    </Card>
    {snapshot && requested && (selected ? (
      <ExactOffer key={JSON.stringify([selected.offer_id, snapshot.catalog_revision])} scope={scope} selected={selected}
        catalogRevision={snapshot.catalog_revision} onRefresh={refresh} />
    ) : <p role="status" className="text-sm text-muted">
      This offer is unavailable in the active project. <Link className="font-medium text-brand hover:underline" to={providerDirectoryLink(scope)}>Clear offer selection</Link>
    </p>)}
    {snapshot && (groupsShown.length ? (
      <ul className="space-y-2" aria-label="Provider offers by provider">
        {groupsShown.map(({ provider, offers, displayed }) => (
          <ProviderGroup key={provider} scope={scope} provider={provider} offers={offers} displayed={displayed}
            selected={selected?.offer_id} filtered={filtered} scopedPolicy={scopedPolicy} />
        ))}
      </ul>
    ) : <p role="status" className="text-sm text-muted">{filtered ? "No visible offers match these filters." : "No configured offers are visible in this project."}</p>)}
  </>;
}

function ProviderGroup({ scope, provider, offers, displayed, selected, filtered, scopedPolicy }: {
  scope: ProjectScope; provider: string; offers: DirectoryOffer[]; displayed: DirectoryOffer[];
  selected?: string; filtered: boolean; scopedPolicy: boolean;
}) {
  const regions = summarizeDeclarations(displayed, (offer) => offer.data_handling?.processing_regions,
    (value) => [...value].sort().join(", "));
  const retention = summarizeDeclarations(displayed, (offer) => offer.data_handling?.retention_seconds, retentionLabel);
  const purpose = summarizeDeclarations(displayed, (offer) => {
    const tier = retentionTierFor(offer.data_handling);
    return tier === "unknown" ? undefined : tier;
  }, (tier) => retentionTierLabels[tier]);
  const training = summarizeDeclarations(displayed, (offer) => offer.data_handling?.training_use, trainingUseLabel);
  const meets = displayed.filter((offer) => offer.data_policy === "meets_requirements").length;
  const fixtures = displayed.filter((offer) => offer.adapter === "mock").length;

  return <li className="min-w-0 rounded-lg border border-border bg-surface">
    <div className="grid min-w-0 gap-2 p-3 sm:grid-cols-[minmax(8rem,1fr)_minmax(0,2fr)]">
      <div className="min-w-0">
        <h3 className="wrap-anywhere text-sm font-semibold">{providerLabel(provider)}</h3>
        <p className="text-xs text-muted">{displayed.length}{displayed.length !== offers.length ? ` of ${offers.length}` : ""} offers
          {fixtures > 0 && ` · ${fixtures} fixture`}{scopedPolicy && ` · ${meets} meet data policy`}</p>
      </div>
      <dl className="grid min-w-0 grid-cols-1 gap-2 text-xs sm:grid-cols-2 xl:grid-cols-4">
        <div><dt className="font-medium">Processing regions</dt><dd className="wrap-anywhere text-muted">{regions}</dd></div>
        <div><dt className="font-medium">Retention</dt><dd className="text-muted">{retention}</dd></div>
        <div><dt className="font-medium">Retention purpose</dt><dd className="text-muted">{purpose}</dd></div>
        <div><dt className="font-medium">Training use</dt><dd className="text-muted">{training}</dd></div>
      </dl>
    </div>
    <details className="border-t border-border" open={filtered || displayed.some((offer) => offer.offer_id === selected) || undefined}>
      <summary className="cursor-pointer px-3 py-2 text-xs font-medium focus-visible:outline-brand">View {providerLabel(provider)} offers</summary>
      <ul className="divide-y divide-border border-t border-border">
        {displayed.map((offer) => <li key={offer.offer_id} className="min-w-0 space-y-1.5 px-3 py-3">
          <div className="flex flex-wrap items-start justify-between gap-x-2 gap-y-1">
            <Link to={providerDirectoryLink(scope, offer.offer_id)} aria-current={selected === offer.offer_id ? "location" : undefined}
              className="wrap-anywhere font-mono text-xs font-medium text-brand hover:underline">
              <span className="sr-only">Inspect offer </span>{offer.offer_id}
            </Link>
            <PolicyBadge offer={offer} />
          </div>
          <p className="wrap-anywhere text-xs text-muted">{offer.model} · {adapters[offer.adapter]}
            {offer.service_tier !== "default" && ` · ${serviceTierLabels[offer.service_tier]}`}
            {offer.consumer_funding_required && " · Funding selection required"}</p>
          <p className="wrap-anywhere text-xs text-muted">{offer.data_handling?.processing_regions?.join(", ") ?? "Region unknown"}
            {" · "}{retentionLabel(offer.data_handling?.retention_seconds)}
            {offer.data_handling?.retention_seconds !== 0 && ` · ${retentionTierLabels[retentionTierFor(offer.data_handling)]}`}
            {" · "}Training use {trainingUseLabel(offer.data_handling?.training_use).toLowerCase()}</p>
          {offer.assurance_status && <p className="text-xs text-muted">{assuranceStatusLabels[offer.assurance_status]}</p>}
        </li>)}
      </ul>
    </details>
  </li>;
}

function PolicyBadge({ offer }: { offer: DirectoryOffer }) {
  return <Badge tone={offer.data_policy === "meets_requirements" ? "green"
    : offer.data_policy === "no_requirements" ? "muted" : "amber"}>{policyLabels[offer.data_policy]}</Badge>;
}

function ExactOffer({ scope, selected, catalogRevision, onRefresh }: {
  scope: ProjectScope; selected: DirectoryOffer; catalogRevision: string; onRefresh: () => void;
}) {
  const { account_id, project_id } = scope;
  const { model, offer_id, provider } = selected;
  const [offer, setOffer] = useState<ModelOffer>();
  const [issue, setIssue] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(readTimeout)]);
    readModelOffers({ account_id, project_id }, model, signal).then((result) => {
      if (result.catalog_revision !== catalogRevision) {
        throw new ApiError(409, "catalog_revision_changed", "Catalog changed. Refresh to load the current offer.");
      }
      const exact = result.offers.find((offer) => offer.id === offer_id && offer.provider === provider);
      if (!exact) throw new ApiError(404, "offer_unavailable", "The exact offer is unavailable in the current project.");
      setOffer(exact);
    }).catch((error) => { if (!controller.signal.aborted) setIssue(errorMessage(error)); });
    return () => controller.abort();
  }, [account_id, catalogRevision, model, offer_id, project_id, provider]);

  return <section aria-label="Selected offer"><Card className="min-w-0 space-y-3 p-4">
    <div className="flex flex-wrap items-start justify-between gap-2">
      <div className="space-y-1">
        <h2 className="wrap-anywhere text-base font-semibold">{providerLabel(provider)} · {model}</h2>
        <p className="wrap-anywhere font-mono text-xs text-muted">{offer_id}</p>
      </div>
      <Link to={providerDirectoryLink(scope)} className="text-sm font-medium text-brand hover:underline">Close offer</Link>
    </div>
    <PolicyBadge offer={selected} />
    <OfferAssurance review={selected.data_handling?.assurance} status={selected.assurance_status ?? "missing"} />
    {issue ? <div className="space-y-2">
      <p role="alert" className="text-sm text-muted">{issue}</p>
      <Button type="button" size="sm" variant="outline" onClick={onRefresh}>Refresh directory</Button>
    </div> : offer ? <ConfiguredOfferDetails offer={offer} showUnknownHandling /> : <p role="status" className="text-sm text-muted">Loading exact offer…</p>}
  </Card></section>;
}
