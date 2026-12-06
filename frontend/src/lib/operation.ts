export type OperationKind = "text_to_image" | "image_edit" | "text_to_video" | "image_to_video"
  | "text_to_audio" | "text_to_mesh" | "chat" | "speech_synthesis" | "transcription" | "embeddings" | "rerank" | "web_search" | "web_fetch" | "chat_batch";
export type OutputFormat = "json" | "png" | "svg" | "jpeg" | "webp" | "gif" | "mp4" | "webm" | "wav" | "mp3" | "glb";
export type OutputQuality = "low" | "standard" | "high";
export type ImageBackground = "transparent" | "opaque";
export type Dimensions = { width: number; height: number };
export type Animation = { frame_count: number; frame_duration_ms: number };
export type AnimationLimits = { max_frame_count: number; max_frame_duration_ms: number };

export function validAnimation(size: Dimensions, animation: Animation): boolean {
  const { width, height } = size;
  const { frame_count: count, frame_duration_ms: duration } = animation;
  return [width, height].every((edge) => edge >= 16 && edge <= 2048 && edge % 16 === 0)
    && Number.isInteger(count) && count >= 2 && count <= 16
    && duration >= 20 && duration <= 2000 && duration % 10 === 0 && width * height * count <= 16 * 1024 * 1024;
}

export type OutputOptions = {
  format?: OutputFormat;
  quality?: OutputQuality;
  dimensions?: Dimensions;
  style?: string;
  background?: ImageBackground;
  output_compression?: number;
  animation?: Animation;
  seed?: number;
};

export function outputSettingsSummary(options?: OutputOptions): string {
  if (!options) return "";
  const { format, quality, style, dimensions, background, output_compression, animation, seed } = options;
  return [
    format?.toUpperCase(), quality, style, background && `${background} background`,
    dimensions && `${dimensions.width} × ${dimensions.height} px`,
    output_compression !== undefined && `Compression ${output_compression}`,
    animation && `${animation.frame_count} frames · ${animation.frame_duration_ms} ms per frame`,
    seed !== undefined && `Seed ${seed}`,
  ].filter(Boolean).join(" · ");
}

export type AssetRole = "text" | "source_image" | "mask" | "first_frame" | "last_frame"
  | "reference_image" | "reference_audio" | "reference_video" | "document";

export type OperationAsset = {
  kind: AssetRole;
  source: { type: "upload" | "pdf_text" | "pdf_ocr"; id: string } | { type: "artifact"; request_id: string; slot: number };
};

export type OperationInput = {
  kind: OperationKind;
  features?: string[];
  output?: OutputOptions;
  assets?: OperationAsset[];
  speech_voice?: string;
};

export type GenerationAsset = {
  id: string;
  content_type: string;
  byte_length: number;
  sha256: string;
  expires_at: string;
};

export type OperationCapability = {
  kind: OperationKind;
  inputs?: Partial<Record<AssetRole, {
    media_types: string[]; min_count: number; max_count: number; max_bytes: number; dimensions?: Dimensions[];
  }>>;
  output: { formats?: OutputFormat[]; qualities?: OutputQuality[]; dimensions?: Dimensions[]; styles?: string[]; backgrounds?: ImageBackground[]; compression_formats?: OutputFormat[]; animation?: AnimationLimits; seed?: boolean };
  max_output_count?: number;
  features?: string[];
};

export const operationLabels: Record<OperationKind, string> = {
  text_to_image: "Text to image", image_edit: "Image editing", text_to_video: "Text to video",
  image_to_video: "Image to video", text_to_audio: "Text to audio", text_to_mesh: "Text to 3D",
  chat: "Chat", speech_synthesis: "Speech synthesis", transcription: "Transcription",
  embeddings: "Embeddings", rerank: "Reranking", web_search: "Web search", web_fetch: "Web fetch", chat_batch: "Provider-native chat batch",
};
