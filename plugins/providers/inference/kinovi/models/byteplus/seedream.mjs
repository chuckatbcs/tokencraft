import { imageSpec } from '../specs.mjs';

const seedreamAspects = new Set(['1:1', '4:3', '3:4', '16:9', '9:16', '3:2', '2:3', '21:9']);

export const seedreamModels = [
  ['seedream-5.0-pro', imageSpec({
    aspects: seedreamAspects,
    pngResolution: '1k',
    formats: new Set(['png', 'jpeg']),
  })],
];
