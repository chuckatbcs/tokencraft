import { isProviderId } from "@/lib/gateway";
import { isUnitPriceCeiling } from "@/lib/unitPriceCeilings";
import type { ChatPresetConfig } from "@/surfaces/projects/chatPresets";
import { validateRequestLabels } from "./requestLabels";

export const maxBuilderRows = 32;
const maxBuilderBytes = 256 * 1024;
const maxMessageBytes = 6_000;
const rowIdPattern = /^[A-Za-z0-9_.:-]{1,64}$/;
const offerIdPattern = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
const schemaNamePattern = /^[A-Za-z0-9_-]{1,128}$/;
const toolResultMarkerBytes = "\n[TokenCraft truncated tool result]\n".length;
const virtualModels = new Set(["auto", "advise", "auto-code", "zero-rated"]);
const messageRoles = new Set(["developer", "system", "user", "assistant"]);
const allowedBody = ["model", "messages", "max_completion_tokens", "max_tokens", "temperature", "top_p", "n",
  "frequency_penalty", "presence_penalty", "seed", "logprobs", "top_logprobs", "provider", "response_format", "stream", "response_healing",
  "service_tier", "metadata", "reasoning", "tool_result_max_bytes"];

type ObjectFields = Record<string, unknown>;
type BuilderBody = ObjectFields & { model: string };
export type BuilderDraft = { requests: { custom_id: string; body: BuilderBody }[] };
export type BuilderCatalog = { models: ReadonlySet<string>; presets: ReadonlyMap<string, ChatPresetConfig>; providers?: ReadonlySet<string> };
export type ExportFormat = "json" | "curl" | "fetch" | "sdk" | "batch";
export type RoutingShortcut = "floor" | "nitro";

const bytes = (value: string) => new TextEncoder().encode(value).length;
const object = (value: unknown): value is ObjectFields => typeof value === "object" && value !== null && !Array.isArray(value);
const allowed = (value: ObjectFields, keys: readonly string[]) => Object.keys(value).every((key) => keys.includes(key));

function fail(message: string): never {
  throw new Error(message);
}

export function modelWithShortcut(model: string, shortcut: RoutingShortcut, catalog: BuilderCatalog) {
  if (!catalog.models.has(model) || virtualModels.has(model)) {
    fail("Use a concrete project chat model or release alias with a routing shortcut.");
  }
  const reference = `${model}:${shortcut}`;
  if (catalog.models.has(reference)) {
    fail(`${reference} is an exact model in this project. Use an explicit provider ranking for ${model}.`);
  }
  return reference;
}

function shortcutFor(model: string, catalog: BuilderCatalog): RoutingShortcut | undefined {
  if (catalog.models.has(model) || catalog.presets.has(model)) return undefined;
  const separator = model.lastIndexOf(":");
  if (separator < 1) return undefined;
  const suffix = model.slice(separator + 1);
  const base = model.slice(0, separator);
  if ((suffix === "floor" || suffix === "nitro") && catalog.models.has(base) && !virtualModels.has(base)) return suffix;
}

function numberIn(value: unknown, min: number, max: number, integer = false) {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max
    && (!integer || Number.isInteger(value));
}

function checkedProviders(value: ObjectFields, key: string, catalog: BuilderCatalog) {
  if (!Object.hasOwn(value, key)) return [];
  const list = value[key];
  if (!Array.isArray(list) || (key !== "ignore" && list.length < 1) || list.length > 32
      || list.some((id) => !isProviderId(id) || (catalog.providers && !catalog.providers.has(id)))
      || new Set(list).size !== list.length) {
    fail(`provider.${key} must contain distinct provider IDs from this project.`);
  }
  return list as string[];
}

function checkRouting(value: unknown, catalog: BuilderCatalog) {
  if (!object(value) || !allowed(value, ["order", "only", "ignore", "order_offers", "only_offers", "ignore_offers",
    "allow_fallbacks", "zdr", "require_abuse_prevention_only", "require_current_assurance", "sort", "performance_targets", "max_price"])) {
    fail("Use a supported provider routing object.");
  }
  const order = checkedProviders(value, "order", catalog);
  const only = checkedProviders(value, "only", catalog);
  const ignored = checkedProviders(value, "ignore", catalog);
  if (Object.hasOwn(value, "sort") && (!["price", "latency", "throughput", "effective_cost"].some((sort) => sort === value.sort) || order.length)) {
    fail("Use provider.sort or provider.order, with one recognized ranking.");
  }
  if (only.some((id) => ignored.includes(id)) || order.some((id) => ignored.includes(id) || (only.length && !only.includes(id)))) {
    fail("Every preferred provider must be allowed, and the allowed and excluded lists must be disjoint.");
  }
  const offers = (field: string) => {
    if (!Object.hasOwn(value, field)) return [];
    const ids = value[field];
    if (!Array.isArray(ids) || (field !== "ignore_offers" && !ids.length) || ids.length > 32
        || ids.some((id) => typeof id !== "string" || !offerIdPattern.test(id)) || new Set(ids).size !== ids.length) {
      fail(`provider.${field} must contain up to 32 distinct catalog offer IDs.`);
    }
    return ids as string[];
  };
  const offerOrder = offers("order_offers");
  const onlyOffers = offers("only_offers");
  const excludedOffers = offers("ignore_offers");
  if (offerOrder.length && (order.length || Object.hasOwn(value, "sort") || Object.hasOwn(value, "performance_targets"))) {
    fail("Exact offer order requires the inherited provider ranking and no performance targets.");
  }
  if (onlyOffers.some((id) => excludedOffers.includes(id))
      || offerOrder.some((id) => excludedOffers.includes(id) || (onlyOffers.length && !onlyOffers.includes(id)))) {
    fail("Every preferred offer must be allowed, and the allowed and excluded offer lists must be disjoint.");
  }
  for (const field of ["allow_fallbacks", "zdr", "require_abuse_prevention_only", "require_current_assurance"]) {
    if (Object.hasOwn(value, field) && typeof value[field] !== "boolean") fail(`provider.${field} must be true or false.`);
  }
  if (Object.hasOwn(value, "max_price")) {
    const rates = value.max_price;
    if (!object(rates) || !allowed(rates, ["prompt", "completion"]) || !Object.keys(rates).length
        || !Object.values(rates).every(isUnitPriceCeiling)) {
      fail('Provide prompt or completion ceilings as decimal strings from "0" to "1000", with up to six decimal places.');
    }
  }
  if (Object.hasOwn(value, "performance_targets")) {
    const targets = value.performance_targets;
    if (!object(targets) || !allowed(targets, ["max_first_output_p90_ms", "min_throughput_p10_tokens_per_second"])
        || !Object.keys(targets).length || Object.values(targets).some((target) => !numberIn(target, 1, 4_294_967_295, true))) {
      fail("Supply positive integer provider performance targets.");
    }
  }
}

function checkSchema(format: unknown) {
  if (!object(format)) fail("Use a response_format object.");
  if (format.type === "text" || format.type === "json_object") {
    if (!allowed(format, ["type"])) fail("Text and JSON object formats only accept type.");
    return;
  }
  const schema = format.json_schema;
  if (format.type !== "json_schema" || !allowed(format, ["type", "json_schema"]) || !object(schema)
      || !allowed(schema, ["name", "schema", "description", "strict"]) || typeof schema.name !== "string"
      || !schemaNamePattern.test(schema.name) || !object(schema.schema)
      || (Object.hasOwn(schema, "description") && typeof schema.description !== "string")
      || (Object.hasOwn(schema, "strict") && typeof schema.strict !== "boolean")) {
    fail("Use a named JSON Schema object with an optional description and strict flag.");
  }
  if (bytes(JSON.stringify({ response_format: format })) > 16 * 1024) fail("The response format must fit within 16 KiB.");
}

function projectedToolBytes(text: string, cap: number | undefined) {
  const encoded = new TextEncoder().encode(text);
  if (cap === undefined || encoded.length <= cap) return encoded.length;
  try { JSON.parse(text); return encoded.length; } catch { /* Plain text can be clipped. */ }
  const room = cap - toolResultMarkerBytes;
  let first = Math.floor(room / 2);
  let last = encoded.length - (room - first);
  while ((encoded[first] & 0xc0) === 0x80) first--;
  while ((encoded[last] & 0xc0) === 0x80) last++;
  return first + toolResultMarkerBytes + encoded.length - last;
}

function checkMessages(messages: unknown[], system: string | undefined, cap: number | undefined) {
  let promptBytes = system ? bytes(system) + 8 : 0;
  let user = false;
  const pending = new Set<string>();
  for (const message of messages) {
    if (!object(message)) fail("Each message needs a supported role and text content.");
    promptBytes += 8;
    if (message.role === "tool") {
      if (!allowed(message, ["role", "content", "tool_call_id"]) || typeof message.content !== "string"
          || typeof message.tool_call_id !== "string" || !pending.delete(message.tool_call_id)) {
        fail("Each tool result needs text and a matching preceding assistant tool call ID.");
      }
      promptBytes += message.tool_call_id.length + projectedToolBytes(message.content, cap);
      continue;
    }
    if (pending.size) fail("Supply the tool results immediately after the matching assistant calls.");
    if (message.role === "assistant" && Object.hasOwn(message, "tool_calls")) {
      if (!allowed(message, ["role", "content", "tool_calls"]) || !Array.isArray(message.tool_calls)
          || message.tool_calls.length < 1 || message.tool_calls.length > 16
          || (message.content != null && typeof message.content !== "string")) {
        fail("Supply one to 16 assistant tool calls with optional text content.");
      }
      for (const call of message.tool_calls) {
        if (!object(call) || !allowed(call, ["id", "type", "function"]) || call.type !== "function"
            || typeof call.id !== "string" || !schemaNamePattern.test(call.id) || pending.has(call.id)
            || !object(call.function) || !allowed(call.function, ["name", "arguments"])
            || typeof call.function.name !== "string" || !schemaNamePattern.test(call.function.name)
            || typeof call.function.arguments !== "string") {
          fail("Each assistant function call needs a unique ID, a name, and string arguments.");
        }
        pending.add(call.id);
        promptBytes += call.id.length + call.function.name.length + bytes(call.function.arguments);
      }
      promptBytes += typeof message.content === "string" && message.content.trim() ? bytes(message.content) : 0;
      continue;
    }
    if (!allowed(message, ["role", "content"]) || typeof message.role !== "string"
        || !messageRoles.has(message.role) || typeof message.content !== "string" || !message.content.trim()) {
      fail("Each message needs a supported role and nonempty text.");
    }
    user ||= message.role === "user";
    promptBytes += bytes(message.content);
  }
  if (pending.size) fail("Supply a tool result for each pending assistant call.");
  if (!user || promptBytes > maxMessageBytes) fail("Include a user message and keep all message text, message overhead, and preset instructions within 6,000 bytes.");
}

function checkedBody(body: unknown, catalog: BuilderCatalog): BuilderBody {
  if (!object(body) || !allowed(body, allowedBody)) fail("Use the builder’s buffered chat fields. Remove fields that this editor does not support.");
  const model = body.model;
  if (typeof model !== "string") fail("Select a chat model or an exact preset revision available to this project.");
  const shortcut = shortcutFor(model, catalog);
  if (!shortcut && !catalog.models.has(model) && !catalog.presets.has(model)) {
    fail("Select a chat model or an exact preset revision available to this project.");
  }
  const preset = catalog.presets.get(model);
  const presetSystem = preset?.system_message;
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length < 1 || messages.length + Number(Boolean(presetSystem)) > 16) {
    fail("Supply one to 16 text messages including the preset system message, when present.");
  }
  const cap = body.tool_result_max_bytes;
  if (cap !== undefined && !numberIn(cap, 64, 4096, true)) {
    fail("Tool result byte limits must be an integer from 64 to 4096.");
  }
  checkMessages(messages, presetSystem, typeof cap === "number" ? cap : undefined);
  if (Object.hasOwn(body, "n") && body.n !== 1) fail("Use one completion per request.");
  if (Object.hasOwn(body, "stream") && body.stream !== false) fail("Use buffered requests with stream omitted or set to false.");
  if (Object.hasOwn(body, "max_tokens") && Object.hasOwn(body, "max_completion_tokens")) fail("Supply one output token limit.");
  for (const field of ["max_tokens", "max_completion_tokens"]) {
    if (Object.hasOwn(body, field) && !numberIn(body[field], 1, 64_000, true)) fail("Output tokens must be an integer from 1 to 64,000.");
  }
  if (Object.hasOwn(body, "reasoning")) {
    const reasoning = body.reasoning;
    const maxCompletion = Number(body.max_completion_tokens ?? body.max_tokens ?? 512);
    if (!object(reasoning) || !allowed(reasoning, ["max_tokens"]) || !numberIn(reasoning.max_tokens, 1, maxCompletion - 1, true)) {
      fail("The reasoning budget must be a whole number below the total output token limit.");
    }
  }
  if (Object.hasOwn(body, "temperature") && !numberIn(body.temperature, 0, 2)) fail("Temperature must be between 0 and 2.");
  if (Object.hasOwn(body, "top_p") && !numberIn(body.top_p, 0, 1)) fail("Top P must be between 0 and 1.");
  for (const field of ["frequency_penalty", "presence_penalty"] as const) {
    if (Object.hasOwn(body, field) && (!numberIn(body[field], -2, 2) || !/^-?[0-2](?:\.[0-9]{1,6})?$/.test(String(body[field])))) {
      fail(`${field} must be a number from -2 to 2 with up to six decimal places.`);
    }
  }
  if (Object.hasOwn(body, "seed") && !numberIn(body.seed, -2_147_483_648, 2_147_483_647, true)) {
    fail("Seed must be a signed 32-bit integer.");
  }
  if (Object.hasOwn(body, "logprobs") && typeof body.logprobs !== "boolean") fail("Set logprobs to true or false.");
  if (Object.hasOwn(body, "top_logprobs") && (body.logprobs !== true || !numberIn(body.top_logprobs, 0, 20, true))) {
    fail("Top log probabilities require an integer from 0 to 20 and logprobs enabled.");
  }
  if (body.logprobs === true && body.response_healing === true) fail("Use token log probabilities or response healing.");
  if (Object.hasOwn(body, "service_tier") && !["default", "flex", "priority", "fast", "ultrafast"].some((tier) => tier === body.service_tier)) {
    fail("Use default, flex, priority, or ultrafast for service_tier.");
  }
  if (Object.hasOwn(body, "provider")) {
    if (preset?.provider) fail("This preset revision already defines provider routing. Use its saved rules.");
    checkRouting(body.provider, catalog);
    if (shortcut && object(body.provider) && (Object.hasOwn(body.provider, "order") || Object.hasOwn(body.provider, "order_offers") ||
      Object.hasOwn(body.provider, "sort") && body.provider.sort !== (shortcut === "floor" ? "price" : "throughput"))) {
      fail("The model routing shortcut conflicts with provider.sort, provider.order, or provider.order_offers.");
    }
  }
  if (Object.hasOwn(body, "response_format")) checkSchema(body.response_format);
  if (Object.hasOwn(body, "metadata") && body.metadata !== null) validateRequestLabels(body.metadata);
  if (Object.hasOwn(body, "response_healing") && (typeof body.response_healing !== "boolean"
      || (body.response_healing && (!object(body.response_format) || body.response_format.type === "text")))) {
    fail("Response healing requires a buffered JSON output format.");
  }
  return { ...body, model };
}

export function validateDraft(value: unknown, catalog: BuilderCatalog): BuilderDraft {
  if (!object(value)) fail("Paste a chat request body or a requests array envelope.");
  const rows = Object.hasOwn(value, "requests") ? value.requests : [{ custom_id: "request-1", body: value }];
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > maxBuilderRows
      || (Object.hasOwn(value, "requests") && !allowed(value, ["requests"]))) {
    fail("Supply one to 32 request rows in a requests envelope.");
  }
  const seen = new Set<string>();
  const requests = rows.map((row, index) => {
    if (!object(row) || !allowed(row, ["custom_id", "body"]) || typeof row.custom_id !== "string"
        || !rowIdPattern.test(row.custom_id) || seen.has(row.custom_id)) {
      fail(`Row ${index + 1} needs a unique custom_id using 1–64 letters, digits, dots, colons, underscores, or hyphens.`);
    }
    seen.add(row.custom_id);
    try {
      return { custom_id: row.custom_id, body: checkedBody(row.body, catalog) };
    } catch (error) {
      fail(`Row ${index + 1} (${row.custom_id}). ${error instanceof Error ? error.message : "Invalid chat body."}`);
    }
  });
  if (bytes(JSON.stringify({ requests })) > maxBuilderBytes) fail("The request set must fit within 256 KiB.");
  return { requests };
}

export function parseDraft(value: string, catalog: BuilderCatalog) {
  if (bytes(value) > maxBuilderBytes * 2) fail("The JSON editor accepts up to 512 KiB of formatted text.");
  let parsed: unknown;
  try { parsed = JSON.parse(value); } catch { fail("Enter valid JSON before applying these requests."); }
  return validateDraft(parsed, catalog);
}

export function batchIssue(draft: BuilderDraft) {
  if (draft.requests.some(({ body }) => body.model.startsWith("@preset/"))) {
    return "Pinned presets can be exported as individual chat requests. A batch needs concrete model aliases in every row.";
  }
  if (draft.requests.some(({ body }) => Object.hasOwn(body, "response_healing"))) {
    return "Response healing is available on individual chat requests. Remove it from the editor to submit a batch.";
  }
  if (draft.requests.some(({ body }) => Object.hasOwn(body, "tool_result_max_bytes")
      || (Array.isArray(body.messages) && body.messages.some((message) => message.role === "tool" || message.tool_calls)))) {
    return "Tool exchanges and result byte limits can be exported as individual chat requests.";
  }
}

export function requestExport(draft: BuilderDraft, index: number, format: ExportFormat) {
  const body = draft.requests[index]?.body ?? draft.requests[0].body;
  const json = JSON.stringify(body, null, 2);
  if (format === "json") return json;
  if (format === "batch") return JSON.stringify(draft, null, 2);
  if (format === "curl") {
    const payload = `'${json.replaceAll("'", `'"'"'`)}'`;
    return [
      'curl --fail-with-body --request POST --url "${TOKENCRAFT_BASE_URL%/}/v1/chat/completions"',
      '--header "Authorization: Bearer ${TOKENCRAFT_API_KEY}"',
      '--header "Idempotency-Key: ${TOKENCRAFT_IDEMPOTENCY_KEY}"',
      "--header 'Content-Type: application/json'",
      `--data-binary ${payload}`,
    ].join(" \\\n  ");
  }
  const rows = JSON.stringify(JSON.stringify(draft.requests, null, 2)).replaceAll("<", "\\u003c");
  const env = [
    'const { TOKENCRAFT_BASE_URL: baseUrl, TOKENCRAFT_API_KEY: apiKey, TOKENCRAFT_RUN_KEY: runKey } = process.env;',
    'if (!baseUrl || !apiKey || !runKey || !/^[A-Za-z0-9_.:-]{8,62}$/.test(runKey)) {',
    '  throw new Error("Set the gateway URL, a project key, and a stable 8–62 character run key.");',
    '}',
  ].join("\n");
  if (format === "sdk") return `import { TokenCraft, type ChatCompletionInput } from "@tokencraft/sdk";

${env}
const client = new TokenCraft({ baseUrl, apiKey });
const requests: { custom_id: string; body: ChatCompletionInput & { stream?: false } }[] = JSON.parse(${rows});
const results = await Promise.all(requests.map(async ({ custom_id, body: { stream, ...body } }) => ({
  custom_id,
  ...await client.chatCompletion(body, { idempotencyKey: \`\${runKey}.\${custom_id}\` }),
})));
console.log(results);`;
  return `${env}
const requests = JSON.parse(${rows});
const results = await Promise.all(requests.map(async ({ custom_id, body }) => {
  const response = await fetch(new URL("v1/chat/completions", baseUrl.replace(/\\/+$/, "") + "/"), {
    method: "POST",
    redirect: "error",
    headers: {
      "Authorization": \`Bearer \${apiKey}\`,
      "Content-Type": "application/json",
      "Idempotency-Key": \`\${runKey}.\${custom_id}\`,
    },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(\`Request \${custom_id} failed (\${response.status}).\`);
  return { custom_id, completion: await response.json() };
}));
console.log(results);`;
}
