import { isRequestId, object, TokenCraftError } from "./http.js";
import type { CodingBenchmarkRequirement } from "./benchmarks.js";
import type { InlineRoutingMetadata } from "./routing-metadata.js";
import type { CallOptions, ChatContentPart, ChatPerformanceTargets, ChatQuantization, ChatSourceCitation, Provider, Quote, ReasoningEffort, RequestMetadata, RequestStatus, ServiceTier, ServiceTierRequest, SubmitOptions } from "./types.js";

export const ZERO_RATED_CHAT_MODEL = "zero-rated";
/** Selects from operator-reviewed coding offers within an explicit estimate cap. */
export const AUTO_CODE_CHAT_MODEL = "auto-code";

export type ChatResponseHealingOutcome = "unchanged" | "repaired" | "skipped" | "unrepairable";

/** Inclusive USD per million tokens, 0–1000 with at most six fractional digits. Use strings to preserve decimal precision. */
export type ChatMaxPrice = { prompt: string | number; completion?: string | number }
  | { prompt?: string | number; completion: string | number };

export interface ChatProviderRouting {
  order?: Provider[];
  only?: Provider[];
  ignore?: Provider[];
  /** Prefer exact scoped catalog offer IDs in this order within each model. */
  order_offers?: string[];
  /** Restrict every attempt to these exact scoped catalog offer IDs. */
  only_offers?: string[];
  /** Exclude these exact catalog offer IDs from every attempt. */
  ignore_offers?: string[];
  allow_fallbacks?: boolean;
  quantizations?: ChatQuantization[];
  max_price?: ChatMaxPrice;
  zdr?: boolean;
  /** Require explicitly declared zero retention or retention exclusively for abuse prevention. */
  require_abuse_prevention_only?: boolean;
  /** Require a current operator review of the applicable offer declarations. */
  require_current_assurance?: boolean;
  sort?: "price" | "latency" | "throughput" | "balanced" | "tool_quality" | "effective_cost";
  performance_targets?: ChatPerformanceTargets;
}

export interface ChatFunctionCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

export interface CompatibleChatMessage {
  role: "developer" | "system" | "user" | "assistant" | "tool";
  content: string | (ChatContentPart | { type: string; [key: string]: unknown })[] | null;
  tool_calls?: ChatFunctionCall[];
  tool_call_id?: string;
  images?: unknown[];
  audio?: unknown;
}

/** Concrete model references can append :floor or :nitro when the project has no exact model of that name. */
export type ChatCompletionInput = ({ model: string; models?: never } | { models: string[]; model?: never }) & {
  messages: CompatibleChatMessage[];
  provider?: ChatProviderRouting;
  service_tier?: ServiceTierRequest;
  reasoning?: { effort: ReasoningEffort; max_tokens?: never } | { max_tokens: number; effort?: never };
  reasoning_effort?: ReasoningEffort;
  /** Scope explicit Auto Code to an operator-reviewed coding score. */
  coding_benchmark?: CodingBenchmarkRequirement;
  /** Opaque session label for scoped routing affinity on one model or virtual router. */
  session_id?: string;
  /** Private application labels for the durable receipt. */
  metadata?: RequestMetadata;
  /** Opaque group for provider prompt-prefix caching on declared compatible offers. */
  prompt_cache_key?: string;
  n?: 1;
  max_tokens?: number;
  max_completion_tokens?: number;
  temperature?: number;
  top_p?: number;
  /** Provider-declared penalty between -2 and 2, accurate to six decimal places. */
  frequency_penalty?: number;
  /** Provider-declared penalty between -2 and 2, accurate to six decimal places. */
  presence_penalty?: number;
  /** Provider-declared signed 32-bit integer seed. */
  seed?: number;
  /** Request provider-reported probabilities for generated text tokens. */
  logprobs?: boolean;
  /** Number of alternatives per token, from 0 through 20. Requires logprobs. */
  top_logprobs?: number;
  tools?: { type: "function"; function: { name: string; description?: string; parameters?: object; strict?: boolean } }[];
  tool_choice?: "none" | "auto" | "required" | { type: "function"; function: { name: string } };
  parallel_tool_calls?: boolean;
  response_format?: { type: "text" | "json_object" } | {
    type: "json_schema"; json_schema: { name: string; description?: string; schema: object; strict?: boolean };
  };
  /** Repair common JSON syntax defects on buffered structured output. */
  response_healing?: boolean;
  /** Keep complete text turns unless dropping older pairs is needed to fit a declared context window. */
  context_compression?: boolean;
  /** Clip oversized plain-text tool results to 64–4096 UTF-8 bytes each. */
  tool_result_max_bytes?: number;
  modalities?: ("text" | "image" | "audio")[];
  audio?: { voice: string; format: string };
};

export interface CompatibleChatOptions extends CallOptions, Pick<SubmitOptions, "traceparent" | "clientRef" | "appRef" | "webhookSubscriptionId"> {
  idempotencyKey?: string;
  maxCostNanos?: number;
  /** Include bounded route evidence in the completion or terminal chunk. */
  routingMetadata?: boolean;
  /** Opt in to the default five-minute whole-response cache. */
  cacheResponse?: boolean;
  /** Opt in with a 1–300 second lifetime. This takes precedence over the default flag. */
  cacheTtlSeconds?: number;
}

export interface CompatibleChatReceipt {
  requestId: string;
  /** Scoped native request status path. */
  location: string;
  serviceTier?: ServiceTier;
  /** Exact preset revision resolved by the gateway. */
  preset?: string;
  cacheStatus?: "HIT" | "MISS" | "COALESCED" | "BYPASS";
  responseHealing?: Exclude<ChatResponseHealingOutcome, "unrepairable">;
  contextMessagesDropped?: number;
  /** Count from `TokenCraft-Tool-Results-Truncated`, including explicit zero. */
  toolResultsTruncated?: number;
}

export interface ChatToolResultClipping {
  max_bytes_per_result: number;
  truncated_results: number;
  original_bytes: number;
  sent_bytes: number;
}

export interface ChatCompletionUsage {
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  completion_tokens_details?: { reasoning_tokens: number };
}

export type ChatCitationAnnotation = { type: "url_citation"; url_citation: ChatSourceCitation };
export type ResponsesCitationAnnotation = { type: "url_citation" } & ChatSourceCitation;

export interface ChatTopLogprob {
  token: string;
  logprob: number;
  bytes?: number[] | null;
}

export interface ChatTokenLogprob extends ChatTopLogprob {
  top_logprobs?: ChatTopLogprob[];
}

export interface ChatLogprobs {
  content: ChatTokenLogprob[];
}

export interface ChatCompletion {
  id: string;
  object: "chat.completion";
  created: number;
  model: string;
  service_tier?: ServiceTier;
  choices: { index: number; message: CompatibleChatMessage & { annotations?: ChatCitationAnnotation[] };
    finish_reason: string; logprobs?: ChatLogprobs }[];
  usage?: ChatCompletionUsage;
  tokencraft_metadata?: InlineRoutingMetadata;
}

export interface ChatCompletionChunk {
  id: string;
  object: "chat.completion.chunk";
  created: number;
  model: string;
  choices: { index: number; delta: { role?: "assistant"; content?: string; [key: string]: unknown };
    finish_reason: string | null; logprobs?: ChatLogprobs }[];
  usage?: ChatCompletionUsage;
  tokencraft_metadata?: InlineRoutingMetadata;
}

export interface ChatCompletionResult {
  completion: ChatCompletion;
  receipt: CompatibleChatReceipt;
}

export interface ChatBatchInput {
  custom_id: string;
  body: Pick<ChatCompletionInput, "provider" | "service_tier" | "reasoning" | "reasoning_effort" | "n" | "max_tokens" | "max_completion_tokens" | "temperature" | "top_p" | "response_format" | "prompt_cache_key" | "metadata"> & {
    model: string;
    messages: { role: "developer" | "system" | "user" | "assistant"; content: string | { type: "text"; text: string }[] }[];
  };
}

export type ChatBatchStatus = "submitting" | "in_progress" | "completed";

export interface ChatBatchSummary {
  id: string;
  status_url: string;
  created_at: string;
  item_count: number;
  status: ChatBatchStatus;
  progress: Record<RequestStatus | "submitting", number>;
  evaluation_suite?: ChatBatchEvaluationSuite;
}

export interface ChatBatchEvaluationSuite { slug: string; revision: number }

export interface ChatBatchItem {
  ordinal: number;
  custom_id: string;
  request_id: string | null;
  status: RequestStatus | "submitting";
  error_code: string | null;
  status_url: string | null;
  can_cancel: boolean;
}

export interface ChatBatch extends ChatBatchSummary { items: ChatBatchItem[] }

export interface ChatBatchPage { batches: ChatBatchSummary[]; next_cursor: string | null }

export interface ChatBatchOptions extends CallOptions { clientRef?: string }

export interface ChatSynthesisInput {
  model: string;
  question: string;
  /** Two to four distinct zero-based batch row ordinals. */
  ordinals: readonly number[];
  max_total_usd_nanos: number;
}

export interface ChatSynthesisProvenance {
  batch_id: string;
  sources: { ordinal: number; request_id: string; model: string }[];
}

export interface ChatSynthesisQuote extends Quote {
  synthesis: ChatSynthesisProvenance;
}

export interface ChatBatchSubmitOptions extends ChatBatchOptions {
  idempotencyKey: string;
  appRef?: string;
  maxCostNanos?: number;
  webhookSubscriptionId?: string;
  /** Ask the gateway to verify the case-major rows against a saved suite revision. */
  evaluationSuite?: ChatBatchEvaluationSuite;
}

export type ChatChunkHandler = (chunk: ChatCompletionChunk, receipt: CompatibleChatReceipt) => void;

export function compatibleReceipt(response: Response, id?: string): CompatibleChatReceipt {
  const location = response.headers.get("location");
  if (!isRequestId(id) || location !== `/v1/requests/${id}`) {
    throw new TokenCraftError(response.status, "invalid_response", "The chat response did not include a matching native receipt.", id);
  }
  const cache = response.headers.get("tokencraft-cache-status");
  const cacheStatus = cache === "HIT" || cache === "MISS" || cache === "COALESCED" || cache === "BYPASS" ? cache : undefined;
  const healing = response.headers.get("tokencraft-response-healing");
  const responseHealing = healing === "unchanged" || healing === "repaired" || healing === "skipped" ? healing : undefined;
  const tier = response.headers.get("tokencraft-service-tier");
  const serviceTier = tier === "default" || tier === "flex" || tier === "priority" || tier === "ultrafast" ? tier : undefined;
  const dropped = response.headers.get("tokencraft-context-messages-dropped");
  const contextMessagesDropped = dropped !== null && /^\d{1,2}$/.test(dropped) && Number(dropped) <= 16
    ? Number(dropped) : undefined;
  const clipped = response.headers.get("tokencraft-tool-results-truncated");
  const toolResultsTruncated = clipped !== null && /^\d{1,2}$/.test(clipped) && Number(clipped) <= 16
    ? Number(clipped) : undefined;
  return { requestId: id, location, cacheStatus, responseHealing, ...(serviceTier && { serviceTier }),
    ...(contextMessagesDropped !== undefined && { contextMessagesDropped }),
    ...(toolResultsTruncated !== undefined && { toolResultsTruncated }),
    preset: response.headers.get("tokencraft-chat-preset") ?? undefined };
}

export function compatibleEnvelope(payload: unknown, receipt: CompatibleChatReceipt, shape: ChatCompletion["object"] | ChatCompletionChunk["object"]) {
  if (!object(payload) || payload.id !== receipt.requestId || payload.object !== shape
      || typeof payload.model !== "string" || typeof payload.created !== "number" || !Array.isArray(payload.choices)) {
    throw new TokenCraftError(200, "invalid_response", "The chat response did not match the accepted request.", receipt.requestId);
  }
}

const maxEventLength = 16 * 1024 * 1024;

export async function readChatStream(response: Response, receipt: CompatibleChatReceipt, signal: AbortSignal, onChunk: ChatChunkHandler) {
  const invalid = (message: string) => new TokenCraftError(200, "invalid_response", message, receipt.requestId);
  const mediaType = response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  if (mediaType !== "text/event-stream" || !response.body) {
    throw invalid("The gateway did not return a chat event stream.");
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  let buffer = "";
  let data: string[] = [];
  let length = 0;
  function pushLine(raw: string) {
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line.startsWith("data:")) {
      const value = line.slice(line[5] === " " ? 6 : 5);
      length += value.length + 1;
      if (length > maxEventLength) throw invalid("The gateway returned an oversized chat event.");
      data.push(value);
    }
    if (line || !data.length) return false;
    const event = data.join("\n");
    data = [];
    length = 0;
    if (event === "[DONE]") return true;
    let payload: unknown;
    try { payload = JSON.parse(event); } catch { throw invalid("The gateway returned an invalid chat event."); }
    if (object(payload) && object(payload.error)) {
      const { code, message } = payload.error;
      throw new TokenCraftError(200, typeof code === "string" ? code : "stream_error",
        typeof message === "string" ? message : "The gateway ended the chat stream with an error.", receipt.requestId);
    }
    compatibleEnvelope(payload, receipt, "chat.completion.chunk");
    try { onChunk(payload as ChatCompletionChunk, receipt); }
    catch (cause) {
      throw new TokenCraftError(0, "stream_callback_error", "The chat chunk callback failed.", receipt.requestId, { cause });
    }
    return false;
  }

  try {
    for (;;) {
      signal.throwIfAborted();
      const piece = await reader.read();
      signal.throwIfAborted();
      if (piece.done) break;
      buffer += decoder.decode(piece.value, { stream: true });
      let start = 0;
      let newline: number;
      while ((newline = buffer.indexOf("\n", start)) !== -1) {
        signal.throwIfAborted();
        if (pushLine(buffer.slice(start, newline))) return;
        start = newline + 1;
      }
      buffer = buffer.slice(start);
      if (buffer.length > maxEventLength) throw invalid("The gateway returned an oversized chat event line.");
    }
    throw new TokenCraftError(200, "stream_interrupted", "The chat stream ended before its terminal event. Follow the native receipt to check the request.", receipt.requestId);
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
  }
}
