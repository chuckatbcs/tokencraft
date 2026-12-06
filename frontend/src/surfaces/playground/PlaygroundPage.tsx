import { useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { ArrowDown, ArrowUpRight, AudioLines, Box, Clapperboard, FlaskConical, Image, LoaderCircle, Play, Terminal } from "lucide-react";
import { Badge, Button, Card, Checkbox, Input, Select, Textarea } from "@/components/ui";
import { useAuth } from "@/lib/auth";
import { MODEL_BY_SLUG } from "@/lib/catalog";
import { scheduleDeadline } from "@/lib/deadline";
import { isGatewayEndpointUnavailable, withProject, type ProjectScope } from "@/lib/gateway";
import { outputSettingsSummary, validAnimation, type ImageBackground } from "@/lib/operation";
import { useOrg } from "@/lib/org";
import { parseDollarCap } from "@/lib/routing-policy";
import { comparisonApi, errorMessage, formatNanoUsd, usd, type ModelCatalog, type ModelQuote, type QuoteInput } from "@/surfaces/comparison/api";
import { statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import { QuoteExpiry, useQuoteExpired } from "@/surfaces/comparison/QuoteExpiry";
import { ReceiptRecovery } from "@/surfaces/comparison/ReceiptRecovery";
import { parseClientReference, type ChatProbabilityOptions, type ImageEditSource } from "@/surfaces/comparison/modelSubmission";
import { useModelSubmission } from "@/surfaces/comparison/useModelSubmission";
import { WorkspaceHeader } from "@/surfaces/dashboard/WorkspacePage";
import { ModelOffers } from "@/surfaces/models/ModelOffers";
import { ProjectStatus, useProject } from "@/surfaces/projects/ProjectScope";
import { chatPresetAlias, chatPresetsApi, hasPresetRouting, type ChatPreset } from "@/surfaces/projects/chatPresets";
import { consumerProviderApi, fundingLabel, useConsumerCredits, useConsumerProviders, type FundingSelection, type ProviderConnection } from "@/surfaces/providers/consumerApi";
import { defaultImageAspectRatio, modelChoices, modelPresets, modalityNames, presetLabels, type ImageGenerationFormat, type Modality, type ModelChoice } from "@/surfaces/requests/modelOptions";
import { RequestWaterfall } from "@/surfaces/requests/RequestWaterfall";
import { requestIsActive, useRequestStatus } from "@/surfaces/requests/useRequestListener";
import { ImageEditSourceField } from "./ImageEditSourceField";
import { ModelPicker } from "./ModelPicker";
import { PlaygroundAudio } from "./PlaygroundAudio";
import { PlaygroundComparison } from "./PlaygroundComparison";
import { PlaygroundDecisions } from "./PlaygroundDecisions";
import { PlaygroundEvaluation } from "./PlaygroundEvaluation";
import { PlaygroundExtraction } from "./PlaygroundExtraction";
import { PlaygroundImageComparison } from "./PlaygroundImageComparison";
import { PlaygroundRetrieval } from "./PlaygroundRetrieval";
import { PlaygroundResponses } from "./PlaygroundResponses";
import { PlaygroundToolChecks } from "./PlaygroundToolChecks";
import { PlaygroundOutput } from "./PlaygroundOutput";
import { RequestBuilder } from "./RequestBuilder";
import { clearRetainedHandoff, confirmRetainedDraft, matchingImageOutput, takeRetainedDraft, type RetainedDraft } from "./retainedDraft";

const modalityIcons = { text: Terminal, image: Image, video: Clapperboard, audio: AudioLines, mesh: Box };
const promptLabels = { text: "Message", image: "Image prompt", video: "Video prompt", audio: "Audio prompt", mesh: "3D prompt" };
const promptLimits = { text: 5000, image: 4000, video: 2048, audio: 2048, mesh: 600 };
const placeholders = {
  text: "Explain how a solar eclipse happens.",
  image: "A stone observatory above a sea of clouds at dawn.",
  video: "A slow aerial approach to an observatory above the clouds.",
  audio: "Soft wind across a mountaintop with distant birds.",
  mesh: "A small stone observatory with a copper dome.",
};
const label = "block min-w-0 space-y-1.5 text-sm font-medium";

export default function PlaygroundPage() {
  const { user, signOutStatus } = useAuth();
  const { accounts, current, error, loading, reload, select } = useOrg();
  const { pathname, search } = useLocation();
  const accountId = new URLSearchParams(search).get("account_id");

  useEffect(() => {
    const title = document.title;
    document.title = "Playground · TokenCraft";
    return () => { document.title = title; };
  }, []);

  return (
    <div className={user ? "mx-auto max-w-7xl space-y-5" : "container-page space-y-5 pb-14 pt-7 sm:pt-9"}>
      <WorkspaceHeader title="Playground" actions={current ? <ProjectComparisonLink /> : <ComparisonLink />} />
      {current && user && !signOutStatus ? <ScopedPlayground actor={user.id} /> : (
        <Card className="flex flex-wrap items-center justify-between gap-3 p-5">
          <p role={error ? "alert" : "status"} className="text-sm text-muted">
            {signOutStatus ? "Resolve sign-out to use Playground." : !user ? "Sign in to run requests in your project." : loading ? "Loading your workspace…"
              : error ?? (accountId ? "This organization is unavailable on the connected gateway." : "Your user has no organization.")}
          </p>
          {!user && <Link className="font-medium text-brand hover:underline"
            to={`/login?${new URLSearchParams({ redirect_to: pathname + search })}`}>Sign in</Link>}
          {error && <Button variant="outline" size="sm" onClick={() => void reload()}>Reload organizations</Button>}
          {accountId && accounts.length > 0 && <Button variant="outline" size="sm" onClick={() => select(accounts[0].account_id)}>Use default organization</Button>}
        </Card>
      )}
    </div>
  );
}

function ComparisonLink({ scope }: { scope?: ProjectScope }) {
  const destination = scope ? withProject("/routing", scope.project_id, scope.account_id) : "/compare";
  return (
    <Link to={destination} className="inline-flex items-center gap-1.5 text-sm font-medium text-brand hover:underline">
      {scope ? "Compare routes" : "Compare models"} <ArrowUpRight className="h-4 w-4" aria-hidden />
    </Link>
  );
}

function ProjectComparisonLink() {
  const { project, scope } = useProject();
  const canSubmit = project?.role === "admin" || project?.role === "developer";
  return <ComparisonLink scope={canSubmit ? scope : undefined} />;
}

function ScopedPlayground({ actor }: { actor: string }) {
  const { project, scope } = useProject();
  const [params, setParams] = useSearchParams();
  const requestedPreset = params.get("chat_preset");
  const canUsePreset = Boolean(scope && !project?.client_ref && (project?.role === "admin" || project?.role === "developer"));
  const [presetRead, setPresetRead] = useState<{ key: string; preset?: ChatPreset; error?: string }>();
  const account = scope?.account_id;
  const projectId = scope?.project_id;
  const key = JSON.stringify([account, projectId, requestedPreset]);
  const canSubmit = project?.role === "admin" || project?.role === "developer";
  const scopeKey = JSON.stringify([actor, account, projectId, project?.client_ref, canSubmit, requestedPreset]);
  const [retained, setRetained] = useState<{ scopeKey: string; draft: RetainedDraft }>();
  const pendingDraft = useRef<{ scopeKey: string; draft: RetainedDraft } | undefined>(undefined);
  const [retainedNotice, setRetainedNotice] = useState("");
  const [checkingDraft, setCheckingDraft] = useState(false);
  const scopedDraft = retained?.scopeKey === scopeKey ? retained.draft : undefined;
  const draft = scopedDraft && scopedDraft.until > Date.now() ? scopedDraft : undefined;

  function clearDraft(notice = "") {
    pendingDraft.current = undefined;
    setRetained(undefined);
    setRetainedNotice(notice);
    setCheckingDraft(false);
  }

  useEffect(() => {
    setRetained(undefined);
    setRetainedNotice("");
    setCheckingDraft(false);
    if (pendingDraft.current?.scopeKey !== scopeKey) pendingDraft.current = undefined;
    if (requestedPreset || !account || !projectId || !project) return;
    if (!canSubmit) {
      clearRetainedHandoff();
      return;
    }
    const scoped = { account_id: account, project_id: projectId };
    const adopted = pendingDraft.current?.draft ?? takeRetainedDraft(actor, scoped, project.client_ref);
    if (!adopted) return;
    pendingDraft.current = { scopeKey, draft: adopted };
    const controller = new AbortController();
    setCheckingDraft(true);
    confirmRetainedDraft(scoped, adopted, controller.signal).then((until) => {
      if (controller.signal.aborted) return;
      pendingDraft.current = undefined;
      setRetained({ scopeKey, draft: { ...adopted, until } });
      setCheckingDraft(false);
    }).catch(() => {
      if (!controller.signal.aborted) clearDraft("The retained input could not be reopened. Reveal it again from its receipt.");
    });
    return () => controller.abort();
  }, [scopeKey]);

  const deadline = scopedDraft?.until;
  useEffect(() => {
    if (deadline === undefined) return;
    const expire = () => clearDraft("The retained draft expired. Reveal the input again from its receipt.");
    const cancel = scheduleDeadline(deadline, expire);
    window.addEventListener("pagehide", expire);
    return () => { cancel(); window.removeEventListener("pagehide", expire); };
  }, [deadline]);

  useEffect(() => {
    if (!requestedPreset || !canUsePreset || !account || !projectId) return;
    const match = /^([a-z0-9]+(?:-[a-z0-9]+)*)@([1-9]\d*)$/.exec(requestedPreset);
    if (!match || match[1].length > 48 || !Number.isSafeInteger(Number(match[2]))) {
      setPresetRead({ key, error: "This Playground link needs a pinned chat preset revision." });
      return;
    }
    const controller = new AbortController();
    chatPresetsApi.get({ account_id: account, project_id: projectId }, match[1], Number(match[2]), controller.signal)
      .then((preset) => { if (!controller.signal.aborted) setPresetRead({ key, preset }); })
      .catch((error) => { if (!controller.signal.aborted) setPresetRead({ key, error: errorMessage(error) }); });
    return () => controller.abort();
  }, [account, projectId, requestedPreset, canUsePreset, key]);
  if (!project || !scope || project.role === "billing_viewer") {
    return (
      <Card>
        <PlaygroundInputHeader />
        <div className="p-4 sm:p-6">
          {!project || !scope ? <ProjectStatus /> : (
            <p className="text-sm text-muted">Your billing viewer role can read project usage.</p>
          )}
        </div>
      </Card>
    );
  }

  if (checkingDraft) {
    return <Card><PlaygroundInputHeader /><p role="status" className="p-4 text-sm text-muted">Checking retained input…</p></Card>;
  }

  const result = presetRead?.key === key ? presetRead : undefined;
  const preset = canUsePreset && requestedPreset ? result?.preset : undefined;
  function clearPreset() {
    const next = new URLSearchParams(params);
    next.delete("chat_preset");
    setParams(next, { replace: true });
  }
  if (requestedPreset !== null && !preset) {
    return <Card className="flex flex-wrap items-center justify-between gap-3 p-4">
      <p role={result?.error || !canUsePreset || !requestedPreset ? "alert" : "status"} className="text-sm text-muted">
        {!canUsePreset ? "Chat presets require an unbound project role with submission access."
          : result?.error ?? (requestedPreset ? "Loading chat preset…" : "This Playground link needs a pinned chat preset revision.")}
      </p>
      <Button type="button" size="sm" variant="outline" onClick={clearPreset}>Open without preset</Button>
    </Card>;
  }
  if (preset && hasPresetRouting(preset.config)) {
    const chain = [preset.config.model, ...(preset.config.fallback_models ?? [])];
    return <div className="space-y-4" key={key}>
      <Card className="space-y-2 p-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <h2 className="min-w-0 wrap-anywhere font-semibold">{chatPresetAlias(preset.slug, preset.revision)}</h2>
          <Button type="button" size="sm" variant="outline" onClick={clearPreset}>Open without preset</Button>
        </div>
        <p className="break-words text-sm text-muted">Attempt order · {chain.join(" → ")}</p>
        <p className="text-xs text-muted">Export this pinned alias for compatible chat. The gateway applies the saved rules and current project policy when you send the request.</p>
      </Card>
      <RequestBuilder scope={scope} boundClient={null} initialPreset={preset} active />
    </div>;
  }
  const requestedModel = preset?.config.model ?? params.get("model");
  return (
    <PlaygroundWorkspace key={JSON.stringify([scopeKey, requestedModel])}
      actor={actor} scope={scope} requestedModel={requestedModel} boundClient={project.client_ref} canSubmit={canSubmit}
      canSaveSuites={project.role === "admin"}
      chatPreset={preset} onClearPreset={clearPreset} draft={draft} retainedNotice={retainedNotice} onClearDraft={clearDraft} />
  );
}

function PlaygroundInputHeader() {
  return (
    <div className="flex min-h-15 items-center border-b border-border px-4 py-3 sm:px-6">
      <h2 className="flex shrink-0 items-center gap-2 text-lg font-semibold"><FlaskConical className="h-4 w-4 text-brand" aria-hidden /> Input</h2>
    </div>
  );
}

function PlaygroundWorkspace({ scope, actor, requestedModel, boundClient, canSubmit, canSaveSuites, chatPreset, onClearPreset, draft, retainedNotice, onClearDraft }: {
  scope: ProjectScope; actor: string; requestedModel: string | null; boundClient: string | null; canSubmit: boolean;
  canSaveSuites: boolean;
  chatPreset?: ChatPreset; onClearPreset: () => void;
  draft?: RetainedDraft; retainedNotice: string; onClearDraft: (notice?: string) => void;
}) {
  const [params, setParams] = useSearchParams();
  const { account_id, project_id } = scope;
  const requestId = params.get("request_id");
  const canCompare = canSubmit && !chatPreset;
  const comparing = canCompare && params.get("playground_mode") === "compare";
  const building = canSubmit && params.get("playground_mode") === "builder";
  const deciding = canSubmit && params.get("playground_mode") === "decisions";
  const retrieving = canSubmit && params.get("playground_mode") === "retrieval";
  const extracting = canSubmit && params.get("playground_mode") === "extraction";
  const evaluating = canCompare && params.get("playground_mode") === "evaluation";
  const checkingTools = canSubmit && !chatPreset && params.get("playground_mode") === "tool-checks";
  const audio = canCompare && params.get("playground_mode") === "audio";
  const comparingImages = canCompare && params.get("playground_mode") === "image-compare";
  const responses = canCompare && params.get("playground_mode") === "responses";
  const alternativeMode = !draft && (comparing || building || deciding || retrieving || extracting || evaluating || checkingTools || audio || responses || comparingImages);
  const comparisonId = params.get("comparison_batch");
  const comparisonModels = params.get("comparison_models");
  const decisionRequest = params.get("decision_request");
  const retrievalRequest = params.get("retrieval_request");
  const extractionRequest = params.get("extraction_request");
  const audioRequest = params.get("audio_request");
  const backgroundResponse = params.get("background_response");
  const responseClient = boundClient ?? params.get("response_client") ?? "";
  const [comparisonOpened, setComparisonOpened] = useState(comparing);
  const [builderOpened, setBuilderOpened] = useState(building);
  const [decisionsOpened, setDecisionsOpened] = useState(deciding);
  const [retrievalOpened, setRetrievalOpened] = useState(retrieving);
  const [extractionOpened, setExtractionOpened] = useState(extracting);
  const [evaluationOpened, setEvaluationOpened] = useState(evaluating);
  const [audioOpened, setAudioOpened] = useState(audio);
  const [imageComparisonOpened, setImageComparisonOpened] = useState(comparingImages);
  const [responsesOpened, setResponsesOpened] = useState(responses);
  const { data: trace, error: traceError, retrying, refresh: refreshTrace, replace: replaceTrace } = useRequestStatus(scope, requestId);
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [catalogError, setCatalogError] = useState("");
  const [catalogVersion, setCatalogVersion] = useState(0);
  const [selectedKind, setKind] = useState<Modality>();
  const [editMode, setEditMode] = useState<boolean>();
  const [modelId, setModelId] = useState("");
  const [clientRef, setClientRef] = useState("");
  const [runError, setRunError] = useState("");
  const [canceling, setCanceling] = useState(false);
  const [checkingDraft, setCheckingDraft] = useState(false);
  const { connections } = useConsumerProviders(canSubmit ? scope : undefined);
  const mutation = useRef<AbortController | null>(null);
  const draftCheck = useRef<AbortController | null>(null);
  const submission = useModelSubmission(scope, canSubmit ? actor : undefined, (id) => {
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set("account_id", scope.account_id);
      next.set("project_id", scope.project_id);
      next.set("request_id", id);
      return next;
    });
  });

  useEffect(() => () => mutation.current?.abort(), []);
  useEffect(() => {
    setCheckingDraft(false);
    return () => { draftCheck.current?.abort(); draftCheck.current = null; };
  }, [draft?.id]);
  useEffect(() => {
    if (!canSubmit) return;
    const controller = new AbortController();
    comparisonApi.models(controller.signal, { account_id, project_id }).then((catalog) => {
      if (!controller.signal.aborted) setCatalog(catalog);
    }).catch((cause) => {
      if (!controller.signal.aborted) setCatalogError(isGatewayEndpointUnavailable(cause)
        ? "This console needs a gateway with model routes. Use the console URL printed by the TokenCraft launcher."
        : errorMessage(cause));
    });
    return () => controller.abort();
  }, [account_id, project_id, canSubmit, catalogVersion]);

  const choices = useMemo(() => modelChoices(catalog, "legacy").filter(([, choice]) => !chatPreset
    || (choice.kind === "text" && choice.model === chatPreset.config.model)), [catalog, chatPreset]);
  const textModels = useMemo(() => choices.filter(([, choice]) => choice.kind === "text").map(([, choice]) => choice.model), [choices]);
  const evaluationModels = useMemo(() => (catalog?.models ?? []).filter((model) => model.text && !model.resolved_model
    && !["auto", "zero-rated", "auto-code"].includes(model.id)).map((model) => model.id), [catalog]);
  const modalities = Array.from(new Set(choices.map(([, choice]) => choice.kind)));
  const linkedChoice = choices.find(([, choice]) => choice.model === requestedModel);
  const publicModel = requestedModel && Object.hasOwn(MODEL_BY_SLUG, requestedModel) ? MODEL_BY_SLUG[requestedModel] : undefined;
  const kind = draft?.kind ?? selectedKind ?? linkedChoice?.[1].kind ?? modalities[0];
  const kindChoices = choices.filter(([, choice]) => choice.kind === kind);
  const hasEdit = kind === "image" && kindChoices.some(([, choice]) => choice.imageEdit);
  const hasGeneration = kindChoices.some(([, choice]) => !choice.imageEdit);
  const editing = !draft && hasEdit && (!hasGeneration || (editMode ?? linkedChoice?.[1].imageEdit) === true);
  const models = kindChoices.filter(([, choice]) => Boolean(choice.imageEdit) === editing);
  const selected = draft ? models.find(([, choice]) => choice.model === draft.model
      && catalog?.models.some((entry) => entry.id === draft.model && !entry.resolved_model))
    : models.find(([id]) => id === modelId) ?? models.find(([, choice]) => choice.model === requestedModel) ?? models[0];
  const isActive = requestIsActive(trace?.status);
  const pending = submission.sending ? "submit" : canceling ? "cancel" : undefined;
  const busy = Boolean(pending || checkingDraft || isActive || (requestId && !trace && (!traceError || retrying)));
  const attribution = draft ? draft.clientRef ?? "" : boundClient ?? clientRef.trim();

  async function run(quote: ModelQuote, prompt: string, appRef: string, imageSource?: ImageEditSource,
    chatProbabilities?: ChatProbabilityOptions) {
    if (!canSubmit || busy || mutation.current || draftCheck.current) return;
    setRunError("");
    if (draft) {
      const controller = new AbortController();
      draftCheck.current = controller;
      setCheckingDraft(true);
      try {
        await confirmRetainedDraft(scope, draft, controller.signal);
        if (controller.signal.aborted) return;
        if (submission.submit(quote, { clientRef: attribution, appRef, subscription: null, prompt,
          promptMode: draft.kind === "image" ? "image" : "chat", chatOptions: draft.kind === "text" ? draft.sampling : undefined,
        }, true)) {
          setKind(draft.kind);
          setModelId(selected?.[0] ?? "");
          onClearDraft();
        }
      } catch {
        if (!controller.signal.aborted) onClearDraft("The retained input is no longer available for this draft.");
      } finally {
        if (draftCheck.current === controller) { draftCheck.current = null; setCheckingDraft(false); }
      }
      return;
    }
    submission.submit(quote, {
      clientRef: attribution, appRef, subscription: null, prompt, imageSource, chatProbabilities,
      promptMode: quote.prompt_mode === "fixture" ? undefined : quote.prompt_mode ?? undefined,
      chatPreset: chatPreset?.config,
    });
  }

  async function cancel() {
    if (!trace || !canSubmit || !isActive || mutation.current || submission.sending) return;
    const controller = new AbortController();
    mutation.current = controller;
    setCanceling(true);
    setRunError("");
    try {
      const result = await comparisonApi.cancel(scope, trace.id, controller.signal);
      if (!controller.signal.aborted) replaceTrace(result);
    } catch (cause) {
      if (!controller.signal.aborted) setRunError(errorMessage(cause));
    } finally {
      mutation.current = null;
      if (!controller.signal.aborted) {
        setCanceling(false);
        refreshTrace();
      }
    }
  }

  const history = withProject(`/dashboard/${scope.account_id}/requests`, scope.project_id);
  const details = requestId ? `${history}&request_id=${encodeURIComponent(requestId)}` : history;

  function openMode(mode: "single" | "compare" | "builder" | "decisions" | "retrieval" | "extraction" | "evaluation" | "tool-checks" | "audio" | "responses" | "image-compare") {
    if (mode === "compare") setComparisonOpened(true);
    if (mode === "builder") setBuilderOpened(true);
    if (mode === "decisions") setDecisionsOpened(true);
    if (mode === "retrieval") setRetrievalOpened(true);
    if (mode === "extraction") setExtractionOpened(true);
    if (mode === "evaluation") setEvaluationOpened(true);
    if (mode === "audio") setAudioOpened(true);
    if (mode === "image-compare") setImageComparisonOpened(true);
    if (mode === "responses") setResponsesOpened(true);
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (mode !== "single") next.set("playground_mode", mode);
      else next.delete("playground_mode");
      return next;
    });
  }

  function openComparison(id: string) {
    setParams((current) => {
      const next = new URLSearchParams(current);
      if (next.get("comparison_batch") !== id) next.delete("comparison_judge");
      next.set("comparison_batch", id);
      return next;
    }, { replace: true });
  }

  function openDecision(id: string) {
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set("account_id", account_id);
      next.set("project_id", project_id);
      next.set("decision_request", id);
      return next;
    }, { replace: true });
  }

  function openRetrieval(id: string) {
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set("account_id", account_id);
      next.set("project_id", project_id);
      next.set("retrieval_request", id);
      return next;
    }, { replace: true });
  }

  function openExtraction(id: string) {
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set("account_id", account_id);
      next.set("project_id", project_id);
      next.set("extraction_request", id);
      return next;
    }, { replace: true });
  }

  function openAudio(id: string) {
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set("account_id", account_id);
      next.set("project_id", project_id);
      next.set("audio_request", id);
      return next;
    }, { replace: true });
  }

  function openResponse(id: string) {
    setParams((current) => {
      const next = new URLSearchParams(current);
      next.set("account_id", account_id);
      next.set("project_id", project_id);
      next.set("background_response", id);
      next.delete("response_client");
      return next;
    }, { replace: true });
  }

  function reloadCatalog() {
    setCatalogError("");
    setCatalogVersion((value) => value + 1);
  }

  return (
    <div className="space-y-4">
    {canSubmit && !draft && <div className="flex flex-wrap gap-1.5" role="group" aria-label="Playground mode">
      <Button type="button" size="sm" variant={alternativeMode ? "ghost" : "secondary"} aria-pressed={!alternativeMode} onClick={() => openMode("single")}>Single run</Button>
      {canCompare && <Button type="button" size="sm" variant={audio ? "secondary" : "ghost"} aria-pressed={audio} onClick={() => openMode("audio")}>Audio</Button>}
      {canCompare && <Button type="button" size="sm" variant={comparingImages ? "secondary" : "ghost"} aria-pressed={comparingImages}
        onClick={() => openMode("image-compare")}>Image comparison</Button>}
      {canCompare && <Button type="button" size="sm" variant={responses ? "secondary" : "ghost"} aria-pressed={responses} onClick={() => openMode("responses")}>Background Responses</Button>}
      {canCompare && <Button type="button" size="sm" variant={comparing ? "secondary" : "ghost"} aria-pressed={comparing} onClick={() => openMode("compare")}>Compare models</Button>}
      {canCompare && <Button type="button" size="sm" variant={evaluating ? "secondary" : "ghost"} aria-pressed={evaluating} onClick={() => openMode("evaluation")}>Evaluations</Button>}
      {canCompare && <Button type="button" size="sm" variant={checkingTools ? "secondary" : "ghost"} aria-pressed={checkingTools} onClick={() => openMode("tool-checks")}>Tool checks</Button>}
      <Button type="button" size="sm" variant={building ? "secondary" : "ghost"} aria-pressed={building} onClick={() => openMode("builder")}>Request Builder</Button>
      <Button type="button" size="sm" variant={deciding ? "secondary" : "ghost"} aria-pressed={deciding} onClick={() => openMode("decisions")}>Decisions</Button>
      <Button type="button" size="sm" variant={retrieving ? "secondary" : "ghost"} aria-pressed={retrieving} onClick={() => openMode("retrieval")}>Retrieval</Button>
      <Button type="button" size="sm" variant={extracting ? "secondary" : "ghost"} aria-pressed={extracting} onClick={() => openMode("extraction")}>Extraction</Button>
    </div>}
    {!draft && canCompare && (comparisonOpened || comparing) && <div hidden={!comparing}>
      <PlaygroundComparison actor={actor} scope={scope} active={comparing} batchId={comparisonId} onBatch={openComparison} catalogModels={catalog?.models ?? []}
        models={textModels} preferred={requestedModel} preferredModels={comparisonModels} loading={!catalog} catalogError={catalogError}
        onReload={reloadCatalog} clientRef={boundClient ?? ""} />
    </div>}
    {!draft && canCompare && (evaluationOpened || evaluating) && <div hidden={!evaluating}>
      <PlaygroundEvaluation scope={scope} client={boundClient ?? ""} models={evaluationModels} canSaveSuites={canSaveSuites}
        loading={!catalog} catalogError={catalogError} active={evaluating} onReload={reloadCatalog} />
    </div>}
    {!draft && checkingTools && <PlaygroundToolChecks scope={scope} clientRef={boundClient} />}
    {!draft && canSubmit && (builderOpened || building) && <div hidden={!building}>
      <RequestBuilder scope={scope} boundClient={boundClient} initialPreset={chatPreset} active={building} />
    </div>}
    {!draft && canSubmit && (decisionsOpened || deciding) && <div hidden={!deciding}>
      <PlaygroundDecisions scope={scope} actor={actor} clientRef={boundClient ?? ""} active={deciding}
        requestId={decisionRequest} onAccepted={openDecision} />
    </div>}
    {!draft && canSubmit && (retrievalOpened || retrieving) && <div hidden={!retrieving}>
      <PlaygroundRetrieval scope={scope} actor={actor} clientRef={boundClient ?? ""} active={retrieving}
        requestId={retrievalRequest} onAccepted={openRetrieval} />
    </div>}
    {!draft && canSubmit && (extractionOpened || extracting) && <div hidden={!extracting}>
      <PlaygroundExtraction scope={scope} actor={actor} clientRef={boundClient ?? ""} active={extracting}
        requestId={extractionRequest} onAccepted={openExtraction} />
    </div>}
    {!draft && canCompare && (audioOpened || audio) && <div hidden={!audio}>
      <PlaygroundAudio scope={scope} actor={actor} client={boundClient ?? ""} active={audio}
        requestId={audioRequest} onAccepted={openAudio} />
    </div>}
    {!draft && canCompare && (imageComparisonOpened || comparingImages) && <div hidden={!comparingImages}>
      <PlaygroundImageComparison key={JSON.stringify([actor, account_id, project_id, boundClient])}
        scope={scope} actor={actor} client={boundClient ?? null} active={comparingImages} />
    </div>}
    {!draft && canCompare && (responsesOpened || responses) && <div hidden={!responses}>
      <PlaygroundResponses scope={scope} actor={actor} client={boundClient ?? ""} responseClient={responseClient} active={responses}
        selectedId={backgroundResponse} onAccepted={openResponse} />
    </div>}
    <div hidden={alternativeMode}>
    <div className="grid items-start gap-4 lg:grid-cols-[minmax(17rem,0.78fr)_minmax(0,1.35fr)] lg:gap-5">
      <Card className="min-w-0">
        <PlaygroundInputHeader />
        <div className="space-y-4 p-4 sm:p-6">
          {retainedNotice && <p role="status" className="text-sm text-muted">{retainedNotice}</p>}
          {draft && <div className="space-y-2 rounded-lg border border-border bg-surface2/60 px-3 py-2 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <strong>Review retained input</strong>
              <Button type="button" variant="ghost" size="sm" onClick={() => onClearDraft()}>Discard draft</Button>
            </div>
            <p className="wrap-break-word text-xs text-muted">{draft.model} · {draft.clientRef ?? "Unattributed client"}</p>
            <p className="text-xs text-muted">Review the current settings and estimate before running a new request.</p>
          </div>}
          {chatPreset && <div className="flex flex-wrap items-center justify-between gap-2 border border-border bg-surface2/60 px-3 py-2 text-sm">
            <span className="min-w-0 wrap-break-word"><strong>{chatPreset.slug}</strong> · Revision {chatPreset.revision}</span>
            <Button type="button" variant="ghost" size="sm" disabled={busy || submission.recoverable} onClick={onClearPreset}>Clear preset</Button>
          </div>}
          {!canSubmit ? <p className="text-sm text-muted">Your client viewer role can inspect requests for this client.</p>
            : !catalog ? (
              <div className="space-y-3">
                <p className="text-sm text-muted" role={catalogError ? "alert" : "status"}>{catalogError || "Loading models…"}</p>
                {catalogError && <Button type="button" variant="outline" size="sm" onClick={reloadCatalog}>Reload models</Button>}
              </div>
            ) : draft && !selected ? (
              <p role="status" className="text-sm text-muted">The original model is unavailable for this input in the current project.</p>
            ) : !draft && requestedModel && !linkedChoice ? (
              <div className="space-y-3">
                <p role="status" className="text-sm text-muted">{publicModel?.name ?? "This model"} is unavailable in this project.</p>
                <div className="flex flex-wrap items-center gap-3">
                  {publicModel && <Link to={`/models/${publicModel.slug}#playground`} className="text-sm font-medium text-brand hover:underline">Back to model preview</Link>}
                  {choices.length > 0 && <Button type="button" variant="outline" size="sm" onClick={() => {
                    const next = new URLSearchParams(params);
                    next.delete("model");
                    setParams(next, { replace: true });
                  }}>Choose another model</Button>}
                </div>
              </div>
            ) : !selected ? <p className="text-sm text-muted">The gateway catalog has no runnable models.</p> : (
              <>
                {!chatPreset && !draft && <div role="group" aria-label="Output modality" className="flex flex-wrap gap-1.5">
                  {modalities.map((item) => {
                    const Icon = modalityIcons[item];
                    return <Button type="button" key={item} size="sm" variant={item === kind ? "secondary" : "ghost"}
                      className={item === kind ? "rounded-md bg-brand/10 px-2.5 text-brand" : "rounded-md px-2.5"}
                      aria-pressed={item === kind} onClick={() => { setKind(item); setRunError(""); }}>
                      <Icon className="h-3.5 w-3.5" aria-hidden />{modalityNames[item]}
                    </Button>;
                  })}
                </div>}
                {!draft && hasEdit && hasGeneration && (
                  <div role="group" aria-label="Image operation" className="grid grid-cols-2 gap-1 rounded-lg bg-surface2 p-1">
                    {[false, true].map((edit) => (
                      <Button key={String(edit)} type="button" size="sm" variant={editing === edit ? "secondary" : "ghost"}
                        aria-pressed={editing === edit} onClick={() => { setEditMode(edit); setRunError(""); }}>
                        {edit ? "Edit image" : "Generate image"}
                      </Button>
                    ))}
                  </div>
                )}
                {!draft && <ModelPicker key={`${kind}/${editing}`} choices={models} selected={selected}
                  onChange={(id) => { setModelId(id); setRunError(""); }} />}
                <ModelOffers key={selected[1].model} model={selected[1].model} scope={scope} />
                <PlaygroundForm key={`${selected[0]}/${draft?.id ?? "draft"}`} choice={selected[1]} scope={scope} clientRef={attribution}
                  connections={connections}
                  clientDraft={clientRef} setClientDraft={setClientRef} boundClient={boundClient}
                  busy={busy} pending={pending === "submit"} recoveryPending={submission.recoverable}
                  walletRevision={trace?.funding?.mode === "managed_credits" ? `${trace.id}/${trace.status}` : undefined}
                  staleQuote={submission.staleQuote} onRun={run} chatPreset={chatPreset} draft={draft} />
              </>
            )}
          {(runError || submission.error) && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{runError || submission.error}</p>}
          {canSubmit && submission.recoverable && <ReceiptRecovery sending={submission.sending || canceling} hasOriginal={submission.hasOriginal}
            retry={submission.retry} dismiss={submission.dismiss} />}
        </div>
      </Card>
      <div className={requestId ? "min-w-0 space-y-4" : "flex min-w-0 self-stretch"}>
        <Card className="flex min-w-0 flex-1 flex-col overflow-hidden">
          <div className="grid min-h-15 grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 border-b border-border px-4 py-3 sm:px-6">
            <h2 className="col-start-1 row-start-1 text-lg font-semibold">Output</h2>
            {trace && <Badge tone={trace.status === "succeeded" ? "green" : trace.status === "failed" ? "red" : isActive ? "brand" : "muted"}
              className="col-span-3 row-start-2 justify-self-start min-[420px]:col-span-1 min-[420px]:col-start-2 min-[420px]:row-start-1 min-[420px]:justify-self-end">
              {isActive && <LoaderCircle className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" aria-hidden />}
              {statusNames[trace.status]}
            </Badge>}
            <Link to={history} className="col-start-3 row-start-1 inline-flex min-h-8 items-center whitespace-nowrap text-xs font-medium text-brand hover:underline">
              Request history
            </Link>
          </div>
          <div className="flex flex-1 flex-col p-4 sm:p-6">
            <PlaygroundOutput key={requestId} scope={scope} trace={trace} requestId={requestId}
              submitting={pending === "submit"} selectedKind={kind} statusError={traceError} visible={!alternativeMode} />
            {traceError && <div className="mt-4 flex flex-wrap items-center gap-2">
              <p role="status" className="text-sm text-muted">{traceError}{retrying && " Reconnecting…"}</p>
              <Button type="button" variant="outline" size="sm" onClick={refreshTrace}>Refresh status</Button>
            </div>}
          </div>
        </Card>
        {requestId && (
          <div id="request-flow" className="scroll-mt-24 space-y-2">
            <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-1">
              <span className="min-w-0 break-all font-mono text-xs text-muted">{requestId}</span>
              <div className="flex flex-wrap items-center gap-3 text-xs">
                {trace && canSubmit && isActive && trace.can_cancel === false && <span className="text-muted">Paid inference started</span>}
                {trace && canSubmit && isActive && (trace.can_cancel ?? (!trace.upstream || trace.status === "queued")) && (
                  <Button type="button" variant="outline" size="sm" disabled={Boolean(pending)} onClick={() => void cancel()}>
                    {pending === "cancel" ? "Canceling…" : "Cancel request"}
                  </Button>
                )}
                <Link to={details} className="inline-flex items-center gap-1 font-medium text-brand hover:underline">
                  Open in Requests <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
                </Link>
              </div>
            </div>
            <RequestWaterfall scope={scope} requestId={requestId} canAnalyze={canSubmit} request={trace} />
          </div>
        )}
      </div>
    </div>
    </div>
    </div>
  );
}

function PlaygroundForm({ choice, scope, clientRef, clientDraft, setClientDraft, boundClient, connections, busy, pending, recoveryPending, walletRevision, staleQuote, onRun, chatPreset, draft }: {
  choice: ModelChoice; scope: ProjectScope; clientRef: string; clientDraft: string;
  setClientDraft: (value: string) => void; boundClient: string | null;
  connections: ProviderConnection[];
  busy: boolean; pending: boolean; recoveryPending: boolean; walletRevision?: string; staleQuote?: ModelQuote;
  onRun: (quote: ModelQuote, prompt: string, appRef: string, imageSource?: ImageEditSource, chatProbabilities?: ChatProbabilityOptions) => void;
  chatPreset?: ChatPreset;
  draft?: RetainedDraft;
}) {
  const { kind, model, imageEdit } = choice;
  const promptId = useId();
  const [prompt, setPrompt] = useState(draft?.prompt ?? "");
  const [imageSource, setImageSource] = useState<ImageEditSource | null>(null);
  const [imageCount, setImageCount] = useState(draft?.kind === "image" ? String(draft.count) : "1");
  const [imageBackground, setImageBackground] = useState<ImageBackground | "">("");
  const [imageFormat, setImageFormat] = useState<ImageGenerationFormat>("png");
  const [outputCompression, setOutputCompression] = useState("");
  const [animationSizeChoice, setAnimationSize] = useState("");
  const [animationCount, setAnimationCount] = useState("");
  const [animationDelay, setAnimationDelay] = useState("");
  const [imagePreviews, setImagePreviews] = useState(false);
  const [ratioChoice, setRatioChoice] = useState(draft?.kind === "image" ? draft.ratio : "");
  const [presetChoice, setPresetChoice] = useState("");
  const [videoSeedInput, setVideoSeedInput] = useState("");
  const [inputTokens, setInputTokens] = useState(draft?.kind === "text" ? String(Math.max(1000, draft.minimumInput)) : chatPreset ? "6000" : "1000");
  const [outputTokens, setOutputTokens] = useState(draft?.kind === "text" ? String(draft.outputTokens) : "500");
  const [costCap, setCostCap] = useState("");
  const [appRef, setAppRef] = useState("");
  const [fundingChoice, setFundingChoice] = useState<string>();
  const [logprobs, setLogprobs] = useState(false);
  const [topLogprobs, setTopLogprobs] = useState("");
  const [revision, setRevision] = useState(0);
  const [evaluation, setEvaluation] = useState<{ key: string; quote?: ModelQuote; error?: string }>();
  const presets = useMemo(() => modelPresets(choice), [choice]);
  const ratios = choice.aspectRatios.length ? choice.aspectRatios : ["1:1"];
  const ratio = ratioChoice || defaultImageAspectRatio(ratios);
  const preset = (presets.find(([id]) => id === presetChoice) ?? presets[0])?.[1];
  const supportsVideoSeed = preset?.kind === "video" && choice.seededVideo?.some((profile) =>
    profile.resolution === preset.resolution && profile.durations_seconds.includes(preset.duration_seconds)
    && profile.aspect_ratios.includes(preset.aspect_ratio));
  const invalidVideoSeed = supportsVideoSeed && videoSeedInput !== ""
    && (!/^\d{1,10}$/.test(videoSeedInput) || Number(videoSeedInput) > 4_294_967_295);
  const videoSeed = supportsVideoSeed && videoSeedInput !== "" && !invalidVideoSeed ? Number(videoSeedInput) : undefined;
  const maxNanos = parseDollarCap(costCap);
  const validClient = parseClientReference(clientRef) !== undefined;
  const validApp = parseClientReference(appRef) !== undefined;
  const formats = kind === "image" && !imageEdit && !draft ? choice.imageFormats ?? [] : [];
  const selectedFormat = formats.includes(imageFormat) ? imageFormat : formats[0] ?? "png";
  const alternateFormat = selectedFormat === "png" ? undefined : selectedFormat;
  const imageCountLimit = alternateFormat ? 1 : choice.imageCountLimit ?? 8;
  const backgrounds = choice.imageBackgrounds?.filter((background) => selectedFormat !== "svg" && selectedFormat !== "gif"
    && (selectedFormat !== "jpeg" || background === "opaque")) ?? [];
  const requestedBackground = imageBackground && backgrounds.includes(imageBackground) ? imageBackground : "";
  const canCompress = Boolean(alternateFormat && choice.imageCompressionFormats?.includes(alternateFormat));
  const invalidCompression = canCompress && outputCompression !== "" && !/^(?:[0-9]{1,2}|100)$/.test(outputCompression);
  const compression = canCompress && outputCompression !== "" && !invalidCompression ? Number(outputCompression) : undefined;
  const [ratioWidth, ratioHeight] = ratio.split(":").map(Number);
  const animationProfiles = (choice.imageAnimation ?? []).filter(({ dimensions }) =>
    dimensions.width * ratioHeight === dimensions.height * ratioWidth);
  const dimensionKey = (size: { width: number; height: number }) => `${size.width}×${size.height}`;
  const animationSizes = new Map(animationProfiles.map(({ dimensions }) => [dimensionKey(dimensions), dimensions]));
  const sizeKey = animationSizes.has(animationSizeChoice) ? animationSizeChoice : animationSizes.keys().next().value ?? "";
  const frameSize = animationSizes.get(sizeKey);
  const sizeProfiles = animationProfiles.filter(({ dimensions }) => dimensionKey(dimensions) === sizeKey);
  const maxFrames = Math.max(2, ...sizeProfiles.map(({ limits }) => limits.max_frame_count));
  const maxDelay = Math.max(20, ...sizeProfiles.map(({ limits }) => limits.max_frame_duration_ms));
  const frameCount = Number(animationCount || Math.min(9, maxFrames));
  const frameDelay = Number(animationDelay || Math.min(200, maxDelay));
  const animation = { frame_count: frameCount, frame_duration_ms: frameDelay };
  const invalidAnimation = selectedFormat === "gif" && (!frameSize || !validAnimation(frameSize, animation)
    || !sizeProfiles.some(({ limits }) => frameCount <= limits.max_frame_count && frameDelay <= limits.max_frame_duration_ms));
  const outputCount = imageCountLimit === 1 && !draft ? "1" : imageCount;
  const retainedOutput = draft?.kind === "image" ? draft.output : undefined;
  const ratioUnavailable = Boolean(draft?.kind === "image" && !ratios.includes(ratio));
  const sourceSha = imageSource?.sha256;
  const editPrompt = imageEdit ? prompt : "";
  const editPromptTooLong = Boolean(imageEdit && new TextEncoder().encode(editPrompt).length > promptLimits.image);
  const canQuoteEdit = Boolean(sourceSha && editPrompt.trim() && !editPromptTooLong);
  const fundingProviders = imageEdit || chatPreset || draft ? [] : connections.filter((connection) => connection.models.includes(model));
  const managedProvider = fundingProviders.find((connection) => connection.managed_models.includes(model));
  const selectedProvider = fundingProviders.find((connection) => `provider:${connection.binding}` === fundingChoice);
  const fallbackProvider = fundingProviders.find((connection) => connection.status === "verified" || connection.status === "saved")
    ?? fundingProviders[0];
  const fundingMode = managedProvider && !selectedProvider ? "managed_credits" : "provider_account";
  const fundingProvider = fundingMode === "managed_credits" ? managedProvider : selectedProvider ?? fallbackProvider;
  const funding = useMemo<FundingSelection | undefined>(() => fundingProvider
    ? { provider: fundingProvider.provider, binding: fundingProvider.binding, mode: fundingMode }
    : undefined, [fundingProvider?.provider, fundingProvider?.binding, fundingMode]);
  const wallet = useConsumerCredits(funding?.mode === "managed_credits" ? scope : undefined,
    undefined, `${revision}/${walletRevision ?? ""}`);
  const canFund = !funding || fundingMode === "managed_credits" || Boolean(fundingProvider?.can_connect
    && (fundingProvider.status === "saved" || fundingProvider.status === "verified"));
  const probabilityControls = kind === "text" && !funding && !draft ? choice.tokenProbabilities : undefined;
  const showImagePreviews = kind === "image" && !alternateFormat && !imageEdit && !funding && !draft
    && choice.imagePreviews === true && outputCount === "1";
  const requestImagePreviews = showImagePreviews && imagePreviews;
  const validTopLogprobs = !topLogprobs || (/^\d+$/.test(topLogprobs) && Number(topLogprobs) <= 20);
  const probabilityError = !logprobs ? "" : !probabilityControls
    ? "Token probabilities require an eligible text offer for the current payment selection."
    : !validTopLogprobs ? "Enter a whole number from 0 to 20 for alternatives." : "";
  const chatProbabilities = useMemo<ChatProbabilityOptions | undefined>(() => {
    if (!logprobs || !probabilityControls || probabilityError) return undefined;
    return { logprobs: true, ...(probabilityControls.alternatives && topLogprobs !== ""
      && { top_logprobs: Number(topLogprobs) }) };
  }, [logprobs, probabilityControls, probabilityError, topLogprobs]);

  const quoteInput = useMemo<QuoteInput | null>(() => {
    if (maxNanos === undefined || !validClient || ratioUnavailable || probabilityError || invalidCompression || invalidAnimation
        || invalidVideoSeed) return null;
    let workload: QuoteInput["workload"] | undefined = preset;
    if (kind === "text" && validInteger(inputTokens, 128000) && validInteger(outputTokens, 64000)) {
      workload = { kind, max_input_tokens: Number(inputTokens), max_output_tokens: Number(outputTokens) };
    }
    if (kind === "image" && validInteger(outputCount, imageCountLimit)) {
      workload = { kind, count: Number(outputCount), aspect_ratio: ratio, max_relative_error_bps: draft ? 0 : null };
    }
    return workload ? { model, workload, provider: null, max_total_usd_nanos: maxNanos,
      ...(draft?.requirements && { data_requirements: draft.requirements }),
      ...(retainedOutput ? { operation: { kind: "text_to_image", output: retainedOutput } }
        : (alternateFormat || requestedBackground || requestImagePreviews) && { operation: {
          kind: imageEdit ? "image_edit" : "text_to_image",
          ...((alternateFormat || requestedBackground) && { output: {
            ...(alternateFormat && { format: alternateFormat }),
            ...(requestedBackground && { background: requestedBackground }),
            ...(compression !== undefined && { output_compression: compression }),
            ...(alternateFormat === "gif" && { dimensions: frameSize,
              animation: { frame_count: frameCount, frame_duration_ms: frameDelay } }),
          } }),
          ...(requestImagePreviews && { features: ["image_previews"] }),
        } }),
      ...(chatProbabilities && { operation: { kind: "chat", features: ["text_output", "logprobs",
        ...(chatProbabilities.top_logprobs !== undefined ? ["top_logprobs"] : [])] } }),
      ...(videoSeed !== undefined && { operation: { kind: "text_to_video", output: { format: "mp4", seed: videoSeed } } }),
    } : null;
  }, [kind, model, inputTokens, outputTokens, outputCount, imageCountLimit, ratio, preset, maxNanos, validClient, draft, retainedOutput,
    ratioUnavailable, probabilityError, chatProbabilities, requestedBackground, imageEdit, requestImagePreviews,
    alternateFormat, compression, invalidCompression, invalidAnimation, frameCount, frameDelay, frameSize, invalidVideoSeed, videoSeed]);
  const key = JSON.stringify([quoteInput, clientRef, revision, sourceSha, editPrompt, funding, canFund, fundingProvider?.version]);
  const current = evaluation?.key === key ? evaluation : undefined;
  const quote = current?.quote;
  const quoteIsExpired = useQuoteExpired(quote?.expires_at);
  const quoteIsStale = quote !== undefined && quote === staleQuote;
  const offer = quote?.candidates.find((candidate) => candidate.selected);
  const probabilityOfferMatches = !chatProbabilities || (quote?.prompt_mode === "chat"
    && quoteInput?.operation?.features?.every((feature) => offer?.capability?.features?.includes(feature)
      && quote.input.operation?.features?.includes(feature)) === true);
  const backgroundMatches = !requestedBackground || offer?.applied_output?.background === requestedBackground;
  const seedMatches = videoSeed === undefined || offer?.applied_output?.seed === videoSeed;
  const imageFormatMatches = !alternateFormat || (offer?.applied_output?.format === alternateFormat
    && (compression === undefined || offer.applied_output.output_compression === compression)
    && (alternateFormat !== "gif" || matchingImageOutput({ dimensions: frameSize, animation }, offer.applied_output)));
  const fixture = quote?.prompt_mode === "fixture";
  const needsPrompt = imageEdit || Boolean(quote?.prompt_mode && !fixture);
  const systemMessage = chatPreset?.config.system_message;
  const presetBytes = chatPreset ? new TextEncoder().encode(prompt).length + 8
    + (systemMessage ? new TextEncoder().encode(systemMessage).length + 8 : 0) : 0;
  const presetInputTooLong = presetBytes > Math.min(6000, Number(inputTokens));
  const presetCannotRun = Boolean(chatPreset && quote && quote.prompt_mode !== "chat");
  const draftPromptTooLong = Boolean(draft && (draft.kind === "image"
    ? new TextEncoder().encode(prompt).length > 4000
    : new TextEncoder().encode(prompt).length + 8 > Math.min(6000, Number(inputTokens))));
  const quotedWorkload = quote?.input.workload;
  const quoteChanged = Boolean(draft && quote && ((quote.resolved_model ?? quote.input.model) !== draft.model
    || quote.prompt_mode !== (draft.kind === "image" ? "image" : "chat")
    || (draft.kind === "image"
      ? quotedWorkload?.kind !== "image" || quotedWorkload.count !== Number(outputCount) || offer?.applied_aspect_ratio !== ratio
        || retainedOutput && !matchingImageOutput(retainedOutput, offer?.applied_output)
      : quotedWorkload?.kind !== "text" || quotedWorkload.max_output_tokens !== Number(outputTokens))));
  const canRun = !busy && !recoveryPending && validApp && canFund && !wallet?.credits?.admissions_paused
    && Boolean(offer) && probabilityOfferMatches && backgroundMatches && imageFormatMatches && seedMatches && !quoteIsExpired && !quoteIsStale
    && !presetInputTooLong && !presetCannotRun && !draftPromptTooLong && !quoteChanged
    && (!needsPrompt || Boolean(prompt.trim())) && (!imageEdit || canQuoteEdit);

  useEffect(() => {
    if (!quoteInput || !canFund || (imageEdit && !canQuoteEdit)) return;
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      const estimate = funding
        ? consumerProviderApi.quote(scope, quoteInput, funding, clientRef, controller.signal)
        : imageEdit && sourceSha
        ? comparisonApi.imageEditQuote(quoteInput, editPrompt, sourceSha, controller.signal, scope, clientRef)
        : comparisonApi.modelQuote(quoteInput, controller.signal, scope, clientRef);
      estimate.then((value) => {
        if (!controller.signal.aborted) setEvaluation({ key, quote: value });
      }).catch((cause) => {
        if (!controller.signal.aborted) setEvaluation({ key, error: errorMessage(cause) });
      });
    }, 250);
    return () => { controller.abort(); window.clearTimeout(timer); };
  }, [quoteInput, scope, key, clientRef, imageEdit, canQuoteEdit, sourceSha, editPrompt, funding, canFund]);

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!quote || !canRun) return;
    onRun(quote, prompt, appRef.trim(), imageSource ?? undefined, chatProbabilities);
  }

  return (
    <form className="space-y-4" onSubmit={submit}>
      {retainedOutput && outputSettingsSummary(retainedOutput) && <p className="text-sm text-muted">
        Retained output settings · {outputSettingsSummary(retainedOutput)}
      </p>}
      {draft?.kind === "text" && draft.sampling && <div className="flex flex-wrap gap-3 text-xs text-muted">
        {draft.sampling.temperature !== undefined && <span>Temperature {draft.sampling.temperature}</span>}
        {draft.sampling.top_p !== undefined && <span>Top p {draft.sampling.top_p}</span>}
      </div>}
      {draftPromptTooLong && <p role="alert" className="text-xs text-rose-600 dark:text-rose-300">The edited input exceeds this request’s size allowance.</p>}
      {quoteChanged && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">The current quote cannot preserve the reviewed model or output settings.</p>}
      {ratioUnavailable && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">Choose an available aspect ratio to update the draft.</p>}
      {(managedProvider || fundingProviders.length > 0) && <div className="space-y-2">
        <label className={label}>Payment
          <Select value={fundingMode === "managed_credits" ? "managed_credits" : `provider:${fundingProvider?.binding}`} onValueChange={(value) => setFundingChoice(value)}>
            {managedProvider && <option value="managed_credits">Use TokenCraft credits</option>}
            {fundingProviders.map((connection) => <option key={connection.binding} value={`provider:${connection.binding}`}>
              Use my {connection.name} account
            </option>)}
          </Select>
        </label>
        {wallet?.credits && <div className="text-xs text-muted" role="status">
          <p>Available credit {formatNanoUsd(wallet.credits.available_usd_nanos)}</p>
          <p>Reserved credit {formatNanoUsd(wallet.credits.reserved_usd_nanos)}</p>
          {wallet.credits.admissions_paused && <p>New runs using TokenCraft credits are paused.</p>}
        </div>}
        {wallet?.error && <p className="text-xs text-muted" role="status">{wallet.error}</p>}
        {fundingProviders.map((connection) => (
          <Link key={connection.binding} className="mr-3 inline-block text-sm font-medium text-brand hover:underline"
            to={`${withProject("/dashboard/user/settings", scope.project_id, scope.account_id)}#connect-${connection.binding}`}>
            {connection.status === "disconnected" ? `Connect ${connection.name}` : `Manage ${connection.name} connection`}
          </Link>
        ))}
      </div>}
      {imageEdit && <ImageEditSourceField onChange={setImageSource} />}
      {systemMessage && <details className="rounded-lg border border-border px-3 py-2 text-sm">
        <summary className="cursor-pointer font-medium">Preset system message</summary>
        <p className="mt-2 max-h-48 overflow-auto whitespace-pre-wrap wrap-break-word text-muted">{systemMessage}</p>
      </details>}
      {presetInputTooLong && <p role="alert" className="text-xs text-rose-600 dark:text-rose-300">The preset and message exceed this request’s input allowance.</p>}
      {presetCannotRun && <p role="alert" className="text-xs text-rose-600 dark:text-rose-300">The current route cannot run chat preset messages.</p>}
      {fixture && !draft ? <p className="rounded-lg bg-surface2 px-3 py-2 text-sm text-muted">This route returns a built-in fixture result.</p> : (
        <div className={label}>
          <label className="block" htmlFor={promptId}>{imageEdit ? "Edit instructions" : promptLabels[kind]}</label>
          <Textarea id={promptId} rows={5} maxLength={promptLimits[kind]} value={prompt} required={needsPrompt}
            className="min-h-28 resize-y" placeholder={imageEdit ? "Change the background to pale blue." : placeholders[kind]}
            onChange={(event) => setPrompt(event.target.value)} />
        </div>
      )}
      {kind === "image" && <div className="grid grid-cols-2 gap-3">
        <label className={label}>Aspect ratio
          <Select value={ratio} onValueChange={(value) => setRatioChoice(value)}>
            {ratioUnavailable && <option value={ratio} disabled>{ratio} (retained)</option>}
            {ratios.map((item) => <option key={item}>{item}</option>)}
          </Select>
        </label>
        <label className={label}>Image count
          <Input type="number" min={1} max={imageCountLimit} value={outputCount} onChange={(event) => setImageCount(event.target.value)}
            readOnly={imageCountLimit === 1 && !draft} required />
        </label>
        {formats.some((format) => format !== "png") && <label className={label}>Output format
          <Select value={selectedFormat} onValueChange={(value) => {
            const next = formats.find((format) => format === value);
            if (next) setImageFormat(next);
          }}>
            {formats.map((format) => <option key={format} value={format}>
              {format === "svg" ? "SVG (editable)" : format === "gif" ? "GIF (animated)" : format === "webp" ? "WebP" : format.toUpperCase()}
            </option>)}
          </Select>
        </label>}
        {canCompress && <label className={label}>Output compression
          <Input type="number" min={0} max={100} step={1} value={outputCompression} aria-invalid={invalidCompression}
            placeholder="Provider default" onChange={(event) => setOutputCompression(event.target.value)} />
        </label>}
        {selectedFormat === "gif" && frameSize && <>
          <label className={label}>Frame size
            <Select value={sizeKey} onValueChange={setAnimationSize}>
              {[...animationSizes.keys()].map((size) => <option key={size}>{size}</option>)}
            </Select>
          </label>
          <label className={label}>Frames
            <Input type="number" min={2} max={maxFrames} step={1} value={animationCount}
              placeholder={String(Math.min(9, maxFrames))} onChange={(event) => setAnimationCount(event.target.value)} />
          </label>
          <label className={label}>Frame delay (ms)
            <Input type="number" min={20} max={maxDelay} step={10} value={animationDelay}
              placeholder={String(Math.min(200, maxDelay))} onChange={(event) => setAnimationDelay(event.target.value)} />
          </label>
        </>}
        {!retainedOutput && backgrounds.length > 0 && <label className={label}>Background
          <Select value={requestedBackground} onValueChange={(value) => setImageBackground(
            value === "transparent" || value === "opaque" ? value : "") }>
            <option value="">Use default</option>
            {backgrounds.map((background) => <option key={background} value={background}>
              {background === "transparent" ? "Transparent" : "Opaque"}
            </option>)}
          </Select>
        </label>}
      </div>}
      {invalidCompression && <p role="alert" className="text-xs text-rose-600 dark:text-rose-300">
        Enter a whole compression value from 0 to 100, or leave it blank.
      </p>}
      {invalidAnimation && <p role="alert" className="text-xs text-rose-600 dark:text-rose-300">
        {frameSize ? "Choose an available frame count and delay in whole 10 ms steps." : "Choose an aspect ratio with an available animation size."}
      </p>}
      {showImagePreviews && <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" checked={imagePreviews} onChange={(event) => setImagePreviews(event.target.checked)} />
        Show live previews
      </label>}
      {kind === "text" && <div className="grid grid-cols-2 gap-3">
        <label className={label}>Max input tokens
          <Input type="number" min={1} max={128000} value={inputTokens} onChange={(event) => setInputTokens(event.target.value)} required />
        </label>
        <label className={label}>Max output tokens
          <Input type="number" min={1} max={64000} value={outputTokens} onChange={(event) => setOutputTokens(event.target.value)} required />
        </label>
      </div>}
      {preset && <label className={label}>{presetLabels[preset.kind]}
        <Select value={presetChoice || presets[0][0]} onValueChange={(value) => setPresetChoice(value)}>
          {presets.map(([id]) => <option key={id}>{id}</option>)}
        </Select>
      </label>}
      {supportsVideoSeed && <label className={label}>Seed
        <Input type="number" min={0} max={4_294_967_295} step={1} value={videoSeedInput} aria-invalid={invalidVideoSeed}
          onChange={(event) => setVideoSeedInput(event.target.value)} placeholder="Provider-selected" />
        {invalidVideoSeed && <span role="alert" className="text-xs text-rose-600 dark:text-rose-300">
          Enter a whole seed from 0 to 4,294,967,295, or leave it blank.
        </span>}
      </label>}
      <details className="rounded-lg border border-border px-3 py-2.5">
        <summary className="cursor-pointer text-sm font-medium">Advanced settings</summary>
        <div className="mt-3 grid gap-3 sm:grid-cols-2">
          <label className={label}>Cost cap (USD)
            <Input value={costCap} onChange={(event) => setCostCap(event.target.value)} inputMode="decimal" maxLength={14} placeholder="Use project policy" />
          </label>
          {!chatPreset && <label className={label}>Client reference
            <Input value={draft ? clientRef : boundClient ?? clientDraft} onChange={(event) => setClientDraft(event.target.value)} readOnly={Boolean(draft || boundClient)}
              maxLength={64} placeholder="Optional" />
          </label>}
          <label className={label}>App reference
            <Input value={appRef} onChange={(event) => setAppRef(event.target.value)} maxLength={64} placeholder="Optional" aria-invalid={!validApp} />
            {!validApp && <span className="text-xs text-rose-600 dark:text-rose-300">Use letters, numbers, dots, underscores, colons or hyphens. Start with a letter or number.</span>}
          </label>
          {(probabilityControls || logprobs) && <div className="space-y-2 sm:col-span-2">
            <label className="flex items-center gap-2 text-sm font-medium">
              <Checkbox checked={logprobs} onCheckedChange={(value) => setLogprobs(value === true)} />
              Return token log probabilities
            </label>
            {logprobs && <>
              <p className="text-xs text-muted">When the provider returns scores, inspect them below the generated text.</p>
              {probabilityControls?.alternatives && <label className={label}>Top alternatives per token
                <Input type="number" min={0} max={20} step={1} value={topLogprobs} placeholder="Optional, 0–20"
                  aria-invalid={!validTopLogprobs || undefined} onChange={(event) => setTopLogprobs(event.target.value)} />
              </label>}
              {probabilityError && <p role="alert" className="text-xs text-rose-600 dark:text-rose-300">{probabilityError}</p>}
            </>}
          </div>}
        </div>
      </details>
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border pt-3">
        <div className="min-w-0 text-sm" role="status">
          {offer ? <>
            {quote?.funding && <p className="font-medium">{fundingLabel(quote.funding)}</p>}
            <p className={quote?.funding ? "text-xs text-muted" : "font-medium"}>
              {quote?.funding?.mode === "provider_account" ? "Provider estimate" : "Estimate"}{" "}
              <span className="font-mono">{offer.estimated_usd_nanos == null ? "Unavailable" : usd(offer.estimated_usd_nanos)}</span>
            </p>
            {!quote?.funding && <p className="text-xs text-muted">{offer.self_hosted ? "Self-hosted route" : offer.live ? "Provider route" : "Fixture route"}</p>}
            {!probabilityOfferMatches && <p className="text-xs text-rose-600 dark:text-rose-300">The estimate did not include an offer that supports the requested token probabilities.</p>}
            {offer.catalog_rate_status === "unverified" && <p className="text-xs text-amber-700 dark:text-amber-300">Unverified catalog rate</p>}
            {offer.catalog_rate_status === "verified" && <p className="text-xs text-muted">Verified catalog rate</p>}
          </> : <p className="text-muted">{!validClient ? "Enter a valid client reference."
            : !canFund ? fundingProvider?.can_connect ? `Connect ${fundingProvider.name} to use your account.` : "Provider-funded runs are unavailable."
            : maxNanos === undefined ? "Enter a valid USD cap." : !quoteInput ? "Check the request settings."
            : imageEdit && !sourceSha ? "Choose a source image for an estimate."
            : editPromptTooLong ? "Keep the edit instructions within 4,000 bytes."
            : imageEdit && !editPrompt.trim() ? "Describe the change for an estimate."
            : !current ? "Checking estimate…" : quote ? "No eligible route for these settings." : current.error}</p>}
          {(quote?.expires_at || quoteIsStale) && <p className="text-xs text-muted">
            <QuoteExpiry expiresAt={quote?.expires_at} expired={quoteIsExpired} stale={quoteIsStale} />
          </p>}
          {current && <button className="mt-0.5 text-xs text-brand underline" type="button" onClick={() => setRevision((value) => value + 1)}>Refresh estimate</button>}
        </div>
        <Button type="submit" disabled={!canRun}>
          {pending ? <LoaderCircle className="h-4 w-4 animate-spin motion-reduce:animate-none" aria-hidden /> : <Play className="h-4 w-4" aria-hidden />}
          {pending ? "Submitting…" : imageEdit ? "Run edit" : "Run model"}
        </Button>
      </div>
      {busy && !pending && <a href="#request-flow" className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline">
        Follow request <ArrowDown className="h-4 w-4" aria-hidden />
      </a>}
    </form>
  );
}

function validInteger(input: string, maximum: number) {
  return /^\d+$/.test(input) && Number(input) >= 1 && Number(input) <= maximum;
}
