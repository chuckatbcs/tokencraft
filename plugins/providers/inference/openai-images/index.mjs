import { openAiImageServer } from './provider.mjs';

const models = (value = '') => value.split(',').map((model) => model.trim()).filter(Boolean);

const server = await openAiImageServer({
  state: process.env.TOKENCRAFT_OPENAI_IMAGE_STATE,
  encryptionKey: process.env.TOKENCRAFT_OPENAI_IMAGE_STATE_KEY,
  token: process.env.TOKENCRAFT_OPENAI_IMAGE_TOKEN,
  apiKey: process.env.OPENAI_IMAGE_API_KEY,
  models: models(process.env.OPENAI_IMAGE_MODELS),
  editModels: models(process.env.OPENAI_IMAGE_EDIT_MODELS),
  gifModels: models(process.env.OPENAI_IMAGE_GIF_MODELS),
  apiOrigin: process.env.OPENAI_IMAGE_API_ORIGIN,
});
server.listen(Number(process.env.PORT ?? '4025'), '127.0.0.1');
