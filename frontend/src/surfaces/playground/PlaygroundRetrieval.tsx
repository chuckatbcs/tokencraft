import { useEffect, useRef, useState, type FormEvent } from "react";
import { Search } from "lucide-react";
import { Badge, Button, Card, Input, Select, Textarea, ToggleChips } from "@/components/ui";
import { ApiError, isDefiniteClientRejection } from "@/lib/api";
import { parseRetentionDeadline, scheduleDeadline } from "@/lib/deadline";
import { errorMessage, type ProjectScope } from "@/lib/gateway";
import { parseDollarCap } from "@/lib/routing-policy";
import { clearTabReceipt, pendingTabReceipt, storeTabReceipt, type TabReceipt } from "@/lib/tabReceipts";
import { providerLabel, usd, type ModelCatalog } from "@/surfaces/comparison/api";
import { offerReasonLabel } from "@/surfaces/comparison/OfferComparison";
import { QuoteExpiry, useDeadlineClock } from "@/surfaces/comparison/QuoteExpiry";
import { readModelOffers, type ModelOffer } from "@/surfaces/models/ModelOffers";
import { catalogModelName } from "@/surfaces/requests/modelOptions";
import { RetrievalResult } from "./RetrievalResult";
import { imageRerankFits, imageRerankProfiles, RerankImages, type RerankImage } from "./RerankImages";
import { createRetrievalDraft, inferenceBody, parsePassages, pinnedWeb, retrievalApi, retrievalId, type RetrievalDraft, type RetrievalKind, type RetrievalQuote } from "./retrievalApi";

const field = "block min-w-0 space-y-1.5 text-sm font-medium";
const modelIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
type Review = { draft: RetrievalDraft; quote: RetrievalQuote; stale?: boolean };
type Pending = { receipt: TabReceipt; original?: Review };

function selectedOffer(quote?: RetrievalQuote) {
  return quote?.candidates.find((candidate) => candidate.offer_id === quote.selected_offer_id && candidate.reason === "eligible");
}

export function PlaygroundRetrieval({ scope, actor, clientRef, active, requestId, onAccepted }: {
  scope: ProjectScope; actor: string; clientRef: string; active: boolean; requestId: string | null; onAccepted: (id: string) => void;
}) {
  const { account_id, project_id } = scope;
  const storageKey = `tokencraft.retrieval.receipt/${JSON.stringify([actor, account_id, project_id, clientRef])}`;
  const [operation, setOperation] = useState<RetrievalKind>("rerank");
  const [format, setFormat] = useState<"lines" | "json">("lines");
  const [images, setImages] = useState<RerankImage[]>([]);
  const [uploading, setUploading] = useState(false);
  const [modelChoice, setModelChoice] = useState("");
  const [catalog, setCatalog] = useState<{ operation: RetrievalKind; models: ModelCatalog["models"] }>();
  const [catalogError, setCatalogError] = useState("");
  const [searchOffers, setSearchOffers] = useState<{ operation: RetrievalKind; model: string; offers: ModelOffer[] }>();
  const [searchOfferChoice, setSearchOfferChoice] = useState("");
  const [searchOfferError, setSearchOfferError] = useState("");
  const [searchOfferRevision, setSearchOfferRevision] = useState(0);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [review, setReview] = useState<Review>();
  const [pending, setPending] = useState<Pending | undefined>(() => {
    const receipt = pendingTabReceipt(storageKey);
    return receipt && { receipt };
  });
  const [lastDraft, setLastDraft] = useState<{ id: string; draft: RetrievalDraft }>();
  const [phase, setPhase] = useState<"quote" | "submit">();
  const [error, setError] = useState("");
  const [retryAt, setRetryAt] = useState(0);
  const activeWrite = useRef<AbortController | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    retrievalApi.models({ account_id, project_id }, operation, signal).then((models) => {
      signal.throwIfAborted();
      setCatalog({ operation, models: models.filter(({ id }) => modelIdPattern.test(id) && id !== "auto" && id !== "advise") });
      setCatalogError("");
    }).catch((failure) => { if (!controller.signal.aborted) setCatalogError(errorMessage(failure)); });
    return () => controller.abort();
  }, [account_id, project_id, catalogRevision, operation]);

  useEffect(() => () => activeWrite.current?.abort(), []);
  useEffect(() => {
    if (retryAt) return scheduleDeadline(retryAt, () => setRetryAt(0));
  }, [retryAt]);

  const available = catalog?.operation === operation ? catalog.models : undefined;
  const model = available?.some(({ id }) => id === modelChoice) ? modelChoice : available?.[0]?.id ?? "";
  const imageProfiles = operation === "rerank" ? imageRerankProfiles(available?.find(({ id }) => id === model)?.capabilities) : [];
  const webSearch = operation === "web_search";
  const webFetch = operation === "web_fetch";
  const pinnedOffer = pinnedWeb(operation);
  const offers = searchOffers?.model === model && searchOffers.operation === operation ? searchOffers.offers : undefined;
  const searchOffer = offers?.some(({ id }) => id === searchOfferChoice) ? searchOfferChoice : offers?.[0]?.id ?? "";
  useEffect(() => {
    if (!pinnedWeb(operation) || !model) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]);
    readModelOffers({ account_id, project_id }, model, signal).then(({ offers }) => {
      signal.throwIfAborted();
      setSearchOffers({ operation, model, offers: offers.filter((offer) =>
        !offer.fixture && offer.capabilities.some(({ kind }) => kind === operation)) });
      setSearchOfferError("");
    }).catch((failure) => {
      if (!controller.signal.aborted) setSearchOfferError(errorMessage(failure));
    });
    return () => controller.abort();
  }, [account_id, model, operation, project_id, searchOfferRevision]);
  const selected = selectedOffer(review?.quote);
  const now = useDeadlineClock([review?.quote.expires_at, selected?.rate_evidence?.valid_until, ...images.map(({ metadata }) => metadata.expires_at)]);
  const imagesExpired = images.some(({ metadata }) => parseRetentionDeadline(metadata.expires_at) <= now);
  const expiry = Date.parse(review?.quote.expires_at ?? "");
  const validQuote = Boolean(review && !review.stale && !imagesExpired && Number.isFinite(expiry) && expiry > now
    && (!selected?.rate_evidence?.valid_until || Date.parse(selected.rate_evidence.valid_until) > now));
  const formLocked = Boolean(phase || pending || review);

  async function requestQuote(draft: RetrievalDraft) {
    if (activeWrite.current) return;
    const controller = new AbortController();
    activeWrite.current = controller;
    setPhase("quote");
    setError("");
    try {
      const quote = await retrievalApi.quote(scope, clientRef, draft, controller.signal);
      controller.signal.throwIfAborted();
      setReview({ draft, quote });
    } catch (failure) {
      if (!controller.signal.aborted) setError(errorMessage(failure));
    } finally {
      activeWrite.current = null;
      if (!controller.signal.aborted) setPhase(undefined);
    }
  }

  function quoteDraft(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!model || formLocked || uploading) return;
    const fields = new FormData(event.currentTarget);
    const read = (name: string) => String(fields.get(name) ?? "");
    try {
      const cap = parseDollarCap(read("cost"));
      if (cap === undefined) throw new Error("Enter a nonnegative estimated cost in USD with up to nine decimal places.");
      if (imagesExpired) throw new Error("Remove or replace expired image documents.");
      if (!imageRerankFits(images, imageProfiles)) throw new Error("No reviewed offer supports this combination of images.");
      const raw = read("documents");
      const documents = pinnedOffer || (!raw.trim() && images.length > 0) ? [] : parsePassages(raw, format);
      const draft = createRetrievalDraft({ model, operation, documents, query: read("query"), limit: read("limit"), cap,
        images: images.map(({ metadata, text }) => ({
          image: { type: "upload", id: metadata.id }, ...(text.trim() && { text }),
        })),
        offerId: pinnedOffer ? searchOffer : undefined, include: read("include"), exclude: read("exclude"),
      });
      void requestQuote(draft);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "The retrieval input could not be read.");
    }
  }

  function clearPending(key: string) {
    if (pendingTabReceipt(storageKey)?.key === key) clearTabReceipt(storageKey);
    setPending(undefined);
    setRetryAt(0);
  }

  async function send(intent: Pending) {
    if (activeWrite.current || retryAt > Date.now()) return;
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(15_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    activeWrite.current = controller;
    setPhase("submit");
    setError("");
    try {
      let id: string;
      if (intent.original) {
        id = await retrievalApi.submit(scope, clientRef, inferenceBody(intent.original.draft, intent.original.quote), intent.receipt.key, signal);
      } else {
        const lookup = await retrievalApi.lookup(scope, intent.receipt.key, signal);
        signal.throwIfAborted();
        if (lookup.state !== "found") {
          setError(lookup.state === "missing" ? "No receipt was visible when the gateway checked. Check Requests before starting another operation."
            : "Receipt lookup is unavailable in this scope. Check Requests before starting another operation.");
          return;
        }
        id = lookup.id;
      }
      signal.throwIfAborted();
      if (intent.original) setLastDraft({ id, draft: intent.original.draft });
      clearPending(intent.receipt.key);
      onAccepted(id);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (intent.original && isDefiniteClientRejection(failure, signal) && failure.status !== 429
          && failure.code !== "managed_credits_paused") {
        clearPending(intent.receipt.key);
        if (failure.code === "quote_stale") {
          setReview({ ...intent.original, stale: true });
          setError("The gateway rejected the original estimate. Refresh the quote before starting a new request.");
        } else {
          setError(failure.message);
        }
      } else {
        if (failure instanceof ApiError && failure.retryAfterMs) setRetryAt(Math.min(Date.now() + failure.retryAfterMs, Number.MAX_SAFE_INTEGER));
        setError(timeout.aborted ? "Timed out waiting for the retrieval receipt." : errorMessage(failure));
      }
    } finally {
      activeWrite.current = null;
      if (!controller.signal.aborted) setPhase(undefined);
    }
  }

  function submit() {
    if (!review || !selected || selected.estimated_usd_nanos == null || !validQuote || pending || activeWrite.current) return;
    const existing = pendingTabReceipt(storageKey);
    if (existing) {
      setReview(undefined);
      setPending({ receipt: existing });
      return;
    }
    const receipt = storeTabReceipt(storageKey, { key: crypto.randomUUID(), stagedAt: Date.now() });
    const intent = { receipt, original: review };
    setReview(undefined);
    setPending(intent);
    void send(intent);
  }

  return <section aria-label="Retrieval workspace" className="space-y-4">
    <div className="space-y-1 border-b border-border pb-3">
      <h2 className="flex items-center gap-2 text-lg font-semibold"><Search className="size-4 text-brand" aria-hidden /> Retrieval</h2>
      <p className="text-sm text-muted">Search reviewed sources, fetch cached pages, generate vectors, or rerank passages.</p>
    </div>
    <div className="grid items-start gap-4 lg:grid-cols-2">
      <Card className="min-w-0 space-y-3 p-4 sm:p-5">
        <h3 className="font-semibold">Prepare retrieval input</h3>
        <ToggleChips label="Retrieval operation" value={operation} look="segmented"
          items={[{ value: "rerank", label: "Rerank", disabled: formLocked || uploading },
            { value: "embeddings", label: "Embeddings", disabled: formLocked || uploading },
            { value: "web_search", label: "Web search", disabled: formLocked || uploading },
            { value: "web_fetch", label: "Web fetch", disabled: formLocked || uploading }]}
          onValueChange={(value) => { setOperation(value); setImages([]); setModelChoice(""); setSearchOfferChoice(""); setCatalogError(""); setSearchOfferError(""); setError(""); }} />
        {error && <p role="alert" className="text-sm text-rose-600 dark:text-rose-300">{error}</p>}
        {!available ? <div className="space-y-2">
          <p className="text-sm text-muted" role={catalogError ? "alert" : "status"}>{catalogError || "Loading scoped retrieval models…"}</p>
          {catalogError && <Button type="button" size="sm" variant="outline" onClick={() => { setCatalogError(""); setCatalogRevision((value) => value + 1); }}>Reload models</Button>}
        </div> : !available.length ? <p className="text-sm text-muted">No models in this project declare {webFetch ? "web fetch" : webSearch ? "web search" : operation === "embeddings" ? "embedding" : "reranking"} support.</p> : (
          <form aria-label="Prepare retrieval" className="space-y-3" onSubmit={quoteDraft}>
            <fieldset className="min-w-0 space-y-3" disabled={formLocked}>
              <legend className="sr-only">Retrieval inputs</legend>
              <label className={field}>Model
                <Select aria-label="Retrieval model" value={model} disabled={formLocked || uploading} onValueChange={(id) => {
                  setModelChoice(id); setImages([]); setSearchOfferChoice(""); setSearchOfferError("");
                }}>
                  {available.map(({ id, resolved_model }) => <option key={id} value={id}>{resolved_model ? `${id} · ${resolved_model}` : catalogModelName(id) ?? id}</option>)}
                </Select>
              </label>
              {pinnedOffer && (offers?.length ? <label className={field}>Reviewed offer
                <Select aria-label="Reviewed offer" value={searchOffer} disabled={formLocked} onValueChange={setSearchOfferChoice}>
                  {offers.map((offer) => <option key={offer.id} value={offer.id}>{providerLabel(offer.provider)} · {offer.id}</option>)}
                </Select>
              </label> : <div className="space-y-2">
                <p className="text-sm text-muted" role={searchOfferError ? "alert" : "status"}>
                  {searchOfferError || (offers ? "No reviewed offers are available for this model." : "Loading reviewed offers…")}
                </p>
                {searchOfferError && <Button type="button" size="sm" variant="outline"
                  onClick={() => { setSearchOfferError(""); setSearchOfferRevision((value) => value + 1); }}>Reload offers</Button>}
              </div>)}
              {webFetch ? <label className={field}>Public page URL
                <Input name="query" type="url" required maxLength={2048} placeholder="https://docs.example.com/guide" spellCheck={false} />
                <span className="block text-xs font-normal text-muted">Fetch retrieves a cached copy from the reviewed provider.</span>
              </label> : <label className={field}>{operation === "embeddings" ? "Query to embed (optional)" : "Query"}
                <Textarea name="query" rows={2} required={operation !== "embeddings"}
                  placeholder={webSearch ? "What do you want to find on the web?" : "What do you want to find in these passages?"} />
              </label>}
              {webSearch ? <div className="grid gap-3 sm:grid-cols-2">
                <label className={field}>Include domains (optional)<Input name="include" placeholder="example.com, docs.example.com" /></label>
                <label className={field}>Exclude domains (optional)<Input name="exclude" placeholder="news.example.com" /></label>
              </div> : !webFetch && <>
                <label className={field}>Passage format
                  <Select aria-label="Passage format" value={format} disabled={formLocked} onValueChange={(value) => setFormat(value === "json" ? "json" : "lines")}>
                    <option value="lines">One passage per line</option><option value="json">JSON array of strings</option>
                  </Select>
                </label>
                <label className={field}>Passages
                  <Textarea name="documents" rows={6} required={!images.length} placeholder={format === "lines" ? "Paste one passage per line." : '["First passage", "Second passage"]'} />
                </label>
              </>}
              {imageProfiles.length > 0 && <RerankImages key={model} scope={scope} clientRef={clientRef} images={images}
                profiles={imageProfiles} disabled={formLocked} onChange={setImages} onUploading={setUploading} />}
              {imagesExpired && <p className="text-xs text-muted">Remove or replace expired image documents.</p>}
              <div className="grid gap-3 sm:grid-cols-2">
                {webSearch ? <label key="search-results" className={field}>Maximum results<Input name="limit" type="number" min={1} max={10} step={1} placeholder="5 by default" /></label>
                  : operation === "rerank" ? <label key="ranking" className={field}>Top N<Input name="limit" type="number" min={1} max={64} step={1} placeholder="Up to 10 by default" /></label>
                  : !webFetch && <label key="dimensions" className={field}>Dimensions<Input name="limit" type="number" min={1} max={4_096} step={1} placeholder="Model default" /></label>}
                <label className={field}>Maximum estimated cost (USD)<Input name="cost" inputMode="decimal" placeholder="Optional per-request cap" /></label>
              </div>
            </fieldset>
            {!review && !pending && <Button type="submit" disabled={phase === "quote" || uploading || (pinnedOffer && !searchOffer)}>{phase === "quote" ? "Checking estimate…" : "Review quote"}</Button>}
          </form>
        )}
        {review && <section aria-label="Review retrieval quote" className="space-y-3 border-t border-border pt-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="font-semibold">Review the scoped quote</h4>
            {selected && validQuote && <Badge tone="green">Eligible</Badge>}
          </div>
          {selected ? <dl className="grid gap-2 text-sm sm:grid-cols-2">
            <div><dt className="text-xs text-muted">Selected provider</dt><dd>{providerLabel(selected.provider)}</dd></div>
            <div><dt className="text-xs text-muted">Offer</dt><dd className="wrap-anywhere font-mono">{selected.offer_id}</dd></div>
            <div><dt className="text-xs text-muted">Estimated cost</dt><dd className="font-mono">{usd(selected.estimated_usd_nanos)}</dd></div>
            <div><dt className="text-xs text-muted">Metered workload</dt><dd>{review.draft.workload.units.toLocaleString()} {review.draft.workload.operation === "web_fetch" ? "fetch request" : review.draft.workload.operation === "web_search" ? "search request" : review.draft.workload.operation === "rerank" ? images.length ? "documents" : "passages" : "UTF-8 bytes"}</dd></div>
          </dl> : <p className="text-sm text-muted">No provider offer satisfies this workload and cap.</p>}
          {!selected && review.quote.candidates.length > 0 && <ul className="space-y-1 text-xs text-muted">
            {review.quote.candidates.map((candidate) => <li key={candidate.offer_id}>{providerLabel(candidate.provider)} · {offerReasonLabel(candidate.reason)}</li>)}
          </ul>}
          {review.quote.resolved_model && <p className="wrap-anywhere text-xs text-muted">Resolved model · {review.quote.resolved_model}</p>}
          {selected?.catalog_rate_status && <p className="text-xs text-muted">{selected.catalog_rate_status === "verified" ? "Verified catalog rate" : "Unverified catalog rate"}</p>}
          <p className="text-xs text-muted"><QuoteExpiry expiresAt={review.quote.expires_at} stale={Boolean(review.stale)} expired={!review.stale && !validQuote} /></p>
          <details className="text-xs"><summary className="cursor-pointer font-medium">Exact request JSON</summary>
            <pre className="mt-2 max-h-52 overflow-auto whitespace-pre-wrap wrap-anywhere border border-border p-2">{JSON.stringify(inferenceBody(review.draft, review.quote), null, 2)}</pre>
          </details>
          <div className="flex flex-wrap gap-2">
            <Button type="button" disabled={Boolean(phase) || !validQuote || !selected || selected.estimated_usd_nanos == null} onClick={submit}>Submit retrieval</Button>
            <Button type="button" size="sm" variant="outline" disabled={Boolean(phase)} onClick={() => void requestQuote(review.draft)}>Refresh quote</Button>
            <Button type="button" size="sm" variant="ghost" disabled={Boolean(phase)} onClick={() => { setReview(undefined); setError(""); }}>Back to input</Button>
          </div>
        </section>}
        {pending && <div className="space-y-2 border-t border-border pt-3">
          <p className="text-sm text-muted" role="status">{phase === "submit" ? "Waiting for the retrieval receipt…" : pending.original
            ? "Recovery resends the reviewed input with its original key." : "Recovery checks for the original receipt in this project."}</p>
          {!phase && <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" disabled={Boolean(retryAt)} onClick={() => void send(pending)}>
              {pending.original ? "Retry original retrieval" : "Recover retrieval receipt"}
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => { clearPending(pending.receipt.key); setError(""); }}>Dismiss recovery</Button>
          </div>}
        </div>}
      </Card>
      {active && (requestId && retrievalId.test(requestId)
        ? <RetrievalResult key={requestId} scope={scope} clientRef={clientRef} id={requestId} draft={lastDraft?.id === requestId ? lastDraft.draft : undefined} />
        : <Card className="space-y-2 p-4 sm:p-5"><h3 className="font-semibold">Retrieval result</h3>
          <p role={requestId ? "alert" : undefined} className="text-sm text-muted">{requestId ? "The retrieval receipt ID is invalid." : "Submit reviewed retrieval input to see results here."}</p>
        </Card>)}
    </div>
  </section>;
}
