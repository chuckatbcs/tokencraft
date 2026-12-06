const encoder = new TextEncoder();
export const maxMetadataEditorCharacters = 64 * 1024;
export type RequestLabels = Record<string, string>;

function invalidMetadata(): never {
  throw new Error("Use a JSON object with up to 16 unique metadata labels. Keys need 1–64 characters without brackets or controls. Values must be strings of up to 512 characters.");
}

export function validateRequestLabels(value: unknown): RequestLabels {
  if (typeof value !== "object" || value === null || Array.isArray(value)) invalidMetadata();
  const entries: [string, unknown][] = Object.entries(value);
  if (entries.length > 16 || entries.some(([key, text]) =>
    /^\p{White_Space}*$/u.test(key) || Array.from(key).length > 64
    || key.includes("[") || key.includes("]") || /[\p{Cc}\p{Cs}]/u.test(key)
    || typeof text !== "string" || Array.from(text).length > 512 || /\p{Cs}/u.test(text))) invalidMetadata();
  if (encoder.encode(JSON.stringify(value)).length > 16 * 1024) {
    throw new Error("Request metadata must fit within 16 KiB when encoded as JSON.");
  }
  return value as RequestLabels;
}

export function parseRequestLabels(source: string): RequestLabels | undefined {
  if (!source.trim()) return undefined;
  if (source.length > maxMetadataEditorCharacters) invalidMetadata();
  let value: unknown;
  try { value = JSON.parse(source); } catch { invalidMetadata(); }
  const labels = validateRequestLabels(value);
  // Once the object has been validated as flat strings, a string followed by a colon is a key.
  const keys = Array.from(source.matchAll(/"(?:[^"\\]|\\.)*"/gs)).filter((match) =>
    /^\s*:/.test(source.slice(match.index + match[0].length)));
  if (keys.length !== Object.keys(labels).length) invalidMetadata();
  return keys.length ? labels : undefined;
}
