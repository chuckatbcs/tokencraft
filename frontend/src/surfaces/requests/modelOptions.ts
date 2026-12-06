import type { AudioCapability, ModelCatalog, QuoteInput, VideoCapability } from "@/surfaces/comparison/api";
import type { AnimationLimits, Dimensions, ImageBackground } from "@/lib/operation";

export const modelNames: Record<string, string> = {
  studio_image_demo: "Studio Image",
  studio_chat_demo: "Studio Chat",
  studio_text_chat: "Studio Chat",
  studio_flux_image: "FLUX Image",
  flux_schnell: "FLUX.1 Schnell",
  flux_general_edit: "FLUX General",
  gpt_image_1_5: "GPT Image 1.5",
  studio_video_demo: "Studio Video",
  studio_seedance_20: "Seedance 2.0",
  studio_audio_demo: "Studio Audio",
  studio_mesh_demo: "Studio 3D",
};

export function catalogModelName(id: string) {
  return Object.hasOwn(modelNames, id) ? modelNames[id] : undefined;
}

export type Modality = QuoteInput["workload"]["kind"];

export const modalityNames: Record<Modality, string> = {
  text: "Text", image: "Image", video: "Video", audio: "Audio", mesh: "3D",
};

export type ImageGenerationFormat = "png" | "svg" | "jpeg" | "webp" | "gif";

export type ModelChoice = {
  model: string;
  kind: Modality;
  aspectRatios: string[];
  imageEdit?: true;
  imageCountLimit?: number;
  imageBackgrounds?: ImageBackground[];
  imagePreviews?: boolean;
  imageFormats?: readonly ImageGenerationFormat[];
  imageCompressionFormats?: readonly ImageGenerationFormat[];
  imageAnimation?: { dimensions: Dimensions; limits: AnimationLimits }[];
  video?: VideoCapability[];
  seededVideo?: VideoCapability[];
  audio?: AudioCapability[];
  meshFormats?: string[];
  tokenProbabilities?: { alternatives: boolean };
};

function supportsLegacyImageEdit(model: ModelCatalog["models"][number]) {
  if (!model.capabilities?.length) return true;
  return model.capabilities.some(({ kind, inputs }) => kind === "image_edit"
    && Object.entries(inputs ?? {}).every(([role, limits]) => role === "source_image"
      ? limits.media_types.includes("image/png") && !limits.dimensions?.length && limits.min_count <= 1
      : limits.min_count === 0));
}

function imageCountLimit(model: ModelCatalog["models"][number], editing: boolean) {
  const fallback = editing ? 4 : 8;
  const operation = editing ? "image_edit" : "text_to_image";
  const limits = model.capabilities?.filter(({ kind }) => kind === operation)
    .map(({ max_output_count }) => max_output_count ?? fallback) ?? [];
  return limits.length ? Math.min(fallback, Math.max(...limits)) : fallback;
}

function imageBackgrounds(model: ModelCatalog["models"][number], editing: boolean) {
  const operation = editing ? "image_edit" : "text_to_image";
  return [...new Set((model.capabilities ?? []).filter(({ kind }) => kind === operation)
    .flatMap(({ output }) => output.backgrounds ?? []))];
}

export function modelChoices(catalog: ModelCatalog | null, assets?: "scoped" | "legacy") {
  const choices = new Map<string, ModelChoice>();
  for (const model of catalog?.models ?? []) {
    const base = { model: model.id, aspectRatios: model.aspect_ratios };
    const scopedEditRatios = assets === "scoped" ? model.image_edit_aspect_ratios ?? [] : [];
    if (model.image || scopedEditRatios.length) {
      const imageCapabilities = model.capabilities?.filter(({ kind }) => kind === "text_to_image") ?? [];
      const imageFormats = imageCapabilities.flatMap(({ output }) => output.formats ?? [])
        .filter((format) => format === "png" || format === "svg" || format === "jpeg" || format === "webp" || format === "gif");
      const imageCompressionFormats = imageCapabilities.flatMap(({ output }) => output.compression_formats ?? [])
        .filter((format) => format === "jpeg" || format === "webp");
      const imageAnimation = imageCapabilities.flatMap(({ output: { formats, animation, dimensions } }) =>
        formats?.includes("gif") && animation ? (dimensions ?? []).map((size) => ({ dimensions: size, limits: animation })) : []);
      choices.set(`${model.id}/image`, {
        ...base, kind: "image", aspectRatios: [...new Set([...model.aspect_ratios, ...scopedEditRatios])],
        imageCountLimit: imageCountLimit(model, false), imageBackgrounds: imageBackgrounds(model, false),
        imagePreviews: model.capabilities?.some(({ kind, features }) => kind === "text_to_image"
          && features?.includes("image_previews")),
        ...(imageFormats.length && { imageFormats: [...new Set(imageFormats)] }),
        ...(imageCompressionFormats.length && { imageCompressionFormats: [...new Set(imageCompressionFormats)] }),
        ...(imageAnimation.length && { imageAnimation }),
      });
    }
    if (assets === "legacy" && model.image_edit_aspect_ratios?.length && supportsLegacyImageEdit(model)) {
      choices.set(`${model.id}/image-edit`, {
        ...base, kind: "image", imageEdit: true, aspectRatios: model.image_edit_aspect_ratios,
        imageCountLimit: imageCountLimit(model, true), imageBackgrounds: imageBackgrounds(model, true),
      });
    }
    if (model.text) {
      const probabilityOffers = model.capabilities?.filter(({ kind, features }) =>
        kind === "chat" && features?.includes("text_output") && features.includes("logprobs"));
      choices.set(`${model.id}/text`, { ...base, kind: "text",
        ...(probabilityOffers?.length && { tokenProbabilities: {
          alternatives: probabilityOffers.some(({ features }) => features?.includes("top_logprobs")),
        } }),
      });
    }
    if (model.video?.length) {
      const seededVideo = (model.operation_profiles?.text_to_video ?? []).flatMap(({ capability, workload }) =>
        capability.output.seed === true && workload.kind === "video" ? [workload] : []);
      choices.set(`${model.id}/video`, { ...base, kind: "video", video: model.video, ...(seededVideo.length && { seededVideo }) });
    }
    if (model.audio?.length) choices.set(`${model.id}/audio`, { ...base, kind: "audio", audio: model.audio });
    if (model.mesh_formats?.length) choices.set(`${model.id}/mesh`, { ...base, kind: "mesh", meshFormats: model.mesh_formats });
  }
  const order = Object.keys(modalityNames);
  return Array.from(choices).sort((a, b) => order.indexOf(a[1].kind) - order.indexOf(b[1].kind));
}

export function defaultImageAspectRatio(ratios: readonly string[]) {
  return ratios.includes("1:1") ? "1:1" : ratios[0] ?? "1:1";
}

export function validAspectRatio(value: string) {
  if (!/^[0-9]{1,3}:[0-9]{1,3}$/.test(value)) return false;
  return value.split(":").every((part) => Number(part) >= 1 && Number(part) <= 100);
}

export const presetLabels = { video: "Video preset", audio: "Audio preset", mesh: "3D format" };

export function modelPresets(choice?: ModelChoice) {
  const presets = new Map<string, Extract<QuoteInput["workload"], { kind: keyof typeof presetLabels }>>();
  for (const capability of choice?.video ?? []) {
    for (const duration of capability.durations_seconds) {
      for (const ratio of capability.aspect_ratios) {
        const label = `${duration}s · ${capability.resolution} · ${ratio}`;
        presets.set(label, { kind: "video", duration_seconds: duration, aspect_ratio: ratio, resolution: capability.resolution });
      }
    }
  }
  for (const capability of choice?.audio ?? []) {
    for (const duration of capability.durations_seconds) {
      presets.set(`${duration}s · ${capability.format.toUpperCase()}`, { kind: "audio", duration_seconds: duration, format: capability.format });
    }
  }
  for (const format of choice?.meshFormats ?? []) {
    presets.set(format.toUpperCase(), { kind: "mesh", format });
  }
  return Array.from(presets);
}
