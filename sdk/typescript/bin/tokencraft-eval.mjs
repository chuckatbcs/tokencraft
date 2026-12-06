#!/usr/bin/env node
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { evaluationMatches, evaluationRows, parseEvaluationCases, TokenCraft, TokenCraftError } from "../dist/index.js";

const usage = `tokencraft-eval plan --cases FILE --plan FILE --account ID --project ID --model MODEL --model MODEL --max-cost-nanos N
tokencraft-eval submit --cases FILE --plan FILE
tokencraft-eval grade --cases FILE --plan FILE --batch ID [--wait-seconds N] [--require-pass]

plan writes a reviewable manifest and makes no network calls.
submit uses TOKENCRAFT_GATEWAY and TOKENCRAFT_API_KEY, with the plan's original idempotency key.
grade prints a JSON report. Exit 2 means the batch is still pending. Use --require-pass to enforce all checks in CI.
`;
const appRef = "evaluation-cli";
const settings = {
  plan: {
    account: { type: "string" }, project: { type: "string" }, client: { type: "string" },
    model: { type: "string", multiple: true }, "max-cost-nanos": { type: "string" }, "max-tokens": { type: "string" },
  },
  submit: {},
  grade: { batch: { type: "string" }, "wait-seconds": { type: "string" }, "require-pass": { type: "boolean" } },
};

function validId(value, kind) {
  return typeof value === "string" && value.startsWith(`${kind}_`)
    && /^[0-9a-hjkmnp-tv-z]{26}$/.test(value.slice(kind.length + 1));
}

function integer(value, min, max, label) {
  const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof number !== "number" || !Number.isSafeInteger(number) || number < min || number > max) {
    throw new Error(`${label} must be an integer from ${min} to ${max}.`);
  }
  return number;
}

async function boundedText(path, max) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const metadata = await file.stat();
    if (!metadata.isFile() || metadata.size > max) throw new Error(`Use a regular file up to ${max} bytes.`);
    const buffer = Buffer.alloc(max + 1);
    let total = 0;
    while (total <= max) {
      const { bytesRead } = await file.read(buffer, total, buffer.length - total, null);
      if (bytesRead === 0) break;
      total += bytesRead;
    }
    if (total > max) throw new Error(`Use a file up to ${max} bytes.`);
    return new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, total));
  } finally {
    await file.close();
  }
}

function planRows(plan, source, cases) {
  const digest = createHash("sha256").update(source).digest("hex");
  if (plan?.version !== 1 || !validId(plan.account_id, "acct") || !validId(plan.project_id, "proj")
      || (plan.client_ref !== null && (typeof plan.client_ref !== "string" || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/.test(plan.client_ref)))
      || !Array.isArray(plan.models) || !plan.models.every((model) => typeof model === "string")
      || typeof plan.max_cost_usd_nanos !== "number" || plan.suite_sha256 !== digest) {
    throw new Error("The plan or its scope is invalid, or the case file changed after review.");
  }
  integer(plan.max_cost_usd_nanos, 0, 1_000_000_000_000, "Estimated cost cap");
  const requests = evaluationRows(cases, plan.models, plan.max_output_tokens, plan.idempotency_key);
  if (plan.requests !== requests.length || plan.estimated_cap_usd_nanos !== requests.length * plan.max_cost_usd_nanos) {
    throw new Error("The plan’s reviewed request count or cost cap is inconsistent.");
  }
  return requests;
}

function scopeQuery(plan) {
  return `?account_id=${plan.account_id}&project_id=${plan.project_id}`;
}

function checkedBatch(batch, plan, requests) {
  if (batch.status_url !== `/v1/chat/batches/${batch.id}${scopeQuery(plan)}`
      || !["submitting", "in_progress", "completed"].includes(batch.status)
      || batch.item_count !== requests.length || batch.items.length !== requests.length
      || !batch.items.every((item, index) => item.ordinal === index && item.custom_id === requests[index].custom_id)) {
    throw new Error("The returned batch does not match this evaluation plan.");
  }
  const receiptIds = batch.items.flatMap(({ request_id }) => request_id === null ? [] : [request_id]);
  if (new Set(receiptIds).size !== receiptIds.length) throw new Error("The returned batch repeats a request receipt.");
  return batch;
}

async function waitForBatch(client, options, plan, requests, id, seconds) {
  const deadline = performance.now() + seconds * 1000;
  while (true) {
    const batch = checkedBatch(await client.chatBatch(id, options), plan, requests);
    const remaining = deadline - performance.now();
    if (batch.status === "completed" || remaining <= 0) return batch;
    await sleep(Math.min(1000, remaining));
  }
}

async function gradeItem(client, options, plan, requests, cases, item) {
  const model = requests[item.ordinal].body.model;
  const caseInfo = cases[Math.floor(item.ordinal / plan.models.length)];
  const id = item.request_id;
  const summary = { case: caseInfo.name, model, request_id: id };
  if (!id || item.status !== "succeeded") return { ...summary, state: "ungraded", reason: item.status };
  try {
    const metadata = await client.generationMetadata(id, options);
    if (metadata.account_id !== plan.account_id || metadata.project_id !== plan.project_id || metadata.status !== "succeeded"
        || (metadata.client_ref ?? null) !== plan.client_ref || metadata.app_ref !== appRef
        || metadata.route?.requested_model !== model || metadata.route?.model !== model) {
      return { ...summary, state: "ungraded", reason: "receipt_mismatch" };
    }
    const { result, expires_at: expires, request_id: receivedId } = await client.result(id, options);
    if ((receivedId !== undefined && receivedId !== id) || !result || result.finish_reason !== "stop"
        || typeof result.text !== "string" || !result.text.trim() || result.tool_calls?.length
        || !(Date.parse(expires) > Date.now())) {
      return { ...summary, state: "ungraded", reason: "output_unavailable" };
    }
    const cost = metadata.costs?.provider_reported_usd_nanos;
    const elapsed = metadata.timing?.end_to_end_ms;
    return { ...summary, state: evaluationMatches(result.text, caseInfo.check) ? "passed" : "failed",
      ...(typeof cost === "string" && /^\d{1,32}$/.test(cost) && { reported_usd_nanos: cost }),
      ...(Number.isSafeInteger(elapsed) && elapsed >= 0 && { elapsed_ms: elapsed }) };
  } catch (error) {
    if (error instanceof TokenCraftError && (error.status === 401 || error.status === 403)) throw error;
    return { ...summary, state: "ungraded", reason: "output_unavailable" };
  }
}

async function grade(client, options, plan, requests, cases, values) {
  if (!validId(values.batch, "batch")) throw new Error("Supply the evaluation batch ID.");
  const seconds = integer(values["wait-seconds"] ?? 0, 0, 300, "Wait seconds");
  const batch = await waitForBatch(client, options, plan, requests, values.batch, seconds);
  if (batch.status !== "completed") {
    print({ batch_id: batch.id, status: batch.status });
    return 2;
  }
  const results = [];
  for (const item of batch.items) results.push(await gradeItem(client, options, plan, requests, cases, item));
  const models = plan.models.map((model) => {
    const rows = results.filter((row) => row.model === model);
    return { model, passed: rows.filter((row) => row.state === "passed").length,
      failed: rows.filter((row) => row.state === "failed").length,
      ungraded: rows.filter((row) => row.state === "ungraded").length, total: rows.length };
  });
  print({ batch_id: batch.id, status: batch.status, models, results });
  return values["require-pass"] && results.some((row) => row.state !== "passed") ? 1 : 0;
}

const print = (value) => process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);

async function main([command, ...args]) {
  if (!command || command === "--help") {
    process.stdout.write(usage);
    return 0;
  }
  if (!Object.hasOwn(settings, command)) throw new Error("Choose plan, submit, or grade. Use --help for usage.");
  const { values } = parseArgs({ args, options: { cases: { type: "string" }, plan: { type: "string" }, ...settings[command] } });
  if (!values.cases || !values.plan) throw new Error("Supply both --cases and --plan.");
  const source = await boundedText(values.cases, 64 * 1024);
  const cases = parseEvaluationCases(source);
  if (command === "plan") {
    const plan = {
      version: 1, account_id: values.account, project_id: values.project, client_ref: values.client ?? null, models: values.model ?? [],
      idempotency_key: randomUUID(), suite_sha256: createHash("sha256").update(source).digest("hex"),
      max_cost_usd_nanos: integer(values["max-cost-nanos"], 0, 1_000_000_000_000, "Estimated cost cap"),
      max_output_tokens: integer(values["max-tokens"] ?? 256, 1, 64_000, "Output tokens"),
      requests: cases.length * (values.model?.length ?? 0),
    };
    plan.estimated_cap_usd_nanos = plan.requests * plan.max_cost_usd_nanos;
    planRows(plan, source, cases);
    await writeFile(values.plan, `${JSON.stringify(plan, null, 2)}\n`, { flag: "wx", mode: 0o600 });
    const { idempotency_key, suite_sha256, ...review } = plan;
    print({ ...review, plan_file: values.plan });
    return 0;
  }
  const plan = JSON.parse(await boundedText(values.plan, 8192));
  const requests = planRows(plan, source, cases);
  const { TOKENCRAFT_GATEWAY: baseUrl, TOKENCRAFT_API_KEY: apiKey } = process.env;
  if (!baseUrl || !apiKey) throw new Error("Set TOKENCRAFT_GATEWAY and TOKENCRAFT_API_KEY.");
  const client = new TokenCraft({ baseUrl, apiKey });
  const key = await client.currentKey();
  if (key.kind !== "project" || key.account_id !== plan.account_id || key.project_id !== plan.project_id
      || ((key.client_ref ?? null) !== null && key.client_ref !== plan.client_ref)
      || !key.scopes.includes("requests:read") || (command === "submit" && !key.scopes.includes("requests:submit"))) {
    throw new Error("Use a project credential matching the reviewed scope and required request permissions.");
  }
  const options = { clientRef: plan.client_ref ?? undefined };
  if (command === "grade") return grade(client, options, plan, requests, cases, values);
  const batch = checkedBatch(await client.createChatBatch(requests, { ...options, appRef, idempotencyKey: plan.idempotency_key,
    maxCostNanos: plan.max_cost_usd_nanos }), plan, requests);
  print({ batch_id: batch.id, status: batch.status, status_url: batch.status_url, requests: batch.item_count });
  return 0;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  if (error instanceof TokenCraftError) {
    const code = /^[a-z0-9_]{1,64}$/.test(error.code) ? ` (${error.code})` : "";
    process.stderr.write(`TokenCraft rejected the evaluation operation with HTTP ${error.status}${code}.\n`);
  } else {
    process.stderr.write(`${error instanceof SyntaxError ? "The plan file is not valid JSON." : error.message}\n`);
  }
  process.exitCode = 1;
}
