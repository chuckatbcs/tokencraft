import type { CallOptions } from "./types.js";

export interface CodingBenchmarkRequirement {
  series_id: string;
  /** Minimum reviewed score, from 0 to 10000 basis points. */
  min_score_bps: number;
}

export interface CodingBenchmarkEvidence {
  series_id: string;
  score_bps: number;
  as_of: string;
}

export type ModelBenchmarkUnit = "score" | "percent" | "ratio" | "count" | "seconds" | "milliseconds" | "tokens_per_second";
export type ModelBenchmarkDirection = "higher_is_better" | "lower_is_better";

export interface ModelBenchmarkSelection {
  requested_model: string;
  resolved_model: string;
}

export interface ModelBenchmarkScore {
  model: string;
  value: number;
}

export interface ModelBenchmarkSeries {
  id: string;
  source: string;
  task: string;
  metric: string;
  unit: ModelBenchmarkUnit;
  direction: ModelBenchmarkDirection;
  as_of: string;
  minimum: number;
  maximum: number;
  coding_quality?: boolean;
  citation_url?: string;
  scores: ModelBenchmarkScore[];
}

export interface ModelBenchmarkReport {
  version: 1;
  models: ModelBenchmarkSelection[];
  series: ModelBenchmarkSeries[];
}

export interface ModelBenchmarkOptions extends CallOptions {
  scope?: "public" | "project";
  series?: string;
  clientRef?: string;
}
