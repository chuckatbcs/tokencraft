import type { AssetReference, CallOptions, CostState, Receipt, RequestStatus } from "./types.js";

export type ExtractionScalarKind = "text" | "number" | "integer" | "boolean" | "date";

export type ExtractionFieldSpec =
  | { type: ExtractionScalarKind }
  | { type: "list"; items: ExtractionScalarKind };

export type ExtractionField = ExtractionFieldSpec & { instructions?: string };
export type ExtractionAsset = AssetReference & { kind: "reference_image" | "document" };

export interface ExtractionRequest {
  model: string;
  input?: string;
  assets?: ExtractionAsset[];
  /** Return verified verbatim excerpts and Unicode offsets for inline text without attachments. */
  source_evidence?: boolean;
  fields: Record<string, ExtractionField>;
  max_output_tokens?: number;
  max_total_usd_nanos?: number;
  client_ref?: string;
  app_ref?: string;
}

export interface ExtractionSubmitOptions extends CallOptions {
  idempotencyKey: string;
  traceparent?: string;
}

export interface ExtractionReceipt extends Receipt {
  extraction_url: string;
}

export type ExtractionScalar = string | number | boolean;
export type ExtractionValue = ExtractionScalar | ExtractionScalar[] | null;

/** Offsets form a half-open range in Unicode scalar values of the submitted input. */
export interface ExtractionSourceSpan {
  start: number;
  end: number;
  excerpt: string;
}

export type ExtractionFieldEvidence = ExtractionSourceSpan | (ExtractionSourceSpan | null)[] | null;

export interface ExtractionView {
  id: string;
  project_id: string;
  status: RequestStatus;
  model: string;
  provider: string;
  status_url: string;
  fields: Record<string, ExtractionFieldSpec>;
  values?: Record<string, ExtractionValue>;
  source_evidence?: Record<string, ExtractionFieldEvidence>;
  usage?: { input_tokens?: number; output_tokens?: number };
  estimated_usd_nanos?: string;
  provider_reported_usd_nanos?: string;
  cost_state: CostState;
  error_code?: string;
}
