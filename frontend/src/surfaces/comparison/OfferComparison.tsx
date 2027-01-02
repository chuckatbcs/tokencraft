import { Check, CircleDashed, GitCompareArrows } from "lucide-react";
import { Badge, Card } from "@/components/ui";
import { policySources } from "@/lib/routing-policy";
import { outputSettingsSummary } from "@/lib/operation";
import { formatNanoUsd, providerLabel, usd, type ChatPerformanceEvidence, type ModelQuote, type Quote, type Reason } from "./api";
import { PolicySummary, toleranceLabel } from "./PolicySummary";
import { useDeadlineClock } from "./QuoteExpiry";
import { modelRatingSummary } from "./modelRating";
import { CapabilityDetails } from "./CapabilityDetails";
import { OfferAssurance } from "@/surfaces/projects/providers/OfferAssurance";

const reasons: Record<Reason, string> = {
  eligible: "Eligible",
  provider_excluded: "Provider excluded",
  service_tier_excluded: "Outside the selected service tier",
  reasoning_effort_unsupported: "Requested reasoning effort unsupported",
  reasoning_budget_unsupported: "Requested reasoning budget unsupported",
  quantization_unsupported: "Requested quantization unavailable",
  provider_unit_price_exceeded: "Provider unit price ceiling exceeded",
  context_length_exceeded: "Input and completion exceed context window",
  max_completion_tokens_exceeded: "Requested completion exceeds offer limit",
  provider_policy_excluded: "Blocked by policy",
  model_retired: "Model retired",
  provider_region_unmet: "Region requirement unmet",
  provider_retention_unmet: "Retention requirement unmet",
  provider_retention_purpose_unmet: "Retention-purpose requirement unmet",
  provider_training_unmet: "No-training requirement unmet",
  provider_assurance_unmet: "Current assurance requirement unmet",
  workload_unsupported: "Workload unsupported",
  operation_unsupported: "Assets or output settings unsupported",
  aspect_ratio_unsupported: "Ratio unsupported",
  above_cost_cap: "Over budget",
  price_stale: "Price expired",
  queue_cooling_down: "Queue cooling down",
  offer_dispatch_held: "Offer temporarily paused",
  provider_credential_unavailable: "Provider key unavailable",
  provider_credential_model_excluded: "Provider key excludes this model",
  insufficient_offer_evidence: "Insufficient comparable delivery history",
  below_offer_success_rate: "Below the requested success rate",
  above_offer_median_latency: "Above the requested median latency",
  insufficient_model_ratings: "Fewer than 10 ratings",
  below_model_quality: "Below the quality threshold",
  below_model_usage: "Below the usage threshold",
  coding_benchmark_unavailable: "Reviewed coding score unavailable",
  below_coding_score: "Below the requested coding score",
};

export function offerReasonLabel(reason: Reason) {
  return Object.hasOwn(reasons, reason) ? reasons[reason] : reason;
}

const retryTime = new Intl.DateTimeFormat(undefined, {
  hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short",
});
const rateTime = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", second: "2-digit" });
const retirementTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short", timeZone: "UTC" });

export function ChatPerformance({ evidence, minimum, loading }: { evidence: ChatPerformanceEvidence; minimum: number; loading: boolean }) {
  if (loading) return <p className="mt-2 border-t border-border pt-2">Updating chat performance…</p>;
  const formatSeconds = (ms: number) => `${(ms / 1000).toLocaleString(undefined, { maximumFractionDigits: 3 })} s`;
  const formatTokens = (rate: number) => rate.toLocaleString(undefined, { maximumFractionDigits: 1 });
  const pending = (samples: number) => `${samples} of ${minimum} samples`;
  const measured = (value: string, samples: number) => `${value} · ${samples} samples`;
  const { completion, first_output: first, throughput } = evidence;
  return <dl aria-label="Measured chat performance" className="mt-2 space-y-1.5 border-t border-border pt-2">
    <div className="flex flex-wrap justify-between gap-x-2">
      <dt>P90 send to completion</dt>
      <dd className="tabular-nums">{completion.p90_ms === null ? pending(completion.samples)
        : measured(formatSeconds(completion.p90_ms), completion.samples)}</dd>
    </div>
    <div className="flex flex-wrap justify-between gap-x-2">
      <dt title="Time from provider send until TokenCraft stores the first streaming payload">P90 send to first stored output</dt>
      <dd className="tabular-nums">{first.p90_ms === null ? pending(first.samples)
        : measured(formatSeconds(first.p90_ms), first.samples)}</dd>
    </div>
    <div className="flex flex-wrap justify-between gap-x-2">
      <dt title="Provider-reported output tokens divided by send-to-completion time">Output tokens/s</dt>
      <dd className="tabular-nums">{throughput.p50_tokens_per_second !== null && throughput.p10_tokens_per_second !== null
        ? measured(`${formatTokens(throughput.p50_tokens_per_second)} median · ${formatTokens(throughput.p10_tokens_per_second)} p10`, throughput.samples)
        : pending(throughput.samples)}</dd>
    </div>
  </dl>;
}

export function OfferComparison({ quote, loading, publicEstimate = false }: {
  quote: Quote | ModelQuote | null;
  loading: boolean;
  publicEstimate?: boolean;
}) {
  const performance = quote?.performance_window;
  const rating = modelRatingSummary(quote?.model_rating);
  const preferred = Boolean(quote?.routing?.provider_preference?.value.length);
  const coding = quote?.input.model === "auto-code";
  const byBalancedScore = quote?.candidates.some((candidate) => candidate.performance?.balanced) === true;
  const bySettledCost = quote?.routing?.route_ranking?.value === "cost_per_completion";
  const metric = byBalancedScore ? "balanced score" : bySettledCost ? "settled cost per completion" : "completion rate and time";
  const windowLabel = bySettledCost && !byBalancedScore ? "completed UTC days" : "days";
  const rankingScope = coding ? "within the selected coding model and priority" : "within provider priority";
  const ranking = performance?.applied
    ? `Ranked by ${metric} over the last ${performance.window_days} ${windowLabel}, ${rankingScope}.`
    : coding ? (preferred ? "Ranked by provider preference, coding priority, then estimated cost."
      : "Ranked by coding priority, then estimated cost.")
    : preferred ? "Eligible preferred providers come first. Estimated cost breaks ties."
    : "Ranked by estimated total for this request.";
  const workload = quote?.input.workload;
  const requestedRatio = workload?.kind === "image" || workload?.kind === "video" ? workload.aspect_ratio : null;
  const measuredSelection = performance?.applied
    ? (byBalancedScore ? "Balanced selection" : bySettledCost ? "Lowest settled cost" : "Reliability selection")
    : null;
  const rows = !quote ? [] : "prompt_mode" in quote
    ? quote.candidates.map((row, index) => ({
      ...row, key: String(index), offer_tolerance: undefined, rateDeadline: row.rate_valid_until,
      name: row.selected ? measuredSelection ?? (row.coding_priority != null ? "Selected coding route" : row.preference_rank ? "Preferred route" : "Lowest eligible") : "Alternate route",
    }))
    : quote.candidates.map((row) => ({ ...row, key: row.offer_id, rateDeadline: row.rate_valid_until ?? row.rate_evidence?.valid_until,
      name: row.model ? `${row.model} · ${providerLabel(row.provider)}` : providerLabel(row.provider), selected: row.offer_id === quote.selected_offer_id }));
  const now = useDeadlineClock([quote?.expires_at, ...rows.map(row => row.rateDeadline)]);
  const expired = Date.parse(quote?.expires_at ?? "") <= now
    || rows.some(row => row.reason === "eligible" && Date.parse(row.rateDeadline ?? "") <= now);
  const selected = rows.find((row) => row.selected);
  const footer = selected
    ? publicEstimate ? "Project policies and provider credentials apply when you submit a request."
    : selected.live
      ? "Estimated price in USD. This live route can incur provider charges."
      : selected.self_hosted
        ? "Estimated compute cost in USD. This route runs on the operator’s inference server."
        : "Fixture prices in USD. Demo requests incur zero charges."
    : rows.some((row) => row.available_after)
      ? "Refresh the quote after a queue's retry time."
      : rows.some((row) => row.reason === "provider_credential_unavailable")
        ? "An organization admin can configure the provider key in Projects. Refresh the quote afterward."
        : "No offer satisfies these inputs. Adjust your constraints to compare again.";

  return (
    <Card className="min-w-0 overflow-hidden">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border px-5 py-5 sm:px-7">
        <div>
          <h2 className="flex items-center gap-2 text-lg font-semibold"><GitCompareArrows className="h-4 w-4 text-brand" aria-hidden /> Route estimates</h2>
          <p className="mt-1 text-sm text-muted">{ranking}</p>
          {rating && <p className="mt-1 text-sm text-muted">
            <span className="font-medium text-fg">Model community rating</span>
            {quote?.input.model === "auto" && quote.model_rating && ` · ${quote.model_rating.model}`}
            {" · "}{rating}
          </p>}
        </div>
        {expired ? <Badge tone="amber">Quote expired</Badge>
          : selected && <Badge tone="brand"><Check className="h-3 w-3" aria-hidden /> Route selected</Badge>}
      </div>
      <div aria-live="polite" aria-busy={loading}>
        {quote ? (
          <>
            {quote.routing && <div className="border-b border-border px-5 py-4 sm:px-7"><PolicySummary routing={quote.routing} /></div>}
            <table className="w-full text-left text-sm">
              <thead className="bg-surface2/60 text-xs text-muted">
                <tr><th scope="col" className="px-5 py-3 sm:px-7">Route</th><th scope="col" className="px-2 py-3">Estimated</th><th scope="col" className="px-3 py-3 sm:px-7">Eligibility</th></tr>
              </thead>
              <tbody className="divide-y divide-border">
                {rows.map((candidate) => {
                  const isSelected = candidate.selected && !expired;
                  const deadline = Date.parse(candidate.rateDeadline ?? "");
                  const hasDeadline = Number.isFinite(deadline);
                  const eligibility = hasDeadline && candidate.reason === "price_stale" ? null : offerReasonLabel(candidate.reason);
                  const cost = candidate.performance?.cost;
                  const adapted = requestedRatio && candidate.applied_aspect_ratio && candidate.applied_aspect_ratio !== requestedRatio;
                  const settings = outputSettingsSummary(candidate.applied_output);
                  return (
                    <tr key={candidate.key} className={isSelected ? "bg-brand/10" : undefined}>
                      <th scope="row" className="wrap-break-word px-5 py-4 text-fg sm:px-7">
                        {candidate.name}
                        {candidate.preference_rank && <span className="mt-1 block text-xs font-normal text-muted">Provider priority {candidate.preference_rank}</span>}
                        {candidate.coding_priority != null && <span className="mt-1 block text-xs font-normal text-muted">Auto Code priority {candidate.coding_priority}</span>}
                        {candidate.coding_benchmark && <span className="mt-1 block wrap-anywhere text-xs font-normal text-muted">
                          {(candidate.coding_benchmark.score_bps / 100).toLocaleString()}% on {candidate.coding_benchmark.series_id}
                          {" · "}<time dateTime={candidate.coding_benchmark.as_of}>{candidate.coding_benchmark.as_of}</time>
                        </span>}
                        {candidate.output_size && <span className="mt-1 block text-xs font-normal text-muted">
                          {candidate.output_size.width} × {candidate.output_size.height} px
                        </span>}
                        {candidate.chat_limits?.context_length != null && <span className="mt-1 block text-xs font-normal text-muted">
                          Context window {candidate.chat_limits.context_length.toLocaleString()} tokens
                        </span>}
                        {candidate.chat_limits?.max_completion_tokens != null && <span className="mt-1 block text-xs font-normal text-muted">
                          Completion limit {candidate.chat_limits.max_completion_tokens.toLocaleString()} tokens
                        </span>}
                        {adapted && <span className="mt-1 block font-mono text-xs font-normal text-muted">{requestedRatio} → {candidate.applied_aspect_ratio}</span>}
                        {settings && <span className="mt-1 block text-xs font-normal text-muted">{settings}</span>}
                        {candidate.capability && <div className="mt-1 text-xs font-normal text-muted">
                          <CapabilityDetails capability={candidate.capability} compact />
                        </div>}
                        {candidate.offer_tolerance && <span className="mt-1 block text-xs font-normal text-muted">
                          {toleranceLabel(candidate.offer_tolerance)} · {policySources[candidate.offer_tolerance.source]}
                        </span>}
                        {candidate.data_handling?.assurance && <div className="mt-2">
                          <OfferAssurance review={candidate.data_handling.assurance} />
                        </div>}
                      </th>
                      <td className="px-2 py-4">
                        <span className="font-mono tabular-nums">{usd(candidate.estimated_usd_nanos)}</span>
                        {candidate.catalog_rate_status === "unverified" && <span className="block text-xs text-amber-700 dark:text-amber-300">Unverified catalog rate</span>}
                        {candidate.catalog_rate_status === "verified" && <span className="block text-xs text-muted">Verified catalog rate</span>}
                      </td>
                      <td className="px-3 py-4 text-xs text-muted sm:px-7">
                        {isSelected ? <span className="font-medium text-brand">Selected</span>
                          : candidate.selected ? "Previous selection" : eligibility}
                        {hasDeadline && <span className="mt-1 block text-xs">
                          {deadline <= now || candidate.reason === "price_stale" ? "Price expired " : "Price valid until "}
                          <time dateTime={candidate.rateDeadline}>{rateTime.format(deadline)}</time>
                        </span>}
                        {candidate.performance && <div className="mt-1 space-y-0.5 tabular-nums">
                          {candidate.performance.balanced && <div title="Lower balanced scores rank first">
                            Balanced score {candidate.performance.balanced.score_bps.toLocaleString()} / {(10_000).toLocaleString()}
                          </div>}
                          <div>{candidate.performance.samples
                            ? `${candidate.performance.succeeded} of ${candidate.performance.samples} completed`
                            : "No comparable runs"}</div>
                          {candidate.performance.median_ms !== null && (
                            <div>
                              {(candidate.performance.median_ms / 1000).toLocaleString(undefined, { maximumFractionDigits: 3 })} s median
                              {candidate.performance.latency_basis === "provider_send_to_completion" && " · send to completion"}
                            </div>
                          )}
                          {candidate.performance.unconfirmed > 0 && <div>{candidate.performance.unconfirmed} unconfirmed</div>}
                          {candidate.performance.chat && <ChatPerformance evidence={candidate.performance.chat}
                            minimum={performance?.minimum_samples ?? 20} loading={loading} />}
                          {cost && <div className="border-t border-border pt-1">
                            <div>{candidate.performance.samples ? `${cost.settled} of ${candidate.performance.samples} direct runs settled` : "No comparable direct runs"}</div>
                            {cost.settled === candidate.performance.samples && candidate.performance.succeeded > 0 && cost.settled_usd_nanos !== null && (
                              <div className="break-all">
                                {BigInt(cost.settled_usd_nanos) % BigInt(candidate.performance.succeeded) !== 0n && "≈"}
                                {formatNanoUsd(cost.settled_usd_nanos, candidate.performance.succeeded)} per completion
                              </div>
                            )}
                          </div>}
                        </div>}
                        {candidate.available_after && (
                          <time className="mt-1 block font-mono" dateTime={candidate.available_after}>
                            {retryTime.format(new Date(candidate.available_after))}
                          </time>
                        )}
                        {candidate.model_retire_at && Number.isFinite(Date.parse(candidate.model_retire_at)) && (
                          <span className="mt-1 block text-xs text-muted">
                            {candidate.reason === "model_retired" ? "Retired" : "Retires"} {" "}
                            <time dateTime={candidate.model_retire_at}>{retirementTime.format(new Date(candidate.model_retire_at))} UTC</time>
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <p className="border-t border-border px-5 py-4 text-xs text-muted sm:px-7">
              {footer}
              {performance && !performance.applied && (
                <span className="mt-1 block">{bySettledCost
                  ? `Cost ranking needs matching outputs, complete settlements on at least ${performance.minimum_samples} direct runs per route, and a confirmed completion.`
                  : `Reliability ranking needs two eligible routes at the same priority and ${performance.minimum_samples} comparable runs per route.`}
                </span>
              )}
            </p>
          </>
        ) : (
          <div className="flex min-h-52 flex-col items-center justify-center gap-3 px-6 text-center text-sm text-muted">
            <CircleDashed className="h-6 w-6 text-brand" aria-hidden />
            {loading ? "Comparing offers…" : "Set your requirements to see eligible offers."}
          </div>
        )}
      </div>
    </Card>
  );
}
