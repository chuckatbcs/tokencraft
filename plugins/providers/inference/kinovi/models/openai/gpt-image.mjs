import { imageSpec } from '../specs.mjs';

const gptImage2Aspects = new Set(['1:1', '4:3', '3:4', '16:9', '9:16']);
const gptImage25Aspects = new Set(['1:1', '4:3', '3:4', '3:2', '2:3', '16:9', '9:16']);

const gptImage25Spec = imageSpec({
  aspects: gptImage25Aspects,
  formats: new Set(['png', 'jpeg', 'webp']),
  supportsQuality: true,
  backgrounds: new Set(['opaque', 'transparent']),
  supportsCompression: true,
  supportsSeed: true,
});

export const gptImageModels = [
  ['gpt-image-2', imageSpec({
    aspects: gptImage2Aspects,
    formats: new Set(['png', 'jpeg', 'webp']),
    supportsQuality: true,
    backgrounds: new Set(['opaque']),
    supportsCompression: true,
    supportsSeed: true,
  })],
  ['gpt-image-2.5-flare', gptImage25Spec],
  ['gpt-image-2.5-sunburst', gptImage25Spec],
];
