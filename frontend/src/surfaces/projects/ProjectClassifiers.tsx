import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Badge, Button, Input, Textarea } from "@/components/ui";
import { ApiError } from "@/lib/api";
import { errorMessage, type ProjectScope } from "@/lib/gateway";
import { dollarText, parseDollarCap } from "@/lib/routing-policy";
import { scopedModelCatalog } from "@/surfaces/comparison/api";
import { readModelOffers } from "@/surfaces/models/ModelOffers";
import {
  classifierModel, classifierName, classifiersApi, hasClassifierChat, textBytes,
  type Classifier, type ClassifierUpdate, type Taxonomy,
} from "./classifiersApi";

type DimensionDraft = { id: number; name: string; labels: string; description: string };
type Draft = { slug: string; model: string; cap: string; enabled: boolean; dimensions: DimensionDraft[] };
const errorClass = "text-sm text-rose-600 dark:text-rose-300";
const revisionTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function draftFrom(version?: Classifier): Draft {
  if (!version) return { slug: "", model: "", cap: "", enabled: false, dimensions: [
    { id: 0, name: "", labels: "", description: "" },
  ] };
  return {
    slug: version.slug, model: version.model, cap: dollarText(version.max_cost_usd_nanos), enabled: version.enabled,
    dimensions: Object.entries(version.taxonomy).map(([name, dimension], id) => ({
      id, name, labels: dimension.labels.join(", "), description: dimension.description ?? "",
    })),
  };
}

function prepareUpdate(draft: Draft, expected: number): ClassifierUpdate {
  if (!classifierName.test(draft.slug) || !classifierModel.test(draft.model)) {
    throw new Error("Enter a valid classifier identifier and model.");
  }
  const cap = parseDollarCap(draft.cap);
  if (cap == null) throw new Error("Enter a maximum estimated cost between $0 and $1,000, with up to nine decimal places.");
  const names = new Set<string>();
  const taxonomy: Taxonomy = Object.fromEntries(draft.dimensions.map((dimension) => {
    const name = dimension.name.trim();
    const labels = dimension.labels.split(/[,\n]/).map((label) => label.trim()).filter(Boolean);
    const description = dimension.description.trim();
    if (!classifierName.test(name) || names.has(name)) throw new Error("Use a unique lowercase identifier for each dimension.");
    if (labels.length < 2 || labels.length > 16 || new Set(labels).size !== labels.length ||
        labels.some((label) => !classifierName.test(label))) {
      throw new Error(`Enter 2–16 distinct lowercase label identifiers for ${name}.`);
    }
    if (textBytes(description) > 160 || description.includes("\0")) {
      throw new Error(`The description for ${name} must contain at most 160 UTF-8 bytes.`);
    }
    names.add(name);
    return [name, { labels, ...(description && { description }) }];
  }));
  return { expected_revision: expected, model: draft.model, enabled: draft.enabled, max_cost_usd_nanos: cap, taxonomy };
}

export function ClassifierTaxonomy({ taxonomy }: { taxonomy: Taxonomy }) {
  return <dl className="grid gap-2 sm:grid-cols-2">
    {Object.entries(taxonomy).map(([name, dimension]) => <div key={name} className="min-w-0 rounded-lg border border-border p-2.5">
      <dt className="wrap-anywhere font-mono text-xs font-medium">{name}</dt>
      <dd className="space-y-1.5 pt-1">
        {dimension.description && <p className="wrap-anywhere text-xs text-muted">{dimension.description}</p>}
        <div className="flex flex-wrap gap-1">{dimension.labels.map((label) => <Badge key={label} tone="muted">{label}</Badge>)}</div>
      </dd>
    </div>)}
  </dl>;
}

export function ProjectClassifiers({ scope }: { scope: ProjectScope }) {
  const { account_id, project_id } = scope;
  const [versions, setVersions] = useState<Classifier[]>();
  const [models, setModels] = useState<string[]>();
  const [catalogError, setCatalogError] = useState("");
  const [selected, setSelected] = useState("");
  const [reload, setReload] = useState(0);
  const [loaded, setLoaded] = useState(0);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    setError("");
    classifiersApi.list({ account_id, project_id }, signal).then((result) => {
      signal.throwIfAborted();
      setVersions(result);
      setLoaded(reload);
    }).catch((cause) => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, [account_id, project_id, reload]);

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    setCatalogError("");
    scopedModelCatalog({ account_id, project_id }, signal).then((catalog) => {
      signal.throwIfAborted();
      setModels(catalog.models.filter((model) => (!model.resolved_model || model.resolved_model === model.id) &&
        classifierModel.test(model.id) && hasClassifierChat(model.capabilities)).map((model) => model.id).sort());
    }).catch((cause) => { if (!controller.signal.aborted) setCatalogError(errorMessage(cause)); });
    return () => controller.abort();
  }, [account_id, project_id, reload]);

  const current = versions?.find((version) => version.slug === selected);
  const refresh = () => { setReload((value) => value + 1); setStatus(""); };
  return <div className="space-y-4">
    <div>
      <h2 id="project-classifiers-title" className="font-display text-xl font-semibold">Request classifiers</h2>
      <p className="mt-1 text-sm text-muted">Publish a taxonomy to label eligible retained chat on demand. Each classification requires explicit approval from an organization owner or admin.</p>
    </div>
    {error && <div className="space-y-2"><p className={errorClass} role="alert">{error}</p>
      <Button type="button" size="sm" variant="outline" onClick={refresh}>Retry classifier settings</Button></div>}
    {!versions && !error && <p className="text-sm text-muted" role="status">Loading classifiers…</p>}
    {versions && <div className="flex flex-col gap-4 lg:flex-row">
      <div className="w-full shrink-0 space-y-2 lg:w-56">
        {versions.length === 0 && <p className="text-sm text-muted">No classifiers published.</p>}
        <ul className="space-y-1">
          {versions.map((version) => <li key={version.slug}>
            <Button type="button" variant={selected === version.slug ? "outline" : "ghost"} className="h-auto min-h-9 w-full justify-between gap-2 py-2"
              aria-pressed={selected === version.slug} onClick={() => { setSelected(version.slug); setStatus(""); }}>
              <span className="min-w-0 wrap-anywhere">{version.slug}</span>
              <span className="shrink-0 text-xs text-muted">r{version.revision}</span>
            </Button>
          </li>)}
        </ul>
        <Button type="button" variant="outline" onClick={() => { setSelected(""); setStatus(""); }} aria-pressed={!selected}>New classifier</Button>
      </div>
      <div className="min-w-0 flex-1 space-y-4">
        <ClassifierEditor key={`${selected}:${current?.revision ?? 0}:${loaded}`} scope={scope} current={current} models={models}
          catalogError={catalogError} onRefreshCatalog={refresh} onSaved={(version) => {
            setVersions((previous) => [...(previous ?? []).filter((item) => item.slug !== version.slug), version]
              .sort((a, b) => a.slug.localeCompare(b.slug)));
            setSelected(version.slug);
            setStatus(`Published ${version.slug} revision ${version.revision}.`);
          }} />
        {status && <p role="status" className="text-sm text-muted">{status}</p>}
        {current && <ClassifierRevisions key={`${current.slug}:${current.revision}`} scope={scope} current={current} />}
      </div>
    </div>}
  </div>;
}

function ClassifierEditor({ scope, current, models, catalogError, onRefreshCatalog, onSaved }: {
  scope: ProjectScope; current?: Classifier; models?: string[]; catalogError: string; onRefreshCatalog: () => void;
  onSaved: (version: Classifier) => void;
}) {
  const { account_id, project_id } = scope;
  const [draft, setDraft] = useState(() => draftFrom(current));
  const [evidence, setEvidence] = useState<{ model: string; eligible: boolean; error?: string }>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [conflict, setConflict] = useState(false);
  const pending = useRef<AbortController | null>(null);
  const nextDimension = useRef(draft.dimensions.length);
  const modelOptions = useId();
  const selectedModel = draft.model;
  const canInspect = classifierModel.test(selectedModel) && (models?.includes(selectedModel) || selectedModel === current?.model);

  useEffect(() => () => pending.current?.abort(), []);
  useEffect(() => {
    if (!canInspect) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    readModelOffers({ account_id, project_id }, selectedModel, signal).then((result) => {
      signal.throwIfAborted();
      const eligible = (!result.resolved_model || result.resolved_model === selectedModel) &&
        result.offers.some((offer) => !offer.fixture && !offer.consumer_funding_required &&
          offer.data_handling?.retention_seconds === 0 && hasClassifierChat(offer.capabilities));
      setEvidence({ model: selectedModel, eligible });
    }).catch((cause) => {
      if (!controller.signal.aborted) setEvidence({ model: selectedModel, eligible: false, error: errorMessage(cause) });
    });
    return () => controller.abort();
  }, [account_id, project_id, selectedModel, canInspect, models]);

  const eligible = canInspect && evidence?.model === selectedModel && evidence.eligible;
  function changeDimension(id: number, patch: Partial<DimensionDraft>) {
    setDraft((value) => ({ ...value, dimensions: value.dimensions.map((dimension) => dimension.id === id ? { ...dimension, ...patch } : dimension) }));
  }
  async function save(event: FormEvent) {
    event.preventDefault();
    if (pending.current || (draft.enabled && !eligible)) return;
    let update: ClassifierUpdate;
    try { update = prepareUpdate(draft, current?.revision ?? 0); }
    catch (cause) { setError(cause instanceof Error ? cause.message : errorMessage(cause)); return; }
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    setError("");
    setConflict(false);
    try {
      const updated = await classifiersApi.update(scope, draft.slug, update, AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]));
      if (!controller.signal.aborted) onSaved(updated);
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(errorMessage(cause));
        setConflict(cause instanceof ApiError && (cause.status === 409 || cause.status === 0) || cause instanceof DOMException && cause.name === "TimeoutError");
      }
    } finally {
      pending.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <form className="space-y-4 rounded-xl border border-border p-3 sm:p-4" onSubmit={save}>
    <div className="flex flex-wrap items-center gap-2">
      <h3 className="text-sm font-semibold">{current ? `Edit ${current.slug}` : "Create classifier"}</h3>
      {current && <Badge tone={current.enabled ? "green" : "muted"}>Revision {current.revision} · {current.enabled ? "Enabled" : "Disabled"}</Badge>}
    </div>
    <fieldset disabled={busy} className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block space-y-1 text-sm">Classifier identifier
          <Input value={draft.slug} readOnly={!!current} required maxLength={40} onChange={(event) => setDraft({ ...draft, slug: event.target.value })} placeholder="support-intent" />
        </label>
        <label className="block space-y-1 text-sm">Maximum estimate per classification (USD)
          <Input value={draft.cap} required inputMode="decimal" onChange={(event) => setDraft({ ...draft, cap: event.target.value })} placeholder="0.01" />
        </label>
      </div>
      <label className="block space-y-1 text-sm">Classifier model
        <Input value={selectedModel} list={modelOptions} required maxLength={64} onChange={(event) => setDraft({ ...draft, model: event.target.value })} />
        <datalist id={modelOptions}>{models?.map((model) => <option key={model} value={model} />)}</datalist>
      </label>
      <div className="text-xs text-muted">
        <p>Enabled classifiers require a concrete structured-output model with declared zero upstream retention.</p>
        {selectedModel && evidence?.model === selectedModel && (eligible
          ? <p role="status">Project offer lists structured output and zero upstream retention.</p>
          : <p role="status">{evidence.error ?? "No eligible offer was found for this model."}</p>)}
        {canInspect && evidence?.model !== selectedModel && <p role="status">Checking project offers…</p>}
        {catalogError && <p role="alert">{catalogError} <button type="button" className="text-brand underline" onClick={onRefreshCatalog}>Retry model discovery</button></p>}
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={draft.enabled} onChange={(event) => setDraft({ ...draft, enabled: event.target.checked })} />
        Enable manual classification
      </label>
      <div className="space-y-2">
        <h4 className="text-sm font-semibold">Taxonomy</h4>
        <p className="text-xs text-muted">Define 1–8 dimensions, each with 2–16 lowercase labels. Identifiers start with a letter and may include digits, dashes and underscores.</p>
        {draft.dimensions.map((dimension, index) => <fieldset key={dimension.id} className="space-y-2 rounded-lg border border-border p-3">
          <legend className="px-1 text-xs font-medium">Dimension {index + 1}</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            <label className="block space-y-1 text-sm">Dimension name
              <Input value={dimension.name} required maxLength={40} onChange={(event) => changeDimension(dimension.id, { name: event.target.value })} placeholder="intent" />
            </label>
            <label className="block space-y-1 text-sm">Allowed labels
              <Input value={dimension.labels} required onChange={(event) => changeDimension(dimension.id, { labels: event.target.value })} placeholder="billing, support, unknown" />
            </label>
          </div>
          <label className="block space-y-1 text-sm">Description (optional)
            <Textarea value={dimension.description} rows={2} maxLength={160} onChange={(event) => changeDimension(dimension.id, { description: event.target.value })} />
          </label>
          {draft.dimensions.length > 1 && <Button type="button" size="sm" variant="ghost" onClick={() =>
            setDraft({ ...draft, dimensions: draft.dimensions.filter(({ id }) => id !== dimension.id) })}>Remove dimension {index + 1}</Button>}
        </fieldset>)}
        <Button type="button" size="sm" variant="outline" disabled={draft.dimensions.length >= 8} onClick={() =>
          setDraft({ ...draft, dimensions: [...draft.dimensions, { id: nextDimension.current++, name: "", labels: "", description: "" }] })}>Add dimension</Button>
      </div>
    </fieldset>
    {error && <p role="alert" className={errorClass}>{error}</p>}
    <div className="flex flex-wrap gap-2">
      <Button type="submit" disabled={busy || conflict || (draft.enabled && !eligible)}>{busy ? "Publishing…" : "Publish revision"}</Button>
      {conflict && <Button type="button" variant="outline" onClick={onRefreshCatalog}>Reload current revision</Button>}
    </div>
  </form>;
}

function ClassifierRevisions({ scope, current }: { scope: ProjectScope; current: Classifier }) {
  const { account_id, project_id } = scope;
  const [open, setOpen] = useState(false);
  const [page, setPage] = useState<Classifier[]>();
  const [before, setBefore] = useState<number>();
  const [reload, setReload] = useState(0);
  const [error, setError] = useState("");
  const load = useCallback(() => setReload((value) => value + 1), []);
  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setPage(undefined);
    setError("");
    classifiersApi.versions({ account_id, project_id }, current.slug, before, AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)])).then((versions) => {
      if (!controller.signal.aborted) setPage(versions);
    }).catch((cause) => { if (!controller.signal.aborted) setError(errorMessage(cause)); });
    return () => controller.abort();
  }, [account_id, project_id, current.slug, open, before, reload]);

  return <details className="space-y-2 rounded-xl border border-border p-3" onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-sm font-semibold">Published revisions</summary>
    {open && <>
      {!page && !error && <p role="status" className="text-sm text-muted">Loading revisions…</p>}
      {error && <div className="space-y-2"><p role="alert" className={errorClass}>{error}</p>
        <Button type="button" variant="outline" size="sm" onClick={load}>Retry revisions</Button></div>}
      {page?.length === 0 && <p className="text-sm text-muted">No revisions on this page.</p>}
      {page?.map((version) => <details key={version.revision} className="space-y-2 border-t border-border py-2">
        <summary className="cursor-pointer text-sm">Revision {version.revision} · {version.enabled ? "Enabled" : "Disabled"}{version.revision === current.revision && " · Current"}</summary>
        <div className="space-y-2 text-sm">
          <p className="wrap-anywhere">{version.model} · Up to ${dollarText(version.max_cost_usd_nanos)} estimated</p>
          <time dateTime={version.created_at} className="text-xs text-muted">{revisionTime.format(new Date(version.created_at))}</time>
          <ClassifierTaxonomy taxonomy={version.taxonomy} />
        </div>
      </details>)}
      {before !== undefined && <Button type="button" variant="ghost" size="sm" onClick={() => setBefore(undefined)}>Newest revisions</Button>}
      {page?.length === 100 && <Button type="button" variant="ghost" size="sm" onClick={() => setBefore(page.at(-1)?.revision)}>Older revisions</Button>}
    </>}
  </details>;
}
