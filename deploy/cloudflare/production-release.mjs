import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const consoleReleaseFiles = new Set([
  ".github/workflows/ci.yml",
  ".github/workflows/cloudflare-auth-staging.yml",
  ".github/workflows/cloudflare-production.yml",
  ".github/workflows/container-smoke.yml",
  ".github/workflows/release-cutover.yml",
  "deploy/cloudflare/gateway-runtime.mjs",
  "deploy/cloudflare/gateway-runtime.test.mjs",
  "deploy/cloudflare/production-config.mjs",
  "deploy/cloudflare/production-config.test.mjs",
  "deploy/cloudflare/production-profile.mjs",
  "deploy/cloudflare/production-profile.test.mjs",
  "deploy/cloudflare/production-release.mjs",
  "deploy/cloudflare/production-release.test.mjs",
  "deploy/cloudflare/production-routes.mjs",
  "deploy/cloudflare/production-worker.mjs",
  "deploy/cloudflare/gateway-startup.mjs",
  "deploy/cloudflare/gateway-startup.test.mjs",
  // These Python fixtures run only in CI and are excluded from the gateway build.
  "scripts/smoke_connector_recovery.py",
  "scripts/smoke_inference_plugins.py",
  "scripts/test_smoke_media_deadlines.py",
  "scripts/smoke_hosted_console.sh",
  "scripts/test_smoke_hosted_console.py",
]);

export function releasePlan(changes) {
  if (changes.some((path) => path.startsWith("crates/db/migrations/") || path.startsWith("deploy/postgres/"))) {
    return "database";
  }
  return changes.every((path) => path.startsWith("frontend/") || path.startsWith("docs/") || consoleReleaseFiles.has(path))
    ? "reuse" : "gateway";
}

export function compareRelease(gatewayRevision, revision) {
  if (![gatewayRevision, revision].every((value) => /^[a-f0-9]{40}$/.test(value ?? ""))) {
    throw new Error("Compare two full Git source revisions for a production release");
  }
  const changes = execFileSync("git", ["diff", "--name-only", "--no-renames", "-z", gatewayRevision, revision], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    encoding: "utf8",
  }).split("\0").filter(Boolean);
  return releasePlan(changes);
}

export async function verifyRelease(env, {
  request = fetch, now = Date.now, wait = (ms) => new Promise(resolve => setTimeout(resolve, ms)),
} = {}) {
  const { RELEASE_REVISION: consoleSha, TOKENCRAFT_GATEWAY_SOURCE_REVISION: gatewaySha } = env;
  if (![consoleSha, gatewaySha].every(value => /^[a-f0-9]{40}$/.test(value ?? ""))) {
    throw new Error("Missing production release identity");
  }
  const start = now();
  const deadline = start + 105_000;
  async function get(path, limit) {
    const remaining = deadline - now();
    if (remaining <= 0) return;
    try {
      const response = await request(new URL(path, "https://token.craft.ing"), {
        signal: AbortSignal.timeout(Math.min(remaining, limit)), redirect: "manual", cache: "no-store",
      });
      if (response.status === 200) return { headers: response.headers, body: await response.json() };
      await response.body?.cancel();
    } catch { /* Only report aggregate readiness. */ }
  }
  for (let attempt = 1; attempt <= 12 && now() < deadline; attempt++) {
    const ready = await get("/ready", 55_000);
    if (ready?.body?.ready === true) {
      const release = await get("/release.json", 20_000);
      if (release) {
        if (ready.headers.get("TokenCraft-Source-Revision") !== gatewaySha ||
            release.headers.get("TokenCraft-Gateway-Revision") !== gatewaySha ||
            release.body?.source_revision !== consoleSha) {
          throw new Error("Stale or inconsistent console and gateway release");
        }
        if (now() < deadline) return { attempt, elapsedMs: now() - start, consoleSha, gatewaySha };
      }
    }
    if (attempt < 12 && now() < deadline) await wait(Math.min(5_000, deadline - now()));
  }
  throw new Error("Production readiness budget exhausted");
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  if (process.argv[2] === "verify") console.log(await verifyRelease(process.env));
  else console.log(compareRelease(...process.argv.slice(2)));
}
