import { ArrowUpRight } from "lucide-react";
import { Link } from "react-router-dom";
import { Badge, Button, Card } from "@/components/ui";
import { gatewayResponse, withProject, type ProjectScope } from "@/lib/gateway";
import { parseRetryAfter } from "@/lib/retryAfter";
import { serviceTierLabels } from "@/lib/service-tier";
import { useScopedPolling } from "@/lib/useScopedPolling";
import { formatNanoUsd, providerLabel, type Quote, type Trace } from "@/surfaces/comparison/api";
import { statusNames } from "@/surfaces/comparison/RequestHistoryFilters";
import type { ChatBatchItem } from "@/surfaces/requests/chatBatchesApi";
import { catalogModelName } from "@/surfaces/requests/modelOptions";
import { requestCostLabels } from "@/surfaces/requests/requestCost";
import { RequestResult } from "@/surfaces/requests/RequestResult";
import { durationLabel } from "@/surfaces/requests/traceTiming";

type NativeReceipt = Pick<Trace, "provider" | "status" | "content_removed_at" | "upstream" | "supplier_settlement"> & {
  id: string;
  project_id: string;
  quote: Pick<Quote, "selected_offer_id" | "candidates" | "input" | "resolved_model" | "performance_window"> & {
    provider_routing?: { sort?: "price" | "latency" | "throughput" | "effective_cost" };
  };
  active_estimated_usd_nanos?: number;
  events: { kind: string; at: string }[];
};

const requestIdPattern = /^req_[0-9a-hjkmnp-tv-z]{26}$/;
const targetLabels = {
  met: "Matched at admission",
  no_match: "No eligible route met the targets",
  insufficient_evidence: "Insufficient recent evidence",
} as const;

const cacheFallbackLabels = {
  incomparable_workload: "The workload lacked a comparable text route",
  too_few_comparable_offers: "Only one comparable offer was eligible",
  too_many_comparable_offers: "Too many offers to compare recent usage",
  unverified_binding: "An offer lacked a comparable direct binding",
  missing_reviewed_cache_rates: "An offer lacked reviewed cache rates",
  insufficient_usage_evidence: "An offer lacked 20 complete usage reports",
} as const;

async function readEvidence(scope: ProjectScope, id: string, signal: AbortSignal, validator: string | null) {
  const response = await gatewayResponse(`/v1/requests/${encodeURIComponent(id)}?${new URLSearchParams(scope)}`, {
    cache: "no-store", redirect: "error", signal, headers: validator ? { "If-None-Match": validator } : undefined,
  });
  const data = response.status === 304 ? null : await response.json() as NativeReceipt;
  if (data && (data.id !== id || data.project_id !== scope.project_id)) throw new Error("Request receipt mismatch.");
  return {
    data, validator: response.headers.get("ETag"),
    delay: !data ? undefined : data.status === "queued" || data.status === "running" ? 2_500 : 15_000,
    retryAfterMs: parseRetryAfter(response.headers.get("Retry-After")),
  };
}

function evidence(receipt: NativeReceipt) {
  const completion = receipt.events.find(({ kind }) => kind === "provider_completed")?.at;
  const started = receipt.events.find(({ kind }) => kind === "accepted")?.at;
  const duration = completion && started ? Date.parse(completion) - Date.parse(started) : NaN;
  const settlement = receipt.supplier_settlement?.amount_usd_nanos;
  const report = receipt.upstream?.reported_usd_nanos;
  const estimate = receipt.active_estimated_usd_nanos ?? receipt.quote.candidates.find(
    ({ offer_id }) => offer_id === receipt.quote.selected_offer_id,
  )?.estimated_usd_nanos;
  return {
    time: receipt.status === "succeeded" && Number.isFinite(duration) && duration >= 0 ? durationLabel(duration) : undefined,
    cost: settlement != null ? [requestCostLabels.supplier_settled, settlement] as const
      : report != null ? [requestCostLabels.provider_reported, report] as const
      : estimate != null ? [requestCostLabels.estimated, String(estimate)] as const : undefined,
  };
}

export function ComparisonOutput({ scope, item }: { scope: ProjectScope; item: ChatBatchItem }) {
  const id = item.request_id && requestIdPattern.test(item.request_id) ? item.request_id : null;
  const { data, error, refresh } = useScopedPolling(scope, id, readEvidence, { timeoutMessage: "Timed out reading request evidence." });
  const status = data?.status ?? item.status;
  const statusLabel = status === "submitting" ? "Awaiting admission" : statusNames[status];
  const tone = status === "succeeded" ? "green" : status === "failed" ? "red" : status === "awaiting_reconciliation" ? "amber" : "muted";
  const modelId = data?.quote.input.model ?? item.custom_id;
  const model = catalogModelName(modelId) ?? modelId;
  const resolvedModel = data?.quote.resolved_model;
  const serviceTier = data?.quote.input.service_tier;
  const metrics = data && evidence(data);
  const sort = data?.quote.provider_routing?.sort;
  const window = data?.quote.performance_window;
  const targetsOutcome = window?.targets_outcome;
  const cacheFallback = window?.effective_cost_fallback;
  const performance = sort === "effective_cost" ? (window?.applied ? "Ranked by effective cache cost"
    : cacheFallback ? `Used list prices · ${cacheFallbackLabels[cacheFallback]}` : "Used list prices")
    : sort === "latency" || sort === "throughput"
    ? window?.applied
      ? sort === "latency" ? "Ranked by first output latency" : "Ranked by output throughput"
      : targetsOutcome === "met" ? "Ranked offers by estimate within target groups"
        : "Used the lowest estimate when evidence was insufficient"
    : undefined;
  const forecast = sort === "effective_cost" ? data?.quote.candidates.find(
    ({ offer_id }) => offer_id === data.quote.selected_offer_id,
  )?.effective_cost?.p90_estimated_usd_nanos : undefined;
  const history = withProject(`/dashboard/${scope.account_id}/requests`, scope.project_id);
  const expiresAt = data?.upstream?.result_expires_at;
  const code = data?.upstream?.error_code ?? item.error_code;

  return <article aria-label={`Result for ${item.custom_id}`} className="min-w-0">
    <Card className="h-full min-w-0 overflow-hidden">
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <h4 className="wrap-break-word font-semibold">{model}</h4>
          {model !== modelId && <p className="break-all font-mono text-xs text-muted">{modelId}</p>}
          {resolvedModel && <p className="break-all text-xs text-muted">Resolved to <code>{resolvedModel}</code></p>}
        </div>
        <Badge tone={tone}>{statusLabel}</Badge>
      </div>
      <div className="space-y-3 p-4">
        {data && <dl className="flex flex-wrap gap-x-4 gap-y-2 border-b border-border pb-3 text-xs">
          <div><dt className="text-muted">Provider</dt><dd>{providerLabel(data.provider)}</dd></div>
          {serviceTier && serviceTier !== "default" && <div><dt className="text-muted">Service tier</dt><dd>{serviceTierLabels[serviceTier]}</dd></div>}
          {performance && <div><dt className="text-muted">Routing</dt><dd>{performance}</dd></div>}
          {forecast !== undefined && <div><dt className="text-muted">Initial offer’s p90 cache forecast</dt>
            <dd>{formatNanoUsd(String(forecast))}</dd></div>}
          {targetsOutcome && <div><dt className="text-muted">Performance targets</dt><dd>{targetLabels[targetsOutcome]}</dd></div>}
          {metrics?.time && <div><dt className="text-muted">End-to-end time</dt><dd className="font-mono">{metrics.time}</dd></div>}
          {metrics?.cost && <div><dt className="text-muted">{metrics.cost[0]}</dt><dd className="font-mono">{formatNanoUsd(metrics.cost[1])}</dd></div>}
          {data.upstream?.output_tokens != null && <div><dt className="text-muted">Output tokens</dt><dd className="font-mono">{data.upstream.output_tokens.toLocaleString()}</dd></div>}
        </dl>}
        {status === "failed" && <p className="text-sm text-muted">{id ? "The provider request failed." : "This model was not admitted."}{code && ` ${code.replaceAll("_", " ")}.`}</p>}
        {error && <div className="flex flex-wrap items-center gap-2">
          <p role="status" className="text-sm text-muted">{error}</p>
          <Button type="button" variant="outline" size="sm" onClick={refresh}>Refresh evidence</Button>
        </div>}
        {status === "succeeded" && (
          data?.content_removed_at ? <p className="text-sm text-muted">Stored output was removed.</p>
            : expiresAt && id ? <RequestResult key={`${id}/${expiresAt}`} scope={scope} id={id} expiresAt={expiresAt} autoLoad nativeEndpoint />
            : data ? <p className="text-sm text-muted">No stored output is available.</p>
            : !error && <p role="status" className="text-sm text-muted">Checking stored output…</p>
        )}
        {id && <Link to={`${history}&request_id=${encodeURIComponent(id)}`}
          className="inline-flex items-center gap-1 text-xs font-medium text-brand hover:underline">
          Open request <ArrowUpRight className="h-3.5 w-3.5" aria-hidden />
        </Link>}
      </div>
    </Card>
  </article>;
}
