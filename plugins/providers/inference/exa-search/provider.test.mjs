import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { exaSearchServer } from './provider.mjs';

const key = 'synthetic-exa-key';
const token = 'synthetic-service-token';
const reviewed = 'www.example.org';

async function listen(server, t) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${server.address().port}`;
}

async function configuration(t, apiOrigin) {
  const state = await mkdtemp(join(tmpdir(), 'tokencraft-exa-test-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  return { state, encryptionKey: '57'.repeat(32), token, apiKey: key, domains: [reviewed], apiOrigin };
}

async function submit(base, id, options = {}, authorization = `Bearer ${token}`) {
  return fetch(`${base}/v1/jobs`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'idempotency-key': id, authorization },
    body: JSON.stringify({ version: 1, request_id: id, model: 'exa-lite', input: {
      kind: 'inference', operation: { type: 'web_search', query: 'Retrieve synthetic public evidence', max_results: 2, ...options },
    } }),
  });
}

test('fixes the supplier origin and does not follow redirects or repeat ambiguous sends', async (t) => {
  let sends = 0;
  const origin = await listen(createServer((req, res) => {
    sends += 1;
    req.resume();
    assert.equal(req.url, '/search');
    assert.equal(req.headers['x-api-key'], key);
    assert.equal(req.headers.authorization, undefined);
    res.writeHead(307, { Location: '/unexpected' }).end();
  }), t);
  const config = await configuration(t, origin);
  await assert.rejects(exaSearchServer({ ...config, apiOrigin: 'https://www.example.org' }), /invalid Exa Search origin/);
  await assert.rejects(exaSearchServer({ ...config, apiOrigin: `${origin}/other` }), /invalid Exa Search origin/);
  const base = await listen(await exaSearchServer(config), t);
  const id = `req_${'A'.repeat(26)}`;
  const denied = await submit(base, id, {}, 'Bearer wrong-token');
  assert.equal(denied.status, 401);
  await denied.text();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    assert.deepEqual(await (await submit(base, id)).json(), { version: 1, request_id: id, outcome: { status: 'uncertain' } });
  }
  assert.equal(sends, 1);
});

test('intersects reviewed domains before egress and projects only bounded cited content', async (t) => {
  const supplierBodies = [];
  const supplier = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    supplierBodies.push(JSON.parse(Buffer.concat(chunks).toString()));
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ requestId: 'internal-exa-id', results: [
      { url: `https://${reviewed}/useful`, title: 'Example source', highlights: ['é'.repeat(600), 'second'] },
      { url: `https://${reviewed}.evil.com/disallowed` },
    ] }));
  });
  const origin = await listen(supplier, t);
  const base = await listen(await exaSearchServer(await configuration(t, origin)), t);
  const denied = await submit(base, `req_${'B'.repeat(26)}`, { include_domains: ['unreviewed.org'] });
  assert.deepEqual((await denied.json()).outcome, { status: 'rejected' });
  assert.deepEqual(supplierBodies, []);

  const id = `req_${'C'.repeat(26)}`;
  const accepted = await submit(base, id);
  assert.deepEqual((await accepted.json()).outcome, { status: 'accepted', handle: id });
  assert.deepEqual(supplierBodies, [{ query: 'Retrieve synthetic public evidence', type: 'lite', numResults: 2, moderation: true,
    includeDomains: [reviewed], contents: { highlights: true } }]);
  const artifact = await fetch(`${base}/v1/jobs/${id}/artifacts/0`, { headers: { authorization: `Bearer ${token}` } });
  assert.deepEqual(await artifact.json(), { type: 'web_search', results: [{ url: `https://${reviewed}/useful`,
    title: 'Example source', highlights: ['é'.repeat(256), 'second'] }] });
});
