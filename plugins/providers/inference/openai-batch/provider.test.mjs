import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { openAiBatchServer } from './provider.mjs';

const token = 'a'.repeat(64);
const apiKey = 'synthetic-openai-key';
const model = 'fixture-model-2026-12-06';
const id = `req_${'1'.repeat(26)}`;
const inputRows = [
  { custom_id: 'document-1', prompt: 'Do not persist this fixture prompt.', max_output_tokens: 24 },
  { custom_id: 'document-2', prompt: 'Synthetic second row.', max_output_tokens: 15 },
];

function respond(res, body, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  server.close();
  await once(server, 'close');
}

async function lab(run, { interrupted = false } = {}) {
  const state = await mkdtemp(join(tmpdir(), 'tokencraft-openai-batch-'));
  let uploaded = 0;
  let created = 0;
  let lookedUp = 0;
  let batch;
  let badResult = false;
  const vendor = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${apiKey}`);
    if (req.url === '/v1/files' && req.method === 'POST') {
      uploaded++;
      const request = new Request('http://localhost/v1/files', {
        method: 'POST', headers: req.headers, body: req, duplex: 'half',
      });
      const form = await request.formData();
      assert.equal(form.get('purpose'), 'batch');
      const data = await form.get('file').text();
      assert.ok(data.endsWith('\n'));
      assert.deepEqual(data.trimEnd().split('\n').map(JSON.parse), inputRows.map((row) => ({
        custom_id: row.custom_id, method: 'POST', url: '/v1/chat/completions',
        body: { model, messages: [{ role: 'user', content: row.prompt }], max_completion_tokens: row.max_output_tokens, store: false },
      })));
      return respond(res, { id: 'file-input', purpose: 'batch' });
    }
    if (req.url === '/v1/batches' && req.method === 'POST') {
      created++;
      let body = '';
      for await (const chunk of req) body += chunk;
      const terms = JSON.parse(body);
      assert.deepEqual(terms, { input_file_id: 'file-input', endpoint: '/v1/chat/completions', completion_window: '24h',
        metadata: { tokencraft_request_id: id } });
      batch = { id: 'batch_supplier', status: 'completed', ...terms, output_file_id: 'file-output', error_file_id: 'file-errors' };
      if (interrupted) return res.destroy();
      return respond(res, batch);
    }
    if (req.url === '/v1/batches?limit=100') {
      lookedUp++;
      return respond(res, { data: [{ ...batch, input_file_id: 'file-neighbor' }, batch] });
    }
    if (req.url === '/v1/batches/batch_supplier') return respond(res, batch);
    if (req.url === '/v1/files/file-output/content') {
      return res.end(JSON.stringify({ custom_id: badResult ? 'foreign-row' : 'document-2', response: {
        status_code: 200, body: { model, choices: [{ message: { role: 'assistant', content: 'Café answer.' }, finish_reason: 'stop' }] },
      } }) + '\n');
    }
    if (req.url === '/v1/files/file-errors/content') {
      return res.end(JSON.stringify({ custom_id: 'document-1', response: null,
        error: { code: 'batch_expired', message: 'private-looking supplier detail' } }) + '\n');
    }
    respond(res, {}, 404);
  });
  let plugin;
  let api;
  try {
    const apiOrigin = await listen(vendor);
    async function restart() {
      if (plugin) await close(plugin);
      plugin = await openAiBatchServer({ state, token, apiKey, models: [model], apiOrigin });
      api = await listen(plugin);
    }
    await restart();
    async function request(path, body) {
      return fetch(api + path, {
        method: body ? 'POST' : 'GET', headers: {
          Authorization: `Bearer ${token}`,
          ...(body && { 'Idempotency-Key': id, 'Content-Type': 'application/json' }),
        }, ...(body && { body: JSON.stringify(body) }),
      });
    }
    const job = { version: 1, request_id: id, model, input: { kind: 'inference', operation: { type: 'chat_batch', rows: inputRows } } };
    await run({ job, request, restart, state, invalidate: () => { badResult = true; }, counts: () => [uploaded, created, lookedUp] });
  } finally {
    if (plugin) await close(plugin);
    await close(vendor);
    await rm(state, { recursive: true, force: true });
  }
}

test('one supplier batch survives connector restart and returns rows in the original order', async () => {
  await lab(async ({ job, request, restart, counts, state, invalidate }) => {
    const accepted = await request('/v1/jobs', job);
    assert.deepEqual((await accepted.json()).outcome, { status: 'accepted', handle: id });
    await restart();
    assert.deepEqual((await (await request('/v1/jobs', job)).json()).outcome, { status: 'accepted', handle: id });
    assert.deepEqual(await (await request(`/v1/jobs/${id}`)).json(), { version: 1, handle: id, status: 'succeeded' });
    const artifact = await request(`/v1/jobs/${id}/artifacts/0`);
    assert.deepEqual(await artifact.json(), { type: 'chat_batch', rows: [
      { custom_id: 'document-1', status: 'expired' },
      { custom_id: 'document-2', status: 'succeeded', text: 'Café answer.', finish_reason: 'stop' },
    ] });
    assert.deepEqual(counts(), [1, 1, 0]);
    const files = await readdir(state);
    assert.deepEqual(files, [`${id}.json`]);
    const saved = await readFile(join(state, files[0]), 'utf8');
    assert.equal(saved.includes(inputRows[0].prompt), false);
    assert.equal(saved.includes(apiKey), false);
    invalidate();
    assert.equal((await request(`/v1/jobs/${id}/artifacts/0`)).status, 502);
  });
});

test('ambiguous supplier send is reconciled by exact receipt without another POST', async () => {
  await lab(async ({ job, request, restart, counts }) => {
    assert.deepEqual((await (await request('/v1/jobs', job)).json()).outcome, { status: 'uncertain' });
    await restart();
    assert.deepEqual((await (await request('/v1/jobs', job)).json()).outcome, { status: 'uncertain' });
    assert.deepEqual(await (await request(`/v1/jobs/by-request/${id}`)).json(), { version: 1, request_id: id, handle: id });
    assert.deepEqual((await (await request('/v1/jobs', job)).json()).outcome, { status: 'accepted', handle: id });
    assert.deepEqual(counts(), [1, 1, 1]);
  }, { interrupted: true });
});
