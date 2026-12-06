import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { openAiImageServer } from './provider.mjs';

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR2UAAAAASUVORK5CYII=';
const id = 'req_' + 'a'.repeat(26);
const token = 'a'.repeat(64);
const encryptionKey = 'b'.repeat(64);
const model = 'fixture-gpt-image';
const prompt = 'Keep this synthetic prompt out of the job journal.';
const usage = { input_tokens: 12, output_tokens: 45, total_tokens: 57,
  input_tokens_details: { image_tokens: 0, text_tokens: 12 } };

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

function close(server) {
  return new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

async function untilRead(read) {
  for (let i = 0; i < 75; i++) {
    const result = await read();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.fail('timed out waiting for the image connector state');
}

test('supplier stream exposes only ordered partials and preserves the final artifact across restart', async () => {
  const state = await mkdtemp(join(tmpdir(), 'tokencraft-openai-image-'));
  let submissions = 0;
  let complete;
  const vendor = createServer(async (req, res) => {
    assert.equal(req.url, '/v1/images/generations');
    assert.equal(req.headers.authorization, 'Bearer fixture-supplier');
    let raw = '';
    for await (const chunk of req) raw += chunk;
    assert.deepEqual(JSON.parse(raw), {
      model, prompt, n: 1, size: '1024x1024', output_format: 'png', stream: true, partial_images: 2,
    });
    submissions++;
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write('data: {"type":"image_generation.partial_image","partial_image_index":0,"b64_json":"bad"}\n\n');
    res.write(`data: ${JSON.stringify({ type: 'image_generation.partial_image', partial_image_index: 1, b64_json: png, usage })}\n\n`);
    complete = () => res.end(`data: ${JSON.stringify({ type: 'image_generation.completed', b64_json: png, usage })}\n\n`);
  });
  let connector;
  try {
    const apiOrigin = await listen(vendor);
    async function restart() {
      if (connector) await close(connector);
      connector = await openAiImageServer({ state, encryptionKey, token, apiKey: 'fixture-supplier', models: [model], apiOrigin });
      return listen(connector);
    }
    let origin = await restart();
    const get = (path, headers) => fetch(origin + path, { headers: { Authorization: `Bearer ${token}`, ...headers } });
    const submit = () => fetch(origin + '/v1/jobs', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': id, 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 1, request_id: id, model, input: { kind: 'image', count: 1,
        aspect_ratio: '1:1', prompt, preview: true } }),
    });
    const accepted = { version: 1, request_id: id, outcome: { status: 'accepted', handle: id } };
    assert.deepEqual(await (await submit()).json(), accepted);
    const url = `/v1/jobs/${id}/preview`;
    const next = await untilRead(async () => {
      const response = await get(`${url}?after=0`, { 'x-tokencraft-image-usage': '1' });
      assert.ok([200, 204].includes(response.status));
      return response.status === 200 ? response : null;
    });
    assert.equal(next.headers.get('x-tokencraft-preview-sequence'), '2');
    assert.equal(next.headers.get('x-tokencraft-image-usage'), null);
    assert.equal(Buffer.from(await next.arrayBuffer()).toString('base64'), png);
    assert.equal((await get(`${url}?after=2`)).status, 204);
    complete();
    await untilRead(async () => {
      const response = await get(`/v1/jobs/${id}`);
      return (await response.json()).status === 'succeeded';
    });
    origin = await restart();
    assert.deepEqual(await (await submit()).json(), accepted);
    assert.equal(submissions, 1);
    assert.equal((await get(`${url}?after=0`)).status, 204);
    const artifact = `/v1/jobs/${id}/artifacts/0`;
    const legacy = await get(artifact);
    assert.equal(legacy.headers.get('x-tokencraft-image-usage'), null);
    assert.equal(Buffer.from(await legacy.arrayBuffer()).toString('base64'), png);
    const negotiated = await get(artifact, { 'x-tokencraft-image-usage': '1' });
    assert.deepEqual(JSON.parse(negotiated.headers.get('x-tokencraft-image-usage')), usage);
    assert.equal(Buffer.from(await negotiated.arrayBuffer()).toString('base64'), png);
    const stored = await readFile(join(state, `${id}.json`), 'utf8');
    assert.ok(!stored.includes(prompt) && !stored.includes(png) && !stored.includes('fixture-supplier'));
  } finally {
    complete?.();
    if (connector) await close(connector);
    await close(vendor);
    await rm(state, { recursive: true, force: true });
  }
});

test('edit uploads require a separately reviewed supplier model', async () => {
  const state = await mkdtemp(join(tmpdir(), 'tokencraft-openai-edit-'));
  const imageModel = 'gpt-image-fixture';
  let connector;
  try {
    const configuration = { state, encryptionKey, token, apiKey: 'fixture-supplier', models: [imageModel],
      apiOrigin: 'http://127.0.0.1:1' };
    await assert.rejects(openAiImageServer({ ...configuration, editModels: ['gpt-image-unreviewed'] }), /reviewed GPT Image/);
    connector = await openAiImageServer(configuration);
    const origin = await listen(connector);
    const reply = await fetch(origin + '/v1/jobs', {
      method: 'POST', headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': id, 'Content-Type': 'application/json' },
      body: JSON.stringify({ version: 1, request_id: id, model: imageModel, input: { kind: 'image_edit', count: 1,
        aspect_ratio: '1:1', prompt, source_image: { media_type: 'image/png', data_base64: png } } }),
    });
    assert.equal(reply.status, 400);
    await assert.rejects(readFile(join(state, `${id}.json`)), { code: 'ENOENT' });
  } finally {
    if (connector) await close(connector);
    await rm(state, { recursive: true, force: true });
  }
});
