import type { CompatibleChatOptions, CompatibleChatReceipt } from "./compatible-chat.js";
import { object, TokenCraftError } from "./http.js";
import type { Provider } from "./types.js";

export type RerankImageDocument = { image: { type: "upload"; id: string }; text?: string };
export type RerankDocument = string | { text: string } | RerankImageDocument;
export type RankedDocumentSource = { text: string } | RerankImageDocument;

export interface RerankInput {
  model: string;
  query: string;
  documents: RerankDocument[];
  top_n?: number;
  provider?: { only?: Provider[]; order?: Provider[] };
}

export type RerankOptions = Omit<CompatibleChatOptions, "cacheResponse" | "cacheTtlSeconds">;

export interface RankedDocument {
  index: number;
  relevance_score: number;
  document: RankedDocumentSource;
}

export interface RerankResponse {
  id: string;
  model: string;
  results: RankedDocument[];
}

export interface RerankResult {
  ranking: RerankResponse;
  receipt: CompatibleChatReceipt;
}

export function checkedRanking(payload: unknown, receipt: CompatibleChatReceipt, input: RerankInput): RerankResponse {
  const invalid = () => new TokenCraftError(200, "invalid_response", "The ranking does not match the submitted documents.", receipt.requestId);
  if (!object(payload) || payload.id !== receipt.requestId || typeof payload.model !== "string" || !payload.model
      || !Array.isArray(payload.results) || payload.results.length !== (input.top_n ?? input.documents.length)) {
    throw invalid();
  }
  const indices = new Set<number>();
  let previous = 1;
  for (const item of payload.results) {
    if (!object(item) || typeof item.index !== "number" || !Number.isInteger(item.index)
        || item.index < 0 || item.index >= input.documents.length || indices.has(item.index)
        || typeof item.relevance_score !== "number" || !Number.isFinite(item.relevance_score)
        || item.relevance_score < 0 || item.relevance_score > previous || !object(item.document)) {
      throw invalid();
    }
    const original = input.documents[item.index];
    if (typeof original !== "string" && "image" in original) {
      const image = item.document.image;
      if (!object(image) || image.type !== "upload" || image.id !== original.image.id || Object.keys(image).length !== 2
          || item.document.text !== original.text || Object.keys(item.document).length !== (original.text === undefined ? 1 : 2)) {
        throw invalid();
      }
    } else if (item.document.text !== (typeof original === "string" ? original : original.text)
        || Object.keys(item.document).length !== 1) throw invalid();
    indices.add(item.index);
    previous = item.relevance_score;
  }
  return payload as unknown as RerankResponse;
}
