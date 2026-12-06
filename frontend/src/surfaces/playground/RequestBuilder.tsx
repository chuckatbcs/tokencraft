import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { Braces, Copy } from "lucide-react";
import { Button, Card, Select, Textarea, ToggleChips } from "@/components/ui";
import { errorMessage, type ProjectScope } from "@/lib/gateway";
import { scopedModelCatalog, type ModelCatalog } from "@/surfaces/comparison/api";
import { chatPresetAlias, chatPresetsApi, type ChatPreset } from "@/surfaces/projects/chatPresets";
import { catalogModelName } from "@/surfaces/requests/modelOptions";
import { RequestBuilderForm } from "./RequestBuilderForm";
import { RequestBuilderPlanner } from "./RequestBuilderPlanner";
import { RequestBuilderSubmission } from "./RequestBuilderSubmission";
import { batchIssue, parseDraft, requestExport, type BuilderDraft, type ExportFormat } from "./builderDraft";

const tabs = [{ value: "json", label: "Request JSON" }, { value: "curl", label: "cURL" }, { value: "fetch", label: "Fetch" },
  { value: "sdk", label: "TypeScript SDK" }, { value: "batch", label: "Batch JSON" }] as const;

export function RequestBuilder({ scope, boundClient, initialPreset, active }: {
  scope: ProjectScope; boundClient: string | null; initialPreset?: ChatPreset; active: boolean;
}) {
  const { account_id, project_id } = scope;
  const [catalog, setCatalog] = useState<ModelCatalog>();
  const [catalogError, setCatalogError] = useState("");
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [presets, setPresets] = useState<ChatPreset[]>([]);
  const [presetError, setPresetError] = useState("");
  const [cursor, setCursor] = useState<string>();
  const [nextCursor, setNextCursor] = useState<string>();
  const [mode, setMode] = useState<"form" | "json" | "plan">("form");
  const [plannerOpened, setPlannerOpened] = useState(false);
  const [raw, setRaw] = useState("");
  const [draft, setDraft] = useState<BuilderDraft>();
  const [error, setError] = useState("");

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    scopedModelCatalog({ account_id, project_id }, signal).then((result) => {
      signal.throwIfAborted();
      if (!Array.isArray(result.models)) throw new Error("The gateway did not return a scoped chat catalog.");
      setCatalog(result);
      setCatalogError("");
    }).catch((cause) => { if (!controller.signal.aborted) setCatalogError(errorMessage(cause)); });
    return () => controller.abort();
  }, [account_id, project_id, catalogRevision]);

  useEffect(() => {
    if (boundClient) return;
    const controller = new AbortController();
    const signal = controller.signal;
    chatPresetsApi.list({ account_id, project_id }, cursor, signal).then((page) => {
      signal.throwIfAborted();
      setPresets((previous) => cursor ? [...previous, ...page.presets] : page.presets);
      setNextCursor(page.next_after ?? undefined);
      setPresetError("");
    }).catch((cause) => { if (!signal.aborted) setPresetError(errorMessage(cause)); });
    return () => controller.abort();
  }, [account_id, project_id, boundClient, cursor]);

  const { inventory, options } = useMemo(() => {
    const models = (catalog?.models ?? []).filter((model) => model.text);
    const byId = new Set(models.map(({ id }) => id));
    const byAlias = new Map<string, ChatPreset["config"]>();
    if (!boundClient) {
      for (const entry of initialPreset ? [initialPreset, ...presets] : presets) {
        if ([entry.config.model, ...(entry.config.fallback_models ?? [])].some((model) => byId.has(model))) {
          byAlias.set(chatPresetAlias(entry.slug, entry.revision), entry.config);
        }
      }
    }
    const options = [
      ...models.map((model) => {
        const alias = "resolved_model" in model && typeof model.resolved_model === "string" ? model.resolved_model : undefined;
        return { id: model.id, label: alias && alias !== model.id ? `${model.id} · ${alias}` : catalogModelName(model.id) ?? model.id };
      }),
      ...Array.from(byAlias.keys(), (id) => ({ id, label: id })),
    ];
    const inventory = { models: byId, presets: byAlias, providers: catalog?.providers ? new Set(catalog.providers) : undefined };
    return { inventory, options };
  }, [boundClient, catalog, initialPreset, presets]);

  const showDraft = useCallback((next: BuilderDraft) => {
    setRaw(JSON.stringify(next, null, 2));
    setDraft(next);
    setError("");
  }, []);

  const showPlan = useCallback((next: BuilderDraft) => {
    showDraft(next);
    setMode("json");
  }, [showDraft]);

  function applyJson(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    try { showDraft(parseDraft(raw, inventory)); }
    catch (cause) { setError(cause instanceof Error ? cause.message : "The request JSON could not be applied."); }
  }

  return <section className="space-y-4" aria-label="Developer request builder">
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-3">
      <div className="space-y-1">
        <h2 className="flex items-center gap-2 text-lg font-semibold"><Braces className="size-4 text-brand" aria-hidden /> Request Builder</h2>
        <p className="text-sm text-muted">Compose multiple chat requests, inspect their exact bodies, and export or queue them.</p>
      </div>
      <ToggleChips label="Builder editor" value={mode} items={[{ value: "form", label: "Form" }, { value: "json", label: "JSON editor" }, { value: "plan", label: "Plan with AI" }]}
        onValueChange={(value) => { if (value === "plan") setPlannerOpened(true); setMode(value); setError(""); }} />
    </div>
    {!catalog && <Card className="space-y-2 p-4 text-sm text-muted">
      <p role={catalogError ? "alert" : "status"}>{catalogError || "Loading project chat models…"}</p>
      {catalogError && <Button type="button" size="sm" variant="outline" onClick={() => { setCatalogError(""); setCatalogRevision((value) => value + 1); }}>Reload models</Button>}
    </Card>}
    {catalog && !options.length && <Card className="p-4 text-sm text-muted"><p>No chat models are available to this project.</p></Card>}
    {catalog && options.length > 0 && <div className="grid items-start gap-4 lg:grid-cols-2">
      <div className="min-w-0 space-y-3">
        <div hidden={mode !== "form"}>
          <RequestBuilderForm options={options} preset={initialPreset && chatPresetAlias(initialPreset.slug, initialPreset.revision)}
            catalog={inventory} scope={scope} onBuild={showDraft} onEdit={() => setDraft(undefined)} />
        </div>
        {mode === "json" && <Card className="p-4 sm:p-5">
          <form aria-label="Edit request JSON" onSubmit={applyJson} className="space-y-3">
            <label className="block space-y-1.5 text-sm font-medium">Request set JSON
              <Textarea value={raw} onChange={(event) => { setRaw(event.target.value); setDraft(undefined); setError(""); }}
                rows={14} required spellCheck={false} className="font-mono"
                placeholder={'{"requests":[{"custom_id":"review-1","body":{"model":"model-alias","messages":[{"role":"user","content":"Summarize this."}]}}]}'} />
            </label>
            <p className="text-xs text-muted">Paste a buffered chat body or batch JSON. For individual requests, use <code>tool_result_max_bytes</code> to cap plain-text tool results.</p>
            {error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{error}</p>}
            <Button type="submit">Apply request JSON</Button>
          </form>
        </Card>}
        {plannerOpened && <div hidden={mode !== "plan"}>
          <RequestBuilderPlanner scope={scope} clientRef={boundClient ?? ""} catalog={inventory} active={active && mode === "plan"}
            options={options.filter(({ id }) => inventory.models.has(id))} onPlan={showPlan} />
        </div>}
        {nextCursor && nextCursor !== cursor && <Button type="button" size="sm" variant="outline" onClick={() => setCursor(nextCursor)}>Load more preset revisions</Button>}
        {presetError && <p className="text-xs text-muted">Preset revisions unavailable. {presetError}</p>}
      </div>
      <div className="min-w-0 space-y-4">
        {draft ? <RequestExports draft={draft} /> : <Card className="p-4 text-sm text-muted sm:p-5">
          <p>Build or apply a request set to preview its bodies and export code.</p>
        </Card>}
        <RequestBuilderSubmission scope={scope} clientRef={boundClient ?? ""} draft={draft} />
      </div>
    </div>}
  </section>;
}

function RequestExports({ draft }: { draft: BuilderDraft }) {
  const [format, setFormat] = useState<ExportFormat>("json");
  const [row, setRow] = useState(0);
  const [notice, setNotice] = useState("");
  const output = useRef<HTMLTextAreaElement>(null);
  const issue = format === "batch" ? batchIssue(draft) : undefined;
  const code = issue ? "" : requestExport(draft, row, format);

  async function copy() {
    try {
      await navigator.clipboard.writeText(code);
      setNotice("Copied.");
    } catch {
      output.current?.focus();
      output.current?.select();
      setNotice("Export selected. Copy it with your keyboard.");
    }
  }

  return <Card className="space-y-3 p-4 sm:p-5">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="font-semibold">Request exports</h3>
      {!issue && <Button type="button" variant="outline" size="sm" onClick={() => void copy()}><Copy className="size-4" aria-hidden /> Copy export</Button>}
    </div>
    <ToggleChips label="Export format" value={format} items={tabs} onValueChange={(value) => { setFormat(value); setNotice(""); }} />
    {(format === "json" || format === "curl") && draft.requests.length > 1 && <label className="block space-y-1.5 text-sm font-medium">Request to export
      <Select aria-label="Request to export" value={String(Math.min(row, draft.requests.length - 1))} onValueChange={(value) => { setRow(Number(value)); setNotice(""); }}>
        {draft.requests.map(({ custom_id, body }, index) => <option key={custom_id} value={index}>{custom_id} · {body.model}</option>)}
      </Select>
    </label>}
    {issue ? <p className="text-sm text-muted">{issue}</p> : <Textarea ref={output} aria-label="Generated export" value={code}
      rows={12} readOnly spellCheck={false} className="font-mono text-xs leading-5" />}
    {!issue && format !== "json" && format !== "batch" && <p className="text-xs text-muted">Set the gateway URL, project key, and stable idempotency value through your environment.</p>}
    {notice && <p role="status" className="text-xs text-muted">{notice}</p>}
  </Card>;
}
