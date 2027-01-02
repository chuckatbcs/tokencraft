import { videoSpec } from '../specs.mjs';

export const minimaxH3Models = [
  ['minimax-h3-text-to-video', videoSpec({
    resolutions: new Set(['768p']),
    resolutionField: 'resolution',
    minDuration: 4,
    maxDuration: 15,
    maxSeed: null,
  })],
];
