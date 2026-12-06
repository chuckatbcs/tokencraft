import { exaSearchServer } from './provider.mjs';

const operation = process.env.TOKENCRAFT_EXA_OPERATION ?? 'web_search';
const fetchPage = operation === 'web_fetch';
const configuration = fetchPage ? 'TOKENCRAFT_EXA_FETCH' : 'TOKENCRAFT_EXA_SEARCH';
const server = await exaSearchServer({
  operation,
  state: process.env[`${configuration}_STATE`],
  encryptionKey: process.env[`${configuration}_STATE_KEY`],
  token: fetchPage ? process.env.TOKENCRAFT_CONNECTOR_TOKEN_EXA_FETCH : process.env.TOKENCRAFT_CONNECTOR_TOKEN_EXA_SEARCH,
  apiKey: process.env.EXA_API_KEY,
  model: process.env[`${configuration}_ALIAS`],
  domains: (process.env[`${configuration}_DOMAINS`] ?? '').split(',').map((domain) => domain.trim()),
  apiOrigin: process.env[`${configuration}_API_ORIGIN`],
});
server.listen(Number(process.env.PORT ?? (fetchPage ? '4028' : '4027')), '127.0.0.1');
