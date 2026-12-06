import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { Badge, Button } from "@/components/ui";
import { errorMessage, gatewayRequest, isGatewayEndpointUnavailable, withProject, type ProjectScope } from "@/lib/gateway";
import { isModelMetadataId, type ModelMetadata } from "@/lib/model-metadata";
import { operationLabels, type OperationCapability } from "@/lib/operation";
import { retentionTierFor, retentionTierLabels, trainingUseLabel } from "@/lib/routing-policy";
import { serviceTierLabels } from "@/lib/service-tier";
import { CapabilityDetails } from "@/surfaces/comparison/CapabilityDetails";
import { providerLabel, usd, type Offer } from "@/surfaces/comparison/api";
import { performanceLink } from "@/surfaces/dashboard/performance/providerPerformance";
import { providerDirectoryLink } from "@/surfaces/projects/providers/providerDirectoryData";

type InferenceUnit = "characters" | "audio_bytes" | "text_bytes" | "documents";
type OfferPricing = Offer["pricing"] | { kind: "inference"; usd_nanos_per_unit: number; unit: InferenceUnit };
export type ModelOffer = Pick<Offer, "id" | "provider" | "data_handling" | "service_tier" | "chat_limits" | "quantization"> & {
  fixture: boolean; consumer_funding_required: boolean; pricing: OfferPricing; capabilities: OperationCapability[];
  model?: string; model_metadata?: ModelMetadata; coding_priority?: number;
  rate_observed_at?: string; rate_valid_until?: string;
};
export type OffersResponse = { model: string; resolved_model?: string; model_metadata?: ModelMetadata; catalog_revision?: string; offers: ModelOffer[] };

function MetadataDetails({ metadata }: { metadata?: ModelMetadata }) {
  const author = isModelMetadataId(metadata?.author) ? metadata.author : undefined;
  const family = isModelMetadataId(metadata?.family) ? metadata.family : undefined;
  if (!author && !family) return null;
  return <dl className="my-1 flex flex-wrap gap-x-4 text-xs text-muted">
    {author && <div className="flex gap-1"><dt>Author</dt><dd className="wrap-anywhere">{author}</dd></div>}
    {family && <div className="flex gap-1"><dt>Family</dt><dd className="wrap-anywhere">{family}</dd></div>}
  </dl>;
}

const inferenceUnits: Record<InferenceUnit, string> = {
  characters: "character", audio_bytes: "audio byte", text_bytes: "text byte", documents: "document",
};

function configuredRate(pricing: OfferPricing) {
  switch (pricing.kind) {
    case "image": return `${usd(pricing.usd_nanos_per_image)} per image`;
    case "mesh": return `${usd(pricing.usd_nanos_per_mesh)} per mesh`;
    case "audio":
    case "video": return `${usd(pricing.usd_nanos_per_second)} per second`;
    case "text": return `${usd(pricing.usd_nanos_per_1000_input_tokens)} input / ${usd(pricing.usd_nanos_per_1000_output_tokens)} output per 1K tokens`;
    case "inference": return `${usd(pricing.usd_nanos_per_unit)} per ${inferenceUnits[pricing.unit]}`;
  }
}

const rateDate = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

export async function readModelOffers({ project_id, account_id }: ProjectScope, model: string, signal: AbortSignal) {
  const path = withProject(`/v1/catalog/models/${encodeURIComponent(model)}/offers`, project_id, account_id);
  const response = await gatewayRequest<OffersResponse>(path, { signal, cache: "no-store", redirect: "error" });
  signal.throwIfAborted();
  if (response.model !== model || !Array.isArray(response.offers)) throw new Error("The gateway returned offers for a different model.");
  return response;
}

export function ConfiguredOfferDetails({ offer, showUnknownHandling = false }: { offer: ModelOffer; showUnknownHandling?: boolean }) {
  return <>
    <p className="text-xs">{configuredRate(offer.pricing)}</p>
    {offer.rate_observed_at && <p className="text-xs text-muted">
      Rate observed <time dateTime={offer.rate_observed_at}>{rateDate.format(new Date(offer.rate_observed_at))} UTC</time>
    </p>}
    {offer.rate_valid_until && <p className="text-xs text-muted">
      Rate valid until <time dateTime={offer.rate_valid_until}>{rateDate.format(new Date(offer.rate_valid_until))} UTC</time>
    </p>}
    {(offer.chat_limits || offer.quantization) && <ul className="text-xs text-muted">
      {offer.quantization && <li>Declared quantization · {offer.quantization.toUpperCase()}</li>}
      {offer.chat_limits?.context_length != null && <li>Context window · {offer.chat_limits.context_length.toLocaleString()} tokens</li>}
      {offer.chat_limits?.max_completion_tokens != null && <li>Completion limit · {offer.chat_limits.max_completion_tokens.toLocaleString()} tokens</li>}
    </ul>}
    {(offer.data_handling || showUnknownHandling) && <ul className="text-xs text-muted">
      {(offer.data_handling?.processing_regions || showUnknownHandling) &&
        <li className="wrap-anywhere">Processing regions · {offer.data_handling?.processing_regions?.join(", ") ?? "Unknown"}</li>}
      {(offer.data_handling?.retention_seconds !== undefined || showUnknownHandling) &&
        <li>Maximum retention · {offer.data_handling?.retention_seconds === undefined
          ? "Unknown" : `${offer.data_handling.retention_seconds.toLocaleString()} s`}</li>}
      {(offer.data_handling?.retention_purpose !== undefined || showUnknownHandling) &&
        <li>Retention purpose · {retentionTierLabels[retentionTierFor(offer.data_handling)]}</li>}
      {(offer.data_handling?.training_use !== undefined || showUnknownHandling) &&
        <li>Training use · {trainingUseLabel(offer.data_handling?.training_use)}</li>}
    </ul>}
    <ul className="space-y-1 text-xs text-muted">
      {offer.capabilities.map((capability) => <li key={capability.kind}>
        <p className="font-medium text-fg">{operationLabels[capability.kind]}</p>
        <CapabilityDetails capability={capability} compact />
      </li>)}
    </ul>
  </>;
}

export function ModelOffers({ model, scope, label = "Provider offers" }: { model: string; scope: ProjectScope; label?: string }) {
  const [open, setOpen] = useState(false);
  return <details className="border border-border bg-surface2/45" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer px-3 py-2 text-sm font-medium text-fg focus-visible:outline-brand">{label}</summary>
    {open && <OfferList key={JSON.stringify([scope.account_id, scope.project_id, model])} model={model} scope={scope} />}
  </details>;
}

function OfferList({ model, scope: { project_id, account_id } }: { model: string; scope: ProjectScope }) {
  const [catalog, setCatalog] = useState<OffersResponse>();
  const offers = catalog?.offers;
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(10_000);
    const signal = AbortSignal.any([controller.signal, timeout]);
    readModelOffers({ project_id, account_id }, model, signal).then((response) => {
      setCatalog(response);
    }).catch((cause) => {
      if (controller.signal.aborted) return;
      setError(timeout.aborted ? "Reading provider offers timed out." : isGatewayEndpointUnavailable(cause)
        ? "The connected gateway does not offer this view." : errorMessage(cause));
    });
    return () => controller.abort();
  }, [account_id, attempt, model, project_id]);

  return <div className="border-t border-border px-3 py-2 text-sm">
    {error ? <div role="alert" className="space-y-2">
      <p className="text-muted">{error}</p>
      <Button type="button" size="sm" variant="outline" onClick={() => { setError(""); setAttempt((value) => value + 1); }}>Retry offers</Button>
    </div> : !offers ? <p role="status" className="text-muted">Loading provider offers…</p> : offers.length ? <>
      <p className="text-xs text-muted">Configured rates. Preview a quote for your workload and current availability.</p>
      {catalog?.resolved_model && <p className="mt-1 break-all text-xs text-muted">Resolves to <code>{catalog.resolved_model}</code></p>}
      <MetadataDetails metadata={catalog?.model_metadata} />
      <ul className="mt-2 divide-y divide-border">
        {offers.map((offer) => <li key={offer.id} className="space-y-1 py-2">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h3 className="wrap-anywhere font-semibold">{providerLabel(offer.provider)}</h3>
            {offer.service_tier && offer.service_tier !== "default" && <Badge tone="muted">{serviceTierLabels[offer.service_tier]}</Badge>}
            {offer.fixture && <Badge tone="muted">Fixture</Badge>}
            {offer.consumer_funding_required && <Badge tone="muted">Funding selection required</Badge>}
          </div>
          <p className="wrap-anywhere font-mono text-xs text-muted">{offer.id}</p>
          {offer.model && <p className="wrap-anywhere text-xs">Model <code>{offer.model}</code></p>}
          <MetadataDetails metadata={offer.model_metadata} />
          {offer.coding_priority != null && <p className="text-xs text-muted">Auto Code priority {offer.coding_priority}</p>}
          <ConfiguredOfferDetails offer={offer} />
          <Link className="mr-3 inline-block text-xs font-medium text-brand hover:underline"
            to={providerDirectoryLink({ account_id, project_id }, offer.id)}>Inspect data handling</Link>
          {!offer.fixture && !offer.consumer_funding_required && <Link className="inline-block text-xs font-medium text-brand hover:underline"
            to={performanceLink({ account_id, project_id }, offer.model ?? catalog?.resolved_model ?? model, offer.id)}>
            Project endpoint history
          </Link>}
        </li>)}
      </ul>
    </> : <p role="status" className="text-muted">No provider offers in this project.</p>}
  </div>;
}
