import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { test } from "node:test";
import { releasePlan, verifyRelease } from "./production-release.mjs";

test("reuses the active gateway for console, documentation, and release tooling", () => {
  assert.equal(releasePlan([]), "reuse");
  assert.equal(releasePlan([
    "frontend/src/App.tsx", "docs/deployment.md", ".github/workflows/cloudflare-production.yml",
    ".github/workflows/release-cutover.yml", ".github/workflows/cloudflare-auth-staging.yml",
    "deploy/cloudflare/production-config.test.mjs", "deploy/cloudflare/production-worker.mjs",
    "deploy/cloudflare/production-routes.mjs",
    "deploy/cloudflare/gateway-startup.mjs", "deploy/cloudflare/gateway-startup.test.mjs",
    "deploy/cloudflare/production-profile.mjs", "deploy/cloudflare/production-profile.test.mjs",
  ]), "reuse");
});

test("uses the tested gateway when its code or API contract changes", () => {
  assert.equal(releasePlan(["frontend/src/App.tsx", "crates/bin/api-gateway/src/auth/mod.rs"]), "gateway");
  assert.equal(releasePlan(["contracts/openapi.json"]), "gateway");
});

test("leaves migrations and runtime grant changes for the manual rollout", () => {
  assert.equal(releasePlan(["crates/db/migrations/0152_example.sql", "crates/bin/api-gateway/src/auth/mod.rs"]), "database");
  assert.equal(releasePlan(["deploy/postgres/grant-runtime.sql"]), "database");
});

const gateway = "1".repeat(40);
const consoleSha = "2".repeat(40);
const env = { TOKENCRAFT_GATEWAY_SOURCE_REVISION: gateway, RELEASE_REVISION: consoleSha };
function pair(source = gateway, manifest = consoleSha, binding = gateway) {
  return [
    Response.json({ ready: true }, { headers: { "TokenCraft-Source-Revision": source } }),
    Response.json({ source_revision: manifest }, { headers: { "TokenCraft-Gateway-Revision": binding } }),
  ];
}

test("a cold gateway must recover inside the release budget with both exact revisions", async () => {
  let time = 0;
  const responses = [new Response(null, { status: 503 }), ...pair()];
  const result = await verifyRelease(env, {
    request: () => responses.shift(), now: () => time, wait: (ms) => { time += ms; },
  });
  assert.deepEqual(result, { attempt: 2, elapsedMs: 5000, consoleSha, gatewaySha: gateway });
});

test("a stale gateway, console or manifest binding stops verification without polling past it", async () => {
  for (const responses of [pair(consoleSha), pair(gateway, gateway), pair(gateway, consoleSha, consoleSha)]) {
    await assert.rejects(verifyRelease(env, {
      request: () => responses.shift(), wait: () => assert.fail("must stop"),
    }), /inconsistent/);
  }
});

test("two failed cold starts stop for manual recovery even if retries remain", async () => {
  let time = 0;
  let calls = 0;
  await assert.rejects(verifyRelease(env, {
    request: () => { time += 47_500; calls++; throw Error("transport"); },
    now: () => time, wait: (ms) => { time += ms; },
  }), /budget exhausted/);
  assert.equal(time, 105_000);
  assert.equal(calls, 2);
});

test("the production job cleans up private metadata in the step that creates it", () => {
  const workflow = readFileSync(new URL("../../.github/workflows/cloudflare-production.yml", import.meta.url), "utf8");
  const steps = workflow.split(/^      - name:/m);
  const planning = steps.filter(step => step.includes("$version_file"));
  assert.equal(planning.length, 1);
  assert.match(planning[0], /version_file=\$\(mktemp\)\s+trap '[^']*\$version_file[^']*' EXIT/);
  const publish = steps.find(step => step.includes("production-release.mjs verify"));
  assert.ok(publish.includes("Stop rollout") && publish.indexOf("Stop rollout") < publish.indexOf("WRANGLER_OUTPUT_FILE_PATH"));
  assert.doesNotMatch(publish, /wrangler[^\n]* rollback /);
});

test("only reviewed fixture diagnostics can accompany a console release", () => {
  const files = ["scripts/smoke_connector_recovery.py", "scripts/smoke_inference_plugins.py",
    "scripts/test_smoke_media_deadlines.py"];
  assert.equal(releasePlan(files), "reuse");
  assert.equal(releasePlan([...files, "scripts/smoke_workflow_contract.py"]), "gateway");
  assert.equal(releasePlan([...files, "scripts/native_package.py"]), "gateway");
});
