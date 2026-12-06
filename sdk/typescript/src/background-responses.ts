import type { ChatCompletionInput, CompatibleChatOptions, ResponsesCitationAnnotation } from "./compatible-chat.js";
import type { AssetReference, CallOptions, RequestMetadata, RequestStatus, ServiceTier } from "./types.js";
import type { InlineRoutingMetadata } from "./routing-metadata.js";

type TextPart =
  | { type: "input_text" | "output_text"; text: string }
  | { type: "input_image"; image_url?: string; file_id?: string; detail?: "auto" | "low" | "high" }
  | { type: "input_file"; filename?: string; file_data?: string; file_id?: string }
  | { type: "asset"; asset: AssetReference };

type ResponseInputItem =
  | { type?: "message"; role: "developer" | "system" | "user" | "assistant"; content: string | TextPart[] }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string | { type: "input_text"; text: string }[] };

export type BackgroundResponseInput = ({ model: string; models?: never } | { models: string[]; model?: never })
  & Pick<ChatCompletionInput, "provider" | "service_tier" | "reasoning" | "reasoning_effort" | "session_id" | "metadata"
    | "prompt_cache_key" | "temperature" | "top_p" | "parallel_tool_calls" | "response_healing"
    | "coding_benchmark" | "tool_result_max_bytes"> & {
  input: string | ResponseInputItem[];
  instructions?: string;
  /** Keep the new plain-text turn for up to one hour. Defaults to false. */
  store?: boolean;
  /** Continue a successful retained response owned by this credential and client. Use a plain-text input. */
  previous_response_id?: string;
  max_output_tokens?: number;
  text?: { format?: { type: "text" | "json_object" } | {
    type: "json_schema"; name: string; description?: string; schema: object; strict?: boolean;
  } };
  tools?: { type: "function"; name: string; description?: string; parameters?: object; strict?: boolean }[];
  tool_choice?: "none" | "auto" | "required" | { type: "function"; name: string };
};

export type BackgroundResponseOptions = Omit<CompatibleChatOptions, "idempotencyKey" | "cacheResponse" | "cacheTtlSeconds">
  & { idempotencyKey: string };

type ResponseIdentity = {
  id: string;
  object: "response";
  background: true;
  request_id: string;
  project_id: string;
  response_url: string;
  status_url: string;
  metadata?: RequestMetadata;
  tokencraft_metadata?: InlineRoutingMetadata;
};

export type BackgroundResponseReceipt = ResponseIdentity & {
  status: "queued";
  store?: boolean;
  previous_response_id?: string;
};

export type BackgroundResponseStatus = "queued" | "in_progress" | "completed" | "incomplete" | "failed" | "cancelled";
export type ResponseResultStatus = "available" | "removed" | "expired";
export type BackgroundResponseOutput =
  | { id: string; type: "message"; status: "completed" | "incomplete"; role: "assistant";
    content: { type: "output_text"; text: string; annotations: ResponsesCitationAnnotation[] }[] }
  | { id: string; type: "function_call"; status: "completed" | "incomplete"; call_id: string; name: string; arguments: string };

export type BackgroundResponse = ResponseIdentity & {
  status: BackgroundResponseStatus;
  request_status: RequestStatus;
  created_at: number;
  completed_at: number | null;
  model: string;
  service_tier: ServiceTier;
  can_cancel: boolean;
  result_status?: ResponseResultStatus;
  result_expires_at?: string;
  output: BackgroundResponseOutput[];
  usage: {
    input_tokens: number; output_tokens: number; total_tokens: number;
    input_tokens_details: { cached_tokens?: number; cache_write_tokens?: number };
    output_tokens_details: { reasoning_tokens?: number };
  } | null;
  error: { code: string; message: string } | null;
  incomplete_details: { reason: string } | null;
};

export interface BackgroundResponseReadOptions extends CallOptions {
  clientRef?: string;
  routingMetadata?: boolean;
}
