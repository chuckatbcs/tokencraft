import type { CompatibleChatOptions, CompatibleChatReceipt } from "./compatible-chat.js";
import { object, TokenCraftError } from "./http.js";
import type { Provider } from "./types.js";

export interface EmbeddingInput {
  model: string;
  input: string | string[];
  dimensions?: number;
  encoding_format?: "float" | "base64";
  provider?: { only?: Provider[]; order?: Provider[] };
}

export type EmbeddingOptions = Omit<CompatibleChatOptions, "cacheResponse" | "cacheTtlSeconds">;

export interface EmbeddingUsage {
  prompt_tokens: number;
  total_tokens: number;
}

export interface EmbeddingResponse {
  object: "list";
  model: string;
  data: { object: "embedding"; index: number; embedding: number[] | string }[];
  usage?: EmbeddingUsage;
}

export interface EmbeddingResult {
  embeddings: EmbeddingResponse;
  receipt: Pick<CompatibleChatReceipt, "requestId" | "location">;
}

export function checkedEmbeddings(
  payload: unknown,
  receipt: EmbeddingResult["receipt"],
  input: EmbeddingInput,
): EmbeddingResponse {
  const invalid = () => new TokenCraftError(200, "invalid_response", "The vectors do not match the submitted inputs.", receipt.requestId);
  const count = typeof input.input === "string" ? 1 : input.input.length;
  if (!object(payload) || payload.object !== "list" || typeof payload.model !== "string" || !payload.model
    || !Array.isArray(payload.data) || payload.data.length !== count || count < 1 || count > 64) {
    throw invalid();
  }
  let dimensions = input.dimensions;
  for (const [index, item] of payload.data.entries()) {
    if (!object(item) || item.object !== "embedding" || item.index !== index) throw invalid();
    const size = input.encoding_format === "base64" ? base64Dimensions(item.embedding) : floatDimensions(item.embedding);
    if (size === undefined || (dimensions !== undefined && size !== dimensions)) throw invalid();
    dimensions = size;
  }
  const usage = payload.usage;
  if (usage !== undefined && (!object(usage) || typeof usage.prompt_tokens !== "number"
    || !Number.isSafeInteger(usage.prompt_tokens) || usage.prompt_tokens < 0 || usage.total_tokens !== usage.prompt_tokens)) {
    throw invalid();
  }
  return payload as unknown as EmbeddingResponse;
}

function floatDimensions(value: unknown): number | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4096) return undefined;
  return value.every((component) => typeof component === "number" && Number.isFinite(Math.fround(component))) ? value.length : undefined;
}

function base64Dimensions(value: unknown): number | undefined {
  if (typeof value !== "string" || value.length > 21848 || value.length % 4 !== 0) return undefined;
  try {
    const binary = atob(value);
    if (binary.length === 0 || binary.length % 4 !== 0 || binary.length > 4 * 4096 || btoa(binary) !== value) return undefined;
    const vector = new DataView(Uint8Array.from(binary, (byte) => byte.charCodeAt(0)).buffer);
    for (let offset = 0; offset < vector.byteLength; offset += 4) {
      if (!Number.isFinite(vector.getFloat32(offset, true))) return undefined;
    }
    return vector.byteLength / 4;
  } catch {
    return undefined;
  }
}
