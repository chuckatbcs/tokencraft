import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs, { chmod, lstat, mkdtemp, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { queueServer, readJson, send } from './queue.mjs';
import { kinovi } from './provider.mjs';

const model = 'seedance-20';
const authorization = 'Bearer test-vendor-key';
const jobInput = { kind: 'video', prompt: 'a square', duration_seconds: 5, resolution: '720p', aspect_ratio: '16:9' };
const submitPath = '/api/v1/jobs/createTask';
const statusPath = '/api/v1/jobs/recordInfo?taskId=vendor-task';
const artifactType = 'video/mp4';
const acknowledgement = { taskId: 'vendor-task' };
const resultReply = (url) => ({ taskId: 'vendor-task', model, status: 'success', output: [{ url }] });
const check = (body) => {
  assert.equal(body.model, model);
  assert.equal(body.inputs.duration, '5');
  assert.equal(body.inputs.outputResolution, '720p');
  assert.equal(body.autoFix, false);
};

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

async function close(server) {
  if (!server?.listening) return;
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

test('opens only a private state directory', async (t) => {
  const parent = await mkdtemp(join(tmpdir(), 'tokencraft-plugin-state-'));
  t.after(() => rm(parent, { recursive: true }));
  const state = join(parent, 'state');
  const start = (path) => queueServer({ state: path, token: 'test-gateway-key', provider: {} });

  await start(state);
  assert.equal((await lstat(state)).mode & 0o077, 0);
  await start(state);

  const alias = join(parent, 'alias');
  await symlink(state, alias, 'dir');
  await assert.rejects(start(alias), /plugin state must be a private directory/);
  await assert.rejects(start(`${alias}/`), /plugin state must be a private directory/);

  await chmod(state, 0o750);
  await assert.rejects(start(state), /plugin state must be a private directory/);
});

test('a failed intent write leaves the job safe to submit after restart', { timeout: 5000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'tokencraft-plugin-intent-'));
  const id = 'write-interrupted';
  const receipt = join(state, id + '.json');
  const openFile = fs.open;
  let faulted = false;
  let submissions = 0;
  let plugin;
  const vendor = createServer(async (request, response) => {
    assert.equal(request.url, submitPath);
    check(await readJson(request));
    submissions += 1;
    return send(response, 200, acknowledgement);
  });
  t.mock.method(fs, 'open', async (path, ...options) => {
    const file = await openFile(path, ...options);
    if (!faulted && dirname(path) === state && options[0] === 'wx') {
      const write = file.writeFile.bind(file);
      file.writeFile = async (data) => {
        faulted = true;
        await write(data.slice(0, 1));
        throw new Error('fixture interrupted the intent write');
      };
    }
    return file;
  });
  syncBuiltinESMExports();
  t.after(async () => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    await close(plugin);
    await close(vendor);
    await rm(state, { recursive: true });
  });

  const origin = await listen(vendor);
  const provider = kinovi({ origin, key: 'test-vendor-key', artifactOrigins: [origin] });
  const start = async () => {
    plugin = await queueServer({ state, token: 'test-gateway-key', provider });
    return (await listen(plugin)) + '/v1/jobs';
  };
  let jobs = await start();
  const headers = { authorization: 'Bearer test-gateway-key' };
  const submit = (requestId = id) => fetch(jobs, {
    method: 'POST',
    headers: { ...headers, 'idempotency-key': requestId },
    body: JSON.stringify({ version: 1, request_id: requestId, model, input: jobInput }),
  });
  const first = await submit();
  assert.equal(first.status, 502);
  await first.json();
  assert.equal(faulted, true);
  assert.equal(submissions, 0);

  await close(plugin);
  jobs = await start();
  const lookup = await fetch(jobs + '/by-request/' + id, { headers });
  assert.equal(lookup.status, 404, 'an incomplete write must not publish a receipt');
  await lookup.json();
  assert.deepEqual(await readdir(state), []);
  const accepted = { version: 1, request_id: id, outcome: { status: 'accepted', handle: id } };
  assert.deepEqual(await (await submit()).json(), accepted);
  assert.deepEqual(await (await submit()).json(), accepted);
  assert.equal(submissions, 1);
  assert.deepEqual(await readdir(state), [id + '.json']);
  assert.equal((await lstat(receipt)).mode & 0o777, 0o600);

  const legacy = 'previously-interrupted';
  await writeFile(join(state, legacy + '.json'), '{', { mode: 0o600 });
  assert.deepEqual((await (await submit(legacy)).json()).outcome, { status: 'uncertain' });
  assert.equal(submissions, 1);
});

test('retries a confirmed throttle once across a restart', async () => {
  const state = await mkdtemp(join(tmpdir(), 'tokencraft-plugin-retry-'));
  const calls = new Map();
  let plugin;
  const vendor = createServer(async (request, response) => {
    assert.equal(request.url, submitPath);
    assert.equal(request.headers.authorization, authorization);
    const body = await readJson(request);
    const prompt = body.inputs.prompt;
    const attempt = (calls.get(prompt) ?? 0) + 1;
    calls.set(prompt, attempt);
    if (prompt === 'ambiguous') return send(response, 502, {});
    if (prompt === 'always throttled' || attempt === 1) return send(response, 429, {});
    return send(response, 200, acknowledgement);
  });
  try {
    const origin = await listen(vendor);
    const provider = kinovi({ origin, key: 'test-vendor-key', artifactOrigins: [origin] });
    const start = async () => {
      plugin = await queueServer({ state, token: 'test-gateway-key', provider });
      return listen(plugin);
    };
    let base = await start();
    const submit = async (id, prompt) => (await (await fetch(`${base}/v1/jobs`, {
      method: 'POST', headers: { authorization: 'Bearer test-gateway-key', 'idempotency-key': id },
      body: JSON.stringify({ version: 1, request_id: id, model, input: { ...jobInput, prompt } }),
    })).json()).outcome;
    const unavailable = { status: 'unavailable', retry_after_ms: 2_000 };
    assert.deepEqual(await submit('recover', 'recover'), unavailable);
    assert.deepEqual(await submit('recover', 'recover'), unavailable);
    assert.equal(calls.get('recover'), 1);
    assert.deepEqual(await submit('limited', 'always throttled'), unavailable);
    assert.deepEqual(await submit('unknown', 'ambiguous'), { status: 'uncertain' });

    await close(plugin);
    base = await start();
    await new Promise((resolve) => setTimeout(resolve, 2_050));
    const concurrent = await Promise.all(Array.from({ length: 4 }, () => submit('recover', 'recover')));
    assert.ok(concurrent.some((outcome) => outcome.status === 'accepted'));
    assert.deepEqual(await submit('recover', 'recover'), { status: 'accepted', handle: 'recover' });
    assert.deepEqual(await submit('limited', 'always throttled'), { status: 'unavailable' });
    assert.deepEqual(await submit('limited', 'always throttled'), { status: 'unavailable' });
    assert.deepEqual(await submit('unknown', 'ambiguous'), { status: 'uncertain' });
    assert.deepEqual(Object.fromEntries(calls), { recover: 2, 'always throttled': 2, ambiguous: 1 });
  } finally {
    await close(plugin);
    await close(vendor);
    await rm(state, { recursive: true });
  }
});

test('pins a Seedance 2.5 task to its submitted model across restart', async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'tokencraft-kinovi-model-'));
  t.after(() => rm(state, { recursive: true }));
  const model = 'seedance2-5';
  const id = 'seedance-preset';
  const vendor = createServer(async (request, response) => {
    if (request.method === 'POST') {
      assert.equal(request.url, submitPath);
      const payload = await readJson(request);
      assert.equal(payload.model, model);
      assert.equal(payload.inputs.duration, 5);
      return send(response, 200, acknowledgement);
    }
    return send(response, 200, { ...resultReply('https://static.kinovi.ai/fixture.mp4'), model });
  });
  const origin = await listen(vendor);
  const provider = kinovi({ origin, key: 'test-vendor-key', artifactOrigins: [] });
  const start = () => queueServer({ state, token: 'test-gateway-key', provider });
  let plugin = await start();
  try {
    const first = await listen(plugin);
    const authorization = 'Bearer test-gateway-key';
    const receipt = await fetch(`${first}/v1/jobs`, {
      method: 'POST', headers: { authorization, 'idempotency-key': id },
      body: JSON.stringify({ version: 1, request_id: id, model, input: jobInput }),
    });
    assert.equal((await receipt.json()).outcome.status, 'accepted');
    await close(plugin);
    plugin = await start();
    const second = await listen(plugin);
    const poll = await fetch(`${second}/v1/jobs/${id}`, { headers: { authorization } });
    assert.equal((await poll.json()).status, 'succeeded');
  } finally {
    await close(plugin);
    await close(vendor);
  }
});

test('maps queued work, persists the handle on restart, and fetches artifact bytes', { timeout: 5000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'tokencraft-plugin-'));
  let plugin;
  const traceId = '4bf92f3577b34da6a3ce929d0e0e4736';
  const parentSpanId = '00f067aa0ba902b7';
  const traceContext = {
    traceparent: `00-${traceId}-${parentSpanId}-01`, tracestate: 'fixture=private', baggage: 'client=fixture',
  };
  const entries = [];
  let onArtifact;
  const artifactLogged = new Promise((resolve) => { onArtifact = resolve; });
  t.mock.method(console, 'info', (log) => {
    const entry = JSON.parse(log);
    entries.push(entry);
    if (entry.operation === 'artifact') onArtifact();
  });
  let submitCount = 0;
  let vendorOrigin;
  let creditLiteral = '90071992547409.917';
  let vendorStatus = 'success';
  let expireNextLink = false;
  const vendor = createServer(async (request, response) => {
    for (const header of Object.keys(traceContext)) assert.equal(request.headers[header], undefined);
    if (request.url !== '/artifact') assert.equal(request.headers.authorization, authorization);
    if (request.url === submitPath && request.method === 'POST') {
      submitCount += 1;
      check(await readJson(request));
      return send(response, 200, acknowledgement);
    }
    if (request.url === statusPath) {
      const artifactPath = expireNextLink ? '/expired?Expires=100&Signature=fixture&Key-Pair-Id=fixture' : '/artifact';
      expireNextLink = false;
      const reply = { ...resultReply(`${vendorOrigin}${artifactPath}`), status: vendorStatus };
      response.writeHead(200, { 'content-type': 'application/json' });
      return response.end(`${JSON.stringify(reply).slice(0, -1)},"creditsUsed":${creditLiteral}}`);
    }
    if (request.url === '/artifact') {
      assert.equal(request.headers.authorization, undefined);
      response.writeHead(200, { 'content-type': artifactType });
      return response.end('fixture artifact');
    }
    return send(response, 404, {});
  });
  try {
    vendorOrigin = await listen(vendor);
    const provider = kinovi({ origin: vendorOrigin, key: 'test-vendor-key', artifactOrigins: [vendorOrigin] });
    const start = async () => {
      plugin = await queueServer({ state, token: 'test-gateway-key', provider, traceLogs: true });
      return listen(plugin);
    };
    let base = await start();
    const headers = { authorization: 'Bearer test-gateway-key', 'idempotency-key': 'example-1' };
    const job = { version: 1, request_id: 'example-1', model, input: jobInput };
    const submit = (body = job, extra = {}) => fetch(`${base}/v1/jobs`, {
      method: 'POST', headers: { ...headers, ...extra }, body: JSON.stringify(body),
    });
    const accepted = { version: 1, request_id: 'example-1', outcome: { status: 'accepted', handle: 'example-1' } };
    assert.deepEqual(await (await submit(job, traceContext)).json(), accepted);
    assert.deepEqual(await (await submit()).json(), accepted);
    assert.equal((await (await submit({ ...job, input: { ...jobInput, prompt: 'changed' } })).json()).outcome.status,
      'uncertain');
    assert.equal(submitCount, 1);
    await close(plugin);
    base = await start();
    assert.deepEqual(await (await submit()).json(), accepted);
    assert.equal(submitCount, 1);
    const traced = { ...headers, ...traceContext };
    const receipt = `${base}/v1/jobs/by-request/example-1`;
    assert.equal((await fetch(receipt)).status, 401);
    assert.equal((await fetch(`${base}/v1/jobs/by-request/missing`, { headers })).status, 404);
    const vendorSubmissionsBeforeLookup = submitCount;
    assert.deepEqual(await (await fetch(receipt, { headers: traced })).json(),
      { version: 1, request_id: 'example-1', handle: 'example-1' });
    assert.equal(submitCount, vendorSubmissionsBeforeLookup);
    assert.deepEqual(await (await fetch(`${base}/v1/jobs/example-1`, { headers: traced })).json(),
      { version: 1, handle: 'example-1', status: 'succeeded' });
    const usage = async () => (await fetch(`${base}/v1/jobs/example-1`, {
      headers: { ...headers, 'x-tokencraft-provider-charge': '1' },
    })).json();
    assert.deepEqual((await usage()).provider_charge, { unit: 'credit', quantity: '90071992547409.917' });
    creditLiteral = '2.17e-3';
    assert.deepEqual((await usage()).provider_charge, { unit: 'credit', quantity: '0.00217' });
    for (const value of ['-2', '1e-10', '"2.17"', '1e+200', 'null']) {
      creditLiteral = value;
      assert.deepEqual(await usage(), { version: 1, handle: 'example-1', status: 'succeeded' });
    }
    creditLiteral = '2.17';
    for (const [upstreamStatus, expected] of [['waiting', 'queued'], ['generating', 'running'], ['fail', 'failed']]) {
      vendorStatus = upstreamStatus;
      assert.deepEqual(await usage(), { version: 1, handle: 'example-1', status: expected });
    }
    vendorStatus = 'success';
    assert.equal((await fetch(`${base}/v1/jobs/example-1/artifacts/0`, {
      headers: traceContext,
    })).status, 401);
    const artifact = await fetch(`${base}/v1/jobs/example-1/artifacts/0`, { headers: traced });
    assert.equal(artifact.headers.get('content-type'), artifactType);
    assert.equal(await artifact.text(), 'fixture artifact');
    await artifactLogged;
    assert.deepEqual(entries.map((entry) => entry.operation).sort(), ['artifact', 'lookup', 'status', 'submit']);
    for (const { timestamp, elapsed_ms, ...entry } of entries) {
      assert.ok(Number.isFinite(Date.parse(timestamp)) && elapsed_ms >= 0);
      assert.deepEqual(entry, {
        event: 'connector_request', service: 'tokencraft-plugin-kinovi', operation: entry.operation,
        trace_id: traceId, parent_span_id: parentSpanId, http_status: 200, interrupted: false,
      });
    }
    expireNextLink = true;
    const refreshed = await fetch(`${base}/v1/jobs/example-1/artifacts/0`, { headers: traced });
    assert.equal(await refreshed.text(), 'fixture artifact');
    assert.equal(submitCount, 1);
  } finally {
    await close(plugin);
    await close(vendor);
    await rm(state, { recursive: true });
  }
});

test('validates pinned video model contracts and rejects unsupported options', () => {
  const provider = kinovi({ origin: 'https://kinovi.ai/', key: 'test-key', artifactOrigins: ['https://cdn.example'] });

  assert.deepEqual(
    provider.input({
      model: 'seedance-20',
      input: { kind: 'video', prompt: 'sunrise', duration_seconds: 10, aspect_ratio: '9:16', resolution: '1080p', output: { seed: 42 } },
    }),
    { model: 'seedance-20', inputs: { prompt: 'sunrise', duration: '10', outputResolution: '1080p', aspectRatio: '9:16', seed: 42 }, autoFix: false },
  );

  // seedance2-fast only supports 480p and 720p
  assert.equal(
    provider.input({ model: 'seedance2-fast', input: { kind: 'video', prompt: 'fast', duration_seconds: 5, aspect_ratio: '16:9', resolution: '1080p' } }),
    undefined,
  );
  assert.deepEqual(
    provider.input({ model: 'seedance2-fast', input: { kind: 'video', prompt: 'fast', duration_seconds: 5, aspect_ratio: '16:9', resolution: '720p' } }),
    { model: 'seedance2-fast', inputs: { prompt: 'fast', duration: 5, outputResolution: '720p', aspectRatio: '16:9' }, autoFix: false },
  );

  // wan3.0 rejects 21:9 and seed > INT32_MAX
  assert.equal(
    provider.input({ model: 'wan3.0-text-to-video', input: { kind: 'video', prompt: 'wan', duration_seconds: 5, aspect_ratio: '21:9', resolution: '720p' } }),
    undefined,
  );
  assert.equal(
    provider.input({ model: 'wan3.0-text-to-video', input: { kind: 'video', prompt: 'wan', duration_seconds: 5, aspect_ratio: '16:9', resolution: '720p', output: { seed: 2147483648 } } }),
    undefined,
  );
  assert.deepEqual(
    provider.input({ model: 'wan3.0-prime-text-to-video', input: { kind: 'video', prompt: 'wan', duration_seconds: 6, aspect_ratio: '16:9', resolution: '1080p', output: { seed: 2147483647 } } }),
    { model: 'wan3.0-prime-text-to-video', inputs: { prompt: 'wan', duration: 6, outputResolution: '1080p', aspectRatio: '16:9', seed: 2147483647 }, autoFix: false },
  );

  // happyhorse1.0 sets happyhorseMode: 't2v' and enforces 720p|1080p and signed 32-bit seed
  assert.equal(
    provider.input({ model: 'happyhorse1.0', input: { kind: 'video', prompt: 'horse', duration_seconds: 5, aspect_ratio: '16:9', resolution: '480p' } }),
    undefined,
  );
  assert.deepEqual(
    provider.input({ model: 'happyhorse1.0', input: { kind: 'video', prompt: 'horse', duration_seconds: 5, aspect_ratio: '16:9', resolution: '1080p', output: { seed: 7 } } }),
    { model: 'happyhorse1.0', inputs: { prompt: 'horse', duration: 5, outputResolution: '1080p', aspectRatio: '16:9', happyhorseMode: 't2v', seed: 7 }, autoFix: false },
  );

  // minimax-h3 uses resolution: '768p', duration 4..15, and rejects seed
  assert.deepEqual(
    provider.input({ model: 'minimax-h3-text-to-video', input: { kind: 'video', prompt: 'mini', duration_seconds: 6, aspect_ratio: '16:9', resolution: '768p' } }),
    { model: 'minimax-h3-text-to-video', inputs: { prompt: 'mini', duration: 6, resolution: '768p', aspectRatio: '16:9' }, autoFix: false },
  );
  assert.equal(
    provider.input({ model: 'minimax-h3-text-to-video', input: { kind: 'video', prompt: 'mini', duration_seconds: 3, aspect_ratio: '16:9', resolution: '768p' } }),
    undefined,
  );
  assert.equal(
    provider.input({ model: 'minimax-h3-text-to-video', input: { kind: 'video', prompt: 'mini', duration_seconds: 6, aspect_ratio: '16:9', resolution: '768p', output: { seed: 1 } } }),
    undefined,
  );

  // Rejects unpinned slugs, first_frame, base64 assets, and unknown output keys
  assert.equal(provider.input({ model: 'unpinned-model', input: { kind: 'video', prompt: 'x', duration_seconds: 5, aspect_ratio: '16:9', resolution: '720p' } }), undefined);
  assert.equal(provider.input({ model: 'seedance-20', input: { kind: 'video', prompt: 'x', duration_seconds: 5, aspect_ratio: '16:9', resolution: '720p', first_frame: { media_type: 'image/png', data_base64: 'AQID' } } }), undefined);
  assert.equal(provider.input({ model: 'seedance-20', input: { kind: 'video', prompt: 'x', duration_seconds: 5, aspect_ratio: '16:9', resolution: '720p', assets: [{ kind: 'image', media_type: 'image/png', data_base64: 'AQID' }] } }), undefined);
  assert.equal(provider.input({ model: 'seedance-20', input: { kind: 'video', prompt: 'x', duration_seconds: 5, aspect_ratio: '16:9', resolution: '720p', output: { unknown: 1 } } }), undefined);
});

test('accepts output.format === mp4 on Seedance presets and rejects unsupported video formats', () => {
  const provider = kinovi({ origin: 'https://kinovi.ai/', key: 'test-key', artifactOrigins: ['https://cdn.example'] });
  const presets = [
    { model: 'seedance-20', resolution: '720p', duration: '5' },
    { model: 'seedance2-fast', resolution: '720p', duration: 5 },
    { model: 'seedance2.0-mini', resolution: '480p', duration: 5 },
    { model: 'seedance2-5', resolution: '720p', duration: 5 },
  ];
  for (const { model, resolution, duration } of presets) {
    assert.deepEqual(
      provider.input({
        model,
        input: { kind: 'video', prompt: 'mp4 check', duration_seconds: 5, aspect_ratio: '16:9', resolution, output: { format: 'mp4' } },
      }),
      {
        model,
        inputs: { prompt: 'mp4 check', duration, outputResolution: resolution, aspectRatio: '16:9' },
        autoFix: false,
      },
      model + ' should accept output.format === mp4',
    );
    assert.equal(
      provider.input({
        model,
        input: { kind: 'video', prompt: 'mp4 check', duration_seconds: 5, aspect_ratio: '16:9', resolution, output: { format: 'webm' } },
      }),
      undefined,
      model + ' should reject unsupported output.format',
    );
  }
  assert.deepEqual(
    provider.input({
      model: 'minimax-h3-text-to-video',
      input: { kind: 'video', prompt: 'mp4 check', duration_seconds: 6, aspect_ratio: '16:9', resolution: '768p', output: { format: 'mp4' } },
    }),
    {
      model: 'minimax-h3-text-to-video',
      inputs: { prompt: 'mp4 check', duration: 6, resolution: '768p', aspectRatio: '16:9' },
      autoFix: false,
    },
  );
  assert.equal(
    provider.input({
      model: 'minimax-h3-text-to-video',
      input: { kind: 'video', prompt: 'mp4 check', duration_seconds: 6, aspect_ratio: '16:9', resolution: '768p', output: { format: 'webm' } },
    }),
    undefined,
  );
});

test('enforces documented Kinovi video duration bounds through provider.input', () => {
  const provider = kinovi({ origin: 'https://kinovi.ai/', key: 'test-key', artifactOrigins: ['https://cdn.example'] });
  const cases = [
    { model: 'seedance-20', resolution: '720p', min: 4, max: 15, duration: (value) => String(value) },
    { model: 'seedance2-fast', resolution: '720p', min: 4, max: 15, duration: (value) => value },
    { model: 'seedance2.0-mini', resolution: '480p', min: 4, max: 15, duration: (value) => value },
    { model: 'seedance2-5', resolution: '720p', min: 4, max: 30, duration: (value) => value },
    { model: 'wan3.0-text-to-video', resolution: '720p', min: 2, max: 30, duration: (value) => value },
    { model: 'wan3.0-prime-text-to-video', resolution: '1080p', min: 2, max: 30, duration: (value) => value },
    { model: 'happyhorse1.0', resolution: '720p', min: 3, max: 15, duration: (value) => value },
    { model: 'minimax-h3-text-to-video', resolution: '768p', min: 4, max: 15, duration: (value) => value },
  ];

  for (const { model, resolution, min, max, duration } of cases) {
    const request = (duration_seconds) => ({
      model,
      input: { kind: 'video', prompt: 'duration bounds', duration_seconds, aspect_ratio: '16:9', resolution },
    });
    for (const accepted of [min, max]) {
      const built = provider.input(request(accepted));
      assert.equal(built?.inputs.duration, duration(accepted), model + ' should accept ' + accepted + 's');
    }
    for (const rejected of [min - 1, max + 1]) {
      assert.equal(provider.input(request(rejected)), undefined, model + ' should reject ' + rejected + 's');
    }
  }
});

test('validates pinned image model contracts and maps TokenCraft OutputOptions accurately', () => {
  const provider = kinovi({ origin: 'https://kinovi.ai/', key: 'test-key', artifactOrigins: ['https://cdn.example'] });

  // seedream-5.0-pro defaults to png, supports jpeg, rejects webp/seed/count!=1/preview
  assert.deepEqual(
    provider.input({ model: 'seedream-5.0-pro', input: { kind: 'image', prompt: 'a cat', count: 1, aspect_ratio: '3:2' } }),
    { model: 'seedream-5.0-pro', inputs: { prompt: 'a cat', aspectRatio: '3:2', outputFormat: 'png', resolution: '1k' }, autoFix: false },
  );
  assert.equal(provider.input({ model: 'seedream-5.0-pro', input: { kind: 'image', prompt: 'a cat', count: 2, aspect_ratio: '1:1' } }), undefined);
  assert.equal(provider.input({ model: 'seedream-5.0-pro', input: { kind: 'image', prompt: 'a cat', count: 1, aspect_ratio: '1:1', preview: true } }), undefined);
  assert.equal(provider.input({ model: 'seedream-5.0-pro', input: { kind: 'image', prompt: 'a cat', count: 1, aspect_ratio: '1:1', output: { format: 'webp' } } }), undefined);
  assert.equal(provider.input({ model: 'seedream-5.0-pro', input: { kind: 'image', prompt: 'a cat', count: 1, aspect_ratio: '1:1', output: { seed: 1 } } }), undefined);

  // gpt-image-2 maps standard -> medium, allows opaque only, allows output_compression only on jpeg/webp
  assert.deepEqual(
    provider.input({
      model: 'gpt-image-2',
      input: { kind: 'image', prompt: 'logo', count: 1, aspect_ratio: '1:1', output: { format: 'jpeg', quality: 'standard', background: 'opaque', output_compression: 85, seed: 99 } },
    }),
    { model: 'gpt-image-2', inputs: { prompt: 'logo', aspectRatio: '1:1', outputFormat: 'jpeg', quality: 'medium', background: 'opaque', outputCompression: 85, seed: 99 }, autoFix: false },
  );
  assert.equal(
    provider.input({ model: 'gpt-image-2', input: { kind: 'image', prompt: 'logo', count: 1, aspect_ratio: '1:1', output: { background: 'transparent' } } }),
    undefined,
  );
  assert.equal(
    provider.input({ model: 'gpt-image-2', input: { kind: 'image', prompt: 'logo', count: 1, aspect_ratio: '1:1', output: { format: 'png', output_compression: 80 } } }),
    undefined,
  );

  // gpt-image-2.5-flare supports transparent on png/webp but rejects transparent on jpeg
  assert.deepEqual(
    provider.input({
      model: 'gpt-image-2.5-flare',
      input: { kind: 'image', prompt: 'icon', count: 1, aspect_ratio: '2:3', output: { format: 'webp', quality: 'high', background: 'transparent', output_compression: 90 } },
    }),
    { model: 'gpt-image-2.5-flare', inputs: { prompt: 'icon', aspectRatio: '2:3', outputFormat: 'webp', quality: 'high', background: 'transparent', outputCompression: 90 }, autoFix: false },
  );
  assert.equal(
    provider.input({ model: 'gpt-image-2.5-sunburst', input: { kind: 'image', prompt: 'icon', count: 1, aspect_ratio: '1:1', output: { format: 'jpeg', background: 'transparent' } } }),
    undefined,
  );
  assert.equal(
    provider.input({ model: 'gpt-image-2', input: { kind: 'image', prompt: 'logo', count: 1, aspect_ratio: '1:1', first_frame: { media_type: 'image/png', data_base64: 'AQID' } } }),
    undefined,
  );
  assert.equal(
    provider.input({ model: 'gpt-image-2', input: { kind: 'image', prompt: 'logo', count: 1, aspect_ratio: '1:1', source_image: { media_type: 'image/png', data_base64: 'AQID' } } }),
    undefined,
  );
});

test('enforces per-model image artifact MIME type, image/jpg alias, and 2 MiB size limit', { timeout: 5000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'tokencraft-kinovi-img-'));
  let artifactContentType = 'image/jpg';
  let artifactBody = Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
  let artifactContentLength;

  const vendor = createServer(async (request, response) => {
    if (request.url === submitPath) {
      const body = await readJson(request);
      assert.equal(body.model, 'seedream-5.0-pro');
      assert.equal(body.inputs.outputFormat, 'jpeg');
      assert.equal(body.inputs.resolution, undefined);
      return send(response, 200, { taskId: 'img-task' });
    }
    if (request.url === '/api/v1/jobs/recordInfo?taskId=img-task') {
      return send(response, 200, { taskId: 'img-task', model: 'seedream-5.0-pro', status: 'success', output: [{ url: `${vendorOrigin}/image.jpg` }] });
    }
    if (request.url === '/image.jpg') {
      response.writeHead(200, {
        'content-type': artifactContentType,
        ...(artifactContentLength !== undefined && { 'content-length': String(artifactContentLength) }),
      });
      return response.end(artifactBody);
    }
    return send(response, 404, { error: 'not found' });
  });
  const vendorOrigin = await listen(vendor);
  const plugin = await queueServer({
    state,
    token: 'test-gateway-key',
    provider: kinovi({ origin: `${vendorOrigin}/`, key: 'test-vendor-key', artifactOrigins: [vendorOrigin] }),
  });
  const pluginOrigin = await listen(plugin);
  t.after(async () => {
    await Promise.all([close(plugin), close(vendor)]);
    await rm(state, { recursive: true });
  });

  const headers = { authorization: 'Bearer test-gateway-key', 'content-type': 'application/json', 'idempotency-key': 'img-job-1' };
  const submit = await fetch(`${pluginOrigin}/v1/jobs`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      version: 1,
      request_id: 'img-job-1',
      model: 'seedream-5.0-pro',
      input: { kind: 'image', prompt: 'sunset', count: 1, aspect_ratio: '1:1', output: { format: 'jpeg' } },
    }),
  });
  assert.equal(submit.status, 200);

  // image/jpg alias normalizes to canonical image/jpeg
  const okArtifact = await fetch(`${pluginOrigin}/v1/jobs/img-job-1/artifacts/0`, { headers: { authorization: 'Bearer test-gateway-key' } });
  assert.equal(okArtifact.status, 200);
  assert.equal(okArtifact.headers.get('content-type'), 'image/jpeg');
  assert.deepEqual(Buffer.from(await okArtifact.arrayBuffer()), artifactBody);

  // Mismatched MIME type (png when jpeg was requested) is rejected with 502
  artifactContentType = 'image/png';
  const wrongMime = await fetch(`${pluginOrigin}/v1/jobs/img-job-1/artifacts/0`, { headers: { authorization: 'Bearer test-gateway-key' } });
  assert.equal(wrongMime.status, 502);

  // Content-Length > 2 MiB is rejected upfront with 502
  artifactContentType = 'image/jpeg';
  artifactContentLength = 2 * 1024 * 1024 + 1;
  const tooLargeHeader = await fetch(`${pluginOrigin}/v1/jobs/img-job-1/artifacts/0`, { headers: { authorization: 'Bearer test-gateway-key' } });
  assert.equal(tooLargeHeader.status, 502);
});

test('pins Seedream PNG to 1K and aborts chunked streams exceeding 2 MiB', { timeout: 5000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), 'tokencraft-kinovi-chunked-'));
  const chunk = Buffer.alloc(512 * 1024, 0xaa);
  const vendor = createServer(async (request, response) => {
    if (request.url === submitPath) {
      const body = await readJson(request);
      assert.equal(body.inputs.resolution, '1k');
      assert.equal(body.inputs.outputFormat, 'png');
      return send(response, 200, { taskId: 'chunked-img-task' });
    }
    if (request.url === '/api/v1/jobs/recordInfo?taskId=chunked-img-task') {
      return send(response, 200, { taskId: 'chunked-img-task', model: 'seedream-5.0-pro', status: 'success', output: [{ url: `${vendorOrigin}/stream.png` }] });
    }
    if (request.url === '/stream.png') {
      response.writeHead(200, { 'content-type': 'image/png' });
      for (let i = 0; i < 5; i += 1) {
        if (!response.writable) break;
        response.write(chunk);
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      return response.end();
    }
    return send(response, 404, { error: 'not found' });
  });
  const vendorOrigin = await listen(vendor);
  const plugin = await queueServer({
    state,
    token: 'test-gateway-key',
    provider: kinovi({ origin: `${vendorOrigin}/`, key: 'test-vendor-key', artifactOrigins: [vendorOrigin] }),
  });
  const pluginOrigin = await listen(plugin);
  t.after(async () => {
    await Promise.all([close(plugin), close(vendor)]);
    await rm(state, { recursive: true });
  });

  const submit = await fetch(`${pluginOrigin}/v1/jobs`, {
    method: 'POST',
    headers: { authorization: 'Bearer test-gateway-key', 'content-type': 'application/json', 'idempotency-key': 'chunked-img-1' },
    body: JSON.stringify({
      version: 1,
      request_id: 'chunked-img-1',
      model: 'seedream-5.0-pro',
      input: { kind: 'image', prompt: 'sunset', count: 1, aspect_ratio: '1:1', output: { format: 'png' } },
    }),
  });
  assert.equal(submit.status, 200);

  const response = await fetch(`${pluginOrigin}/v1/jobs/chunked-img-1/artifacts/0`, { headers: { authorization: 'Bearer test-gateway-key' } });
  assert.equal(response.status, 200);
  await assert.rejects(response.arrayBuffer());
});
