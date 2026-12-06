import { ExternalLink } from "lucide-react";
import { Link } from "react-router-dom";
import { Badge, Card } from "@/components/ui";
import { MODEL_BY_SLUG } from "@/lib/catalog";
import { outputSettingsSummary } from "@/lib/operation";
import { serviceTierLabels } from "@/lib/service-tier";
import { catalogModelName } from "@/surfaces/requests/modelOptions";
import { providerLabel, type Candidate, type Quote, usd } from "@/surfaces/comparison/api";
import { ChatPerformance, offerReasonLabel } from "@/surfaces/comparison/OfferComparison";
import { useDeadlineClock } from "@/surfaces/comparison/QuoteExpiry";
import { durationLabel } from "@/surfaces/requests/traceTiming";
import { ConfiguredOfferDetails, type ModelOffer, type OffersResponse } from "./ModelOffers";

export type ModelReading = { offers?: OffersResponse; quote?: Quote; offersError?: string; quoteError?: string };

export function modelDisplayName(id: string) {
  return catalogModelName(id) ?? (Object.hasOwn(MODEL_BY_SLUG, id) ? MODEL_BY_SLUG[id].name : id);
}

const asTime = (value?: string) => Date.parse(value ?? "");
const utc = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

export function offerCandidates(reading: ModelReading) {
  if (!reading.quote?.catalog_revision || reading.quote.catalog_revision !== reading.offers?.catalog_revision
      || reading.quote.resolved_model !== reading.offers.resolved_model) return [];
  return [...reading.quote.candidates, ...(reading.quote.other_supported_offers ?? [])];
}

function liveOffer(offer: ModelOffer, candidate?: Candidate) {
  return offer.fixture === false && candidate?.provider === offer.provider;
}

function offerDeadline(offer: ModelOffer, candidate?: Candidate) {
  return Math.min(...[offer.rate_valid_until, candidate?.rate_evidence?.valid_until].map(asTime).filter(Number.isFinite));
}

function eligibleNow(offer: ModelOffer, candidate: Candidate | undefined, quote: Quote | undefined, now: number) {
  const expiry = asTime(quote?.expires_at);
  return Number.isFinite(expiry) && expiry > now && offerDeadline(offer, candidate) > now && candidate?.reason === "eligible";
}

export function supportsLiveChat(reading: ModelReading | undefined, now: number) {
  if (!reading) return false;
  const candidates = offerCandidates(reading);
  return reading.offers?.offers.some((offer) => {
    const candidate = candidates.find(({ offer_id }) => offer_id === offer.id);
    return !offer.consumer_funding_required && liveOffer(offer, candidate) && eligibleNow(offer, candidate, reading.quote, now)
      && offer.capabilities.some(({ kind, features }) => kind === "chat" && features?.includes("text_output"));
  }) ?? false;
}

export function ProjectComparisonOffers({ model, reading }: { model: string; reading: ModelReading }) {
  const { quote, offers, quoteError, offersError } = reading;
  const candidates = offerCandidates(reading);
  const rows = offers?.offers.map((offer) => ({ offer, candidate: candidates.find(({ offer_id, provider }) => offer_id === offer.id && provider === offer.provider) })) ?? [];
  const now = useDeadlineClock([quote?.expires_at, ...rows.flatMap(({ offer, candidate }) => [offer.rate_valid_until, candidate?.rate_evidence?.valid_until])]);
  const quoted = Boolean(quote && offers && candidates.length);
  const quoteExpiry = asTime(quote?.expires_at);
  const quoteExpired = Number.isFinite(quoteExpiry) && quoteExpiry <= now;
  const eligible = rows.filter(({ offer, candidate }) => liveOffer(offer, candidate) && eligibleNow(offer, candidate, quote, now)).length;
  const publicModel = Object.hasOwn(MODEL_BY_SLUG, model) ? MODEL_BY_SLUG[model] : undefined;
  const requiresRefresh = Boolean(quote && offers && (quote.catalog_revision !== offers.catalog_revision
    || quote.resolved_model !== offers.resolved_model));

  return <article aria-label={`Offers for ${model}`} className="min-w-0">
    <Card className="h-full min-w-0 overflow-hidden">
      <div className="space-y-1 border-b border-border px-4 py-3">
        <h3 className="wrap-anywhere font-semibold">{publicModel
          ? <Link to={`/models/${model}`} className="inline-flex items-center gap-1 hover:text-brand hover:underline">{modelDisplayName(model)}<ExternalLink className="size-3 shrink-0" aria-hidden /></Link>
          : modelDisplayName(model)}</h3>
        <p className="wrap-anywhere font-mono text-xs text-muted">{model}</p>
        {offers?.resolved_model && <p className="break-all text-xs text-muted">Resolves to <code>{offers.resolved_model}</code></p>}
        {publicModel?.contextTokens && <p className="text-xs text-muted">Published context window · {publicModel.contextTokens.toLocaleString()} tokens</p>}
        {quoted && !quoteExpired && <p className="text-sm font-medium text-fg">{eligible} eligible live {eligible === 1 ? "offer" : "offers"}</p>}
      </div>
      {offersError && <p className="px-4 pt-3 text-sm text-muted" role="alert">Provider offers unavailable. {offersError}</p>}
      {quoteError && <p className="px-4 pt-3 text-sm text-muted" role="alert">Workload estimate unavailable. {quoteError}</p>}
      {requiresRefresh && <p className="px-4 pt-3 text-sm text-muted" role="status">The catalog changed during this comparison. Refresh estimates.</p>}
      {quoteExpired && <p className="px-4 pt-3 text-sm text-muted" role="status">The workload estimate expired. Refresh estimates.</p>}
      {!offers && !offersError && <p className="p-4 text-sm text-muted" role="status">Loading provider offers…</p>}
      {offers && !quote && !quoteError && <p className="px-4 pt-3 text-sm text-muted" role="status">Checking workload eligibility…</p>}
      {offers && rows.length === 0 && <p className="p-4 text-sm text-muted">No configured offers are visible for this model.</p>}
      {rows.length > 0 && <ul className="divide-y divide-border" aria-label="Provider offers">
        {rows.map(({ offer, candidate }) => {
          const rateDeadline = offerDeadline(offer, candidate);
          const current = eligibleNow(offer, candidate, quote, now);
          const live = liveOffer(offer, candidate);
          const performance = candidate?.performance;
          const window = quote?.performance_window;
          const selected = candidate?.offer_id === quote?.selected_offer_id;
          const estimate = candidate?.estimated_usd_nanos;
          const offerExpired = rateDeadline <= now;
          const settings = outputSettingsSummary(candidate?.applied_output);
          return <li key={offer.id} className="space-y-2 p-4">
            <div className="flex flex-wrap items-center justify-between gap-1.5">
              <h4 className="wrap-anywhere font-medium">{providerLabel(offer.provider)}
                {offer.service_tier && offer.service_tier !== "default" && <span className="ml-2 text-xs font-normal text-muted">{serviceTierLabels[offer.service_tier]}</span>}
              </h4>
              {offer.fixture ? <Badge tone="muted">Fixture</Badge> :
                <Badge tone={current ? "green" : "muted"}>{current && selected ? "Selected for workload" : current ? "Eligible" : "Configured"}</Badge>}
            </div>
            <p className="wrap-anywhere font-mono text-xs text-muted">{offer.id}</p>
            {candidate && !current && !quoteExpired && <p className="text-xs text-muted">{offerExpired ? "Price expired" : offerReasonLabel(candidate.reason)}</p>}
            {!candidate && quote && !requiresRefresh && <p className="text-xs text-muted">No estimate for this workload.</p>}
            {current && candidate && estimate != null && <div className="space-y-1 text-xs">
              <p><span className="font-medium">{offer.fixture ? "Fixture estimate" : "Workload estimate"}</span> · <span className="tabular-nums">{usd(estimate)}</span></p>
              {candidate.catalog_rate_status && <p className="text-muted">{candidate.catalog_rate_status === "verified" ? "Verified catalog rate" : "Unverified catalog rate"}</p>}
              {quote?.expires_at && <p className="text-muted">Estimate valid until <time dateTime={quote.expires_at}>{utc.format(Math.min(quoteExpiry, rateDeadline))} UTC</time></p>}
              {candidate.output_size && <p className="text-muted">Output · {candidate.output_size.width} × {candidate.output_size.height} px</p>}
              {settings && <p className="text-muted">{settings}</p>}
            </div>}
            <details className="rounded-sm border border-border px-2.5 py-2 text-xs">
              <summary className="cursor-pointer font-medium focus-visible:outline-brand">Configured rate and capabilities</summary>
              <div className="mt-2 space-y-1.5">
                {offer.consumer_funding_required && <p className="text-muted">Funding selection required</p>}
                <ConfiguredOfferDetails offer={offer} />
              </div>
            </details>
            {current && live && performance && window && <div className="space-y-1 border-t border-border pt-2 text-xs text-muted" aria-label="Project performance">
              <p className="font-medium text-fg">Comparable project runs · Last {window.window_days} days</p>
              {performance.samples >= window.minimum_samples ? <>
                <p>{performance.succeeded} of {performance.samples} completed</p>
                {performance.median_ms != null && <p>{durationLabel(performance.median_ms)} median{performance.latency_basis === "provider_send_to_completion" ? " · send to completion" : " completion"}</p>}
                {performance.unconfirmed > 0 && <p>{performance.unconfirmed} outcomes unconfirmed</p>}
              </> : <p>{performance.samples} of {window.minimum_samples} minimum outcome samples</p>}
              {performance.chat && <ChatPerformance evidence={performance.chat} minimum={window.minimum_samples} loading={false} />}
            </div>}
          </li>;
        })}
      </ul>}
    </Card>
  </article>;
}
