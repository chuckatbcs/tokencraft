import type { CompatibleChatOptions, CompatibleChatReceipt } from "./compatible-chat.js";
import { readVerifiedContent } from "./content.js";
import { object, TokenCraftError } from "./http.js";
import type { AssetReference, Provider } from "./types.js";

type AudioProviderSelection = { only?: Provider[]; order?: Provider[] };
type AudioReceipt = Pick<CompatibleChatReceipt, "requestId" | "location">;

const maxRecordingBytes = 3 * 1024 * 1024;
const maxSpeechBytes = 8 * 1024 * 1024;
const maxTranscriptBytes = 128 * 1024;

export type AudioOptions = Omit<CompatibleChatOptions, "cacheResponse" | "cacheTtlSeconds">;
export type RecordingFormat = "wav" | "mp3" | "flac" | "ogg";
export type TranscriptionTimestampGranularity = "segment" | "word";
export type AudioCatalogOperation = "speech_synthesis" | "transcription";
export type AudioCatalogOptions = { clientRef?: string; signal?: AbortSignal };

export interface AudioModelOffer {
  id: string;
  provider: Provider;
  response_formats: ("wav" | "json" | "verbose_json")[];
  voices?: string[];
  input_audio?: { media_types: string[]; max_bytes: number };
  timestamp_granularities?: TranscriptionTimestampGranularity[];
  language_hints?: string[];
}

export interface AudioModel {
  object: "model";
  id: string;
  resolved_model?: string;
  operation: AudioCatalogOperation;
  offers: AudioModelOffer[];
}

export interface AudioModelList { object: "list"; data: AudioModel[] }

export function audioModelPath(operation: AudioCatalogOperation): string {
  if (operation === "speech_synthesis") return "v1/audio/speech/models";
  if (operation === "transcription") return "v1/audio/transcriptions/models";
  throw new TypeError("Choose speech_synthesis or transcription.");
}

export interface SpeechInput {
  model: string;
  input: string;
  voice: string;
  response_format?: "wav";
  provider?: AudioProviderSelection;
}

export interface SpeechResult {
  audio: { contentType: "audio/wav"; bytes: Uint8Array };
  receipt: AudioReceipt;
}

interface TranscriptionTerms {
  model: string;
  language?: string;
  response_format?: "json" | "verbose_json";
  timestamp_granularities?: readonly TranscriptionTimestampGranularity[];
}

export type TranscriptionInput = TranscriptionTerms & { provider?: AudioProviderSelection } & (
  { input_audio: { data: string; format: RecordingFormat } }
  | { audio: AssetReference["source"]; byte_length: number }
);

export interface TranscriptionUpload extends TranscriptionTerms {
  file: Blob;
  fileName?: string;
}

export interface TranscriptionResult {
  transcript: Transcript;
  receipt: AudioReceipt;
}

export interface TranscriptSegment { start: number; end: number; text: string }
export interface TranscriptWord { start: number; end: number; word: string }
export interface Transcript {
  text: string;
  language?: string;
  /** Provider-reported seconds. */
  duration?: number;
  segments?: TranscriptSegment[];
  words?: TranscriptWord[];
}

export function requestedTimestamps(input: TranscriptionTerms): readonly TranscriptionTimestampGranularity[] {
  const selected = input.timestamp_granularities;
  if (input.response_format !== "verbose_json") {
    if (selected !== undefined) throw new RangeError("Timestamp granularities require verbose_json.");
    return [];
  }
  if (selected === undefined) return ["segment"];
  if (!Array.isArray(selected) || !selected.length || selected.length > 2 || new Set(selected).size !== selected.length
      || selected.some((value) => value !== "segment" && value !== "word")) {
    throw new RangeError("Supply one or two distinct timestamp granularities.");
  }
  return selected;
}

export function transcriptionForm(input: TranscriptionUpload): FormData {
  if (input.file.size < 1 || input.file.size > maxRecordingBytes) throw new RangeError("The audio file must be 1 byte to 3 MiB.");
  const form = new FormData();
  form.set("model", input.model);
  form.set("file", input.file, input.fileName ?? "recording");
  if (input.language !== undefined) form.set("language", input.language);
  if (input.response_format !== undefined) form.set("response_format", input.response_format);
  for (const granularity of input.timestamp_granularities ?? []) form.append("timestamp_granularities[]", granularity);
  return form;
}

export async function readSpeech(response: Response, id: string): Promise<SpeechResult["audio"]> {
  const audio = await readVerifiedContent(response, maxSpeechBytes, id);
  if (audio.contentType !== "audio/wav") {
    throw new TokenCraftError(200, "invalid_artifact", "The gateway did not return WAV audio.", id);
  }
  return { bytes: audio.bytes, contentType: "audio/wav" };
}

export async function readTranscription(
  response: Response, id: string, timestamps: readonly TranscriptionTimestampGranularity[],
): Promise<Transcript> {
  const invalid = () => new TokenCraftError(response.status, "invalid_response", "The gateway did not return a valid transcript.", id);
  const limit = timestamps.length ? 3 * 1024 * 1024 : 6 * maxTranscriptBytes + 64;
  if (response.status !== 200 || response.headers.get("content-type")?.split(";", 1)[0] !== "application/json"
      || !response.body) {
    void response.body?.cancel().catch(() => undefined);
    throw invalid();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let body = "";
  let received = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > limit) throw invalid();
      body += decoder.decode(value, { stream: true });
    }
    const data: unknown = JSON.parse(body + decoder.decode());
    const transcript = checkedTranscript(data, timestamps);
    if (!transcript) throw invalid();
    return transcript;
  } catch {
    void reader.cancel().catch(() => undefined);
    throw invalid();
  } finally {
    reader.releaseLock();
  }
}

function checkedTranscript(value: unknown, requested: readonly TranscriptionTimestampGranularity[]): Transcript | undefined {
  const encoder = new TextEncoder();
  const validText = (text: unknown, maximum: number): text is string => typeof text === "string"
    && !text.includes("\0") && encoder.encode(text).byteLength <= maximum;
  const time = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 86_400;
  if (!object(value) || !validText(value.text, maxTranscriptBytes)) return undefined;
  const transcript: Transcript = { text: value.text };
  if (!requested.length) return transcript;
  const { duration, language } = value;
  if ((duration !== undefined && !time(duration))
    || (language !== undefined && (typeof language !== "string" || !/^[A-Za-z][A-Za-z0-9-]{0,34}$/.test(language)))) return undefined;
  if (time(duration)) transcript.duration = duration;
  if (typeof language === "string") transcript.language = language;
  let budget = maxTranscriptBytes;
  const spoken = Boolean(value.text.trim());
  function read<K extends "text" | "word">(rows: unknown, key: K, count: number, limit: number) {
    if (!Array.isArray(rows) || rows.length > count || (spoken && !rows.length)) return undefined;
    let lastStart = 0;
    const spans: ({ start: number; end: number } & Record<K, string>)[] = [];
    for (const row of rows) {
      if (!object(row) || !time(row.start) || !time(row.end) || row.start < lastStart || row.end < row.start
        || (typeof duration === "number" && row.end > duration + 0.05)) return undefined;
      const label = row[key];
      if (!validText(label, limit) || !label.trim()) return undefined;
      budget -= encoder.encode(label).byteLength;
      if (budget < 0) return undefined;
      spans.push({ start: row.start, end: row.end, [key]: label } as { start: number; end: number } & Record<K, string>);
      lastStart = row.start;
    }
    return spans;
  }
  if (requested.includes("segment")) {
    transcript.segments = read(value.segments, "text", 1024, 4096);
    if (!transcript.segments) return undefined;
  }
  if (requested.includes("word")) {
    transcript.words = read(value.words, "word", 4096, 256);
    if (!transcript.words) return undefined;
  }
  return transcript;
}
