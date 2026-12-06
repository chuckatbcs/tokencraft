import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { AudioLines } from "lucide-react";
import { Button, Card, Input, Select, Textarea, ToggleChips } from "@/components/ui";
import { ApiError, isDefiniteClientRejection } from "@/lib/api";
import { scheduleDeadline } from "@/lib/deadline";
import { errorMessage, withProject, type ProjectScope } from "@/lib/gateway";
import { clearTabReceipt, pendingTabReceipt, storeTabReceipt, type TabReceipt } from "@/lib/tabReceipts";
import { useScopedPolling } from "@/lib/useScopedPolling";
import { providerLabel, usd } from "@/surfaces/comparison/api";
import { offerReasonLabel } from "@/surfaces/comparison/OfferComparison";
import { QuoteExpiry, useDeadlineClock } from "@/surfaces/comparison/QuoteExpiry";
import { statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import { RequestResult } from "@/surfaces/requests/RequestResult";
import { retrievalId } from "./retrievalApi";
import {
  audioInferenceBody, audioStatus, canonicalRecordingType, lookupAudio, makeAudioDraft, quoteAudio, readAudioModels,
  submitAudio, type AudioDraft, type AudioMode, type AudioModel, type AudioQuote,
} from "./audioStudioApi";

type Review = { draft: AudioDraft; quote: AudioQuote; stale?: boolean };
type Pending = { receipt: TabReceipt; original?: Review };
type PreparedRecording = Awaited<ReturnType<typeof makeAudioDraft>>["prepared"];
const field = "block min-w-0 space-y-1.5 text-sm font-medium";

export function PlaygroundAudio({ scope, actor, client, active, requestId, onAccepted }: {
  scope: ProjectScope; actor: string; client: string; active: boolean; requestId: string | null; onAccepted: (id: string) => void;
}) {
  const { account_id, project_id } = scope;
  const storageKey = `tokencraft.audio.receipt/${JSON.stringify([actor, account_id, project_id, client])}`;
  const hintsId = useId();
  const [mode, setMode] = useState<AudioMode>("speech_synthesis");
  const [target, setTarget] = useState("");
  const [catalog, setCatalog] = useState<{ mode: AudioMode; models?: AudioModel[]; failure?: string }>();
  const [reload, setReload] = useState(0);
  const [file, setFile] = useState<File>();
  const [prepared, setPrepared] = useState<PreparedRecording>();
  const [review, setReview] = useState<Review>();
  const [pending, setPending] = useState<Pending | undefined>(() => {
    const receipt = pendingTabReceipt(storageKey);
    return receipt && { receipt };
  });
  const [phase, setPhase] = useState<"quote" | "submit">();
  const [error, setError] = useState("");
  const [confirmDismiss, setConfirmDismiss] = useState(false);
  const [retryAt, setRetryAt] = useState(0);
  const write = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    const deadline = AbortSignal.timeout(10_000);
    readAudioModels({ account_id, project_id }, client, mode, AbortSignal.any([controller.signal, deadline]))
      .then((models) => { if (!controller.signal.aborted) setCatalog({ mode, models }); })
      .catch((cause) => {
        if (!controller.signal.aborted) setCatalog({ mode, failure: deadline.aborted ? "Reading audio models timed out." : errorMessage(cause) });
      });
    return () => controller.abort();
  }, [account_id, project_id, client, mode, active, reload]);
  useEffect(() => () => write.current?.abort(), []);
  useEffect(() => {
    if (retryAt) return scheduleDeadline(retryAt, () => setRetryAt(0));
  }, [retryAt]);

  const observed = catalog?.mode === mode ? catalog : undefined;
  const models = observed?.models;
  const model = models?.find(({ id }) => id === target) ?? models?.[0];
  const selected = review?.quote.candidates.find((offer) => offer.offer_id === review.quote.selected_offer_id && offer.reason === "eligible");
  const now = useDeadlineClock([review?.quote.expires_at, selected?.rate_evidence?.valid_until, review?.draft.sourceExpires]);
  const fresh = Boolean(review && !review.stale && Date.parse(review.quote.expires_at ?? "") > now
    && (!selected?.rate_evidence?.valid_until || Date.parse(selected.rate_evidence.valid_until) > now)
    && (!review.draft.sourceExpires || Date.parse(review.draft.sourceExpires) > now));
  const locked = Boolean(phase || review || pending);

  async function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!model || locked || write.current) return;
    const form = new FormData(event.currentTarget);
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(35_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    write.current = controller;
    setPhase("quote");
    setError("");
    try {
      const result = await makeAudioDraft(scope, client, model, form, file, signal, prepared);
      signal.throwIfAborted();
      setPrepared(result.prepared);
      const quote = await quoteAudio(scope, client, result.draft, signal);
      signal.throwIfAborted();
      setReview({ draft: result.draft, quote });
    } catch (cause) {
      if (!controller.signal.aborted) {
        setError(timeout.aborted ? "Preparing the audio quote timed out." : cause instanceof Error && !(cause instanceof ApiError)
          ? cause.message : errorMessage(cause));
      }
    } finally {
      if (write.current === controller) write.current = null;
      if (!controller.signal.aborted) setPhase(undefined);
    }
  }

  function clearPending(key: string) {
    if (pendingTabReceipt(storageKey)?.key === key) clearTabReceipt(storageKey);
    setPending(undefined);
    setRetryAt(0);
    setConfirmDismiss(false);
  }

  async function send(intent: Pending) {
    if (write.current || retryAt > Date.now()) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(15_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    write.current = controller;
    setPhase("submit");
    setError("");
    try {
      let id: string;
      if (intent.original) {
        id = await submitAudio(scope, client, audioInferenceBody(intent.original.draft, intent.original.quote), intent.receipt.key, signal);
      } else {
        const recovery = await lookupAudio(scope, intent.receipt.key, signal);
        signal.throwIfAborted();
        if (recovery.state !== "found") {
          setError(recovery.state === "missing"
            ? "The gateway has no visible receipt for this key yet. Check Requests before creating another job."
            : "Audio receipt recovery is unavailable in this scope. Check Requests for the job.");
          return;
        }
        id = recovery.id;
      }
      signal.throwIfAborted();
      clearPending(intent.receipt.key);
      setReview(undefined);
      onAccepted(id);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (intent.original && isDefiniteClientRejection(cause, signal)
          && cause.status !== 429 && cause.code !== "managed_credits_paused") {
        clearPending(intent.receipt.key);
        if (cause.code === "quote_stale") setReview({ ...intent.original, stale: true });
      } else if (cause instanceof ApiError && cause.retryAfterMs) {
        setRetryAt(Math.min(Date.now() + cause.retryAfterMs, Number.MAX_SAFE_INTEGER));
      }
      setError(timeout.aborted ? "The audio job could not be confirmed in time. Recover the original receipt." : errorMessage(cause));
    } finally {
      if (write.current === controller) write.current = null;
      if (!controller.signal.aborted) setPhase(undefined);
    }
  }

  function submit() {
    if (!review || !fresh || !selected || selected.estimated_usd_nanos == null || write.current) return;
    const existing = pendingTabReceipt(storageKey);
    if (existing) {
      setPending({ receipt: existing });
      setReview(undefined);
      return;
    }
    const receipt = storeTabReceipt(storageKey, { key: crypto.randomUUID(), stagedAt: Date.now() });
    const intent = { original: review, receipt };
    setPending(intent);
    setReview(undefined);
    void send(intent);
  }

  const voiceOptions = [...new Set(model?.offers.flatMap((offer) => offer.voices ?? []))].sort();
  const hasUndeclaredVoices = model?.offers.some((offer) => !offer.voices?.length);
  const languageHints = [...new Set(model?.offers.flatMap((offer) => offer.language_hints ?? []))].sort();
  const audioOffers = model?.offers.filter((offer) => !file || (offer.input_audio?.media_types.includes(canonicalRecordingType(file.type))
    && file.size <= offer.input_audio.max_bytes));
  const segments = audioOffers?.some((offer) => offer.timestamp_granularities?.includes("segment"));
  const words = audioOffers?.some((offer) => offer.timestamp_granularities?.includes("word"));

  return <div className="grid min-w-0 items-start gap-4 lg:grid-cols-2">
    <Card className="min-w-0 space-y-4 p-4 sm:p-6">
      <h2 className="flex items-center gap-2 text-lg font-semibold"><AudioLines className="size-4 text-brand" aria-hidden /> Audio Playground</h2>
      <ToggleChips<AudioMode> value={mode} label="Audio operation" look="segmented"
        items={[{ value: "speech_synthesis", label: "Synthesize speech", disabled: locked },
          { value: "transcription", label: "Transcribe recording", disabled: locked }]}
        onValueChange={(value) => {
          setMode(value);
          setTarget("");
          setFile(undefined);
          setPrepared(undefined);
          setError("");
        }} />
      {error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{error}</p>}
      {!models ? <div className="space-y-2">
        <p className="text-sm text-muted" role={observed?.failure ? "alert" : "status"}>{observed?.failure ?? "Loading scoped audio models…"}</p>
        {observed?.failure && <Button type="button" variant="outline" size="sm" onClick={() => { setCatalog(undefined); setReload((n) => n + 1); }}>Reload models</Button>}
      </div> : !model ? <p className="text-sm text-muted">No models are available for this audio operation in the selected project.</p> : (
        <form aria-label="Prepare audio request" className="space-y-3" onSubmit={(event) => void prepare(event)}>
          <fieldset className="min-w-0 space-y-3" disabled={locked}>
            <legend className="sr-only">Audio inputs</legend>
            <label className={field}>Model
              <Select aria-label="Audio model" value={model.id} disabled={locked} onValueChange={setTarget}>
                {models.map(({ id, resolved_model }) => <option key={id} value={id}>{resolved_model ? `${id} · ${resolved_model}` : id}</option>)}
              </Select>
            </label>
            {mode === "speech_synthesis" ? <>
              <label className={field}>Text to speak<Textarea name="speech_text" rows={5} maxLength={20_000} required /></label>
              <label className={field}>Voice
                {voiceOptions.length > 0 && !hasUndeclaredVoices ? <Select key={model.id} name="voice" defaultValue={voiceOptions[0]} required disabled={locked}
                  aria-label="Voice">{voiceOptions.map((voice) => <option key={voice} value={voice}>{voice}</option>)}</Select>
                  : <Input key={model.id} name="voice" list={voiceOptions.length ? hintsId : undefined} placeholder="Connector voice ID" required maxLength={64} />}
              </label>
              {!!voiceOptions.length && hasUndeclaredVoices && <datalist id={hintsId}>{voiceOptions.map((voice) => <option key={voice} value={voice} />)}</datalist>}
            </> : <>
              <label className={field}>Recording
                <Input name="recording" type="file" accept=".wav,.mp3,.flac,.ogg,audio/wav,audio/mpeg,audio/flac,audio/ogg"
                  onChange={(event) => { setFile(event.target.files?.[0]); setPrepared(undefined); setError(""); }} />
                <span className="block text-xs font-normal text-muted">WAV, MP3, FLAC, or Ogg up to 3 MiB</span>
              </label>
              <label className={field}>Language hint (optional)
                <Input name="language" maxLength={24} list={languageHints.length ? hintsId : undefined} placeholder="e.g. en" />
              </label>
              {!!languageHints.length && <datalist id={hintsId}>{languageHints.map((hint) => <option key={hint} value={hint} />)}</datalist>}
              {(segments || words) && <div role="group" aria-label="Timestamps" className="flex flex-wrap gap-x-4 gap-y-2 text-sm">
                {segments && <label className="inline-flex items-center gap-2"><input name="segment" type="checkbox" /> Segment timestamps</label>}
                {words && <label className="inline-flex items-center gap-2"><input name="word" type="checkbox" /> Word timestamps</label>}
              </div>}
            </>}
            <label className={field}>Maximum estimated cost (USD)<Input name="cost" inputMode="decimal" placeholder="Required per job" required /></label>
          </fieldset>
          {!review && !pending && <Button type="submit" disabled={Boolean(phase) || (mode === "transcription" && !file)}>
            {phase === "quote" ? "Preparing quote…" : "Review audio quote"}
          </Button>}
        </form>
      )}
      {review && <section aria-label="Review audio quote" className="space-y-3 border-t border-border pt-3">
        <h3 className="font-semibold">Review the scoped quote</h3>
        {selected ? <dl className="grid gap-2 text-sm sm:grid-cols-2">
          <div><dt className="text-xs text-muted">Selected provider</dt><dd>{providerLabel(selected.provider)}</dd></div>
          <div><dt className="text-xs text-muted">Estimated cost</dt><dd className="font-mono">{usd(selected.estimated_usd_nanos)}</dd></div>
          <div className="sm:col-span-2"><dt className="text-xs text-muted">Metered input</dt><dd>{review.draft.quoteInput.workload.units.toLocaleString()} {review.draft.input.type === "transcription" ? "audio bytes" : "characters"}</dd></div>
        </dl> : <p className="text-sm text-muted">No offer satisfies this audio request and cost cap.</p>}
        {!selected && !!review.quote.candidates.length && <ul className="space-y-1 text-xs text-muted">
          {review.quote.candidates.map((offer) => <li key={offer.offer_id}>{providerLabel(offer.provider)} · {offerReasonLabel(offer.reason)}</li>)}
        </ul>}
        <p className="text-xs text-muted"><QuoteExpiry expiresAt={review.quote.expires_at} stale={Boolean(review.stale)} expired={!review.stale && !fresh} /></p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" disabled={!fresh || !selected || selected.estimated_usd_nanos == null} onClick={submit}>Submit audio job</Button>
          <Button type="button" variant="outline" onClick={() => { setReview(undefined); setError(""); }}>Back to audio input</Button>
        </div>
      </section>}
      {pending && <section aria-label="Audio receipt recovery" className="space-y-2 border-t border-border pt-3">
        <p role="status" className="text-sm text-muted">{phase === "submit" ? "Waiting for the audio receipt…"
          : "Recover the original audio receipt before submitting a different job."}</p>
        {!phase && (confirmDismiss ? <>
          <p className="text-sm text-muted">The original job may still finish. Check Requests before sending another job.</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" onClick={() => { clearPending(pending.receipt.key); setError(""); }}>Clear receipt recovery</Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmDismiss(false)}>Keep recovering</Button>
          </div>
        </> : <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" disabled={Boolean(retryAt)} onClick={() => void send(pending)}>
            {pending.original ? "Retry original audio job" : "Recover audio receipt"}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => setConfirmDismiss(true)}>Dismiss recovery</Button>
        </div>)}
      </section>}
    </Card>
    <AudioJobResult scope={scope} client={client} requestId={active ? requestId : null} />
  </div>;
}

function AudioJobResult({ scope, client, requestId }: { scope: ProjectScope; client: string; requestId: string | null }) {
  const id = requestId && retrievalId.test(requestId) ? requestId : null;
  const read = useCallback((scope: ProjectScope, id: string, signal: AbortSignal, validator: string | null) =>
    audioStatus(scope, client, id, signal, validator), [client]);
  const status = useScopedPolling(scope, id, read, { timeoutMessage: "Timed out reading the audio job." });
  const receipt = status.data;
  const expires = receipt?.upstream?.result_expires_at;
  const label = receipt?.quote.input.workload.operation === "transcription" ? "Transcription" : "Speech synthesis";
  const requestPage = id && `${withProject(`/dashboard/${encodeURIComponent(scope.account_id)}/requests`, scope.project_id)}&request_id=${encodeURIComponent(id)}`;
  return <Card className="min-w-0 space-y-3 p-4 sm:p-6">
    <div className="flex flex-wrap items-center justify-between gap-2">
      <h2 className="text-lg font-semibold">Audio result</h2>
      {requestPage && receipt && <Link className="text-sm text-brand hover:underline" to={requestPage}>Open request details</Link>}
    </div>
    {!requestId && <p className="text-sm text-muted">Submit a reviewed audio quote to see the job and its output.</p>}
    {requestId && !id && <p role="alert" className="text-sm text-muted">The audio receipt ID is invalid.</p>}
    {id && !receipt && <p role={status.error ? "alert" : "status"} className="text-sm text-muted">{status.error ?? "Reading audio job…"}</p>}
    {receipt && <>
      <p role="status" className="text-sm">{label} · {statusNames[receipt.status]}</p>
      {status.error && <p role="alert" className="text-sm text-muted">{status.error}</p>}
      {receipt.status === "failed" && receipt.upstream?.error_code && <p className="text-xs text-muted">{receipt.upstream.error_code}</p>}
      {!status.error && receipt.status === "succeeded" && !receipt.content_removed_at && expires &&
        <RequestResult key={receipt.id} scope={scope} id={receipt.id} expiresAt={expires} autoLoad nativeEndpoint />}
      {receipt.status === "succeeded" && (receipt.content_removed_at || !expires) &&
        <p className="text-sm text-muted">The audio output is unavailable. Request details show its receipt history.</p>}
    </>}
  </Card>;
}
