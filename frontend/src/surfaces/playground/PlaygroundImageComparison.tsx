import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUpRight, Columns3, Plus, X } from "lucide-react";
import { Link, useNavigate } from "react-router-dom";
import { Badge, Button, Card, Select, Textarea } from "@/components/ui";
import { parseRetentionDeadline } from "@/lib/deadline";
import { errorMessage, withProject, type ProjectScope } from "@/lib/gateway";
import { outputSettingsSummary } from "@/lib/operation";
import { useScopedPolling } from "@/lib/useScopedPolling";
import { formatNanoUsd, providerLabel } from "@/surfaces/comparison/api";
import { useDeadlineClock } from "@/surfaces/comparison/QuoteExpiry";
import { statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import { mediaMetrics, stageMediaComparison, type MediaReceipt } from "@/surfaces/requests/mediaComparisonApi";
import { catalogModelName } from "@/surfaces/requests/modelOptions";
import { requestCostLabels } from "@/surfaces/requests/requestCost";
import { RequestResult } from "@/surfaces/requests/RequestResult";
import { durationLabel } from "@/surfaces/requests/traceTiming";
import {
  imageComparisonModels, imageComparisonOffers, quoteImageComparison, readImageComparisonReceipt,
  type ImageComparisonOffer, type ImageComparisonFormat, type ImageReviewSlot, type ImageSelection, type ImageTrialSlot, type ImageWorkload,
} from "./imageComparisonApi";
import { useImageComparisonRun } from "./useImageComparisonRun";

const label = "block min-w-0 space-y-1.5 text-sm font-medium";
const formatNames: Record<ImageComparisonFormat, string> = { png: "PNG", jpeg: "JPEG", webp: "WebP", svg: "SVG (editable)" };
const blankSlot = (): ImageSelection => ({ model: "", offer: "" });
type Inventory = { offers?: ImageComparisonOffer[]; error?: string };
type Review = ImageWorkload & { slots: ImageReviewSlot[]; prompt: string };

function common<T>(sets: T[][]) {
  return sets[0]?.filter((item) => sets.every((set) => set.includes(item))) ?? [];
}

function modelsForComparison(ids: string[], current: string, other: ImageSelection[]) {
  return ids.filter((id) => id === current || other.every(({ model }) => model !== id))
    .sort((a, b) => (catalogModelName(a) ?? a).localeCompare(catalogModelName(b) ?? b));
}

function ImageRunEvidence({ scope, client, slot, active, onAvailable }: {
  scope: ProjectScope; client: string | null; slot: ImageTrialSlot; active: boolean; onAvailable: (id: string, ready: boolean) => void;
}) {
  const { model, offer, key, requestId } = slot;
  const read = useCallback((target: ProjectScope, id: string, signal: AbortSignal, validator: string | null, previous?: MediaReceipt) =>
    readImageComparisonReceipt(target, client, { model, offer, key }, id, signal, validator, previous), [client, key, model, offer]);
  const { data: receipt, error, refresh } = useScopedPolling(scope, active ? requestId ?? null : null, read, {
    timeoutMessage: "Timed out reading the image request.",
  });
  const history = withProject(`/dashboard/${scope.account_id}/requests`, scope.project_id);
  const metrics = receipt && mediaMetrics(receipt);
  const expiresAt = receipt?.upstream?.result_expires_at ?? undefined;
  const now = useDeadlineClock([expiresAt]);
  const available = receipt?.status === "succeeded" && !receipt.content_removed_at && parseRetentionDeadline(expiresAt) > now;
  useEffect(() => { if (requestId) onAvailable(requestId, available); }, [requestId, available, onAvailable]);
  return <div className="space-y-3">
    {receipt && <>
      <Badge tone={receipt.status === "succeeded" ? "green" : receipt.status === "failed" ? "red" : "muted"}>{statusNames[receipt.status]}</Badge>
      <dl className="grid gap-2 text-xs sm:grid-cols-2">
        <div><dt className="text-muted">Provider</dt><dd>{providerLabel(receipt.provider)}</dd></div>
        <div><dt className="text-muted">End-to-end time</dt><dd>{metrics?.elapsed === undefined ? "Unavailable" : durationLabel(metrics.elapsed)}</dd></div>
        {metrics?.estimate !== undefined && <div><dt className="text-muted">{requestCostLabels.estimated}</dt><dd>{formatNanoUsd(metrics.estimate)}</dd></div>}
        {metrics?.reported !== undefined && <div><dt className="text-muted">{requestCostLabels.provider_reported}</dt><dd>{formatNanoUsd(metrics.reported)}</dd></div>}
        {metrics?.settled !== undefined && <div><dt className="text-muted">{requestCostLabels.supplier_settled}</dt><dd>{formatNanoUsd(metrics.settled)}</dd></div>}
      </dl>
      {receipt.status === "succeeded" && (receipt.content_removed_at ? <p className="text-sm text-muted">The retained image was removed.</p>
        : requestId && expiresAt && parseRetentionDeadline(expiresAt) > 0 && active
          ? <RequestResult key={`${requestId}/${expiresAt}`} scope={scope} id={requestId} expiresAt={expiresAt} autoLoad nativeEndpoint verifiedImagesOnly />
          : <p className="text-sm text-muted">No retained image is available.</p>)}
    </>}
    {!receipt && !error && <p role="status" className="text-sm text-muted">Checking the request receipt…</p>}
    {error && <div className="space-y-2">
      <p role="status" className="text-sm text-muted">{error}</p>
      <Button type="button" variant="outline" size="sm" onClick={refresh}>Refresh receipt</Button>
    </div>}
    {requestId && <Link to={`${history}&request_id=${encodeURIComponent(requestId)}`}
      className="inline-flex items-center gap-1 text-sm font-medium text-brand hover:underline">
      Open request receipt <ArrowUpRight className="size-4" aria-hidden />
    </Link>}
  </div>;
}

export function PlaygroundImageComparison({ actor, scope, client, active }: {
  actor: string; scope: ProjectScope; client: string | null; active: boolean;
}) {
  const navigate = useNavigate();
  const { account_id, project_id } = scope;
  const run = useImageComparisonRun(scope, actor, client);
  const [models, setModels] = useState<string[]>();
  const [catalogIssue, setCatalogIssue] = useState("");
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [inventory, setInventory] = useState<Record<string, Inventory>>({});
  const [selection, setSelection] = useState<ImageSelection[]>(() => [blankSlot(), blankSlot()]);
  const [prompt, setPrompt] = useState("");
  const [requestedRatio, setRatio] = useState("");
  const [requestedFormat, setFormat] = useState<ImageComparisonFormat>("png");
  const [review, setReview] = useState<Review>();
  const [issues, setIssues] = useState<string[]>([]);
  const [quoting, setQuoting] = useState(false);
  const [handoffIssue, setHandoffIssue] = useState("");
  const [readyIds, setReadyIds] = useState<string[]>([]);
  const quotingRequest = useRef<AbortController | null>(null);
  const selectedModels = JSON.stringify([...new Set(selection.map(({ model }) => model).filter(Boolean))].sort());
  const selectedOffers = selection.map(({ model, offer }) => inventory[model]?.offers?.find(({ id }) => id === offer));
  const allSelected = selectedOffers.every(Boolean) && new Set(selection.map(({ model }) => model)).size === selection.length;
  const ratios = allSelected ? common(selectedOffers.map((item) => item?.ratios ?? [])) : [];
  const formats = allSelected ? common(selectedOffers.map((item) => item?.formats ?? [])) : [];
  const ratio = ratios.includes(requestedRatio) ? requestedRatio : ratios[0];
  const format = formats.includes(requestedFormat) ? requestedFormat : formats[0];
  const validPrompt = Boolean(prompt.trim()) && !prompt.includes("\0") && new TextEncoder().encode(prompt).length <= 4000;
  const now = useDeadlineClock(review?.slots.map(({ quote }) => quote.expires_at) ?? []);
  const stale = review?.slots.some(({ quote }) => !(Date.parse(quote.expires_at ?? "") > now)) ?? false;
  const canReview = allSelected && ratio && format && validPrompt;
  const recoveredIds = run.run?.slots.flatMap(({ requestId }) => requestId && readyIds.includes(requestId) ? [requestId] : []) ?? [];
  const busy = run.run?.slots.some(({ key }) => run.feedback[key]?.busy) ?? false;
  const openSlots = run.run?.slots.some(({ requestId, rejected }) => !requestId && !rejected) ?? false;
  const showEditor = active && !run.run;
  const onAvailable = useCallback((id: string, available: boolean) => setReadyIds((current) => available
    ? current.includes(id) ? current : [...current, id]
    : current.includes(id) ? current.filter((receipt) => receipt !== id) : current), []);

  useEffect(() => {
    if (!showEditor) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    void imageComparisonModels({ account_id, project_id }, signal).then((result) => {
      if (!controller.signal.aborted) setModels(result);
    }).catch((failure) => {
      if (!controller.signal.aborted) setCatalogIssue(errorMessage(failure));
    });
    return () => controller.abort();
  }, [account_id, project_id, catalogRevision, showEditor]);

  useEffect(() => {
    if (!showEditor) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    const currentModels = JSON.parse(selectedModels) as string[];
    setInventory((previous) => Object.fromEntries(Object.entries(previous).filter(([model]) => currentModels.includes(model))));
    for (const model of currentModels) {
      void imageComparisonOffers({ account_id, project_id }, model, signal).then((offers) => {
        if (!controller.signal.aborted) setInventory((previous) => ({ ...previous, [model]: { offers } }));
      }).catch((failure) => {
        if (!controller.signal.aborted) setInventory((previous) => ({ ...previous, [model]: { error: errorMessage(failure) } }));
      });
    }
    return () => controller.abort();
  }, [account_id, project_id, selectedModels, catalogRevision, showEditor]);

  useEffect(() => () => quotingRequest.current?.abort(), []);

  function change(action: () => void) {
    setReview(undefined);
    setIssues([]);
    action();
  }

  function select(index: number, next: ImageSelection) {
    change(() => setSelection((current) => current.map((slot, position) => position === index ? next : slot)));
  }

  async function preflight(event: FormEvent) {
    event.preventDefault();
    if (!canReview || quotingRequest.current) return;
    const controller = new AbortController();
    quotingRequest.current = controller;
    setQuoting(true);
    setIssues([]);
    setReview(undefined);
    try {
      const workload = { ratio, format };
      const results = await Promise.allSettled(selection.map((slot) => quoteImageComparison(scope, client, slot, workload, controller.signal)));
      if (controller.signal.aborted) return;
      const slots = results.flatMap((slot) => slot.status === "fulfilled" ? [slot.value] : []);
      if (slots.length === selection.length) setReview({ ...workload, slots, prompt });
      else setIssues(results.map((slot) => slot.status === "rejected" ? errorMessage(slot.reason) : ""));
    } finally {
      quotingRequest.current = null;
      if (!controller.signal.aborted) setQuoting(false);
    }
  }

  function generate() {
    if (!review || review.slots.some(({ quote }) => !(Date.parse(quote.expires_at ?? "") > Date.now()))) return;
    if (run.start({ ratio: review.ratio, format: review.format }, review.slots, review.prompt)) {
      setReview(undefined);
      setPrompt("");
    }
  }

  function openMediaComparison() {
    if (!stageMediaComparison(actor, scope, client, recoveredIds)) {
      setHandoffIssue("Could not open this selection. The receipts are available in Request history.");
      return;
    }
    navigate(withProject(`/dashboard/${account_id}/requests/media`, project_id));
  }

  return <section aria-label="Image comparison" className="space-y-4">
    <div className="space-y-1">
      <h2 className="flex items-center gap-2 font-display text-xl font-semibold"><Columns3 className="size-5 text-brand" aria-hidden /> Image comparison</h2>
      <p className="text-sm text-muted">Run one prompt on two or three image models. Review each estimate before generating.</p>
    </div>
    {run.run ? <>
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone="muted">{run.run.ratio} · {formatNames[run.run.format]}</Badge>
        {recoveredIds.length >= 2 && run.run.format !== "svg" && <Button type="button" size="sm" variant="outline"
          onClick={openMediaComparison}>Open in Media comparison</Button>}
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => {
          if (!openSlots || window.confirm("Discard this comparison’s recovery keys? Any accepted requests remain in Request history.")) {
            run.clear();
            setHandoffIssue("");
            setReadyIds([]);
          }
        }}>Start another comparison</Button>
      </div>
      {handoffIssue && <p role="status" className="text-sm text-muted">{handoffIssue}</p>}
      <div className={`grid gap-3 sm:grid-cols-2${run.run.slots.length === 3 ? " xl:grid-cols-3" : ""}`}>
        {run.run.slots.map((slot) => {
          const feedback = run.feedback[slot.key];
          return <article key={slot.key} aria-label={`Image result for ${slot.model}`} className="min-w-0">
            <Card className="h-full min-w-0 space-y-3 p-4">
              <div><h3 className="break-words font-semibold">{catalogModelName(slot.model) ?? slot.model}</h3>
                <p className="break-all font-mono text-xs text-muted">{slot.offer}</p></div>
              {slot.requestId ? <ImageRunEvidence key={slot.requestId} scope={scope} client={client} slot={slot} active={active} onAvailable={onAvailable} /> : <>
                <p role="status" className="text-sm text-muted">{feedback?.busy ? "Waiting for the gateway…" : slot.rejected ? "This image request was rejected." : "Receipt needs confirmation."}</p>
                {feedback?.error && <p role="alert" className="text-sm text-muted">{feedback.error}</p>}
                {!feedback?.busy && !slot.rejected && <div className="flex flex-wrap gap-2">
                  <Button type="button" size="sm" variant="outline" onClick={() => void run.recover(slot.key)}>Recover receipt</Button>
                  {feedback?.canRetry && <Button type="button" size="sm" variant="outline"
                    onClick={() => void run.retry(slot.key)}>Retry same request</Button>}
                </div>}
              </>}
            </Card>
          </article>;
        })}
      </div>
    </> : <>
      <Card className="p-4 sm:p-5">
        <form onSubmit={(event) => void preflight(event)} className="space-y-4">
          <label className={label}>Shared image prompt
            <Textarea value={prompt} rows={3} maxLength={4000} disabled={quoting}
              onChange={(event) => change(() => setPrompt(event.target.value))} />
          </label>
          {prompt && !validPrompt && <p role="status" className="text-sm text-muted">Use a non-empty image prompt of up to 4,000 UTF-8 bytes.</p>}
          {catalogIssue ? <div className="flex flex-wrap items-center gap-2">
            <p role="alert" className="text-sm text-muted">{catalogIssue}</p>
            <Button type="button" size="sm" variant="outline" onClick={() => change(() => {
              setCatalogIssue("");
              setCatalogRevision((value) => value + 1);
            })}>Refresh image models</Button>
          </div> : !models ? <p role="status" className="text-sm text-muted">Loading project image models…</p>
            : models.length < 2 && <p role="status" className="text-sm text-muted">This project needs two eligible image models to compare.</p>}
          <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">
            {selection.map((slot, index) => {
              const choices = inventory[slot.model];
              return <fieldset key={index} className="min-w-0 space-y-2 rounded-lg border border-border p-3">
                <legend className="px-1 text-xs font-medium text-muted">Image {index + 1}</legend>
                <label className={label}>Image model {index + 1}
                  <Select value={slot.model} disabled={quoting || !models?.length} onValueChange={(model) => select(index, { model, offer: "" })}>
                    <option value="">Choose a model</option>
                    {modelsForComparison(models ?? [], slot.model, selection.filter((_, position) => position !== index)).map((id) =>
                      <option key={id} value={id}>{catalogModelName(id) ?? id}</option>)}
                  </Select>
                </label>
                <label className={label}>Reviewed offer {index + 1}
                  <Select value={slot.offer} disabled={quoting || !choices?.offers?.length}
                    onValueChange={(offer) => select(index, { ...slot, offer })}>
                    <option value="">Choose an exact offer</option>
                    {choices?.offers?.map(({ id, provider }) => <option key={id} value={id}>{providerLabel(provider)} · {id}</option>)}
                  </Select>
                </label>
                {slot.model && !choices && <p role="status" className="text-xs text-muted">Loading offers…</p>}
                {choices?.error && <p role="alert" className="text-xs text-muted">{choices.error}</p>}
                {choices?.offers?.length === 0 && <p className="text-xs text-muted">This model has no supported text-to-image offers.</p>}
                {issues[index] && <p role="alert" className="text-xs text-muted">{issues[index]}</p>}
                {index === 2 && <Button type="button" variant="ghost" size="sm" disabled={quoting}
                  onClick={() => change(() => setSelection((slots) => slots.slice(0, 2)))}><X className="size-4" aria-hidden />Remove third image</Button>}
              </fieldset>;
            })}
          </div>
          {selection.length === 2 && (models?.length ?? 0) >= 3 && <Button type="button" variant="outline" size="sm" disabled={quoting}
            onClick={() => change(() => setSelection((slots) => [...slots, blankSlot()]))}><Plus className="size-4" aria-hidden /> Add third image</Button>}
          {allSelected && (!ratio || !format) && <p role="status" className="text-sm text-muted">Choose offers with a shared aspect ratio and image format.</p>}
          <div className="grid max-w-lg gap-3 sm:grid-cols-2">
            <label className={label}>Shared aspect ratio
              <Select value={ratio ?? ""} disabled={quoting || !ratios.length} onValueChange={(value) => change(() => setRatio(value))}>
                {!ratios.length && <option value="">Choose offers first</option>}
                {ratios.map((value) => <option key={value} value={value}>{value}</option>)}
              </Select>
            </label>
            <label className={label}>Shared image format
              <Select value={format ?? ""} disabled={quoting || !formats.length}
                onValueChange={(value) => change(() => setFormat(value as ImageComparisonFormat))}>
                {!formats.length && <option value="">Choose offers first</option>}
                {formats.map((value) => <option key={value} value={value}>{formatNames[value]}</option>)}
              </Select>
            </label>
          </div>
          <Button type="submit" disabled={!canReview || quoting}>{quoting ? "Checking offers…" : "Review estimates"}</Button>
        </form>
      </Card>
      {review && <Card className="space-y-3 p-4 sm:p-5">
        <h3 className="font-semibold">Review estimates</h3>
        <ul className="divide-y divide-border">
          {review.slots.map(({ model, offer, candidate }) => <li key={model} className="flex flex-wrap justify-between gap-2 py-2 text-sm">
            <div><strong>{catalogModelName(model) ?? model}</strong>
              <p className="break-all text-xs text-muted">{offer}{candidate.applied_output && ` · ${outputSettingsSummary(candidate.applied_output)}`}</p></div>
            <span className="font-mono">{formatNanoUsd(String(candidate.estimated_usd_nanos))}</span>
          </li>)}
        </ul>
        <p className="text-sm font-semibold">Total estimate <span className="font-mono">{formatNanoUsd(
          String(review.slots.reduce((total, slot) => total + BigInt(slot.candidate.estimated_usd_nanos!), 0n)),
        )}</span></p>
        {stale && <p role="status" className="text-sm text-muted">At least one estimate expired. Review fresh estimates before generating.</p>}
        <Button type="button" disabled={stale || quoting} onClick={generate}>Generate {review.slots.length} images</Button>
      </Card>}
    </>}
  </section>;
}
