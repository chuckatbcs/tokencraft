import { ApiError } from "@/lib/api";
import { gatewayRequest, isProviderId, withProject, type ProjectScope } from "@/lib/gateway";
import { isServiceTier, type ServiceTier } from "@/lib/service-tier";

export const performanceRanges = {
  "24h": { label: "24 hours", interval: "hour", buckets: 24 },
  "7d": { label: "7 days", interval: "day", buckets: 7 },
  "30d": { label: "30 days", interval: "day", buckets: 30 },
} as const;
export type PerformanceRange = keyof typeof performanceRanges;
export type LatencyBasis = "provider_send_to_completion" | "provider_acceptance_to_completion";

type Latency = { samples: number; p50_ms: number | null; p90_ms: number | null };
type Throughput = { samples: number; p10_tokens_per_second: number | null; p50_tokens_per_second: number | null };
export type ToolQuality = {
  samples: number; valid: number; malformed_arguments: number; unknown_tool: number;
  contract_violation: number; valid_bps?: number; truncated: boolean;
};
export type PerformanceBucket = {
  start: string; end: string;
  samples: number; succeeded: number; failed: number; unconfirmed: number; truncated: boolean;
  completion: Latency; first_output: Latency; throughput: Throughput;
  tool_quality?: ToolQuality;
};
export type ProviderPerformance = {
  model: string; resolved_model?: string; offer_id: string; provider: string; service_tier: string;
  range: PerformanceRange; interval: "hour" | "day"; from: string; to: string; observed_at: string;
  latency_basis: LatencyBasis; sample_limit_per_bucket: number; minimum_tail_samples: number;
  buckets: PerformanceBucket[];
};
export type EndpointDescriptor = {
  model: string; offer_id: string; provider: string; service_tier: ServiceTier; latency_basis: LatencyBasis;
};
export type PerformanceEndpoint = { offer: EndpointDescriptor; report: ProviderPerformance };
export const comparisonLimit = 4;
export const modelIdentifier = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,63}$/;
export const latencyClocks: Record<LatencyBasis, string> = {
  provider_send_to_completion: "Send to completion",
  provider_acceptance_to_completion: "Acceptance to completion",
};

export function performanceLink(scope: ProjectScope, model?: string, offer?: string) {
  const query = new URLSearchParams({ project_id: scope.project_id });
  if (model) query.set("model", model);
  if (offer) query.set("offer", offer);
  return `/dashboard/${encodeURIComponent(scope.account_id)}/usage/performance?${query}`;
}

function count(value: number) { return Number.isSafeInteger(value) && value >= 0; }
function metric(value: number | null) { return value === null || Number.isFinite(value) && value >= 0; }

function validToolQuality(quality: ToolQuality | undefined, limit: number, minimum: number) {
  if (quality === undefined) return true;
  return !!quality && [quality.samples, quality.valid, quality.malformed_arguments, quality.unknown_tool, quality.contract_violation].every(count)
    && quality.samples > 0 && quality.samples <= limit && typeof quality.truncated === "boolean"
    && quality.samples === quality.valid + quality.malformed_arguments + quality.unknown_tool + quality.contract_violation
    && (quality.samples < minimum ? quality.valid_bps === undefined
      : quality.valid_bps === Math.floor(10_000 * quality.valid / quality.samples));
}

function validBucket(b: PerformanceBucket, limit: number, partial: boolean) {
  return [b.samples, b.succeeded, b.failed, b.unconfirmed, b.completion?.samples, b.first_output?.samples, b.throughput?.samples].every(count)
    && b.samples <= limit && b.samples === b.succeeded + b.failed + b.unconfirmed && typeof b.truncated === "boolean"
    && [b.completion.samples, b.first_output.samples, b.throughput.samples].every((value) => value <= b.samples)
    && [b.completion.p50_ms, b.completion.p90_ms, b.first_output.p50_ms, b.first_output.p90_ms,
      b.throughput.p10_tokens_per_second, b.throughput.p50_tokens_per_second].every(metric)
    && Number.isFinite(Date.parse(b.start)) && (partial ? Date.parse(b.start) <= Date.parse(b.end) : Date.parse(b.start) < Date.parse(b.end));
}

export async function readPerformanceEndpoints(scope: ProjectScope, client: string | null, signal: AbortSignal) {
  const path = withProject("/v1/catalog/performance/endpoints", scope.project_id, scope.account_id);
  const result = await gatewayRequest<{ endpoints: EndpointDescriptor[] }>(
    client ? `${path}&${new URLSearchParams({ client_ref: client })}` : path,
    { signal, cache: "no-store", redirect: "error" },
  );
  signal.throwIfAborted();
  if (!Array.isArray(result?.endpoints) || result.endpoints.length > 64 || result.endpoints.some((endpoint) =>
    !modelIdentifier.test(endpoint.model) || !modelIdentifier.test(endpoint.offer_id) ||
    !isProviderId(endpoint.provider) || !isServiceTier(endpoint.service_tier) || !Object.hasOwn(latencyClocks, endpoint.latency_basis)) ||
    new Set(result.endpoints.map(({ offer_id }) => offer_id)).size !== result.endpoints.length) {
    throw new ApiError(502, "invalid_performance_endpoints", "The gateway returned an invalid project endpoint inventory.");
  }
  return result.endpoints;
}

export async function readProviderPerformance(scope: ProjectScope, client: string | null,
  offer: EndpointDescriptor, range: PerformanceRange, signal: AbortSignal) {
  const resource = `/v1/catalog/models/${encodeURIComponent(offer.model)}/offers/${encodeURIComponent(offer.offer_id)}/performance`;
  const query = new URLSearchParams({ range, ...(client && { client_ref: client }) });
  const path = `${withProject(resource, scope.project_id, scope.account_id)}&${query}`;
  const report = await gatewayRequest<ProviderPerformance>(path, { signal, cache: "no-store", redirect: "error" });
  signal.throwIfAborted();
  if (report.model !== offer.model || report.offer_id !== offer.offer_id || report.provider !== offer.provider ||
      report.service_tier !== offer.service_tier || report.latency_basis !== offer.latency_basis ||
      report.range !== range || report.interval !== performanceRanges[range].interval ||
      !Object.hasOwn(latencyClocks, report.latency_basis) ||
      !count(report.minimum_tail_samples) || report.minimum_tail_samples < 1 ||
      !count(report.sample_limit_per_bucket) || report.sample_limit_per_bucket < 1 ||
      !Array.isArray(report.buckets) || report.buckets.length !== performanceRanges[range].buckets ||
      report.buckets.some((bucket, index, rows) => !validBucket(bucket, report.sample_limit_per_bucket, index === rows.length - 1) ||
        !validToolQuality(bucket.tool_quality, report.sample_limit_per_bucket, report.minimum_tail_samples) ||
        Date.parse(bucket.start) !== Date.parse(index ? rows[index - 1].end : report.from)) ||
      Date.parse(report.buckets.at(-1)!.end) !== Date.parse(report.to) ||
      !Number.isFinite(Date.parse(report.observed_at))) {
    throw new ApiError(502, "invalid_performance_report", "The gateway returned observations for a different endpoint or time window.");
  }
  return report;
}

const number = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
export const performanceDuration = (ms: number) => ms < 1000 ? `${number.format(ms)} ms` : `${number.format(ms / 1000)} s`;
export const percent = (value: number) => `${number.format(value)}%`;
export const throughput = (value: number) => `${number.format(value)} tokens/s`;

export const performanceMetrics = {
  success: { label: "Observed success", value: (b: PerformanceBucket) => b.samples > 0 ? 100 * b.succeeded / b.samples : null, format: percent },
  p50: { label: "Median completion", value: (b: PerformanceBucket) => b.completion.p50_ms, format: performanceDuration },
  p90: { label: "p90 completion", value: (b: PerformanceBucket) => b.completion.p90_ms, format: performanceDuration },
  first: { label: "p90 first saved output", value: (b: PerformanceBucket) => b.first_output.p90_ms, format: performanceDuration },
  throughput: { label: "Median output rate", value: (b: PerformanceBucket) => b.throughput.p50_tokens_per_second, format: throughput },
  slow: { label: "p10 output rate", value: (b: PerformanceBucket) => b.throughput.p10_tokens_per_second, format: throughput },
  tools: { label: "Tool-call validity", value: (b: PerformanceBucket) =>
    b.tool_quality?.valid_bps === undefined ? null : b.tool_quality.valid_bps / 100, format: percent },
} as const;
export type PerformanceMetric = keyof typeof performanceMetrics;
export const bucketFor = (report: ProviderPerformance, timestamp: number) => report.buckets.find((bucket) => Date.parse(bucket.start) === timestamp);

export function performanceCsv(scope: ProjectScope, client: string | null, endpoints: PerformanceEndpoint[]) {
  const headers = [
    "account_id", "project_id", "client_ref", "model", "offer_id", "provider", "service_tier", "latency_basis",
    "interval", "bucket_start_utc", "bucket_end_utc", "observed_at_utc", "samples", "succeeded", "failed",
    "unconfirmed", "truncated", "sample_limit", "minimum_tail_samples", "completion_samples", "completion_p50_ms",
    "completion_p90_ms", "first_output_samples", "first_output_p50_ms", "first_output_p90_ms", "throughput_samples",
    "throughput_p10_tokens_per_second", "throughput_p50_tokens_per_second",
    "tool_quality_samples", "tool_quality_valid", "tool_quality_malformed_arguments", "tool_quality_unknown_tool",
    "tool_quality_contract_violation", "tool_quality_valid_bps", "tool_quality_truncated",
  ];
  const rows = endpoints.flatMap(({ report }) => report.buckets.map((bucket) => [
    scope.account_id, scope.project_id, client, report.model, report.offer_id, report.provider, report.service_tier,
    report.latency_basis, report.interval, bucket.start, bucket.end, report.observed_at,
    bucket.samples, bucket.succeeded, bucket.failed, bucket.unconfirmed, bucket.truncated,
    report.sample_limit_per_bucket, report.minimum_tail_samples, bucket.completion.samples,
    bucket.completion.p50_ms, bucket.completion.p90_ms, bucket.first_output.samples,
    bucket.first_output.p50_ms, bucket.first_output.p90_ms, bucket.throughput.samples,
    bucket.throughput.p10_tokens_per_second, bucket.throughput.p50_tokens_per_second,
    bucket.tool_quality?.samples, bucket.tool_quality?.valid, bucket.tool_quality?.malformed_arguments,
    bucket.tool_quality?.unknown_tool, bucket.tool_quality?.contract_violation, bucket.tool_quality?.valid_bps,
    bucket.tool_quality?.truncated,
  ]));
  const cell = (value: string | number | boolean | null | undefined) => {
    if (typeof value !== "string") return value ?? "";
    const safe = /^[\s=+@-]/.test(value) ? `text:${value}` : value;
    return `"${safe.replaceAll('"', '""')}"`;
  };
  return [headers.join(","), ...rows.map((row) => row.map(cell).join(","))].join("\r\n") + "\r\n";
}

const hourFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", timeZone: "UTC" });
const dayFormat = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", timeZone: "UTC" });
export const bucketLabel = (time: number, interval: ProviderPerformance["interval"]) =>
  (interval === "hour" ? hourFormat : dayFormat).format(time);
