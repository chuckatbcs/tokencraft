import type { ChatBatchInput } from "./compatible-chat.js";

type Scalar = string | number | boolean | null;
export type EvaluationCheck = { exact: string } | { contains: string } | { pointer: string; equals: Scalar };
export type EvaluationCase = { name: string; prompt: string; check: EvaluationCheck };
export type EvaluationSuiteSummary = { slug: string; revision: number; case_count: number; created_at: string };
export type EvaluationSuiteVersion = EvaluationSuiteSummary & { client_ref?: string; cases: EvaluationCase[] };
export type EvaluationSuitePage = { suites: EvaluationSuiteSummary[]; next_after: string | null };
export type EvaluationSuiteVersionPage = { versions: EvaluationSuiteSummary[]; next_before: number | null };
export type EvaluationSuiteOptions = { accountId?: string; clientRef?: string; signal?: AbortSignal };

export function validEvaluationSuiteSlug(value: unknown): value is string {
  return typeof value === "string" && value.length <= 48
    && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.exec(value)?.[0] === value;
}

const bytes = (text: string) => new TextEncoder().encode(text).length;
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value);
const textWithin = (value: unknown, max: number): value is string =>
  typeof value === "string" && Boolean(value.trim()) && !value.includes("\0") && bytes(value) <= max;
const catalogId = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

function parseCheck(value: unknown): EvaluationCheck | undefined {
  if (!record(value)) return;
  const size = Object.keys(value).length;
  if (size === 1 && textWithin(value.exact, 2000)) return { exact: value.exact };
  if (size === 1 && textWithin(value.contains, 2000)) return { contains: value.contains };
  if (size !== 2 || typeof value.pointer !== "string" || value.pointer.length > 200
      || !/^(?:\/(?:[^~/]|~[01])*){0,16}$/.test(value.pointer) || !Object.hasOwn(value, "equals")) return;
  const scalar = value.equals;
  if (scalar === null || typeof scalar === "boolean" || (typeof scalar === "number" && Number.isFinite(scalar))
      || (typeof scalar === "string" && bytes(scalar) <= 2000)) return { pointer: value.pointer, equals: scalar };
}

export function parseEvaluationCases(raw: string): EvaluationCase[] {
  if (bytes(raw) > 64 * 1024) throw new Error("Use a case suite up to 64 KiB.");
  let source: unknown;
  try { source = JSON.parse(raw); }
  catch { throw new Error("Enter a JSON array of evaluation cases."); }
  if (!Array.isArray(source) || source.length < 1 || source.length > 8) throw new Error("Enter 1 to 8 evaluation cases.");
  const cases = source.map((value, index) => {
    if (!record(value) || Object.keys(value).length !== 3 || !textWithin(value.name, 80) || !textWithin(value.prompt, 5000)) {
      throw new Error(`Case ${index + 1} needs a name, a prompt up to 5,000 UTF-8 bytes, and a check.`);
    }
    const check = parseCheck(value.check);
    if (!check) throw new Error(`Case ${index + 1} needs an exact, contains, or JSON Pointer check against a scalar.`);
    return { name: value.name.trim(), prompt: value.prompt, check };
  });
  if (new Set(cases.map(({ name }) => name)).size !== cases.length) throw new Error("Use a unique name for each case.");
  return cases;
}

export function evaluationRows(cases: EvaluationCase[], models: string[], maxTokens: number, key: string): ChatBatchInput[] {
  if (models.length < 2 || models.length > 4 || new Set(models).size !== models.length
      || !models.every((id) => catalogId.test(id) && !["auto", "auto-code", "zero-rated"].includes(id))) {
    throw new Error("Choose 2 to 4 distinct concrete catalog models.");
  }
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 64_000) throw new Error("Use an output limit of 1 to 64,000 tokens.");
  if (cases.length < 1 || cases.length > 8 || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(key)) {
    throw new Error("Use a bounded case suite and an evaluation UUID.");
  }
  const requests: ChatBatchInput[] = cases.flatMap(({ prompt }, test) => models.map((model, arm) => ({
    custom_id: `eval-${key.slice(0, 12)}-${test + 1}-${arm + 1}`,
    body: { model, messages: [{ role: "user", content: prompt }], max_completion_tokens: maxTokens },
  })));
  if (bytes(JSON.stringify({ requests })) > 256 * 1024) throw new Error("The evaluation batch is larger than 256 KiB.");
  return requests;
}

export function evaluationMatches(text: string, check: EvaluationCheck): boolean {
  if ("exact" in check) return text.trim() === check.exact.trim();
  if ("contains" in check) return text.includes(check.contains);
  let value: unknown;
  try { value = JSON.parse(text); }
  catch { return false; }
  const parts = check.pointer === "" ? [] : check.pointer.slice(1).split("/").map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
  for (const part of parts) {
    if (Array.isArray(value)) {
      if (!/^(0|[1-9]\d*)$/.test(part) || Number(part) >= value.length) return false;
      value = value[Number(part)];
    } else {
      if (!record(value) || !Object.hasOwn(value, part)) return false;
      value = value[part];
    }
  }
  return value === check.equals;
}
