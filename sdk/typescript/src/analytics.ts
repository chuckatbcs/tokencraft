import type { CallOptions, Provider, UsageGroup } from "./types.js";

export type AnalyticsWindow =
  | { type: "fixed"; from: string; to: string }
  | { type: "rolling"; days: number };

export type AnalyticsMetric = "requests" | "outputs" | "estimates" | "provider" | "settlements" | "fixture"
  | "input_tokens" | "output_tokens" | "reasoning_tokens" | "cached_input_tokens";
export type AnalyticsChartInterval = "auto" | "day" | "week";

export interface AnalyticsReportSpec {
  window: AnalyticsWindow;
  filters?: {
    client_ref?: string;
    app_ref?: string;
    api_key_ref?: string;
    credential_id?: string;
    provider?: Provider;
    model?: string;
  };
  group_by: UsageGroup;
  secondary_group_by?: UsageGroup | null;
  chart?: { metric?: AnalyticsMetric; interval?: AnalyticsChartInterval; compare_previous?: boolean };
}

export interface AnalyticsMetadata {
  dimensions: UsageGroup[];
  chart_metrics: AnalyticsMetric[];
  chart_intervals: AnalyticsChartInterval[];
  max_days: number;
  max_groups_per_page: number;
}

export interface AnalyticsOptions extends CallOptions {
  after?: string;
  limit?: number;
  classification?: AnalyticsClassification;
}

export interface AnalyticsClassification {
  classifier: string;
  revision: number;
  dimension: string;
  label: string;
}
