import { useEffect, useId, useRef, useState } from "react";
import { Plus, Search, Sparkles, Trash2 } from "lucide-react";
import { MODEL_BY_SLUG } from "@/lib/catalog";
import { modelName } from "./ComponentLibrary";
import { errorMessage, gatewayRequest } from "@/lib/gateway";
import type { ModelCatalog } from "@/surfaces/comparison/api";
import { catalogAdvice, type Advice } from "@/surfaces/models/model-advisor";
import { outputFieldChoices, outputFieldLabels, outputFields, outputOptionLabel, outputValues } from "@/surfaces/projects/outputDefaultChoices";
import { bindingModes, defaultBinding, nextId, setBinding, updateStep } from "./editor";
import { setStepOutput, workflowOutputProfiles } from "./outputChoices";
import { ToolParameters } from "./ToolParameters";
import { acceptsKind, canWire, conditionOptions, guardSetting, isFileInput, modelCanWireAssetFields, rerankCandidateSlots, stepSettings } from "./wiring";
import type { Binding, Capabilities, ConditionOperator, Graph, SelectKind, Setting, Step, WorkflowModel } from "./types";
import { Select, Button } from "@/components/ui";

function ModelSearch({ models, step, focusedField, onSelect }: {
  models: WorkflowModel[]; step: Step; focusedField?: string; onSelect: (id: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [advice, setAdvice] = useState<Advice>();
  const [error, setError] = useState("");
  const request = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => request.current?.abort(), []);
  const eligible = models.filter((model) => model.kind === step.kind && modelCanWireAssetFields(model, step, focusedField));
  const match = eligible.filter((model) => [modelName(model.id), model.id, ...model.providers]
    .some((value) => value.toLowerCase().includes(query.toLowerCase())));

  async function advise() {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError("");
    const job = `${step.title}. Recommend models for this ${step.kind} step.`;
    const ids = eligible.map(({ id }) => id).filter((id) => Object.hasOwn(MODEL_BY_SLUG, id)).slice(0, 32);
    const fallback = () => {
      const hints = catalogAdvice(job).recommendations.filter(({ slug }) => eligible.some(({ id }) => id === slug));
      return { sources: [], recommendations: hints.length ? hints : eligible.slice(0, 3).map(({ id, providers }) => ({
        slug: id, reason: `Configured for this step through ${providers.join(" or ")}.`,
      })) };
    };
    try {
      const data = ids.length
        ? await gatewayRequest<Advice>("/v1/model-advisor", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ job, catalog_candidates: ids }), signal: controller.signal,
        }) : fallback();
      if (!controller.signal.aborted) {
        const recommendations = data.recommendations.filter(({ slug }) => eligible.some(({ id }) => id === slug));
        setAdvice(recommendations.length ? { ...data, recommendations } : fallback());
      }
    } catch (failure) {
      if (!controller.signal.aborted) {
        setAdvice(fallback());
        setError(`${errorMessage(failure)} Showing configured catalog matches.`);
      }
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  return <div className="wf-stack">
    <div className="wf-model-selection">
      <div><small>Model</small><strong>{modelName(step.model)}</strong></div>
      <Button variant="secondary" size="sm" type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Search size={14} /> Search
      </Button>
    </div>
    {open && <section className="wf-model-options" aria-label="Compatible models">
      <input className="wf-control" type="search" autoFocus aria-label="Search compatible models" placeholder="Search models or providers"
        value={query} onChange={(event) => setQuery(event.target.value)} />
      {match.map((model) => <button className="wf-option" key={model.id} type="button" aria-pressed={model.id === step.model}
        onClick={() => { onSelect(model.id); setOpen(false); }}>
        <strong>{modelName(model.id)}</strong><small>{model.providers.join(" · ")}</small>
      </button>)}
      {!match.length && <p className="wf-muted">No compatible models match this step.</p>}
    </section>}
    <Button type="button" variant="secondary" size="sm" disabled={!eligible.length || busy} onClick={() => void advise()}>
      <Sparkles size={14} /> {busy ? "Researching…" : "Ask Model Advisor"}
    </Button>
    {advice && <div className="wf-advice">
      {error && <p role="status" className="wf-muted">{error}</p>}
      {advice.recommendations.map((model) => <article key={model.slug} className="wf-advice-item">
        <strong>{modelName(model.slug)}</strong><p>{model.reason}</p>
        {model.tradeoff && <p className="wf-muted">{model.tradeoff}</p>}
        <Button variant="secondary" size="sm" type="button" onClick={() => onSelect(model.slug)}>Select model</Button>
      </article>)}
    </div>}
  </div>;
}

function BindingEditor(props: {
  graph: Graph; step: Step; setting: Setting; model?: WorkflowModel; focused?: boolean; onChange: (graph: Graph) => void;
}) {
  const { graph, step, setting, model, focused, onChange } = props;
  const binding = step.settings[setting.name];
  const remembered = useRef<Partial<Record<Binding["source"], Binding>>>({});
  const connected = graph.nodes.filter((node) => canWire(graph, { source: "step", step: node.id }, { step, setting }));
  const requestInputs = Object.entries(graph.inputs).filter(([, field]) => acceptsKind(setting.kind, field.kind));
  const assigned = (value?: Binding) => onChange(updateStep(graph, setBinding(step, setting, value)));
  const choices = setting.name === "aspect_ratio" ? model?.aspect_ratios
    : setting.name === "resolution" ? model?.resolutions
    : setting.name === "duration_seconds" ? model?.durations : undefined;
  const signedInteger = step.kind === "condition" || step.kind === "select";

  function addInput() {
    if (setting.kind !== "text" && setting.kind !== "integer" && setting.kind !== "boolean" && !isFileInput(setting.kind)) return;
    const key = nextId(setting.name, Object.keys(graph.inputs));
    onChange(updateStep({ ...graph, inputs: { ...graph.inputs, [key]: {
      title: setting.label, kind: setting.kind, default: null,
    } } }, setBinding(step, setting, { source: "request", field: key })));
  }

  const unavailableAssetInput = !step.tool && isFileInput(setting.kind) && model
    && !modelCanWireAssetFields(model, step, setting.name);
  return <fieldset className="wf-binding" data-focused={focused || undefined}>
    <legend>{setting.label}</legend>
    {unavailableAssetInput && <small>Choose a model that accepts this asset input.</small>}
    <Select aria-label={`${setting.label} source`} value={binding?.source ?? ""} onValueChange={(value) => {
      const source = value as Binding["source"] | "";
      if (binding) remembered.current[binding.source] = binding;
      if (!source) {
        assigned();
        return;
      }
      const previous = remembered.current[source];
      const available = previous && (previous.source !== "step" && previous.source !== "request"
        || canWire(graph, previous, { step, setting }));
      assigned(available ? previous : defaultBinding(source, setting, graph, step));
    }}>
      <option value="" disabled={setting.required}>Unset</option>
      {bindingModes(setting, step).map(({ value, label }) =>
        <option key={value} value={value} disabled={!!unavailableAssetInput}>{label}</option>)}
    </Select>
    {binding?.source === "fixed" && (setting.kind === "boolean"
      ? <Select aria-label={`${setting.label} value`} value={String(binding.value)}
        onValueChange={(value) => assigned({ source: "fixed", value: value === "true" })}>
        <option value="true">True</option><option value="false">False</option>
      </Select>
      : choices?.length
      ? <Select aria-label={`${setting.label} value`} value={String(binding.value)} onValueChange={(value) =>
        assigned({ source: "fixed", value: setting.kind === "integer" ? Number(value) : value })}>
        {!choices.some((choice) => choice === binding.value) && <option value={String(binding.value)}>{String(binding.value) || "Choose a value"}</option>}
        {choices.map((choice) => <option value={choice} key={choice}>{choice}</option>)}
      </Select>
      : setting.kind === "integer"
        ? <input aria-label={`${setting.label} value`} type="number" min={signedInteger ? -32000 : 1} max={32000} step={1}
          value={typeof binding.value === "number" && Number.isFinite(binding.value) ? binding.value : ""}
          onChange={(event) => assigned({ source: "fixed", value: event.target.valueAsNumber })} />
        : <textarea aria-label={`${setting.label} value`} rows={setting.name === "prompt" || setting.name === "system" ? 3 : 1}
          maxLength={setting.name === "query" ? 800 : undefined}
          value={String(binding.value)} onChange={(event) => assigned({ source: "fixed", value: event.target.value })} />)}
    {binding?.source === "request" && <div className="wf-stack">
      <Select aria-label={`${setting.label} request input`} value={binding.field}
        onValueChange={(value) => assigned({ source: "request", field: value })}>
        <option value="">Choose a request field</option>
        {requestInputs.map(([name, input]) => <option key={name} value={name}>{input.title} · {name}</option>)}
      </Select>
      <Button type="button" variant="secondary" size="sm" disabled={Object.keys(graph.inputs).length >= 24} onClick={addInput}><Plus size={14} /> Create request field</Button>
    </div>}
    {binding?.source === "step" && <Select aria-label={`${setting.label} connected step`} value={binding.step}
      onValueChange={(value) => assigned({ source: "step", step: value })}>
      <option value="">Choose a compatible step</option>
      {connected.map((node) => <option key={node.id} value={node.id}>{node.title}</option>)}
    </Select>}
    {binding?.source === "template" && <>
      <textarea aria-label={`${setting.label} template`} rows={3} value={binding.text}
        onChange={(event) => assigned({ source: "template", text: event.target.value })} />
      <small>Insert a value with <code>{"{{input.brief}}"}</code> or <code>{"{{step.text_1}}"}</code>.</small>
    </>}
  </fieldset>;
}

function StepOutputControls({ step, model, catalog, onUpdate }: {
  step: Step; model?: WorkflowModel; catalog?: ModelCatalog | null; onUpdate: (next: Step) => void;
}) {
  const profiles = workflowOutputProfiles(step, model, catalog);
  const selected = outputValues(step.output);
  const fields = outputFields.map((field) => ({ field, choices: outputFieldChoices(profiles, selected, field) }))
    .filter(({ field, choices }) => selected[field] || choices.length);
  if (!fields.length) return null;
  return <fieldset className="wf-binding">
    <legend>Output settings</legend>
    {fields.map(({ field, choices }) => <label className="wf-field" key={field}>{outputFieldLabels[field]}
      <Select value={selected[field]} onValueChange={(value) => onUpdate(setStepOutput(step, field, value))}>
        <option value="">Inherit routing defaults</option>
        {selected[field] && !choices.includes(selected[field]) &&
          <option value={selected[field]}>{outputOptionLabel(field, selected[field])} (saved)</option>}
        {choices.map((choice) => <option key={choice} value={choice}>{outputOptionLabel(field, choice)}</option>)}
      </Select>
    </label>)}
  </fieldset>;
}

function ReviewedOffer({ type, offers = [], step, onUpdate }: {
  type: "search" | "fetch" | "decision" | "rerank"; offers?: string[]; step: Step; onUpdate: (step: Step) => void;
}) {
  const pinnedOffer = step.pinned_offer_id ?? "";
  return <label className="wf-field">Reviewed {type} offer
    <Select value={pinnedOffer} onValueChange={(value) => onUpdate({ ...step, pinned_offer_id: value || undefined })}>
      <option value="">Choose an exact offer</option>
      {pinnedOffer && !offers.includes(pinnedOffer) && <option value={pinnedOffer}>{pinnedOffer} (unavailable)</option>}
      {offers.map((offer) => <option value={offer} key={offer}>{offer}</option>)}
    </Select>
  </label>;
}

function RerankSettings({ step, model, onUpdate }: { step: Step; model?: WorkflowModel; onUpdate: (step: Step) => void }) {
  const count = Math.max(1, ...rerankCandidateSlots.map((slot, index) => Object.hasOwn(step.settings, slot) ? index + 1 : 0));
  const top = step.settings.top_n;
  const topN = top?.source === "fixed" && typeof top.value === "number" ? top.value : Math.min(count, 3);
  function resize(size: number) {
    const settings = { ...step.settings };
    rerankCandidateSlots.forEach((slot, index) => {
      if (index < size) settings[slot] ??= { source: "fixed", value: "" };
      else delete settings[slot];
    });
    if (settings.top_n && topN > size) settings.top_n = { source: "fixed", value: size };
    onUpdate({ ...step, settings });
  }
  return <fieldset className="wf-binding">
    <legend>Ranking settings</legend>
    <ReviewedOffer type="rerank" offers={model?.rerank_offer_ids} step={step} onUpdate={onUpdate} />
    <label className="wf-field">Candidate count
      <Select value={String(count)} onValueChange={(value) => resize(Number(value))}>
        {rerankCandidateSlots.map((slot, index) => <option key={slot} value={String(index + 1)}>{index + 1}</option>)}
      </Select>
    </label>
    <label className="wf-field">Ranked results
      <Select value={String(topN)} onValueChange={(value) => onUpdate({ ...step,
        settings: { ...step.settings, top_n: { source: "fixed", value: Number(value) } },
      })}>
        {rerankCandidateSlots.slice(0, count).map((slot, index) => <option key={slot} value={String(index + 1)}>{index + 1}</option>)}
      </Select>
    </label>
    <small>Provide one text binding per candidate. Named outputs show original positions and scores. Connected text steps receive excerpts in ranked order.</small>
  </fieldset>;
}

function DecisionSettings({ step, model, onUpdate }: { step: Step; model?: WorkflowModel; onUpdate: (step: Step) => void }) {
  const binding = step.settings.question;
  const question = binding?.source === "fixed" && typeof binding.value === "string" ? binding.value : "";
  const tooLong = new TextEncoder().encode(question).length > 512;
  const answer = step.decision_answer;
  const invalidChoice = answer?.type === "choice" && (answer.options.length < 2 || answer.options.length > 16
    || new Set(answer.options).size !== answer.options.length || answer.options.some((option) => !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(option)));
  const invalidScore = answer?.type === "score" && (!Number.isInteger(answer.min) || !Number.isInteger(answer.max)
    || answer.min < -10000 || answer.max > 10000 || answer.min >= answer.max);
  return <fieldset className="wf-binding">
    <legend>Decision settings</legend>
    <ReviewedOffer type="decision" offers={model?.decision_offer_ids} step={step} onUpdate={onUpdate} />
    <label className="wf-field">Decision question
      <textarea value={question} maxLength={512} aria-invalid={tooLong}
        onChange={(event) => onUpdate({ ...step,
          settings: { ...step.settings, question: { source: "fixed", value: event.target.value } },
        })} />
    </label>
    {tooLong && <p className="wf-error" role="status">Use up to 512 UTF-8 bytes for the question.</p>}
    <label className="wf-field">Answer format
      <Select value={answer?.type ?? "boolean"} onValueChange={(type) => onUpdate({ ...step,
        decision_answer: type === "choice" ? { type, options: ["review", "continue"] }
          : type === "score" ? { type, min: -2, max: 2 } : undefined,
      })}>
        <option value="boolean">Boolean</option><option value="choice">Choice</option><option value="score">Score</option>
      </Select>
    </label>
    {answer?.type === "choice" && <>
      <label className="wf-field">Choice options
        <textarea value={answer.options.join("\n")} rows={4} maxLength={16 * 65} aria-invalid={invalidChoice}
          onChange={(event) => onUpdate({ ...step, decision_answer: { ...answer, options: event.target.value.split("\n") } })} />
      </label>
      <small>Enter 2 to 16 distinct labels, one per line. Use letters, digits, underscores, hyphens, periods, or colons.</small>
      {invalidChoice && <p className="wf-error" role="status">Check the number, length, and uniqueness of the choice labels.</p>}
    </>}
    {answer?.type === "score" && <>
      {(["min", "max"] as const).map((bound) => <label className="wf-field" key={bound}>
        {bound === "min" ? "Minimum score" : "Maximum score"}
        <input type="number" min={-10000} max={10000} step={1} aria-invalid={invalidScore}
          value={Number.isFinite(answer[bound]) ? answer[bound] : ""}
          onChange={(event) => onUpdate({ ...step, decision_answer: { ...answer, [bound]: event.target.valueAsNumber } })} />
      </label>)}
      {invalidScore && <p className="wf-error" role="status">Choose ordered whole-number bounds from −10,000 to 10,000.</p>}
    </>}
    <small>{answer?.type === "choice" ? "Connect the chosen label to a text comparison or text input."
      : answer?.type === "score" ? "Connect the integer score to a numeric Condition, such as a threshold comparison."
      : "Connect the Boolean answer to a Condition to choose a branch."}</small>
  </fieldset>;
}

function WebRetrievalSettings({ step, model, onUpdate }: { step: Step; model?: WorkflowModel; onUpdate: (step: Step) => void }) {
  const fetch = step.kind === "web_fetch";
  const limit = step.settings.max_results;
  const count = limit?.source === "fixed" && typeof limit.value === "number" ? limit.value : 5;
  const page = step.settings.url;
  return <fieldset className="wf-binding">
    <legend>{fetch ? "Fetch routing" : "Search routing"}</legend>
    <ReviewedOffer type={fetch ? "fetch" : "search"} offers={fetch ? model?.fetch_offer_ids : model?.search_offer_ids}
      step={step} onUpdate={onUpdate} />
    {fetch ? <label className="wf-field">Page URL
      <input type="url" placeholder="https://example.org/page" maxLength={2048}
        value={page?.source === "fixed" && typeof page.value === "string" ? page.value : ""}
        onChange={(event) => onUpdate({ ...step,
          settings: { ...step.settings, url: { source: "fixed", value: event.target.value } },
        })} />
    </label> : <label className="wf-field">Maximum search results
      <Select value={String(count)} onValueChange={(value) => onUpdate({ ...step,
        settings: { ...step.settings, max_results: { source: "fixed", value: Number(value) } },
      })}>
        {Array.from({ length: 10 }, (_, index) => <option value={String(index + 1)} key={index + 1}>{index + 1}</option>)}
      </Select>
    </label>}
    <small>{fetch ? "Fetch checks the chosen offer’s reviewed domains and reads a cached copy of this exact page. Use a public HTTPS URL without a port, query, or fragment."
      : "Search uses the chosen offer’s reviewed domains."} Connected text steps receive excerpts as untrusted source data.</small>
  </fieldset>;
}

function DateTimeFields({ step, onUpdate }: { step: Step; onUpdate: (step: Step) => void }) {
  const zoneChoices = useId();
  const zoneInput = `${zoneChoices}-input`;
  const zoneHint = `${zoneChoices}-hint`;
  function read(name: string, fallback: string) {
    const binding = step.settings[name];
    return binding?.source === "fixed" && typeof binding.value === "string" ? binding.value : fallback;
  }
  function save(name: string, value: string) {
    onUpdate({ ...step, settings: { ...step.settings, [name]: { source: "fixed", value } } });
  }
  return <>
    <div className="wf-field">
      <label htmlFor={zoneInput}>Time zone</label>
      <input id={zoneInput} aria-describedby={zoneHint} value={read("timezone", "UTC")} list={zoneChoices} maxLength={64} spellCheck={false}
        onChange={(event) => save("timezone", event.target.value)} />
      <small id={zoneHint}>Enter an IANA time zone such as America/Chicago.</small>
    </div>
    <datalist id={zoneChoices}>
      {["UTC", "America/Los_Angeles", "America/Chicago", "America/New_York", "Europe/London", "Asia/Kolkata", "Asia/Tokyo", "Australia/Sydney"]
        .map((zone) => <option key={zone} value={zone} />)}
    </datalist>
    <label className="wf-field">Output format
      <Select value={read("format", "rfc3339")} onValueChange={(value) => save("format", value)}>
        <option value="rfc3339">Date and time with offset</option>
        <option value="date">Local date</option>
        <option value="unix_seconds">Unix seconds</option>
      </Select>
    </label>
  </>;
}

export function StepInspector({ graph, step, capabilities, outputCatalog, onChange, onRemove, focusedField }: {
  graph: Graph; step: Step; capabilities: Capabilities; outputCatalog?: ModelCatalog | null;
  onChange: (graph: Graph) => void; onRemove: () => void; focusedField?: string;
}) {
  const advanced = useRef<HTMLDetailsElement>(null);
  const model = capabilities.models.find((item) => item.id === step.model && item.kind === step.kind);
  const primitive = capabilities.primitives.find((item) => item.kind === step.kind);
  const settings = stepSettings(step, primitive?.settings);
  const required = settings.filter((setting) => setting.required);
  const optional = settings.filter((setting) => !setting.required);
  const binding = capabilities.tools?.find((item) => item.revision === step.tool?.binding_revision);
  const operation = binding?.manifest.tools.find((item) => item.id === step.model && item.revision === step.tool?.revision);
  const logic = step.kind === "condition" || step.kind === "select" || step.kind === "approval";
  const clock = step.kind === "date_time";
  const configuresOutput = !step.tool && (step.kind === "image" || step.kind === "video");
  const optionalConfigured = optional.filter(({ name }) => !!step.settings[name]).length
    + (configuresOutput ? Object.keys(step.output ?? {}).length : 0);
  const gateCandidates = capabilities.logic_steps
    ? graph.nodes.filter((node) => canWire(graph, { source: "step", step: node.id }, { step, setting: guardSetting }))
    : [];
  const update = (next: Step) => onChange(updateStep(graph, next));
  const focusIsOptional = optional.some(({ name }) => name === focusedField);

  useEffect(() => {
    if (focusIsOptional && advanced.current) advanced.current.open = true;
  }, [focusedField, focusIsOptional]);

  const field = (setting: Setting) => <BindingEditor key={setting.name} graph={graph} step={step}
    setting={setting} model={model} onChange={onChange} focused={focusedField === setting.name} />;
  const tool = step.tool;
  const webRetrieval = step.kind === "web_search" || step.kind === "web_fetch";
  const decision = step.kind === "decision";
  const rerank = step.kind === "rerank";
  return <aside className="wf-inspector" aria-label="Step inspector">
    <div className="wf-inspector-heading"><span>{tool ? "Media tool" : (primitive?.label ?? (logic ? "Flow control" : clock ? "Workflow utility" : step.kind))}</span><h3>{step.title}</h3></div>
    <label className="wf-field">Step name<input value={step.title} maxLength={100}
      onChange={(event) => onChange(updateStep(graph, { ...step, title: event.target.value }))} /></label>
    {tool ? <div className="wf-model-selection"><div>
      <small>{binding?.name ?? "Binding unavailable"} · Revision {tool.revision}</small>
      <strong>{operation?.label ?? step.model}</strong>
    </div></div> : !logic && !clock && <ModelSearch step={step} models={capabilities.models}
      focusedField={focusedField}
      onSelect={(id) => update({ ...step, model: id, ...((webRetrieval || decision || rerank) && id !== step.model && { pinned_offer_id: undefined }) })} />}
    {webRetrieval && <WebRetrievalSettings step={step} model={model} onUpdate={update} />}
    {decision && <DecisionSettings step={step} model={model} onUpdate={update} />}
    {rerank && <RerankSettings step={step} model={model} onUpdate={update} />}
    {clock && <DateTimeFields step={step} onUpdate={update} />}
    {step.kind === "approval" && <p className="wf-muted">The step name appears in Runs. Connect the Boolean output to a Condition to choose what each decision runs.</p>}
    {step.kind === "condition" && <label className="wf-field">Operator
      <Select value={step.condition ?? "is_true"} onValueChange={(value) => {
        const condition = value as ConditionOperator;
        const before = conditionOptions[step.condition ?? "is_true"];
        const after = conditionOptions[condition];
        const settings = before.kind === after.kind ? { ...step.settings } : {};
        if (!after.pair) delete settings.right;
        update({ ...step, condition, settings });
      }}>
        {Object.entries(conditionOptions).map(([id, option]) => <option key={id} value={id}>{option.label}</option>)}
      </Select>
    </label>}
    {step.kind === "select" && <label className="wf-field">Result type
      <Select value={step.select_type ?? "text"} onValueChange={(value) => {
        const select_type = value as SelectKind;
        const condition = step.settings.condition;
        update({ ...step, select_type, settings: condition ? { condition } : {} });
      }}>
        <option value="text">Text</option><option value="boolean">Boolean</option><option value="integer">Integer</option>
        <option value="image">Image</option><option value="video">Video</option><option value="audio">Audio</option>
        <option value="mesh">3D mesh</option><option value="document">Document</option>
        <option value="metadata">Metadata</option><option value="archive">Archive</option>
      </Select>
    </label>}
    {!!(gateCandidates.length || step.when) && <fieldset className="wf-binding" data-focused={focusedField === guardSetting.name || undefined}>
      <legend>Run when</legend>
      <Select aria-label="Run when condition" value={step.when?.condition ?? ""} onValueChange={(value) => {
        const condition = value;
        update({ ...step, when: condition ? { condition, outcome: step.when?.outcome ?? true } : undefined });
      }}>
        <option value="">Follow connected inputs</option>
        {step.when && !gateCandidates.some((node) => node.id === step.when?.condition)
          && <option value={step.when.condition}>Unavailable condition</option>}
        {gateCandidates.map((node) => <option key={node.id} value={node.id}>{node.title}</option>)}
      </Select>
      {step.when && <Select aria-label="Required condition result" value={String(step.when.outcome)}
        onValueChange={(value) => {
          if (step.when) update({ ...step, when: { ...step.when, outcome: value === "true" } });
        }}>
        <option value="true">Is true</option><option value="false">Is false</option>
      </Select>}
    </fieldset>}
    {required.length > 0 && <h4>Required inputs</h4>}
    {required.map(field)}
    {tool && operation && <ToolParameters graph={graph} step={step} tool={tool} operation={operation} onChange={onChange} />}
    {!tool && !logic && !clock && <details className="wf-disclosure" ref={advanced}>
      <summary>Optional &amp; advanced {optionalConfigured > 0 && <span>{optionalConfigured} set</span>}</summary>
      <div className="wf-stack">
        {optional.map(field)}
        {configuresOutput && <StepOutputControls step={step} model={model} catalog={outputCatalog}
          onUpdate={(next) => onChange(updateStep(graph, next))} />}
        <label className="wf-field">Step spending cap (USD)<input type="number" min="0" max="100" step="0.000001"
          value={step.max_usd_nanos / 1e9}
          onChange={(event) => onChange(updateStep(graph, { ...step, max_usd_nanos: Math.round(Number(event.target.value) * 1e9) }))} /></label>
      </div>
    </details>}
    <Button type="button" variant="danger" size="sm" onClick={onRemove}><Trash2 size={14} /> Remove step</Button>
  </aside>;
}
