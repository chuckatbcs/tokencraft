export const schnellModel = 'fal-ai/flux/schnell';
export const legacyModel = 'fal-ai/flux/dev';
export const imageEditModel = 'fal-ai/flux-general/image-to-image';
export const maskedEditModel = 'fal-ai/flux-pro/v1/fill';
export const gptImageModel = 'fal-ai/gpt-image-1.5';
export const recraftVectorModel = 'fal-ai/recraft/v4.1/text-to-vector';
export const wan26TextToVideoModel = 'wan/v2.6/text-to-video';
export const imageEditSourceLimit = 2 * 1024 * 1024;
export const imagePromptByteLimit = 4_000;

const sizes = new Map([
  ['1:1', [1024, 1024]],
  ['4:3', [1024, 768]],
  ['3:4', [768, 1024]],
  ['16:9', [1024, 576]],
  ['9:16', [576, 1024]],
]);
const mediaLimit = 8 * 1024 * 1024;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const videoStyles = ['anime', '3d_animation', 'clay', 'comic', 'cyberpunk'];
const gptImageSizes = new Map([
  ['1:1', [1024, 1024]], ['3:2', [1536, 1024]], ['2:3', [1024, 1536]],
]);

export function validVideoSeed(value) {
  return Number.isInteger(value) && value >= 0 && value <= 0xffffffff;
}

function pngInput(value) {
  const encoded = value?.data_base64;
  if (value?.media_type !== 'image/png' || typeof encoded !== 'string'
      || encoded.length > Math.ceil(imageEditSourceLimit / 3) * 4) return;
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length < 24 || bytes.length > imageEditSourceLimit || bytes.toString('base64') !== encoded
      || !bytes.subarray(0, pngSignature.length).equals(pngSignature)
      || bytes.toString('ascii', 12, 16) !== 'IHDR') return;
  return { url: `data:image/png;base64,${encoded}`, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
}

function imageOptions({ prompt, count, aspect_ratio: aspect, output = {}, assets = [] }) {
  const size = sizes.get(aspect);
  if (!size || Buffer.byteLength(prompt) > imagePromptByteLimit || !Number.isInteger(count) || count < 1 || count > 4
      || assets.length !== 0 || Object.keys(output).some((key) => !['format', 'dimensions'].includes(key))
      || (output.format !== undefined && output.format !== 'png')) return;
  const [width, height] = output.dimensions ? [output.dimensions.width, output.dimensions.height] : size;
  if (![width, height].every((edge) => Number.isInteger(edge) && edge > 0 && edge <= 2048)
      || width * size[1] !== height * size[0]) return;
  return { prompt, image_size: { width, height }, num_images: count, output_format: 'png',
    enable_safety_checker: true };
}

function imageFiles(result) {
  const images = result?.images;
  return Array.isArray(images) && images.length <= 4 ? images.map((item) => item?.url) : [];
}

export const models = new Map([
  [recraftVectorModel, {
    kind: 'image', statusPath: 'fal-ai/recraft', mediaType: 'image/svg+xml', maxBytes: imageEditSourceLimit,
    input({ prompt, count, aspect_ratio: aspect, output = {}, assets = [], preview }) {
      const size = sizes.get(aspect);
      if (!size || count !== 1 || assets.length || preview || Buffer.byteLength(prompt) > imagePromptByteLimit
          || output.format !== 'svg' || Object.keys(output).some((key) => key !== 'format')) return;
      const [width, height] = size;
      return { prompt, image_size: { width, height }, enable_safety_checker: true };
    },
    files(result) {
      const images = result?.images;
      if (!Array.isArray(images) || images.length !== 1) return [];
      const image = images[0];
      return image?.content_type === undefined || image.content_type === 'image/svg+xml' ? [image?.url] : [];
    },
  }],
  [gptImageModel, {
    kind: 'image', statusPath: gptImageModel, mediaType: 'image/png', maxBytes: imageEditSourceLimit,
    input({ prompt, count, aspect_ratio: aspect, output = {}, assets = [] }) {
      const size = gptImageSizes.get(aspect);
      if (!size || count !== 1 || assets.length || Buffer.byteLength(prompt) > imagePromptByteLimit
          || Object.keys(output).some((key) => !['format', 'dimensions', 'background'].includes(key))
          || (output.format !== undefined && output.format !== 'png')
          || (output.background !== undefined && !['transparent', 'opaque'].includes(output.background))) return;
      const [width, height] = size;
      if (output.dimensions && (output.dimensions.width !== width || output.dimensions.height !== height)) return;
      return {
        prompt, image_size: `${width}x${height}`, quality: 'low', output_format: 'png',
        ...(output.background === undefined ? {} : { background: output.background }),
      };
    },
    files: imageFiles,
  }],
  [schnellModel, {
    kind: 'image',
    statusPath: 'fal-ai/flux',
    mediaType: 'image/png',
    maxBytes: 2 * 1024 * 1024,
    input(job) {
      const options = imageOptions(job);
      const dimensions = job.output?.dimensions;
      if (!options || job.count !== 1 || job.aspect_ratio !== '1:1'
          || (dimensions && (dimensions.width !== 512 || dimensions.height !== 512))) return;
      return { ...options, image_size: { width: 512, height: 512 }, num_inference_steps: 4 };
    },
    files: imageFiles,
  }],
  [legacyModel, {
    kind: 'image',
    statusPath: 'fal-ai/flux',
    mediaType: 'image/png',
    maxBytes: 2 * 1024 * 1024,
    input: imageOptions,
    files: imageFiles,
  }],
  [imageEditModel, {
    kind: 'image_edit',
    statusPath: 'fal-ai/flux-general',
    mediaType: 'image/png',
    maxBytes: imageEditSourceLimit,
    input(edit) {
      const options = imageOptions(edit);
      const source = pngInput(edit.source_image);
      if (!options || !source) return;
      return { ...options, image_url: source.url };
    },
    files: imageFiles,
  }],
  [maskedEditModel, {
    kind: 'image_edit', statusPath: 'fal-ai/flux-pro', mediaType: 'image/png', maxBytes: imageEditSourceLimit,
    input({ prompt, count, aspect_ratio: aspect, source_image: source, assets = [], output = {} }) {
      const image = pngInput(source);
      const [candidate] = assets;
      const mask = candidate?.kind === 'mask' && pngInput(candidate);
      if (!image || !mask || assets.length !== 1 || count !== 1 || aspect !== '1:1'
          || image.width !== 1024 || image.height !== 1024 || mask.width !== image.width || mask.height !== image.height
          || Object.keys(output).some((key) => !['format', 'dimensions'].includes(key))
          || (output.format !== undefined && output.format !== 'png')
          || (output.dimensions && (output.dimensions.width !== image.width || output.dimensions.height !== image.height))) return;
      return { prompt, image_url: image.url, mask_url: mask.url, num_images: 1, output_format: 'png', safety_tolerance: '2' };
    },
    files: imageFiles,
  }],
  [wan26TextToVideoModel, {
    kind: 'video', statusPath: 'wan/v2.6', mediaType: 'video/mp4', maxBytes: mediaLimit,
    reportsSeed: true,
    input({ prompt, duration_seconds: duration, aspect_ratio: aspect, resolution, assets = [], first_frame, output = {} }) {
      if (Array.from(prompt).length > 1500 || ![5, 10, 15].includes(duration)
          || !['16:9', '9:16', '1:1', '4:3', '3:4'].includes(aspect) || !['720p', '1080p'].includes(resolution)
          || assets.length || first_frame !== undefined || Object.keys(output).some((key) => !['format', 'dimensions', 'seed'].includes(key))
          || (output.format !== undefined && output.format !== 'mp4')
          || (output.seed !== undefined && !validVideoSeed(output.seed))) return;
      if (output.dimensions) {
        const [width, height] = aspect.split(':').map(Number);
        const edge = Number.parseInt(resolution, 10);
        if (output.dimensions.width !== Math.floor(edge * width / Math.min(width, height) / 2) * 2
            || output.dimensions.height !== Math.floor(edge * height / Math.min(width, height) / 2) * 2) return;
      }
      return { prompt, duration: String(duration), aspect_ratio: aspect, resolution,
        enable_prompt_expansion: false, multi_shots: false, enable_safety_checker: true,
        ...(output.seed !== undefined && { seed: output.seed }) };
    },
    files: (result) => [result?.video?.url],
  }],
  ['fal-ai/pixverse/v6/text-to-video', {
    kind: 'video',
    statusPath: 'fal-ai/pixverse',
    mediaType: 'video/mp4',
    maxBytes: mediaLimit,
    input({ prompt, duration_seconds: duration, aspect_ratio: aspect, resolution, assets = [] }) {
      if (duration !== 5 || aspect !== '16:9' || resolution !== '720p' || Buffer.byteLength(prompt) > 2048 || assets.length) return;
      return { prompt, duration, aspect_ratio: aspect, resolution, enable_safety_checker: true };
    },
    files: (result) => [result?.video?.url],
  }],
  ['fal-ai/pixverse/v6/image-to-video', {
    kind: 'video',
    statusPath: 'fal-ai/pixverse',
    mediaType: 'video/mp4',
    maxBytes: mediaLimit,
    input({ prompt, duration_seconds: duration, aspect_ratio: aspect, resolution, first_frame: frame, output = {}, assets = [] }) {
      const first = pngInput(frame);
      if (duration !== 5 || aspect !== '16:9' || resolution !== '720p' || Buffer.byteLength(prompt) > 2048
          || !first || assets.length
          || Object.keys(output).some((key) => !['format', 'style'].includes(key))
          || (output.format !== undefined && output.format !== 'mp4')
          || (output.style !== undefined && !videoStyles.includes(output.style))) return;
      return { prompt, duration, resolution, image_url: first.url,
        ...(output.style === undefined ? {} : { style: output.style }), enable_safety_checker: true };
    },
    files: (result) => [result?.video?.url],
  }],
  ['fal-ai/pixverse/v6/transition', {
    kind: 'video', statusPath: 'fal-ai/pixverse', mediaType: 'video/mp4', maxBytes: mediaLimit,
    input({ prompt, duration_seconds: duration, aspect_ratio: aspect, resolution, first_frame: frame, output = {}, assets = [] }) {
      const first = pngInput(frame);
      const [end] = assets;
      const last = end?.kind === 'last_frame' && pngInput(end);
      if (duration !== 5 || aspect !== '16:9' || resolution !== '720p' || Buffer.byteLength(prompt) > 2048
          || !first || !last || assets.length !== 1
          || Object.keys(output).some((key) => !['format', 'style'].includes(key))
          || (output.format !== undefined && output.format !== 'mp4')
          || (output.style !== undefined && !videoStyles.includes(output.style))) return;
      return { prompt, duration, resolution, aspect_ratio: aspect, first_image_url: first.url, end_image_url: last.url,
        ...(output.style === undefined ? {} : { style: output.style }), enable_safety_checker: true };
    },
    files: (result) => [result?.video?.url],
  }],
  ['fal-ai/stable-audio-25/text-to-audio', {
    kind: 'audio',
    statusPath: 'fal-ai/stable-audio-25',
    mediaType: 'audio/wav',
    mediaAliases: ['audio/x-wav', 'audio/wave'],
    maxBytes: mediaLimit,
    input({ prompt, duration_seconds: duration, format, assets = [] }) {
      if (![5, 10].includes(duration) || format !== 'wav' || Buffer.byteLength(prompt) > 2048 || assets.length) return;
      return { prompt, seconds_total: duration, enable_safety_checker: true };
    },
    // fal documents a File object and also shows a bare URL in its example.
    files: (result) => [typeof result?.audio === 'string' ? result.audio : result?.audio?.url],
  }],
  ['fal-ai/meshy/v6/text-to-3d', {
    kind: 'mesh',
    statusPath: 'fal-ai/meshy',
    mediaType: 'model/gltf-binary',
    maxBytes: mediaLimit,
    input({ prompt, format, assets = [] }) {
      if (format !== 'glb' || [...prompt].length > 600 || assets.length) return;
      return { prompt, mode: 'preview', should_remesh: true, target_polycount: 10_000, enable_safety_checker: true };
    },
    files: (result) => [result?.model_glb?.url],
  }],
]);

function squareImage(statusPath, options, edge) {
  return {
    kind: 'image', statusPath, mediaType: 'image/png', maxBytes: imageEditSourceLimit,
    input({ prompt, count, aspect_ratio: aspect, output = {}, assets = [] }) {
      if (count !== 1 || aspect !== '1:1' || assets.length || Buffer.byteLength(prompt) > imagePromptByteLimit
          || Object.keys(output).some((key) => !['format', 'dimensions'].includes(key))
          || (output.format && output.format !== 'png')
          || (output.dimensions && (output.dimensions.width !== edge || output.dimensions.height !== edge))) return;
      return { prompt, num_images: 1, output_format: 'png', ...options };
    },
    files: imageFiles,
  };
}

models.set('fal-ai/flux-pro/v1.1', squareImage('fal-ai/flux-pro', {
  image_size: { width: 512, height: 512 }, safety_tolerance: '2',
}, 512));
models.set('fal-ai/nano-banana', squareImage('fal-ai/nano-banana', { aspect_ratio: '1:1' }));
models.set('fal-ai/nano-banana-2', squareImage('fal-ai/nano-banana-2', { aspect_ratio: '1:1', resolution: '1K' }));
models.set('fal-ai/nano-banana-pro', squareImage('fal-ai/nano-banana-pro', { aspect_ratio: '1:1', resolution: '1K' }));

for (const [endpoint, statusPath] of [
  ['fal-ai/veo3', 'fal-ai/veo3'],
  ['fal-ai/veo3/fast', 'fal-ai/veo3'],
  ['fal-ai/veo3.1', 'fal-ai/veo3.1'],
  ['fal-ai/veo3.1/fast', 'fal-ai/veo3.1'],
]) {
  models.set(endpoint, {
    kind: 'video', statusPath, mediaType: 'video/mp4', maxBytes: mediaLimit,
    input({ prompt, duration_seconds: duration, aspect_ratio: aspect, resolution, assets = [], first_frame: first }) {
      if (duration !== 4 || aspect !== '16:9' || resolution !== '720p'
          || assets.length || first || Buffer.byteLength(prompt) > 2048) return;
      return { prompt, duration: '4s', aspect_ratio: aspect, resolution, generate_audio: true };
    },
    files: (result) => [result?.video?.url],
  });
}
