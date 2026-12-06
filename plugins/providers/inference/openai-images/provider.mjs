import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { opendir } from 'node:fs/promises';
import { createServer } from 'node:http';

import { fileQueueState } from '../queue-state.mjs';
import { serviceAuthorization } from '../openrouter/service-auth.mjs';

const requestId = /^req_[A-Za-z0-9]{26}$/;
const modelId = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/;
const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
const previewLimit = 2 * 1024 * 1024;
const editAssetLimit = 2 * 1024 * 1024;
const jobLimit = 32 * 1024;
const editJobLimit = 2 * Math.ceil(editAssetLimit / 3) * 4 + jobLimit;
const concurrency = 4;
const resultLimit = 8 * 1024 * 1024;
const eventLimit = Math.ceil(resultLimit * 4 / 3) + 4096;
const previewTtl = 2 * 60_000;
const resultTtl = 20 * 60_000;
const upstreamTime = 5 * 60_000;
const usageHeader = 'x-tokencraft-image-usage';
const maxTokens = 10_000_000;
const sizes = new Map([['1:1', '1024x1024'], ['3:2', '1536x1024'], ['2:3', '1024x1536']]);
const qualities = new Map([['low', 'low'], ['standard', 'medium'], ['high', 'high']]);
const formats = new Map([['png', 'image/png'], ['jpeg', 'image/jpeg'], ['webp', 'image/webp'], ['gif', 'image/gif']]);
const animationModels = new Set(['gpt-image-2.6-sunburst', 'gpt-image-2.6-flare']);

function baseUrl(value) {
  const base = new URL(value);
  const loopback = base.protocol === 'http:' && (base.hostname === '127.0.0.1' || base.hostname === '[::1]');
  if ((!loopback && base.origin !== 'https://api.openai.com') || base.pathname !== '/'
      || base.search || base.hash || base.username || base.password) throw new Error('invalid OpenAI image origin');
  return base;
}

function editPng(value) {
  if (value?.media_type !== 'image/png') return undefined;
  const bytes = png(value.data_base64, editAssetLimit);
  if (!bytes || bytes.length < 33 || bytes.toString('ascii', 12, 16) !== 'IHDR'
      || bytes.toString('base64') !== value.data_base64) return undefined;
  const width = bytes.readUInt32BE(16);
  const height = bytes.readUInt32BE(20);
  return width > 0 && height > 0 ? { bytes, width, height } : undefined;
}

function editAssets(input) {
  const source = editPng(input.source_image);
  const assets = input.assets ?? [];
  if (!source || !Array.isArray(assets) || assets.length > 1) return undefined;
  if (!assets.length) return { source: source.bytes };
  const [asset] = assets;
  const mask = asset?.kind === 'mask' && editPng(asset);
  return mask && mask.width === source.width && mask.height === source.height
    ? { source: source.bytes, mask: mask.bytes } : undefined;
}

function gifOptions(input, dimensions, animation) {
  const { width, height } = dimensions ?? {};
  const { frame_count: count, frame_duration_ms: duration } = animation ?? {};
  const ratio = /^([1-9][0-9]{0,4}):([1-9][0-9]{0,4})$/.exec(input.aspect_ratio);
  if (!ratio || ![width, height].every((edge) => Number.isInteger(edge) && edge >= 16 && edge <= 2048 && edge % 16 === 0)
      || width * Number(ratio[2]) !== height * Number(ratio[1])
      || !Number.isInteger(count) || count < 2 || count > 16
      || !Number.isInteger(duration) || duration < 20 || duration > 2000 || duration % 10 !== 0
      || width * height * count > 16 * 1024 * 1024) return undefined;
  return { size: `${width}x${height}`, frame_count: count, frame_duration_ms: duration };
}

function terms(job, allowed, allowedEdits, allowedGifs, id) {
  const input = job?.input;
  const editing = input?.kind === 'image_edit';
  if (job?.version !== 1 || !requestId.test(job.request_id ?? '') || id !== job.request_id
      || !allowed.has(job.model) || job.completion !== undefined || (!editing && input?.kind !== 'image')
      || input.count !== 1 || (!editing && input.assets && (!Array.isArray(input.assets) || input.assets.length))
      || typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.includes('\0')
      || Buffer.byteLength(input.prompt) > 4000 || (input.preview !== undefined && typeof input.preview !== 'boolean')) {
    return undefined;
  }
  const { format = 'png', quality, dimensions, style, background, output_compression: compression, animation } = input.output ?? {};
  if (format === 'gif') {
    const options = gifOptions(input, dimensions, animation);
    if (editing || !allowedGifs.has(job.model) || !options || input.preview || style !== undefined
        || background !== undefined || compression !== undefined || (quality !== undefined && !qualities.has(quality))) {
      return undefined;
    }
    return { gif: true, request: { model: job.model, prompt: input.prompt, n: 1, output_format: format, ...options,
      ...(quality && { quality: qualities.get(quality) }) } };
  }
  const size = sizes.get(input.aspect_ratio);
  if (!size || !formats.has(format) || style !== undefined || (quality && !qualities.has(quality))
      || animation !== undefined
      || (dimensions && `${dimensions.width}x${dimensions.height}` !== size)
      || (background !== undefined && !['opaque', 'transparent'].includes(background))
      || (format !== 'png' && input.preview)
      || (format === 'jpeg' && background === 'transparent')
      || (compression !== undefined && (format === 'png' || !Number.isInteger(compression)
        || compression < 0 || compression > 100))) return undefined;
  let edit;
  if (editing) {
    if (!allowedEdits.has(job.model) || format !== 'png' || input.preview) return undefined;
    edit = editAssets(input);
    if (!edit) return undefined;
  }
  const request = {
    model: job.model, prompt: input.prompt, n: 1, size, output_format: format, stream: true,
    partial_images: input.preview ? 2 : 0,
    ...(quality && { quality: qualities.get(quality) }), ...(background && { background }),
    ...(compression !== undefined && { output_compression: compression }),
  };
  return { request, edit };
}

function multipart(request, { source, mask }) {
  const form = new FormData();
  for (const [name, value] of Object.entries(request)) form.set(name, String(value));
  form.set('image[]', new Blob([source], { type: 'image/png' }), 'source.png');
  if (mask) form.set('mask', new Blob([mask], { type: 'image/png' }), 'mask.png');
  return form;
}

function imageBytes(value, limit) {
  if (typeof value !== 'string' || value.length > Math.ceil(limit / 3) * 4
      || value.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return undefined;
  const bytes = Buffer.from(value, 'base64');
  return bytes.length > 0 && bytes.length <= limit ? bytes : undefined;
}

function png(value, limit) {
  const bytes = imageBytes(value, limit);
  return bytes?.subarray(0, 8).equals(pngSignature) ? bytes : undefined;
}

function normalizeUsage(value) {
  const token = (count) => Number.isSafeInteger(count) && count >= 0 && count <= maxTokens;
  const input = value?.input_tokens;
  const output = value?.output_tokens;
  const total = value?.total_tokens;
  if (!token(input) || !token(output) || !token(total) || input + output !== total) return undefined;
  const details = value.input_tokens_details;
  const image = details?.image_tokens;
  const text = details?.text_tokens;
  const hasImage = image !== undefined;
  const hasText = text !== undefined;
  const validDetails = (hasImage || hasText) && (!hasImage || (token(image) && image <= input))
    && (!hasText || (token(text) && text <= input))
    && (!hasImage || !hasText || image + text === input);
  return {
    input_tokens: input, output_tokens: output, total_tokens: total,
    ...(validDetails && { input_tokens_details: {
      ...(hasImage && { image_tokens: image }), ...(hasText && { text_tokens: text }),
    } }),
  };
}

function seal(bytes, key, id) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv).setAAD(Buffer.from(id));
  const encrypted = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), encrypted]).toString('base64');
}

function unseal(encoded, key, id) {
  const bytes = Buffer.from(encoded, 'base64');
  const cipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12)).setAAD(Buffer.from(id));
  cipher.setAuthTag(bytes.subarray(12, 28));
  return Buffer.concat([cipher.update(bytes.subarray(28)), cipher.final()]);
}

async function jsonRequest(request, limit) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw new Error('request exceeds limit');
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
}

async function* events(stream) {
  let pending = '';
  let eventLines = [];
  let eventBytes = 0;
  let total = 0;
  for await (const chunk of stream.pipeThrough(new TextDecoderStream('utf-8', { fatal: true }))) {
    total += Buffer.byteLength(chunk);
    if (total > 24 * 1024 * 1024) throw new Error('stream exceeds limit');
    pending += chunk;
    let index;
    while ((index = pending.indexOf('\n')) >= 0) {
      const line = pending.slice(0, index).replace(/\r$/, '');
      pending = pending.slice(index + 1);
      if (line.startsWith('data:')) {
        eventBytes += Buffer.byteLength(line);
        if (eventBytes > eventLimit) throw new Error('event exceeds limit');
        eventLines.push(line.slice(5).replace(/^ /, ''));
      } else if (!line) {
        if (eventLines.length) {
          const data = eventLines.join('\n');
          if (data !== '[DONE]') yield JSON.parse(data);
        }
        eventLines = [];
        eventBytes = 0;
      }
    }
    if (Buffer.byteLength(pending) > eventLimit) throw new Error('event line exceeds limit');
  }
}

function json(res, status, document) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  return res.end(JSON.stringify(document));
}

function image(res, bytes, contentType, seq, usage) {
  res.writeHead(200, { 'Content-Type': contentType, 'Cache-Control': 'no-store', 'Content-Length': bytes.length,
    ...(seq && { 'x-tokencraft-preview-sequence': String(seq) }),
    ...(usage && { [usageHeader]: JSON.stringify(usage) }),
  });
  return res.end(bytes);
}

export async function openAiImageServer({ state, encryptionKey, token, apiKey, models, editModels = [], gifModels = [],
  apiOrigin = 'https://api.openai.com' }) {
  const allowed = new Set(models);
  const allowedEdits = new Set(editModels);
  const allowedGifs = new Set(gifModels);
  if (!allowed.size || [...allowed].some((model) => !modelId.test(model))) throw new Error('configure reviewed OpenAI image models');
  if ([...allowedEdits].some((model) => !allowed.has(model) || !model.startsWith('gpt-image-'))) {
    throw new Error('configure reviewed GPT Image edit models from the allowed image models');
  }
  if ([...allowedGifs].some((model) => !allowed.has(model) || !animationModels.has(model))) {
    throw new Error('configure reviewed GPT Image 2.6 GIF models from the allowed image models');
  }
  if (!apiKey?.trim() || /[\r\n]/.test(apiKey)) throw new Error('configure the OpenAI image credential');
  if (!/^[A-Fa-f0-9]{64}$/.test(encryptionKey ?? '')) throw new Error('configure a 32-byte image state encryption key');
  const key = Buffer.from(encryptionKey, 'hex');
  const base = baseUrl(apiOrigin);
  const authorize = serviceAuthorization(token);
  const journal = await fileQueueState(state);
  const active = new Set();
  let receiving = 0;

  async function render(id, record, { request, edit, gif }) {
    const eventPrefix = edit ? 'image_edit' : 'image_generation';
    try {
      const response = await fetch(new URL(edit ? '/v1/images/edits' : '/v1/images/generations', base), {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(upstreamTime),
        headers: { Authorization: `Bearer ${apiKey}`, Accept: gif ? 'application/json' : 'text/event-stream',
          ...(!edit && { 'Content-Type': 'application/json' }) },
        body: edit ? multipart(request, edit) : JSON.stringify(request),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status >= 400 && response.status < 500) await journal.save(id, { ...record, status: 'failed' });
        return;
      }
      const mediaType = response.headers.get('content-type')?.split(';')[0].trim();
      if (!response.body || mediaType !== (gif ? 'application/json' : 'text/event-stream')) {
        await response.body?.cancel();
        return;
      }
      if (gif) {
        const result = await jsonRequest(response.body, Math.ceil(previewLimit / 3) * 4 + jobLimit);
        const bytes = (result?.output_format === undefined || result.output_format === 'gif')
          && Array.isArray(result?.data) && result.data.length === 1 && imageBytes(result.data[0]?.b64_json, previewLimit);
        await journal.save(id, bytes ? { ...record, status: 'succeeded', result: {
          expires: Date.now() + resultTtl, encrypted: seal(bytes, key, id), format: 'gif', usage: normalizeUsage(result.usage),
        } } : { ...record, status: 'failed' });
        return;
      }
      let sequence = 0;
      for await (const event of events(response.body)) {
        if (event?.type === `${eventPrefix}.partial_image` && request.partial_images) {
          const next = Number.isInteger(event.partial_image_index) ? event.partial_image_index + 1 : 0;
          const bytes = event.output_format && event.output_format !== 'png' ? undefined : png(event.b64_json, previewLimit);
          if (!bytes || next <= sequence || next > request.partial_images) continue;
          sequence = next;
          await journal.save(id, { ...record, preview: { at: Date.now(), sequence, encrypted: seal(bytes, key, id) } });
        } else if (event?.type === `${eventPrefix}.completed`) {
          const format = event.output_format ?? request.output_format;
          const bytes = format === 'png' ? png(event.b64_json, resultLimit)
            : formats.has(format) ? imageBytes(event.b64_json, resultLimit) : undefined;
          if (bytes) await journal.save(id, { ...record, status: 'succeeded', result: {
            expires: Date.now() + resultTtl, encrypted: seal(bytes, key, id), format,
            usage: normalizeUsage(event.usage),
          } });
          return;
        }
      }
    } catch {
      // Durable accepted work can remain uncertain after an interrupted supplier stream.
      // The same request never triggers another supplier POST.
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
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const id = entry.name.slice(0, -5);
        if (!requestId.test(id) || active.has(id)) continue;
        const loaded = await journal.load(id);
        if (!loaded) continue;
        if (loaded.preview && loaded.preview.at + previewTtl <= Date.now()) {
          const { preview, ...remaining } = loaded;
          await journal.save(id, remaining);
        } else if (loaded.result && loaded.result.expires <= Date.now()) {
          const { result, ...remaining } = loaded;
          await journal.save(id, remaining);
        }
      }
    } catch {
      // Expiration on the read paths remains enforced if cleanup is temporarily unavailable.
    } finally {
      sweeping = false;
    }
  }, 30_000).unref();

  const server = createServer({ requestTimeout: 12_000, headersTimeout: 8_000 }, async (req, res) => {
    try {
      if (!authorize(req) || req.headers['x-tokencraft-upstream-key']) return json(res, 401, { error: 'unauthorized' });
      if (req.method === 'POST' && req.url === '/v1/jobs') {
        const id = req.headers['idempotency-key'];
        if (typeof id !== 'string' || !requestId.test(id)) return json(res, 400, { error: 'invalid image job' });
        const reply = (outcome) => json(res, 200, { version: 1, request_id: id, outcome });
        const unavailable = () => reply({ status: 'unavailable', retry_after_ms: 1000 });
        if (receiving >= concurrency) return unavailable();
        let job;
        receiving += 1;
        try {
          job = await jsonRequest(req, allowedEdits.size ? editJobLimit : jobLimit);
        } finally {
          receiving -= 1;
        }
        const mapped = terms(job, allowed, allowedEdits, allowedGifs, id);
        if (!mapped) return json(res, 400, { error: 'invalid image job' });
        const fingerprintInput = createHash('sha256').update(JSON.stringify(mapped.request));
        if (mapped.edit) {
          fingerprintInput.update(':image-edit-v1:').update(createHash('sha256').update(mapped.edit.source).digest());
          if (mapped.edit.mask) fingerprintInput.update(createHash('sha256').update(mapped.edit.mask).digest());
        }
        const fingerprint = fingerprintInput.digest('hex');
        const replay = (record) => reply(record?.fingerprint === fingerprint
          ? { status: 'accepted', handle: id } : { status: 'uncertain' });
        const prior = await journal.load(id);
        if (prior) return replay(prior);
        if (active.has(id)) return reply({ status: 'uncertain' });
        if (active.size >= concurrency) return unavailable();
        active.add(id);
        const record = { fingerprint, status: 'running' };
        try {
          await journal.save(id, record, { create: true });
        } catch (error) {
          active.delete(id);
          if (error.code === 'EEXIST') return replay(await journal.load(id));
          throw error;
        }
        void render(id, record, mapped);
        return reply({ status: 'accepted', handle: id });
      }

      const lookup = /^\/v1\/jobs\/by-request\/(req_[A-Za-z0-9]{26})$/.exec(req.url ?? '');
      if (req.method === 'GET' && lookup) {
        const [, id] = lookup;
        if (!await journal.load(id)) return json(res, 404, { error: 'image job not found' });
        return json(res, 200, { version: 1, request_id: id, handle: id });
      }

      const route = /^\/v1\/jobs\/(req_[A-Za-z0-9]{26})(\/artifacts\/0|\/preview\?after=[012])?$/.exec(req.url ?? '');
      if (req.method !== 'GET' || !route) return json(res, 404, { error: 'unknown endpoint' });
      const [, id, action] = route;
      const record = await journal.load(id);
      if (!record) return json(res, 404, { error: 'image job not found' });
      if (!action) return json(res, 200, { version: 1, handle: id, status: record.status });
      if (action === '/artifacts/0') {
        if (record.status !== 'succeeded') return json(res, 404, { error: 'result unavailable' });
        if (!record.result || record.result.expires <= Date.now()) return json(res, 410, { error: 'provider_artifact_expired' });
        const usage = req.headers[usageHeader] === '1' ? normalizeUsage(record.result.usage) : undefined;
        const contentType = formats.get(record.result.format ?? 'png');
        if (!contentType) return json(res, 404, { error: 'result unavailable' });
        return image(res, unseal(record.result.encrypted, key, id), contentType, undefined, usage);
      }
      const frame = record.preview;
      const after = Number(action.at(-1));
      if (record.status !== 'running' || !frame || frame.at + previewTtl <= Date.now() || frame.sequence <= after) {
        res.writeHead(204, { 'Cache-Control': 'no-store' });
        return res.end();
      }
      return image(res, unseal(frame.encrypted, key, id), 'image/png', frame.sequence);
    } catch {
      if (res.headersSent) return res.destroy();
      return json(res, 502, { error: 'OpenAI image operation unavailable' });
    }
  });
  server.once('close', () => clearInterval(sweep));
  return server;
}
