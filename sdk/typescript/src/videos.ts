import type { ImageGenerationQuote } from "./images.js";
import type {
  AssetReference, CallOptions, CostState, DataRequirements, OutputOptions, Provider, Receipt,
  RequestStatus, RequestTrace, VideoOutput,
} from "./types.js";

export interface VideoGenerationInput {
  model: string;
  prompt: string;
  duration_seconds: number;
  aspect_ratio: string;
  resolution: string;
  operation?: "text_to_video" | "image_to_video";
  max_relative_error_bps?: number;
  input_references?: (AssetReference & {
    kind: "first_frame" | "last_frame" | "reference_image" | "reference_audio" | "reference_video";
  })[];
  output?: OutputOptions;
  seed?: number;
  provider?: Provider;
  preferred_providers?: Provider[];
  data_requirements?: DataRequirements;
  max_total_usd_nanos?: number;
  client_ref?: string;
  app_ref?: string;
  quote_id?: string;
}

export type VideoGenerationQuote = ImageGenerationQuote;

export interface VideoSubmitOptions extends CallOptions {
  idempotencyKey: string;
  traceparent?: string;
}

export interface VideoReadOptions extends CallOptions {
  clientRef?: string;
}

export interface VideoGenerationReceipt extends Receipt {
  video_url: string;
}

export interface VideoJob {
  id: string;
  project_id: string;
  status: RequestStatus;
  model: string;
  provider: string;
  created: number;
  status_url: string;
  client_ref: string | null;
  app_ref: string | null;
  operation?: VideoGenerationInput["operation"];
  duration_seconds: number;
  resolution: string;
  requested_aspect_ratio: string;
  applied_aspect_ratio?: string;
  requested_seed?: number;
  estimated_usd_nanos?: string;
  provider_reported_usd_nanos?: string;
  provider_charge?: NonNullable<RequestTrace["upstream"]>["provider_charge"];
  supplier_settlement?: RequestTrace["supplier_settlement"];
  cost_state: CostState;
  error_code?: string;
}

export interface VideoGeneration extends VideoJob {
  content_status?: "available" | "unavailable";
  video?: VideoOutput & { content_type: "video/mp4" };
  expires_at?: string;
}

export interface VideoHistoryPage {
  videos: VideoJob[];
  next_after: string | null;
}
