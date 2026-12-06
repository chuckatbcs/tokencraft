import { useId, useState, type FormEvent } from "react";
import { Plus, X } from "lucide-react";
import { Button, Card, Checkbox, Input, Select, Textarea } from "@/components/ui";
import type { ProjectScope } from "@/lib/gateway";
import { unitPriceCeilings } from "@/lib/unitPriceCeilings";
import { ProviderOrder, providerOrderValue } from "@/surfaces/comparison/ProviderOrder";
import { ModelOffers } from "@/surfaces/models/ModelOffers";
import { maxBuilderRows, modelWithShortcut, validateDraft, type BuilderCatalog, type BuilderDraft, type RoutingShortcut } from "./builderDraft";
import { RequestMetadataField } from "./RequestMetadataField";
import { parseRequestLabels } from "./requestLabels";

export type BuilderModel = { id: string; label: string };
const field = "block min-w-0 space-y-1.5 text-sm font-medium";

export function RequestBuilderForm({ options, preset, catalog, scope, onBuild, onEdit }: {
  options: BuilderModel[]; preset?: string; catalog: BuilderCatalog; scope: ProjectScope;
  onBuild: (draft: BuilderDraft) => void; onEdit: () => void;
}) {
  const [modelSlots, setSlots] = useState<string[]>([]);
  const [format, setFormat] = useState("text");
  const [route, setRoute] = useState(providerOrderValue());
  const [score, setScore] = useState("");
  const [serviceTier, setServiceTier] = useState("");
  const [fallbacks, setFallbacks] = useState(true);
  const [zdr, setZdr] = useState(false);
  const [abuseOnly, setAbuseOnly] = useState(false);
  const [currentAssurance, setCurrentAssurance] = useState(false);
  const [logprobs, setLogprobs] = useState(false);
  const [error, setError] = useState("");
  const shortcutHelp = useId();
  const selected = modelSlots.filter((id) => options.some(({ id: value }) => id === value));
  const preferred = options.find(({ id }) => id === preset) ?? options[0];
  const models = selected.length ? selected : preferred ? [preferred.id] : [];

  function edit() {
    setError("");
    onEdit();
  }

  function build(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "");
    const providers = (name: string) => text(name).split(",").map((value) => value.trim()).filter(Boolean);
    try {
      const user = { role: "user", content: text("prompt") };
      const system = text("system");
      const messages = system.trim() ? [{ role: "system", content: system }, user] : [user];
      const body: Record<string, unknown> = { messages, max_completion_tokens: Number(text("output")) };
      const metadata = parseRequestLabels(text("metadata"));
      if (metadata) body.metadata = metadata;
      if (text("temperature")) body.temperature = Number(text("temperature"));
      if (text("topP")) body.top_p = Number(text("topP"));
      if (text("reasoningBudget")) body.reasoning = { max_tokens: Number(text("reasoningBudget")) };
      for (const field of ["frequency_penalty", "presence_penalty", "seed"]) {
        if (text(field)) body[field] = Number(text(field));
      }
      if (logprobs) {
        body.logprobs = true;
        if (text("topLogprobs")) body.top_logprobs = Number(text("topLogprobs"));
      }
      if (serviceTier) body.service_tier = serviceTier;
      if (format === "json_object") body.response_format = { type: format };
      if (format === "json_schema") {
        let schema: unknown;
        try { schema = JSON.parse(text("schema")); } catch { throw new Error("Enter a valid JSON Schema object."); }
        body.response_format = { type: format, json_schema: { name: text("schemaName").trim(), schema } };
      }
      const provider: Record<string, unknown> = {};
      if (route.mode === "cheapest") provider.sort = "price";
      if (route.mode === "ordered") provider.order = route.order;
      if (route.mode === "inherit" && score) provider.sort = score;
      if (providers("only").length) provider.only = providers("only");
      if (providers("ignore").length) provider.ignore = providers("ignore");
      for (const field of ["only_offers", "ignore_offers", "order_offers"]) {
        const ids = providers(field);
        if (ids.length) provider[field] = ids;
      }
      if (!fallbacks) provider.allow_fallbacks = false;
      if (zdr) provider.zdr = true;
      if (abuseOnly) provider.require_abuse_prevention_only = true;
      if (currentAssurance) provider.require_current_assurance = true;
      const maxPrice = unitPriceCeilings(text("promptRate"), text("completionRate"));
      if (maxPrice) provider.max_price = maxPrice;
      if (Object.keys(provider).length) body.provider = provider;
      const shortcut = text("routingShortcut") as RoutingShortcut | "";
      const rows = models.map((model, index) => ({
        custom_id: `request-${index + 1}`, body: { model: shortcut ? modelWithShortcut(model, shortcut, catalog) : model, ...body },
      }));
      const draft = validateDraft({ requests: rows }, catalog);
      setError("");
      onBuild(draft);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The requests could not be assembled.");
    }
  }

  return <Card className="p-4 sm:p-5">
    <form aria-label="Compose chat requests" className="space-y-4" onChange={edit} onSubmit={build}>
      <fieldset className="space-y-2">
        <legend className="mb-2 font-medium">Requests</legend>
        <div className="grid gap-3 sm:grid-cols-2">
          {models.map((model, index) => <div key={index} className="flex min-w-0 items-end gap-2">
            <label className={`${field} flex-1`}>Model {index + 1}
              <Select aria-label={`Model ${index + 1}`} value={model} onValueChange={(value) => {
                setSlots(models.map((item, i) => index === i ? value : item));
                edit();
              }}>
                {options.filter(({ id }) => model === id || !models.includes(id)).map(({ id, label }) => <option key={id} value={id}>{label}</option>)}
              </Select>
            </label>
            {models.length > 1 && <Button type="button" size="sm" variant="ghost" aria-label={`Remove request ${index + 1}`} onClick={() => {
              setSlots(models.filter((_, i) => index !== i));
              edit();
            }}><X className="size-4" aria-hidden /></Button>}
          </div>)}
        </div>
        {models.length < Math.min(options.length, maxBuilderRows) && <Button type="button" variant="outline" size="sm" onClick={() => {
          const next = options.find(({ id }) => !models.includes(id));
          if (next) setSlots([...models, next.id]);
          edit();
        }}><Plus className="size-4" aria-hidden /> Add request</Button>}
      </fieldset>
      <label className={field}>Shared system instructions
        <Textarea name="system" rows={2} maxLength={6_000} placeholder="Optional instructions for every model" />
      </label>
      <label className={field}>Shared user prompt
        <Textarea name="prompt" rows={4} maxLength={6_000} required placeholder="Enter the task every model should receive" />
      </label>
      <div className="grid gap-3 sm:grid-cols-3">
        <label className={field}>Max output tokens<Input name="output" type="number" min={1} max={64_000} defaultValue="512" required /></label>
        <label className={field}>Temperature<Input name="temperature" type="number" min={0} max={2} step="any" placeholder="Model default" /></label>
        <label className={field}>Top P<Input name="topP" type="number" min={0} max={1} step="any" placeholder="Model default" /></label>
      </div>
      <details className="space-y-3 border border-border p-3">
        <summary className="cursor-pointer text-sm font-medium">Advanced sampling</summary>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className={field}>Frequency penalty
            <Input name="frequency_penalty" type="number" min={-2} max={2} step={0.000001} placeholder="Provider default" />
          </label>
          <label className={field}>Presence penalty
            <Input name="presence_penalty" type="number" min={-2} max={2} step={0.000001} placeholder="Provider default" />
          </label>
          <label className={field}>Seed
            <Input name="seed" type="number" min={-2_147_483_648} max={2_147_483_647} step={1} placeholder="Optional" />
          </label>
        </div>
        <p className="text-xs text-muted">Each request needs an offer that supports every chosen control. Identical results with a seed depend on the provider.</p>
        <label className={field}>Reasoning token budget
          <Input name="reasoningBudget" type="number" min={1} max={63_999} step={1} placeholder="Provider default" />
          <span className="block text-xs text-muted">Requires a compatible offer. Use a budget below the total output token limit.</span>
        </label>
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={logprobs} onCheckedChange={(value) => { setLogprobs(value === true); edit(); }} /> Return token log probabilities
        </label>
        {logprobs && <label className={field}>Top alternatives per token
          <Input name="topLogprobs" type="number" min={0} max={20} step={1} placeholder="Optional, 0–20" />
        </label>}
      </details>
      <label className={field}>Response format
        <Select aria-label="Response format" value={format} onValueChange={(value) => { setFormat(value); edit(); }}>
          <option value="text">Text</option><option value="json_object">JSON object</option><option value="json_schema">JSON Schema</option>
        </Select>
      </label>
      {format === "json_object" && <p className="text-xs text-muted">Ask for JSON in the prompt so providers can follow the chosen format.</p>}
      {format === "json_schema" && <div className="space-y-3">
        <label className={field}>Schema name<Input name="schemaName" spellCheck={false} maxLength={128} required defaultValue="result" /></label>
        <label className={field}>JSON Schema
          <Textarea name="schema" rows={5} required spellCheck={false} maxLength={16 * 1024} className="font-mono"
            placeholder={'{"type":"object","properties":{"summary":{"type":"string"}},"required":["summary"]}'} />
        </label>
      </div>}
      <RequestMetadataField />
      <details className="space-y-3 border border-border p-3">
        <summary className="cursor-pointer text-sm font-medium">Provider routing</summary>
        {models.some((model) => catalog.presets.get(model)?.provider) && (
          <p className="text-xs text-muted">A selected preset has saved provider rules. Use its revision’s rules when building that request.</p>
        )}
        <label className={field}>Service tier
          <Select aria-label="Service tier" value={serviceTier} onValueChange={(value) => { setServiceTier(value); edit(); }}>
            <option value="">Gateway default</option><option value="default">Default</option><option value="flex">Flex</option>
            <option value="priority">Priority</option><option value="ultrafast">Ultrafast</option>
          </Select>
        </label>
        <label className={field}>Model routing shortcut
          <Select name="routingShortcut" defaultValue="" aria-label="Model routing shortcut" aria-describedby={shortcutHelp} onValueChange={edit}>
            <option value="">Use model ID as selected</option>
            <option value="floor">:floor · Lowest estimated cost</option>
            <option value="nitro">:nitro · Output throughput (p10)</option>
          </Select>
          <span id={shortcutHelp} className="block text-xs text-muted">The suffix orders offers within the chosen service tier. An exact project model ID takes precedence.</span>
        </label>
        <ProviderOrder value={route} providers={catalog.providers && [...catalog.providers]} inheritLabel="Use project policy" onChange={(value) => {
          setRoute(value);
          edit();
        }} />
        {route.mode === "inherit" && <label className={field}>Performance ranking
          <Select aria-label="Performance ranking" value={score} onValueChange={(value) => { setScore(value); edit(); }}>
            <option value="">Use project policy</option><option value="latency">First output latency (p90)</option>
            <option value="throughput">Output throughput (p10)</option>
            <option value="effective_cost">Effective cache cost (p90 forecast)</option>
          </Select>
        </label>}
        <div className="grid gap-3 sm:grid-cols-2">
          <label className={field}>Only these providers<Input name="only" placeholder="Comma-separated provider IDs" /></label>
          <label className={field}>Exclude providers<Input name="ignore" placeholder="Comma-separated provider IDs" /></label>
          <label className={field}>Prompt rate ceiling
            <Input name="promptRate" inputMode="decimal" maxLength={11} placeholder="USD per million tokens" />
          </label>
          <label className={field}>Completion rate ceiling
            <Input name="completionRate" inputMode="decimal" maxLength={11} placeholder="USD per million tokens" />
          </label>
        </div>
        <details className="space-y-2 border border-border p-3">
          <summary className="cursor-pointer text-sm font-medium">Exact offer routing</summary>
          <p className="text-xs text-muted">Enter comma-separated offer IDs. Use an allowlist to limit all attempts. Exact offer order takes the place of provider ranking.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={field}>Only these offers<Input name="only_offers" spellCheck={false} maxLength={2_112} /></label>
            <label className={field}>Exclude offers<Input name="ignore_offers" spellCheck={false} maxLength={2_112} /></label>
            <label className={field}>Preferred offer order<Input name="order_offers" spellCheck={false} maxLength={2_112} /></label>
          </div>
          {Array.from(new Set(models.flatMap((id) => {
            const preset = catalog.presets.get(id);
            return preset ? [preset.model, ...(preset.fallback_models ?? [])] : [id];
          }))).map((model) => <ModelOffers key={model} model={model} scope={scope} label={`Offers for ${model}`} />)}
        </details>
        <p className="text-xs text-muted">Both ceilings use USD per million tokens and apply to every offer before dispatch. Zero permits only a zero rate.</p>
        <label className="flex items-center gap-2 text-sm"><Checkbox checked={fallbacks} onCheckedChange={(value) => { setFallbacks(value === true); edit(); }} /> Allow provider fallbacks</label>
        <label className="flex items-center gap-2 text-sm"><Checkbox checked={zdr} onCheckedChange={(value) => { setZdr(value === true); edit(); }} /> Require zero data retention</label>
        <label className="flex items-center gap-2 text-sm"><Checkbox checked={abuseOnly}
          onCheckedChange={(value) => { setAbuseOnly(value === true); edit(); }} /> Allow only zero or abuse-prevention retention</label>
        <label className="flex items-center gap-2 text-sm"><Checkbox checked={currentAssurance}
          onCheckedChange={(value) => { setCurrentAssurance(value === true); edit(); }} /> Require a current provider assurance review</label>
      </details>
      {error && <p className="text-sm text-rose-600 dark:text-rose-300" role="alert">{error}</p>}
      <Button type="submit" disabled={!models.length}>Build requests</Button>
    </form>
  </Card>;
}
