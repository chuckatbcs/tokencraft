import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import { opendir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { fileQueueState } from '../queue-state.mjs';
import { serviceAuthorization } from '../openrouter/service-auth.mjs';

const requestId = /^req_[A-Za-z0-9]{26}$/;
const alias = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const nonpublicSuffixes = new Set(['local', 'localhost', 'internal', 'test', 'invalid', 'example', 'onion', 'arpa', 'lan', 'home', 'corp']);
const requestBytes = 16 * 1024;
const supplierBytes = 256 * 1024;
const resultTtlMs = 20 * 60_000;
const supplierTimeoutMs = 2_600;
const maxConcurrent = 4;
const maxPageBytes = 12 * 1024;
const definitiveRejection = new Set([400, 401, 402, 403, 404, 413, 422, 429]);

function origin(value) {
  const url = new URL(value);
  const loopback = url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname);
  if ((!loopback && url.origin !== 'https://api.exa.ai') || url.pathname !== '/'
      || url.search || url.hash || url.username || url.password) throw new Error('invalid Exa Search origin');
  return url.origin;
}

function publicDomain(host) {
  if (typeof host !== 'string' || host.length > 253) return false;
  const labels = host.split('.');
  const suffix = labels.at(-1);
  return labels.length >= 2 && /^[a-z]{2,63}$/.test(suffix) && !nonpublicSuffixes.has(suffix)
    && labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
}

function domainList(list, max) {
  return Array.isArray(list) && list.length <= max && list.every(publicDomain) && new Set(list).size === list.length;
}

function inputFor(job, id, model, operation, reviewed) {
  const item = job?.input?.operation;
  if (job?.version !== 1 || job.request_id !== id || job.model !== model || job.input?.kind !== 'inference'
      || item?.type !== operation || job.completion !== undefined) return undefined;
  if (operation === 'web_fetch') {
    if (Object.keys(item).some((field) => field !== 'type' && field !== 'url')) return undefined;
    const url = citation(item.url, reviewed);
    return url && url === item.url ? { url } : undefined;
  }
  const allowedFields = new Set(['type', 'query', 'max_results', 'include_domains', 'exclude_domains']);
  if (Object.keys(item).some((field) => !allowedFields.has(field))
      || typeof item.query !== 'string' || item.query !== item.query.trim() || !/\p{L}/u.test(item.query)
      || /\p{Cc}|:\/\//u.test(item.query) || Buffer.byteLength(item.query) > 800
      || !Number.isInteger(item.max_results) || item.max_results < 1 || item.max_results > 10) return undefined;
  const included = item.include_domains ?? null;
  const excluded = item.exclude_domains ?? [];
  if ((included !== null && (!domainList(included, 16) || included.length === 0))
      || !domainList(excluded, 16) || included?.some((domain) => excluded.includes(domain))) return undefined;
  return { query: item.query, limit: item.max_results, included, excluded };
}

function allowedFor(input, reviewed) {
  const included = input.included ?? [...reviewed];
  if (![...included, ...input.excluded].every((name) => reviewed.has(name))) return undefined;
  const remaining = included.filter((name) => !input.excluded.includes(name)).sort();
  return remaining.length ? remaining : undefined;
}

function citation(raw, hosts) {
  if (typeof raw !== 'string' || !raw.startsWith('https://') || Buffer.byteLength(raw) > 2048
      || /[\s\\]|\p{Cc}/u.test(raw)) return undefined;
  let url;
  try { url = new URL(raw); } catch { return undefined; }
  if (url.username || url.password || url.port || url.search || url.hash
      || raw.slice(8).split('/')[0].toLowerCase() !== url.hostname
      || !hosts.has(url.hostname) || Buffer.byteLength(url.href) > 2048) return undefined;
  return url.href;
}

function text(value, maxBytes) {
  if (typeof value !== 'string') return undefined;
  let output = '';
  let bytes = 0;
  for (const char of value.replace(/\p{Cc}/gu, ' ').trim()) {
    bytes += Buffer.byteLength(char);
    if (bytes > maxBytes) break;
    output += char;
  }
  return output.trim() || undefined;
}

function project(value, max, domains) {
  if (!Array.isArray(value?.results) || value.results.length > max) throw new Error('invalid search response');
  const hosts = new Set(domains);
  const seen = new Set();
  return { type: 'web_search', results: value.results.flatMap((item) => {
    const url = citation(item?.url, hosts);
    if (!url || seen.has(url)) return [];
    seen.add(url);
    const title = text(item.title, 256);
    const source = Array.isArray(item.highlights) ? item.highlights.slice(0, 3) : [];
    const highlights = [...new Set(source.map((highlight) => text(highlight, 512)).filter(Boolean))];
    return [{ url, ...(title && { title }), highlights }];
  }) };
}

function projectPage(value, url, domains) {
  if (!Array.isArray(value?.results) || value.results.length > 1 || !Array.isArray(value.statuses) || value.statuses.length !== 1) {
    throw new Error('invalid page response');
  }
  const [status] = value.statuses;
  const [item] = value.results;
  const result = { type: 'web_fetch', page: null };
  if (status?.status !== 'success' || status.source !== 'cached' || citation(status.id, domains) !== url
      || citation(item?.url, domains) !== url || typeof item.text !== 'string') return result;
  let bytes = 0;
  let body = '';
  let truncated = false;
  for (const char of item.text.replace(/\r\n?/g, '\n').trim()) {
    const printable = char === '\n' || char === '\t' || !/\p{Cc}/u.test(char) ? char : ' ';
    bytes += Buffer.byteLength(printable);
    if (bytes > maxPageBytes) {
      truncated = true;
      break;
    }
    body += printable;
  }
  body = body.trim();
  if (!body) return result;
  const title = text(item.title, 256);
  return { type: 'web_fetch', page: { url, ...(title && { title }), text: body, truncated, source: 'cached' } };
}

async function readJson(body, maximum) {
  if (!body) throw new Error('missing body');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.length;
    if (bytes > maximum) throw new Error('body exceeds size limit');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

function encrypt(value, key, id) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(id));
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

function decrypt(value, key, id) {
  const bytes = Buffer.from(value, 'base64');
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)).setAAD(Buffer.from(id));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
}

function send(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(Buffer.isBuffer(value) ? value : JSON.stringify(value));
}

export async function exaSearchServer({
  state, encryptionKey, token, apiKey, domains, operation = 'web_search',
  model = operation === 'web_fetch' ? 'exa-contents' : 'exa-lite', apiOrigin = 'https://api.exa.ai',
}) {
  if (!['web_search', 'web_fetch'].includes(operation)) throw new Error('configure a supported Exa operation');
  const fetchPage = operation === 'web_fetch';
  if (!alias.test(model) || !domainList(domains, 32) || domains.length === 0) {
    throw new Error('configure one exact search alias and a reviewed public DNS allowlist');
  }
  if (!/^[!-~]{8,512}$/.test(apiKey ?? '')) throw new Error('configure a valid Exa API credential');
  if (!/^[a-fA-F0-9]{64}$/.test(encryptionKey ?? '')) throw new Error('configure a 32-byte search state key');
  if (typeof state !== 'string' || !state.trim()) throw new Error('configure a private search state directory');
  const base = origin(apiOrigin);
  const authorize = serviceAuthorization(token);
  const journal = await fileQueueState(state);
  const reviewed = new Set(domains);
  const key = Buffer.from(encryptionKey, 'hex');
  const active = new Set();
  let receiving = 0;

  async function submit(id, input, approved) {
    const identity = fetchPage ? [model, input.url]
      : [model, input.query, input.limit, input.included?.slice().sort(), input.excluded.slice().sort()];
    const fingerprint = createHmac('sha256', key).update(fetchPage ? 'exa-fetch-intent-v1\0' : 'exa-search-intent-v1\0')
      .update(JSON.stringify(identity)).digest('hex');
    const replay = (record) => {
      if (record?.fingerprint !== fingerprint) return { status: 'uncertain' };
      if (record.status === 'succeeded') return { status: 'accepted', handle: id };
      return { status: record.status };
    };
    const prior = await journal.load(id);
    if (prior) return replay(prior);
    if (!approved) return { status: 'rejected' };
    if (active.has(id)) return { status: 'uncertain' };
    if (active.size >= maxConcurrent) return { status: 'unavailable', retry_after_ms: 1000 };
    active.add(id);
    const claim = { fingerprint, status: 'uncertain' };
    try {
      try {
        await journal.save(id, claim, { create: true });
      } catch (error) {
        if (error.code === 'EEXIST') return replay(await journal.load(id));
        throw error;
      }
      const response = await fetch(new URL(fetchPage ? '/contents' : '/search', base), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(supplierTimeoutMs),
        headers: { 'x-api-key': apiKey, 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify(fetchPage ? { urls: [input.url], maxAgeHours: -1, text: { maxCharacters: maxPageBytes + 1 } }
          : { query: input.query, type: 'lite', numResults: input.limit, moderation: true,
          includeDomains: approved, contents: { highlights: true } }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (!definitiveRejection.has(response.status)) return { status: 'uncertain' };
        await journal.save(id, { ...claim, status: 'rejected' });
        return { status: 'rejected' };
      }
      if (response.headers.get('content-type')?.split(';')[0].trim() !== 'application/json') {
        await response.body?.cancel();
        return { status: 'uncertain' };
      }
      const upstream = await readJson(response.body, supplierBytes);
      const result = fetchPage ? projectPage(upstream, input.url, reviewed) : project(upstream, input.limit, approved);
      await journal.save(id, { ...claim, status: 'succeeded',
        result: { expires: Date.now() + resultTtlMs, encrypted: encrypt(JSON.stringify(result), key, id) } });
      return { status: 'accepted', handle: id };
    } catch {
      return { status: 'uncertain' };
    } finally {
      active.delete(id);
    }
  }

  let sweeping = false;
  const sweep = setInterval(async () => {
    if (sweeping) return;
    sweeping = true;
    try {
      for await (const entry of await opendir(state)) {
        const id = entry.name.endsWith('.json') ? entry.name.slice(0, -5) : '';
        if (!entry.isFile() || !requestId.test(id) || active.has(id)) continue;
        const record = await journal.load(id);
        if (record?.result && record.result.expires <= Date.now()) {
          await journal.save(id, { fingerprint: record.fingerprint, status: record.status });
        }
      }
    } catch {
      // The read path still enforces expiry when cleanup storage is unavailable.
    } finally { sweeping = false; }
  }, 30_000).unref();

  const server = createServer({ requestTimeout: 8_000, headersTimeout: 5_000 }, async (request, response) => {
    try {
      if (!authorize(request) || request.headers['x-tokencraft-upstream-key'] !== undefined) {
        return send(response, 401, { error: 'unauthorized' });
      }
      if (request.method === 'POST' && request.url === '/v1/jobs') {
        const keys = request.headersDistinct['idempotency-key'];
        if (keys?.length !== 1 || !requestId.test(keys[0])) return send(response, 400, { error: 'invalid search job' });
        const [id] = keys;
        const reply = (outcome) => send(response, 200, { version: 1, request_id: id, outcome });
        if (receiving >= maxConcurrent) return reply({ status: 'unavailable', retry_after_ms: 1000 });
        let job;
        receiving += 1;
        try { job = await readJson(request, requestBytes); }
        catch { return reply({ status: 'rejected' }); }
        finally { receiving -= 1; }
        const input = inputFor(job, id, model, operation, reviewed);
        if (!input) return reply({ status: 'rejected' });
        return reply(await submit(id, input, fetchPage || allowedFor(input, reviewed)));
      }
      const lookup = /^\/v1\/jobs\/by-request\/(req_[A-Za-z0-9]{26})$/.exec(request.url ?? '');
      if (request.method === 'GET' && lookup) {
        const [, id] = lookup;
        if ((await journal.load(id))?.status !== 'succeeded') return send(response, 404, { error: 'search receipt unavailable' });
        return send(response, 200, { version: 1, request_id: id, handle: id });
      }
      const route = /^\/v1\/jobs\/(req_[A-Za-z0-9]{26})(\/artifacts\/0)?$/.exec(request.url ?? '');
      if (request.method !== 'GET' || !route) return send(response, 404, { error: 'unknown endpoint' });
      const [, id, artifact] = route;
      const record = await journal.load(id);
      if (record?.status !== 'succeeded') return send(response, 404, { error: 'search receipt unavailable' });
      if (!artifact) return send(response, 200, { version: 1, handle: id, status: 'succeeded' });
      if (!record.result || record.result.expires <= Date.now()) return send(response, 410, { error: 'provider_artifact_expired' });
      return send(response, 200, decrypt(record.result.encrypted, key, id));
    } catch {
      if (response.headersSent) return response.destroy();
      return send(response, 502, { error: 'search connector unavailable' });
    }
  });
  server.once('close', () => clearInterval(sweep));
  return server;
}
