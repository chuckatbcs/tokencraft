import { cancelUnusedBody, checkReadBackoff, readJson, submitUpstream, upstream } from './queue.mjs';
import { legacyModel, maxVideoBytes, models } from './models.mjs';

export { models };

function creditQuantity(source) {
  if (!source || source.length > 48) return undefined;
  const decimal = /^(0|[1-9]\d*)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/.exec(source);
  if (!decimal) return undefined;
  const [, whole, fraction = '', exponent = '0'] = decimal;
  const digits = whole + fraction;
  const first = digits.search(/[1-9]/);
  if (first < 0) return '0';
  const significant = digits.slice(first).replace(/0+$/, '');
  const point = whole.length + Number(exponent) - first;
  if (point > 15 || significant.length - point > 9) return undefined;
  if (point <= 0) return `0.${'0'.repeat(-point)}${significant}`;
  if (point >= significant.length) return significant.padEnd(point, '0');
  return `${significant.slice(0, point)}.${significant.slice(point)}`;
}

export function kinovi({ origin, key, artifactOrigins }) {
  return {
    artifactOrigins,
    mediaType: 'video/mp4',
    maxBytes: maxVideoBytes,
    artifactSpec({ model: name, input }) {
      const spec = models.get(name);
      if (!spec) return undefined;
      const mediaType = spec.resolveMediaType ? spec.resolveMediaType(input) : spec.mediaType;
      return { mediaType };
    },
    artifactPolicy(name = legacyModel, mediaType) {
      const spec = models.get(name);
      if (!spec) return { mediaType: 'video/mp4', mediaAliases: [], maxBytes: maxVideoBytes };
      return spec.artifactPolicy(mediaType);
    },
    input({ model: name, input }) {
      const spec = models.get(name);
      if (!spec || input?.kind !== spec.kind) return undefined;
      return spec.build(name, input);
    },
    submit(body, delegated) {
      return submitUpstream(new URL('/api/v1/jobs/createTask', origin), `Bearer ${delegated ?? key}`, body, (result) => result.taskId);
    },
    async poll(id, delegated, model = legacyModel) {
      const url = new URL('/api/v1/jobs/recordInfo', origin);
      url.searchParams.set('taskId', id);
      const response = await upstream(url, { headers: { authorization: `Bearer ${delegated ?? key}` } });
      checkReadBackoff(response);
      if (!response.ok) {
        cancelUnusedBody(response);
        throw new Error('Kinovi response unavailable');
      }
      const result = await readJson(response.body, undefined, (name, value, context) => {
        if (name === 'creditsUsed') return typeof value === 'number' ? creditQuantity(context?.source) : undefined;
        return value;
      });
      if (result.taskId !== id || result.model !== model) throw new Error('unexpected Kinovi task');
      if (result.status === 'waiting' || result.status === 'queued') return { status: 'queued' };
      if (result.status === 'generating' || result.status === 'running') return { status: 'running' };
      if (result.status === 'fail' || result.status === 'failed') return { status: 'failed' };
      if (result.status !== 'success' || result.output?.length !== 1
          || typeof result.output[0]?.url !== 'string' || !result.output[0].url) {
        throw new Error('unexpected Kinovi result');
      }
      const providerCharge = result.creditsUsed === undefined ? undefined : { unit: 'credit', quantity: result.creditsUsed };
      return { status: 'succeeded', files: [result.output[0].url], providerCharge };
    },
  };
}
