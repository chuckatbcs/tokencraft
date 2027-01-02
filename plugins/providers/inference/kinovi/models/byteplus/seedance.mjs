import { videoSpec } from '../specs.mjs';

export const legacyModel = 'seedance-20';

// Kinovi documents duration as an integer from 4 to 15 for Seedance 2.0, Fast, and Mini,
// and from 4 to 30 for Seedance 2.5.
const seedance20Duration = { minDuration: 4, maxDuration: 15 };

export const seedanceModels = [
  [legacyModel, videoSpec({ ...seedance20Duration, durationAsString: true, resolutions: new Set(['480p', '720p', '1080p']) })],
  ['seedance2-fast', videoSpec({ ...seedance20Duration, resolutions: new Set(['480p', '720p']) })],
  ['seedance2.0-mini', videoSpec({ ...seedance20Duration, resolutions: new Set(['480p', '720p']) })],
  ['seedance2-5', videoSpec({ minDuration: 4, maxDuration: 30, maxPromptBytes: 30_000, resolutions: new Set(['480p', '720p', '1080p']) })],
];
