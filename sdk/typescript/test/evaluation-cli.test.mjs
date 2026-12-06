import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../bin/tokencraft-eval.mjs", import.meta.url));
const resource = "01m881w0c8np13xfvetqsbk8m0";
const account = `acct_${resource}`;
const project = `proj_${resource}`;
const batch = `batch_${resource}`;
const ids = [1, 2].map((value) => `req_${String(value).padStart(26, "0")}`);
const scope = `?account_id=${account}&project_id=${project}`;
const clientRef = "fixture:cli";
const secretAnswer = "only-in-the-local-suite";
const query = "Produce an answer without seeing the expected output.";
const suite = JSON.stringify([{ name: "JSON verdict", prompt: query, check: { pointer: "/label", equals: secretAnswer } }]);

function run(args, env) {
  return new Promise((resolve, reject) => execFile(process.execPath, [cli, ...args], { env }, (error, stdout, stderr) => {
    if (error && typeof error.code !== "number") reject(error);
    else resolve({ code: error?.code ?? 0, stdout, stderr });
  }));
}

test("evaluation CLI seals a case suite, recovers one batch, and grades exact scoped receipts for CI", async (t) => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "tokencraft-eval-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cases = path.join(directory, "cases.json");
  const plan = path.join(directory, "plan.json");
  await writeFile(cases, suite);
  const rows = [];
  const errors = [];
  let revokedScope = false;
  let completed = false;
  let submitted = false;
  const server = createServer(async (request, response) => {
    const send = (value, status = 200) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(value));
    };
    const batchResponse = () => ({ id: batch, status_url: `/v1/chat/batches/${batch}${scope}`,
      status: completed ? "completed" : "in_progress", item_count: 2,
      items: rows[0].body.requests.map(({ custom_id }, ordinal) => ({ ordinal, custom_id, request_id: ids[ordinal],
        status_url: `/v1/requests/${ids[ordinal]}${scope}`, status: completed ? "succeeded" : "running" })) });
    try {
      assert.equal(request.headers.authorization, "Bearer fixture-eval-key");
      if (request.url === "/v1/key") {
        return send({ data: {
          kind: "project", account_id: account, project_id: revokedScope ? `proj_${resource.slice(0, -1)}1` : project,
          credential_id: `pkey_${resource}`, principal_id: `svc_${resource}`, api_key_ref: `svc_${resource}`,
          client_ref: clientRef, label: "Fixture", scopes: ["requests:read", "requests:submit"], expires_at: "2099-01-01T00:00:00Z",
        } });
      }
      assert.equal(request.headers["x-tokencraft-client-ref"], clientRef);
      if (request.url === "/v1/chat/batches" && request.method === "POST") {
        const bytes = [];
        for await (const part of request) bytes.push(part);
        rows.push({ idempotency: request.headers["idempotency-key"], body: JSON.parse(Buffer.concat(bytes)) });
        assert.equal(request.headers["x-tokencraft-app-ref"], "evaluation-cli");
        assert.equal(request.headers["x-tokencraft-max-cost-nanos"], "5000000");
        assert.ok(!JSON.stringify(rows.at(-1)).includes(secretAnswer));
        if (!submitted) {
          submitted = true;
          return send({ error: { code: "database_busy", message: query } }, 503);
        }
        return send(batchResponse(), 202);
      }
      if (request.url === `/v1/chat/batches/${batch}`) return send(batchResponse());
      const index = ids.findIndex((id) => request.url === `/v1/generations/${id}` || request.url === `/v1/requests/${id}/result`);
      assert.ok(index >= 0);
      const id = ids[index];
      const model = rows[0].body.requests[index].body.model;
      if (request.url.startsWith("/v1/generations/")) return send({ id, account_id: account, project_id: project,
        status: "succeeded", app_ref: "evaluation-cli", client_ref: clientRef, route: { requested_model: model, model },
        request_url: `/v1/requests/${id}${scope}`, trace_url: `/v1/requests/${id}/trace${scope}`,
        timing: { end_to_end_ms: 24 }, costs: { provider_reported_usd_nanos: "0" } });
      return send({ request_id: id, expires_at: "2099-01-01T00:00:00Z",
        result: { text: JSON.stringify({ label: index ? "different" : secretAnswer }), finish_reason: "stop" } });
    } catch (error) {
      errors.push(error);
      send({ error: { code: "fixture_error" } }, 500);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const env = { ...process.env, TOKENCRAFT_GATEWAY: `http://127.0.0.1:${server.address().port}`, TOKENCRAFT_API_KEY: "fixture-eval-key" };
  const inputs = ["--cases", cases, "--plan", plan];
  const planned = await run(["plan", ...inputs, "--model", "fixture-a", "--model", "fixture-b",
    "--account", account, "--project", project, "--client", clientRef, "--max-cost-nanos", "5000000"], {});
  assert.equal(planned.code, 0, planned.stderr);
  const saved = await readFile(plan, "utf8");
  assert.ok(!saved.includes(secretAnswer) && !saved.includes(query));
  assert.equal(JSON.parse(saved).estimated_cap_usd_nanos, 10_000_000);
  assert.equal(rows.length, 0);
  await writeFile(cases, suite + "\n");
  const edited = await run(["submit", ...inputs], env);
  assert.equal(edited.code, 1);
  assert.match(edited.stderr, /case file changed/);
  await writeFile(cases, suite);
  revokedScope = true;
  const denied = await run(["submit", ...inputs], env);
  assert.match(denied.stderr, /matching the reviewed scope/);
  assert.equal(rows.length, 0);
  revokedScope = false;
  const interrupted = await run(["submit", ...inputs], env);
  assert.match(interrupted.stderr, /HTTP 503/);
  assert.ok(!interrupted.stderr.includes(query));
  const recovered = await run(["submit", ...inputs], env);
  assert.equal(recovered.code, 0, recovered.stderr);
  assert.equal(JSON.parse(recovered.stdout).batch_id, batch);
  assert.deepEqual(rows[0], rows[1]);
  const pending = await run(["grade", ...inputs, "--batch", batch], env);
  assert.equal(pending.code, 2);
  assert.equal(JSON.parse(pending.stdout).status, "in_progress");
  completed = true;
  const graded = await run(["grade", ...inputs, "--batch", batch, "--require-pass"], env);
  assert.equal(graded.code, 1, graded.stderr);
  assert.ok(!graded.stdout.includes(secretAnswer) && !graded.stdout.includes(query));
  const report = JSON.parse(graded.stdout);
  assert.deepEqual(report.results.map((row) => [row.state, row.elapsed_ms, row.reported_usd_nanos]),
    [["passed", 24, "0"], ["failed", 24, "0"]]);
  assert.deepEqual(report.models.map(({ passed, failed, ungraded }) => [passed, failed, ungraded]), [[1, 0, 0], [0, 1, 0]]);
  assert.deepEqual(errors, []);
});
