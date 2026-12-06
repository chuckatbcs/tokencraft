import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { fileQueueState } from '../queue-state.mjs';
import { serviceAuthorization } from '../openrouter/service-auth.mjs';

const endpoint = '/v1/chat/completions';
const modelId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const requestId = /^req_[A-Za-z0-9]{26}$/;
const customId = /^[A-Za-z0-9._:-]{1,64}$/;
const batchId = /^batch_[A-Za-z0-9_-]{1,100}$/;
const fileId = /^file[-_][A-Za-z0-9_-]{1,100}$/;
const terminal = new Set(['completed', 'failed', 'expired', 'cancelled']);
const pending = new Set(['validating', 'in_progress', 'finalizing', 'cancelling']);
const finishReasons = new Set(['stop', 'length', 'content_filter']);
const safeRejection = new Set([400, 401, 403, 404, 413, 422]);
const limit = 4 * 1024 * 1024;

function origin(value) {
  const base = new URL(value);
  const loopback = base.protocol === 'http:' && (base.hostname === '127.0.0.1' || base.hostname === '[::1]');
  if ((!loopback && base.origin !== 'https://api.openai.com') || base.pathname !== '/'
      || base.search || base.hash || base.username || base.password) throw new Error('invalid OpenAI Batch origin');
  return base.origin;
}

async function readText(body, maxBytes) {
  if (!body) throw new Error('missing body');
  const chunks = [];
  let bytes = 0;
  for await (const chunk of body) {
    bytes += chunk.length;
    if (bytes > maxBytes) throw new Error('body exceeds size limit');
    chunks.push(chunk);
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
}

async function json(response, maxBytes = 64 * 1024) {
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error('upstream response unavailable');
  }
  return JSON.parse(await readText(response.body, maxBytes));
}

function validRows(rows) {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 32) return false;
  if (!rows.every((row) => row && typeof row.custom_id === 'string' && customId.test(row.custom_id)
    && typeof row.prompt === 'string' && row.prompt.trim() && !row.prompt.includes('\0')
    && Buffer.byteLength(row.prompt) <= 4096 && Number.isInteger(row.max_output_tokens)
    && row.max_output_tokens >= 1 && row.max_output_tokens <= 4096)) return false;
  return new Set(rows.map((row) => row.custom_id)).size === rows.length
    && rows.reduce((sum, row) => sum + Buffer.byteLength(row.prompt) + 8 + row.max_output_tokens, 0) <= 128 * 1024;
}

function jobPayload(job, allowed, key) {
  const rows = job?.input?.operation?.rows;
  if (job?.version !== 1 || !requestId.test(job.request_id ?? '') || key !== job.request_id
      || !allowed.has(job.model) || job.input?.kind !== 'inference' || job.input.operation?.type !== 'chat_batch'
      || job.completion !== undefined || !validRows(rows)) return undefined;
  return rows;
}

function acceptedBatch(value, job) {
  return typeof value?.id === 'string' && batchId.test(value.id) && value.input_file_id === job.file
    && value.endpoint === endpoint && value.metadata?.tokencraft_request_id === job.id;
}

function normalizedRow(row, model) {
  if (row.error?.code === 'batch_expired') return { status: 'expired' };
  if (row.error?.code === 'batch_cancelled' || row.error?.code === 'batch_canceled') return { status: 'canceled' };
  const response = row.response;
  if (row.error || !response || !Number.isInteger(response.status_code)) {
    return { status: 'failed', code: 'provider_failed' };
  }
  if (response.status_code !== 200) {
    return { status: 'failed', code: response.status_code < 500 ? 'provider_rejected' : 'provider_failed' };
  }
  const choice = response.body?.choices?.[0];
  const text = choice?.message?.content ?? (choice?.finish_reason === 'content_filter' ? '' : null);
  if (response.body?.model !== model || response.body?.choices?.length !== 1
      || choice?.message?.role !== 'assistant' || choice.message.tool_calls?.length
      || typeof text !== 'string' || text.includes('\0') || Buffer.byteLength(text) > 32 * 1024
      || Buffer.byteLength(JSON.stringify(text)) > 120 * 1024
      || !finishReasons.has(choice.finish_reason)) return { status: 'failed', code: 'result_unavailable' };
  return { status: 'succeeded', text, finish_reason: choice.finish_reason };
}

function send(response, status, body) {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  response.end(JSON.stringify(body));
}

export async function openAiBatchServer({
  state, token, apiKey, models, apiOrigin = 'https://api.openai.com',
}) {
  const allowed = new Set(models);
  if (!allowed.size || [...allowed].some((model) => !modelId.test(model))) throw new Error('configure exact OpenAI Batch model IDs');
  if (!apiKey?.trim() || /[\r\n]/.test(apiKey)) throw new Error('configure the OpenAI Batch credential');
  const base = origin(apiOrigin);
  const authorize = serviceAuthorization(token);
  const { load, save } = await fileQueueState(state);

  const call = (path, init) => fetch(new URL(path, base), {
    ...init, redirect: 'error', signal: AbortSignal.timeout(4_000),
    headers: { authorization: `Bearer ${apiKey}`, ...init?.headers },
  });

  async function submit(job, rows) {
    const id = job.request_id;
    const data = rows.map((row) => JSON.stringify({
      custom_id: row.custom_id, method: 'POST', url: endpoint,
      body: { model: job.model, messages: [{ role: 'user', content: row.prompt }],
        max_completion_tokens: row.max_output_tokens, store: false },
    })).join('\n') + '\n';
    const fingerprint = createHash('sha256').update(data).digest('hex');
    const intent = { id, model: job.model, fingerprint, rows: rows.map((row) => row.custom_id) };
    try {
      // Claim before any supplier operation. The filesystem journal survives process
      // restarts and creation of the same intent only succeeds in a single replica.
      await save(id, intent, { create: true });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const prior = await load(id);
      return prior?.fingerprint === fingerprint && prior.model === job.model
        ? prior.batch ? { status: 'accepted', handle: id } : { status: prior.status ?? 'uncertain' }
        : { status: 'uncertain' };
    }

    const form = new FormData();
    form.set('purpose', 'batch');
    form.set('file', new Blob([data], { type: 'application/jsonl' }), 'input.jsonl');
    const file = await call('/v1/files', { method: 'POST', body: form });
    if (!file.ok && safeRejection.has(file.status)) {
      await file.body?.cancel();
      await save(id, { ...intent, status: 'rejected' });
      return { status: 'rejected' };
    }
    const uploaded = await json(file);
    if (typeof uploaded?.id !== 'string' || !fileId.test(uploaded.id) || uploaded.purpose !== 'batch') {
      return { status: 'uncertain' };
    }
    const staged = { ...intent, file: uploaded.id };
    await save(id, staged);
    const response = await call('/v1/batches', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input_file_id: staged.file, endpoint, completion_window: '24h',
        metadata: { tokencraft_request_id: id } }),
    });
    if (!response.ok && safeRejection.has(response.status)) {
      await response.body?.cancel();
      await save(id, { ...staged, status: 'rejected' });
      return { status: 'rejected' };
    }
    const batch = await json(response);
    if (!acceptedBatch(batch, staged)) return { status: 'uncertain' };
    await save(id, { ...staged, batch: batch.id });
    return { status: 'accepted', handle: id };
  }

  async function recover(id) {
    const record = await load(id);
    if (record?.batch || !record?.file || record.status === 'rejected') return record;
    // Reconcile against bounded recent supplier receipts. Only the exact opaque
    // gateway ID plus the issued input file may resolve an uncertain send.
    const list = await json(await call('/v1/batches?limit=100'), 512 * 1024);
    const matching = Array.isArray(list?.data) ? list.data.filter((batch) => acceptedBatch(batch, record)) : [];
    if (matching.length !== 1) return record;
    const recovered = { ...record, batch: matching[0].id };
    await save(id, recovered);
    return recovered;
  }

  async function result(record, batch) {
    const results = new Map();
    const known = new Set(record.rows);
    const files = new Set([batch.output_file_id, batch.error_file_id].filter((value) => value != null));
    const downloads = await Promise.all([...files].map(async (file) => {
      if (typeof file !== 'string' || !fileId.test(file)) throw new Error('invalid result file');
      const response = await call(`/v1/files/${file}/content`);
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error('result file unavailable');
      }
      return readText(response.body, limit);
    }));
    for (const data of downloads) {
      for (const line of data.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const row = JSON.parse(line);
        if (!known.has(row?.custom_id) || results.has(row.custom_id)) throw new Error('result row identity mismatch');
        results.set(row.custom_id, normalizedRow(row, record.model));
      }
    }
    const absent = batch.status === 'expired' ? { status: 'expired' }
      : batch.status === 'cancelled' ? { status: 'canceled' }
      : { status: 'failed', code: batch.status === 'failed' ? 'provider_rejected' : 'result_unavailable' };
    return { type: 'chat_batch', rows: record.rows.map((custom_id) => ({
      custom_id, ...(results.get(custom_id) ?? absent),
    })) };
  }

  return createServer({ requestTimeout: 12_000, headersTimeout: 8_000 }, async (request, response) => {
    try {
      if (!authorize(request) || request.headers['x-tokencraft-upstream-key']) {
        return send(response, 401, { error: 'unauthorized' });
      }
      if (request.method === 'POST' && request.url === '/v1/jobs') {
        const job = JSON.parse(await readText(request, 1024 * 1024));
        const rows = jobPayload(job, allowed, request.headers['idempotency-key']);
        if (!rows) return send(response, 400, { error: 'invalid batch submission' });
        const outcome = await submit(job, rows).catch(() => ({ status: 'uncertain' }));
        return send(response, 200, { version: 1, request_id: job.request_id, outcome });
      }

      const lookup = /^\/v1\/jobs\/by-request\/(req_[A-Za-z0-9]{26})$/.exec(request.url ?? '');
      if (request.method === 'GET' && lookup) {
        const [_, id] = lookup;
        const record = await recover(id);
        if (!record?.batch) return send(response, 404, { error: 'unknown job' });
        return send(response, 200, { version: 1, request_id: id, handle: id,
          ...(request.headers['x-tokencraft-billing-receipt'] === '1' && { provider_request_id: record.batch }),
        });
      }

      const found = /^\/v1\/jobs\/(req_[A-Za-z0-9]{26})(\/artifacts\/0)?$/.exec(request.url ?? '');
      if (request.method !== 'GET' || !found) return send(response, 404, { error: 'unknown endpoint' });
      const [_, id, artifact] = found;
      const record = await load(id);
      if (!record?.batch || !batchId.test(record.batch)) return send(response, 404, { error: 'unknown job' });
      const batch = await json(await call(`/v1/batches/${record.batch}`));
      if (!acceptedBatch(batch, record) || batch.id !== record.batch
          || (!terminal.has(batch.status) && !pending.has(batch.status))) throw new Error('batch status unavailable');
      if (!artifact) return send(response, 200, { version: 1, handle: id, status: terminal.has(batch.status) ? 'succeeded' : 'running' });
      if (!terminal.has(batch.status)) return send(response, 404, { error: 'result not ready' });
      return send(response, 200, await result(record, batch));
    } catch {
      if (response.headersSent) response.destroy();
      else send(response, 502, { error: 'OpenAI batch operation unavailable' });
    }
  });
}
