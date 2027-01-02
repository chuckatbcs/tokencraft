import { happyhorseModels } from './models/alibaba/happyhorse.mjs';
import { wanModels } from './models/alibaba/wan.mjs';
import { legacyModel, seedanceModels } from './models/byteplus/seedance.mjs';
import { seedreamModels } from './models/byteplus/seedream.mjs';
import { minimaxH3Models } from './models/minimax/minimax-h3.mjs';
import { gptImageModels } from './models/openai/gpt-image.mjs';
import { maxImageBytes, maxVideoBytes } from './models/specs.mjs';

export { legacyModel, maxImageBytes, maxVideoBytes };

// Pinned models verified against Kinovi get_model_params and TokenCraft connector.rs/artifacts.rs limits.
export const models = new Map([
  ...seedanceModels,
  ...seedreamModels,
  ...wanModels,
  ...happyhorseModels,
  ...minimaxH3Models,
  ...gptImageModels,
]);
