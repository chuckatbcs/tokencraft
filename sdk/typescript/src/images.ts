import type { AssetReference, CallOptions, CostState, DataRequirements, ImageBackground, ImageOutput, OutputOptions, Provider, Quote, Receipt, RequestStatus, RequestTrace } from "./types.js";

export interface ImageGenerationInput {
  model: string;
  prompt: string;
  operation?: "text_to_image" | "image_edit";
  n?: number;
  aspect_ratio?: string;
  max_relative_error_bps?: number;
  input_references?: (AssetReference & { kind: "source_image" | "reference_image" | "mask" })[];
  output?: OutputOptions;
  preview?: boolean;
  preferred_providers?: Provider[];
  data_requirements?: DataRequirements;
  max_total_usd_nanos?: number;
  client_ref?: string;
  app_ref?: string;
  quote_id?: string;
}

export interface ImageGenerationQuote {
  id: string;
  expires_at?: string;
  catalog_revision: string;
  resolved_model?: string;
  candidates: {
    selected: boolean;
    reason: Quote["candidates"][number]["reason"];
    estimated_usd_nanos: number | null;
    applied_aspect_ratio: string | null;
    applied_output?: OutputOptions;
  }[];
}

export interface ImageSubmitOptions extends CallOptions {
  idempotencyKey: string;
  traceparent?: string;
}

export interface ImageGenerationReceipt extends Receipt {
  image_url: string;
  preview_url?: string;
}

export interface ImagePreviewFrame {
  sequence: number;
  image: import("./content.js").VerifiedArtifact;
}

export interface ImageTokenUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  input_tokens_details?: { image_tokens?: number; text_tokens?: number };
}

export interface ImageGeneration {
  id: string;
  project_id: string;
  status: RequestStatus;
  model: string;
  provider: string;
  created: number;
  status_url: string;
  data?: ImageOutput[];
  expires_at?: string;
  background?: ImageBackground;
  estimated_usd_nanos?: string;
  provider_reported_usd_nanos?: string;
  usage?: ImageTokenUsage;
  provider_charge?: NonNullable<RequestTrace["upstream"]>["provider_charge"];
  supplier_settlement?: RequestTrace["supplier_settlement"];
  cost_state: CostState;
  error_code?: string;
}
