import { ApiError } from "@/lib/api";
import { gatewayRequest, gatewayResponse, gatewayRoutingPreview, isProviderId, type ProjectScope } from "@/lib/gateway";
import type { OperationCapability } from "@/lib/operation";
import { parseRetryAfter } from "@/lib/retryAfter";
import type { ModelCatalog, Quote, QuoteInput, Candidate } from "@/surfaces/comparison/api";
import type { ModelSubmission } from "@/surfaces/comparison/modelSubmission";
import type { ModelOffer, OffersResponse } from "@/surfaces/models/ModelOffers";
import { receiptId, type MediaReceipt } from "@/surfaces/requests/mediaComparisonApi";

export const imageComparisonFormats = ["png", "jpeg", "webp", "svg"] as const;
export type ImageComparisonFormat = typeof imageComparisonFormats[number];
export const imageModelId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const ratioPattern = /^\d{1,5}:\d{1,5}$/;
const signedQuote = /^quo_s1_[A-Za-z0-9_-]{32,96}$/;
const statuses = new Set(["queued", "running", "awaiting_reconciliation", "succeeded", "failed", "canceled"]);

export type ImageSelection = { model: string; offer: string };
export type ImageComparisonOffer = {
  id: string; provider: ModelOffer["provider"]; ratios: string[]; formats: ImageComparisonFormat[];
};
export type ImageReviewSlot = ImageSelection & { quote: Quote; candidate: Candidate };
export type ImageWorkload = { ratio: string; format: ImageComparisonFormat };
export type ImageTrialSlot = ImageSelection & { key: string; requestId?: string; rejected?: true };

export function isImageComparisonFormat(value: unknown): value is ImageComparisonFormat {
  return imageComparisonFormats.some((format) => format === value);
}

function textGeneration(capability: OperationCapability) {
  return capability?.kind === "text_to_image" && (capability.max_output_count ?? 1) >= 1
    && Object.values(capability.inputs ?? {}).every((input) => input.min_count === 0);
}

export async function imageComparisonModels(scope: ProjectScope, signal: AbortSignal) {
  const response = await gatewayRequest<ModelCatalog>(`/v1/images/models?${new URLSearchParams(scope)}`, { signal, cache: "no-store", redirect: "error" });
  if (!Array.isArray(response?.models)) throw new ApiError(502, "image_models_invalid", "The gateway returned invalid image discovery data.");
  return [...new Set(response.models.filter((model) => imageModelId.test(model.id) && model.id !== "auto"
    && !model.resolved_model && model.image && (model.capabilities?.some(textGeneration)
      || model.operation_profiles?.text_to_image?.some(({ capability }) => textGeneration(capability)))).map(({ id }) => id))];
}

export async function imageComparisonOffers(scope: ProjectScope, model: string, signal: AbortSignal): Promise<ImageComparisonOffer[]> {
  const response = await gatewayRequest<OffersResponse>(`/v1/images/models/${encodeURIComponent(model)}/endpoints?${new URLSearchParams(scope)}`,
    { signal, cache: "no-store", redirect: "error" });
  if (response?.model !== model || response.resolved_model || !Array.isArray(response.offers)) {
    throw new ApiError(502, "image_offers_mismatch", "The gateway returned offers for a different image model.");
  }
  return response.offers.flatMap((offer) => {
    if (!imageModelId.test(offer.id) || !isProviderId(offer.provider) || offer.fixture || offer.consumer_funding_required
        || offer.pricing?.kind !== "image" || !Array.isArray(offer.pricing.aspect_ratios) || !Array.isArray(offer.capabilities)) return [];
    const formats = [...new Set(offer.capabilities.filter(textGeneration)
      .flatMap(({ output }) => output?.formats ?? []).filter(isImageComparisonFormat))];
    const ratios = [...new Set(offer.pricing.aspect_ratios.filter((ratio) => ratioPattern.test(ratio)))];
    return formats.length && ratios.length ? [{ id: offer.id, provider: offer.provider, formats, ratios }] : [];
  });
}

export async function quoteImageComparison(
  scope: ProjectScope, client: string | null, selection: ImageSelection, workload: ImageWorkload, signal: AbortSignal,
): Promise<ImageReviewSlot> {
  const { model, offer } = selection;
  const { ratio, format } = workload;
  const body: QuoteInput = {
    model, provider: null, max_total_usd_nanos: null,
    workload: { kind: "image", count: 1, aspect_ratio: ratio, max_relative_error_bps: 0 },
    operation: { kind: "text_to_image", output: { format } },
  };
  const params = new URLSearchParams({ ...scope, pinned_offer_id: offer, ...(client && { client_ref: client }) });
  const quote = await gatewayRoutingPreview<Quote>(`/v1/quotes/scoped?${params}`, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal, cache: "no-store", redirect: "error",
  });
  const candidate = Array.isArray(quote?.candidates) && quote.candidates.find(({ offer_id }) => offer_id === offer);
  if (!candidate || quote.pinned_offer_id !== offer || quote.selected_offer_id !== offer || quote.input?.model !== model
      || quote.resolved_model || quote.currency !== "USD" || !signedQuote.test(quote.id) || !(Date.parse(quote.expires_at ?? "") > Date.now())
      || quote.input.fallback_offer_ids?.length || quote.input.workload?.kind !== "image" || quote.input.workload?.count !== 1
      || quote.input.workload.aspect_ratio !== ratio || quote.input.operation?.kind !== "text_to_image"
      || quote.input.operation.output?.format !== format || candidate.applied_aspect_ratio !== ratio
      || candidate.applied_output?.format !== format || candidate.reason !== "eligible"
      || candidate.estimated_usd_nanos == null || !Number.isSafeInteger(candidate.estimated_usd_nanos) || candidate.estimated_usd_nanos < 0) {
    throw new ApiError(409, "image_comparison_quote_mismatch", "The gateway could not quote this exact offer with the shared output settings.");
  }
  return { ...selection, quote, candidate };
}

export function prepareImageComparison(scope: ProjectScope, client: string | null, slot: ImageReviewSlot, prompt: string, key: string): ModelSubmission {
  return { key, path: "/v1/requests", body: JSON.stringify({
    ...scope, client_ref: client, app_ref: "playground-image-comparison", quote_id: slot.quote.id, pinned_offer_id: slot.offer,
    input: slot.quote.input, image_prompt: prompt,
  }) };
}

export async function readImageComparisonReceipt(
  scope: ProjectScope, client: string | null, slot: ImageTrialSlot, id: string, signal: AbortSignal,
  validator: string | null, previous?: MediaReceipt,
) {
  const path = `/v1/requests/${encodeURIComponent(id)}?${new URLSearchParams(scope)}`;
  const response = await gatewayResponse(path, {
    signal, cache: "no-store", redirect: "error", headers: validator ? { "If-None-Match": validator } : undefined,
  });
  const receipt = response.status === 304 ? previous : await response.json() as MediaReceipt;
  if (!receipt || !receiptId.test(receipt.id) || receipt.id !== id || receipt.project_id !== scope.project_id || receipt.client_ref !== client
      || !statuses.has(receipt.status) || !Array.isArray(receipt.events) || !Array.isArray(receipt.quote?.candidates)
      || receipt.quote.input?.workload?.kind !== "image" || receipt.quote.input.model !== slot.model
      || receipt.quote.selected_offer_id !== slot.offer || receipt.quote.input.operation?.kind !== "text_to_image") {
    throw new ApiError(404, "image_comparison_receipt_mismatch", "This receipt does not match the selected image offer and project scope.");
  }
  const delay = receipt.status === "queued" || receipt.status === "running" ? 1000 : receipt.status === "awaiting_reconciliation" ? 5000 : 15000;
  return { data: response.status === 304 ? null : receipt, validator: response.headers.get("ETag"), delay,
    retryAfterMs: parseRetryAfter(response.headers.get("Retry-After")) };
}
