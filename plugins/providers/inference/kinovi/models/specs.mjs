export const maxImageBytes = 2 * 1024 * 1024;
export const maxVideoBytes = 8 * 1024 * 1024;
export const maxUint32 = 0xffffffff;
export const maxInt32 = 0x7fffffff;

export const standardVideoAspects = new Set(['1:1', '3:4', '4:3', '16:9', '9:16', '21:9']);

const imageFormatMediaTypes = new Map([
  ['png', { mediaType: 'image/png', mediaAliases: [] }],
  ['jpeg', { mediaType: 'image/jpeg', mediaAliases: ['image/jpg'] }],
  ['webp', { mediaType: 'image/webp', mediaAliases: [] }],
]);

const qualityToKinovi = new Map([
  ['low', 'low'],
  ['standard', 'medium'],
  ['high', 'high'],
]);

function validPrompt(prompt, maxBytes) {
  return typeof prompt === 'string' && prompt.trim().length > 0 && Buffer.byteLength(prompt) <= maxBytes;
}

function validOutputObject(output, allowedKeys) {
  if (output === undefined) return {};
  if (!output || typeof output !== 'object' || Array.isArray(output)) return undefined;
  if (Object.keys(output).some((key) => !allowedKeys.has(key))) return undefined;
  return output;
}

export function videoSpec({
  aspects = standardVideoAspects,
  resolutions,
  resolutionField = 'outputResolution',
  durationAsString = false,
  minDuration = 1,
  maxDuration = 30,
  maxPromptBytes = 10_000,
  maxSeed = maxUint32,
  happyhorseMode = false,
}) {
  const allowedOutputKeys = maxSeed === null ? new Set(['format']) : new Set(['format', 'seed']);
  return {
    kind: 'video',
    mediaType: 'video/mp4',
    maxBytes: maxVideoBytes,
    artifactPolicy: () => ({ mediaType: 'video/mp4', mediaAliases: [], maxBytes: maxVideoBytes }),
    build(model, input) {
      if (!validPrompt(input.prompt, maxPromptBytes)) return undefined;
      if (input.first_frame || input.assets?.length) return undefined;
      const duration = input.duration_seconds;
      if (!Number.isInteger(duration) || duration < minDuration || duration > maxDuration) return undefined;
      if (typeof input.aspect_ratio !== 'string' || !aspects.has(input.aspect_ratio)) return undefined;
      if (typeof input.resolution !== 'string' || !resolutions.has(input.resolution)) return undefined;
      const output = validOutputObject(input.output, allowedOutputKeys);
      if (!output) return undefined;
      if (output.format !== undefined && output.format !== 'mp4') return undefined;
      const inputs = {
        prompt: input.prompt,
        duration: durationAsString ? String(duration) : duration,
        [resolutionField]: input.resolution,
        aspectRatio: input.aspect_ratio,
        ...(happyhorseMode && { happyhorseMode: 't2v' }),
      };
      if (output.seed !== undefined) {
        if (!Number.isInteger(output.seed) || output.seed < 0 || output.seed > maxSeed) return undefined;
        inputs.seed = output.seed;
      }
      return { model, inputs, autoFix: false };
    },
  };
}

export function imageSpec({
  aspects,
  formats,
  pngResolution,
  maxPromptBytes = 10_000,
  supportsQuality = false,
  backgrounds,
  supportsCompression = false,
  supportsSeed = false,
}) {
  const allowedOutputKeys = new Set(['format']);
  if (supportsQuality) allowedOutputKeys.add('quality');
  if (backgrounds) allowedOutputKeys.add('background');
  if (supportsCompression) allowedOutputKeys.add('output_compression');
  if (supportsSeed) allowedOutputKeys.add('seed');

  const allowedMediaTypes = new Map(
    [...formats].map((fmt) => {
      const entry = imageFormatMediaTypes.get(fmt);
      return [entry.mediaType, entry];
    }),
  );

  return {
    kind: 'image',
    mediaType: 'image/png',
    maxBytes: maxImageBytes,
    artifactPolicy(mediaType = 'image/png') {
      const entry = allowedMediaTypes.get(mediaType) ?? imageFormatMediaTypes.get('png');
      return { mediaType: entry.mediaType, mediaAliases: entry.mediaAliases, maxBytes: maxImageBytes };
    },
    resolveMediaType(input) {
      const format = input?.output?.format ?? 'png';
      return imageFormatMediaTypes.get(format)?.mediaType ?? 'image/png';
    },
    build(model, input) {
      if (!validPrompt(input.prompt, maxPromptBytes)) return undefined;
      if (input.count !== 1 || input.preview || input.first_frame || input.source_image !== undefined || input.assets?.length) return undefined;
      if (typeof input.aspect_ratio !== 'string' || !aspects.has(input.aspect_ratio)) return undefined;
      const output = validOutputObject(input.output, allowedOutputKeys);
      if (!output) return undefined;
      const format = output.format ?? 'png';
      if (typeof format !== 'string' || !formats.has(format)) return undefined;
      const inputs = {
        prompt: input.prompt,
        aspectRatio: input.aspect_ratio,
        outputFormat: format,
        ...(format === 'png' && pngResolution && { resolution: pngResolution }),
      };
      if (output.quality !== undefined) {
        const mapped = qualityToKinovi.get(output.quality);
        if (!mapped) return undefined;
        inputs.quality = mapped;
      }
      if (output.background !== undefined) {
        if (!backgrounds.has(output.background)) return undefined;
        if (format === 'jpeg' && output.background === 'transparent') return undefined;
        inputs.background = output.background;
      }
      if (output.output_compression !== undefined) {
        if ((format !== 'jpeg' && format !== 'webp')
            || !Number.isInteger(output.output_compression)
            || output.output_compression < 0 || output.output_compression > 100) {
          return undefined;
        }
        inputs.outputCompression = output.output_compression;
      }
      if (output.seed !== undefined) {
        if (!Number.isInteger(output.seed) || output.seed < 0 || output.seed > maxUint32) return undefined;
        inputs.seed = output.seed;
      }
      return { model, inputs, autoFix: false };
    },
  };
}
