import { useEffect, useMemo, useState, type FormEvent } from "react";
import { ArrowUpRight, Plus, RefreshCw, X } from "lucide-react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { Button, Card, Input, Select, ToggleChips } from "@/components/ui";
import { useAuth } from "@/lib/auth";
import type { ProjectScope } from "@/lib/gateway";
import { OrgProvider, useOrg } from "@/lib/org";
import { isServiceTier, serviceTierLabels, type ServiceTier } from "@/lib/service-tier";
import { comparisonApi, errorMessage, scopedModelCatalog, type ModelCatalog, type QuoteInput } from "@/surfaces/comparison/api";
import { useDeadlineClock } from "@/surfaces/comparison/QuoteExpiry";
import { ProjectPicker, ProjectProvider, ProjectStatus, useProject } from "@/surfaces/projects/ProjectScope";
import { defaultImageAspectRatio, modalityNames, modelChoices, modelPresets, validAspectRatio, type Modality } from "@/surfaces/requests/modelOptions";
import { readModelOffers } from "./ModelOffers";
import { modelDisplayName, ProjectComparisonOffers, supportsLiveChat, type ModelReading } from "./ProjectComparisonOffers";
import { ModelBenchmarks } from "./ModelBenchmarks";
import { ProjectCatalogPrices } from "./ProjectCatalogPrices";
import { ModelRetirements } from "./ModelReleases";
import ProjectCatalogWatch from "./ProjectCatalogWatch";

type Workload = QuoteInput["workload"];
const modelLimit = 3;
const field = "block min-w-0 space-y-1 text-sm font-medium";
const modelId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

export function ProjectModelComparison({ preferredKind }: { preferredKind: Modality }) {
  const { user, loading } = useAuth();
  const { pathname, search } = useLocation();
  if (loading) return <Card className="p-4 text-sm text-muted"><p role="status">Checking project access…</p></Card>;
  if (!user) return <Card className="space-y-3 p-4 text-sm sm:p-5">
    <p>Sign in to compare the providers, prices, and request evidence available to your project.</p>
    <Link to={`/login?${new URLSearchParams({ redirect_to: pathname + search })}`} className="font-medium text-brand hover:underline">Sign in</Link>
  </Card>;
  return <OrgProvider accountInQuery><OrganizationComparison actor={user.id} preferredKind={preferredKind} /></OrgProvider>;
}

function OrganizationComparison({ actor, preferredKind }: { actor: string; preferredKind: Modality }) {
  const { accounts, current, loading, error, select, reload } = useOrg();
  return <ProjectProvider key={current?.account_id} accountId={current?.account_id} includeAccountInUrl>
    <div className="space-y-4">
      <Card className="flex flex-wrap items-end gap-4 p-4 sm:p-5">
        <label className={`${field} w-full max-w-64`}>Organization
          <Select value={current?.account_id ?? ""} disabled={loading} onValueChange={select}>
            {!current && <option disabled value="">{loading ? "Loading organizations…" : "Choose an organization"}</option>}
            {accounts.map(({ account_id, business_name }) => <option key={account_id} value={account_id}>{business_name}</option>)}
          </Select>
        </label>
        {current && <ProjectPicker />}
        {error && <div className="flex flex-wrap items-center gap-2 text-sm text-muted"><p role="alert">{error}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => void reload()}>Reload organizations</Button></div>}
      </Card>
      {current ? <ScopedComparison actor={actor} preferredKind={preferredKind} /> : !loading && !error && <p className="text-sm text-muted">Choose an organization to load its projects.</p>}
    </div>
  </ProjectProvider>;
}

function ScopedComparison({ actor, preferredKind }: { actor: string; preferredKind: Modality }) {
  const { project, scope } = useProject();
  const [params] = useSearchParams();
  if (!project || !scope) return <ProjectStatus />;
  if (project.role !== "admin" && project.role !== "developer") {
    return <Card className="p-4 text-sm text-muted"><p>Your project role does not include quote access.</p></Card>;
  }
  const scopeKey = JSON.stringify([actor, scope.account_id, scope.project_id, project.client_ref]);
  if (params.get("catalog") === "prices") return <ProjectCatalogPrices key={scopeKey} scope={scope} />;
  if (params.get("catalog") === "retirements") return <ModelRetirements key={scopeKey} scope={scope} boundClient={project.client_ref} />;
  if (params.get("catalog") === "watch") return <ProjectCatalogWatch key={scopeKey} scope={scope} />;
  const prices = new URLSearchParams(params);
  prices.set("catalog", "prices");
  const retirements = new URLSearchParams(params);
  retirements.set("catalog", "retirements");
  const watch = new URLSearchParams({ ...scope, view: "project", catalog: "watch" });
  return <>
    <div className="flex flex-wrap gap-4 text-sm font-medium text-brand">
      <Link className="hover:underline" to={`/compare?${prices}`}>Browse project model prices</Link>
      <Link className="hover:underline" to={`/compare?${retirements}`}>Project model retirements</Link>
      <Link className="hover:underline" to={`/compare?${watch}`}>Project catalog watch</Link>
    </div>
    <LiveComparison key={scopeKey} scope={scope} preferredKind={preferredKind} />
  </>;
}

function LiveComparison({ scope, preferredKind }: { scope: ProjectScope; preferredKind: Modality }) {
  const [params, setParams] = useSearchParams();
  const [catalog, setCatalog] = useState<ModelCatalog>();
  const [catalogError, setCatalogError] = useState("");
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [revision, setRevision] = useState(0);
  const [snapshot, setSnapshot] = useState<{ key: string; items: Record<string, ModelReading> }>();
  const { account_id, project_id } = scope;

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    scopedModelCatalog({ account_id, project_id }, signal).then((result) => {
      signal.throwIfAborted();
      if (!Array.isArray(result.models)) throw new Error("The gateway did not return a scoped model catalog.");
      setCatalog(result);
      setCatalogError("");
    }).catch((cause) => { if (!controller.signal.aborted) setCatalogError(errorMessage(cause)); });
    return () => controller.abort();
  }, [account_id, project_id, catalogRevision]);

  const choices = useMemo(() => modelChoices(catalog ?? null).map(([, choice]) => choice).filter(({ model }) => modelId.test(model)), [catalog]);
  const kinds = useMemo(() => Array.from(new Set(choices.map(({ kind }) => kind))), [choices]);
  const requested = params.get("project_models") ?? params.get("models") ?? "";
  const retirementReplacement = params.get("retirement_replacement");
  const linkedModel = retirementReplacement ?? params.get("watch_model");
  const checkingLinkedModel = Boolean(linkedModel && requested === linkedModel && modelId.test(linkedModel));
  const linkedKinds = checkingLinkedModel ? choices.filter(({ model }) => model === linkedModel).map(({ kind }) => kind) : [];
  const availableKinds = checkingLinkedModel ? linkedKinds : kinds;
  const kind = availableKinds.find((item) => item === params.get("offer_kind"))
    ?? availableKinds.find((item) => item === preferredKind) ?? availableKinds[0];
  const eligibleChoices = useMemo(() => choices.filter((choice) => choice.kind === kind), [choices, kind]);
  const selected = useMemo(() => {
    const valid = Array.from(new Set(requested.split(","))).filter((model) => eligibleChoices.some((choice) => model === choice.model));
    return (valid.length ? valid : eligibleChoices.map(({ model }) => model).slice(0, 2)).slice(0, modelLimit);
  }, [eligibleChoices, requested]);
  const selectedChoices = eligibleChoices.filter(({ model }) => selected.includes(model));
  const ratios = Array.from(new Set(selectedChoices.flatMap(({ aspectRatios }) => aspectRatios)));
  const presets = useMemo(() => {
    const values = new Map<string, { total: number; workload: Workload }>();
    for (const choice of eligibleChoices.filter(({ model }) => selected.includes(model))) {
      for (const [name, workload] of modelPresets(choice)) {
        values.set(name, { total: (values.get(name)?.total ?? 0) + 1, workload });
      }
    }
    return [...values].sort((a, b) => b[1].total - a[1].total);
  }, [eligibleChoices, selected]);

  const ratio = params.get("offer_ratio");
  const count = params.get("offer_count");
  const inputTokens = params.get("offer_input");
  const outputTokens = params.get("offer_output");
  const presetName = params.get("offer_preset");
  const tierParam = params.get("offer_tier");
  const serviceTier = kind === "text" && isServiceTier(tierParam) ? tierParam : "default";
  const defaultRatio = defaultImageAspectRatio(ratios);
  const chosenPreset = presets.find(([name]) => name === presetName) ?? presets[0];
  const workload = useMemo<Workload | undefined>(() => {
    if (kind === "text") return { kind, max_input_tokens: bounded(inputTokens, 1_000, 128_000), max_output_tokens: bounded(outputTokens, 500, 64_000) };
    if (kind === "image") return {
      kind, count: bounded(count, 1, 8), aspect_ratio: ratio && validAspectRatio(ratio) ? ratio : defaultRatio, max_relative_error_bps: 0,
    };
    const preset = chosenPreset?.[1].workload;
    return preset?.kind === "video" ? { ...preset, max_relative_error_bps: 0 } : preset;
  }, [kind, inputTokens, outputTokens, count, ratio, defaultRatio, chosenPreset]);

  const key = JSON.stringify([account_id, project_id, selected, workload, serviceTier, revision]);
  useEffect(() => {
    if (!selected.length || !workload) return;
    const shared = workload;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    const scope = { account_id, project_id };
    function record(model: string, value: ModelReading) {
      if (controller.signal.aborted) return;
      setSnapshot((previous) => {
        const items = previous?.key === key ? previous.items : {};
        return { key, items: { ...items, [model]: { ...items[model], ...value } } };
      });
    }
    for (const model of selected) {
      const input: QuoteInput = { model, workload: shared, provider: null, max_total_usd_nanos: null,
        ...(serviceTier !== "default" ? { service_tier: serviceTier } : {}),
      };
      readModelOffers(scope, model, signal).then((offers) => record(model, { offers }))
        .catch((cause) => record(model, { offersError: errorMessage(cause) }));
      comparisonApi.quote(input, signal, scope).then((quote) => {
        if (quote.input.model !== model || (quote.input.service_tier ?? "default") !== serviceTier || Object.entries(shared).some(([key, value]) =>
          quote.input.workload[key as keyof Workload] !== value)) {
          throw new Error("The gateway returned an estimate for a different model, workload, or service tier.");
        }
        record(model, { quote });
      }).catch((cause) => record(model, { quoteError: errorMessage(cause) }));
    }
    return () => controller.abort();
  }, [account_id, project_id, key, selected, workload, serviceTier]);

  const readings = snapshot?.key === key ? snapshot.items : undefined;
  const now = useDeadlineClock(selected.flatMap((model) => {
    const entry = readings?.[model];
    return [entry?.quote?.expires_at, ...(entry?.quote?.candidates ?? []).map(({ rate_evidence }) => rate_evidence?.valid_until),
      ...(entry?.offers?.offers ?? []).map(({ rate_valid_until }) => rate_valid_until)];
  }));
  const canCompareInPlayground = kind === "text" && selected.length >= 2 && selected.every((model) => supportsLiveChat(readings?.[model], now));
  const playground = `/playground?${new URLSearchParams({ ...scope, playground_mode: "compare", comparison_models: selected.join(","),
    ...(serviceTier !== "default" ? { comparison_tier: serviceTier } : {}),
  })}`;

  function selectKind(value: Modality) {
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set("offer_kind", value);
      next.delete("project_models");
      next.delete("retirement_replacement");
      next.delete("watch_model");
      return next;
    });
  }

  function selectModels(next: string[]) {
    setParams((current) => {
      const params = new URLSearchParams(current);
      params.set("account_id", account_id);
      params.set("project_id", project_id);
      params.set("project_models", next.join(","));
      params.delete("retirement_replacement");
      params.delete("watch_model");
      return params;
    });
  }

  function applyWorkload(values: FormData) {
    if ([...values].every(([name, value]) => params.get(name) === String(value))) {
      setRevision((value) => value + 1);
      return;
    }
    setParams((current) => {
      const params = new URLSearchParams(current);
      params.set("account_id", account_id);
      params.set("project_id", project_id);
      for (const [field, value] of values) params.set(field, String(value));
      return params;
    }, { replace: true });
  }

  if (catalog && checkingLinkedModel && !linkedKinds.length) return <Card className="space-y-2 p-4 text-sm text-muted sm:p-5">
    <p role="status" className="wrap-anywhere">The {retirementReplacement ? "reviewed replacement" : "watched model"} {linkedModel} is unavailable for comparison in this project.</p>
    <Link className="font-medium text-brand hover:underline"
      to={`/compare?${new URLSearchParams({ ...scope, view: "project", catalog: retirementReplacement ? "retirements" : "watch" })}`}>
      {retirementReplacement ? "Back to project retirements" : "Back to catalog watch"}
    </Link>
  </Card>;
  if (!catalog || !kind || !workload) return <Card className="space-y-2 p-4 text-sm text-muted sm:p-5">
    <p role={catalogError ? "alert" : "status"}>{catalogError || (catalog ? "No comparable models are available in this project." : "Loading project models…")}</p>
    {catalogError && <Button type="button" variant="outline" size="sm" onClick={() => { setCatalogError(""); setCatalogRevision((value) => value + 1); }}>Retry catalog</Button>}
  </Card>;

  return <section aria-label="Compare project offers" className="space-y-4">
    {kinds.length > 1 && <ToggleChips label="Output modality" value={kind} onValueChange={selectKind}
      items={kinds.map((kind) => ({ value: kind, label: modalityNames[kind] }))} />}
    <Card className="space-y-4 p-4 sm:p-5">
      <h2 className="font-semibold">Models and shared workload</h2>
      <fieldset className="space-y-2">
        <legend className="sr-only">Models to compare</legend>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {selected.map((model, index) => <div className="flex min-w-0 items-end gap-2" key={index}>
            <label className={`${field} flex-1`}>Model {index + 1}
              <Select aria-label={`Model ${index + 1}`} value={model} onValueChange={(value) => selectModels(selected.map((id, i) => i === index ? value : id))}>
                {eligibleChoices.filter(({ model: id }) => id === model || !selected.includes(id)).map(({ model: id }) =>
                  <option key={id} value={id}>{modelDisplayName(id)}</option>)}
              </Select>
            </label>
            {selected.length > 1 && <Button type="button" size="sm" variant="ghost" aria-label={`Remove model ${index + 1}`}
              onClick={() => selectModels(selected.filter((_, i) => i !== index))}><X className="size-4" aria-hidden /></Button>}
          </div>)}
        </div>
        {selected.length < Math.min(modelLimit, eligibleChoices.length) && <Button type="button" size="sm" variant="outline" onClick={() => {
          const next = eligibleChoices.find(({ model }) => !selected.includes(model));
          if (next) selectModels([...selected, next.model]);
        }}><Plus className="size-4" aria-hidden /> Add model</Button>}
      </fieldset>
      <WorkloadForm key={JSON.stringify([workload, serviceTier])} workload={workload} serviceTier={serviceTier} ratios={ratios} presets={presets.map(([name]) => name)}
        preset={chosenPreset?.[0]} onApply={applyWorkload} />
    </Card>
    <div className="flex flex-wrap items-baseline justify-between gap-2">
      <h2 className="font-display text-xl font-bold">Provider offers by model</h2>
      {canCompareInPlayground && <Link className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline" to={playground}>
        Compare these models in Playground <ArrowUpRight className="size-4" aria-hidden />
      </Link>}
    </div>
    <p className="text-sm text-muted">Each estimate uses the workload above and the project’s routing policy. Performance uses observed runs for the offer’s matching workload and output settings.</p>
    <div className={`grid gap-4 ${selected.length > 1 ? "md:grid-cols-2" : ""} ${selected.length > 2 ? "xl:grid-cols-3" : ""}`}>
      {selected.map((model) => <ProjectComparisonOffers key={model} model={model} reading={readings?.[model] ?? {}} />)}
    </div>
    <ModelBenchmarks models={selected} scope={scope} modelName={modelDisplayName} />
  </section>;
}

function bounded(value: string | null, fallback: number, max: number) {
  return value && /^[0-9]+$/.test(value) && Number(value) >= 1 && Number(value) <= max ? Number(value) : fallback;
}

function WorkloadForm({ workload, serviceTier, ratios, presets, preset, onApply }: {
  workload: Workload; serviceTier: ServiceTier; ratios: string[]; presets: string[]; preset?: string; onApply: (values: FormData) => void;
}) {
  const [presetDraft, setPresetDraft] = useState(preset ?? "");
  const [tierDraft, setTierDraft] = useState(serviceTier);
  function apply(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const values = new FormData(event.currentTarget);
    const selectedPreset = presets.includes(presetDraft) ? presetDraft : preset;
    if (selectedPreset) values.set("offer_preset", selectedPreset);
    if (workload.kind === "text" && (tierDraft !== "default" || serviceTier !== "default")) values.set("offer_tier", tierDraft);
    onApply(values);
  }
  return <form aria-label="Shared workload" onSubmit={apply} className="flex flex-wrap items-end gap-3 border-t border-border pt-4">
    {workload.kind === "text" ? <>
      <label className={`${field} w-36`}>Max input tokens<Input name="offer_input" type="number" required min={1} max={128_000} defaultValue={workload.max_input_tokens} /></label>
      <label className={`${field} w-36`}>Max output tokens<Input name="offer_output" type="number" required min={1} max={64_000} defaultValue={workload.max_output_tokens} /></label>
      <label className={`${field} w-36`}>Service tier
        <Select value={tierDraft} onValueChange={(value) => { if (isServiceTier(value)) setTierDraft(value); }}>
          {Object.entries(serviceTierLabels).map(([tier, title]) => <option key={tier} value={tier}>{title}</option>)}
        </Select>
      </label>
    </> : workload.kind === "image" ? <>
      <label className={`${field} w-36`}>Aspect ratio<Input name="offer_ratio" required pattern="(?:[1-9][0-9]?|100):(?:[1-9][0-9]?|100)" list="project-comparison-ratios" defaultValue={workload.aspect_ratio} />
        <datalist id="project-comparison-ratios">{ratios.map((ratio) => <option value={ratio} key={ratio} />)}</datalist>
      </label>
      <label className={`${field} w-36`}>Image count<Input name="offer_count" type="number" required min={1} max={8} defaultValue={workload.count} /></label>
    </> : <label className={`${field} w-full max-w-xs`}>Shared preset
      <Select aria-label="Shared preset" value={presets.includes(presetDraft) ? presetDraft : preset ?? ""} onValueChange={setPresetDraft}>
        {presets.map((name) => <option value={name} key={name}>{name}</option>)}
      </Select>
    </label>}
    <Button type="submit" variant="outline" size="sm"><RefreshCw className="size-4" aria-hidden /> Refresh estimates</Button>
  </form>;
}
