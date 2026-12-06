import { openAiBatchServer } from './provider.mjs';

const server = await openAiBatchServer({
  state: process.env.TOKENCRAFT_OPENAI_BATCH_STATE,
  token: process.env.TOKENCRAFT_OPENAI_BATCH_TOKEN,
  apiKey: process.env.OPENAI_BATCH_API_KEY,
  models: (process.env.OPENAI_BATCH_MODELS ?? '').split(',').map((model) => model.trim()).filter(Boolean),
  apiOrigin: process.env.OPENAI_BATCH_API_ORIGIN,
});
server.listen(Number(process.env.PORT ?? '4024'), '127.0.0.1');
