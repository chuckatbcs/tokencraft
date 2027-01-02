import assert from "node:assert/strict";
import { test } from "node:test";
import { renderHostedConfig } from "./production-config.mjs";
import { gatewayRuntime } from "./gateway-runtime.mjs";
import { consolePage, releaseManifest } from "./production-routes.mjs";

const account = "a".repeat(32);
const revision = "b".repeat(40);
const image = "registry.cloudflare.com/" + account + "/tokencraft-gateway@sha256:" + "c".repeat(64);
const stage = { image, revision, staging: true };
const release = { source_revision: revision };
const staging = {
  CLOUDFLARE_ACCOUNT_ID: account,
  TOKENCRAFT_STAGING_CONSOLE_ORIGIN: "https://tokencraft-console-staging.fixture.workers.dev",
  TOKENCRAFT_CRAFT_IDENTITY_VPC_SERVICE_ID: "00000000-0000-4000-8000-000000000008",
  TOKENCRAFT_CRAFT_IDENTITY_ORIGIN: "https://craft-auth.staging.example.test:8443",
  TOKENCRAFT_CRAFT_IDENTITY_ISSUER: "https://auth-staging.craft.ing/realms/artcraft",
  TOKENCRAFT_ARTCRAFT_PORTAL_URL: "https://app-staging.craft.ing/auth/craft",
};

test("the release manifest keeps the asset bytes and overrides edge revalidation", async () => {
  const request = new Request("https://console.example.test/release.json");
  const assets = { fetch(input) {
    assert.equal(input, request);
    return Response.json(release, { headers: { "Cache-Control": "public, max-age=0, must-revalidate" } });
  } };
  const gateway = "c".repeat(40);
  const response = await releaseManifest(assets, request, gateway);
  assert.equal(response.headers.get("TokenCraft-Gateway-Revision"), gateway);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("Content-Type"), "application/json");
  assert.equal(await response.text(), JSON.stringify(release));
});

test("only a valid configured gateway revision can identify the manifest pairing", async () => {
  for (const [status, configured] of [[200, "bad"], [200, undefined], [503, revision]]) {
    const assets = { fetch: () => new Response("", {
      status, headers: { "TokenCraft-Gateway-Revision": revision },
    }) };
    const response = await releaseManifest(assets, new Request("https://example.test/release.json"), configured);
    assert.equal(response.status, status);
    assert.equal(response.headers.has("TokenCraft-Gateway-Revision"), false);
  }
});

test("old bookmarks redirect to the fixed production origin and retain the path and query", async () => {
  const env = {
    CONSOLE_ORIGIN: "https://token.craft.ing",
    ASSETS: { fetch: () => new Response("console") },
  };
  for (const path of ["/", "/dashboard?tab=usage&sort=a%2Bb", "//other.example.test/path"]) {
    const url = new URL("https://tokencraft-console.brandon-396.workers.dev" + path);
    for (const method of ["GET", "HEAD"]) {
      const response = consolePage(new Request(url, { method }), env, url);
      assert.equal(response.status, 308);
      assert.equal(response.headers.get("Location"), env.CONSOLE_ORIGIN + path);
    }
  }
  for (const origin of [env.CONSOLE_ORIGIN, staging.TOKENCRAFT_STAGING_CONSOLE_ORIGIN]) {
    const url = new URL("/dashboard", origin);
    assert.equal(await consolePage(new Request(url), env, url).text(), "console");
  }
});

test("auth staging renders an independent Worker and runs the gateway in hosted staging mode", () => {
  const config = renderHostedConfig(stage, staging, release);
  assert.equal(config.name, "tokencraft-console-staging");
  assert.ok(config.assets.run_worker_first.includes("/release.json"));
  assert.equal(config.workers_dev, true);
  assert.equal(config.routes, undefined);
  assert.equal(config.preview_urls, false);
  assert.deepEqual(config.triggers.crons, []);
  assert.equal(config.observability.logs.invocation_logs, false);
  assert.equal(config.containers[0].images.gateway.image, image);
  assert.deepEqual(config.vpc_services, [{
    binding: "TOKENCRAFT_CRAFT_IDENTITY_SERVICE",
    service_id: staging.TOKENCRAFT_CRAFT_IDENTITY_VPC_SERVICE_ID,
  }]);

  const bindings = {
    ...config.vars,
    DATABASE_URL: "postgres://fixture:synthetic@db.example.test/tokencraft?sslmode=verify-full",
    SESSION_SECRET: "fixture-session",
    TOKENCRAFT_DEMO_PAYLOAD_KEY: "fixture-payload-key",
    TOKENCRAFT_CRAFT_IDENTITY_SERVICE: { fetch() {} },
    TOKENCRAFT_CRAFT_IDENTITY_SECRET: "s".repeat(43),
  };
  const { processEnv } = gatewayRuntime(bindings);
  assert.equal(processEnv.FOUNDATION_ENV, "staging");
  assert.equal(processEnv.APP_BASE_URL, staging.TOKENCRAFT_STAGING_CONSOLE_ORIGIN);
  assert.equal(processEnv.COOKIE_SECURE, "true");
  assert.equal(processEnv.TOKENCRAFT_CRAFT_IDENTITY_ISSUER, staging.TOKENCRAFT_CRAFT_IDENTITY_ISSUER);
  assert.equal(processEnv.TOKENCRAFT_DISABLE_BYOK_AND_WORKFLOWS, "true");
  assert.throws(() => gatewayRuntime({ ...bindings, TOKENCRAFT_STRIPE_CHECKOUT: "paused" }), /auth staging/);
});

test("an approved staging custom domain replaces the default Worker route", () => {
  const config = renderHostedConfig(stage, {
    ...staging, TOKENCRAFT_STAGING_CONSOLE_ORIGIN: "https://tokencraft-staging.example.test",
  }, release);
  assert.equal(config.workers_dev, false);
  assert.deepEqual(config.routes, [{ pattern: "tokencraft-staging.example.test", custom_domain: true }]);
});

test("auth staging rejects mismatched deployment and product inputs", () => {
  for (const overrides of [
    { TOKENCRAFT_STAGING_CONSOLE_ORIGIN: "https://tokencraft-console.brandon-396.workers.dev" },
    { TOKENCRAFT_STAGING_CONSOLE_ORIGIN: "https://other-staging.fixture.workers.dev" },
    { TOKENCRAFT_STAGING_CONSOLE_ORIGIN: "https://auth-staging.craft.ing" },
    { TOKENCRAFT_CRAFT_IDENTITY_ISSUER: "https://auth.craft.ing/realms/artcraft" },
    { TOKENCRAFT_CRAFT_IDENTITY_ISSUER: "https://auth-staging.craft.ing:8443/realms/craft-staging" },
    { TOKENCRAFT_CRAFT_IDENTITY_ORIGIN: "https://craft-auth.production.example.test:8443" },
    { TOKENCRAFT_ARTCRAFT_PORTAL_URL: "https://app.getartcraft.com/auth/craft" },
  ]) {
    assert.throws(() => renderHostedConfig(stage, { ...staging, ...overrides }, release),
      /staging|craft-staging/);
  }
  assert.throws(() => renderHostedConfig({ ...stage, gatewayRevision: "d".repeat(40) }, staging, release),
    /same console and gateway revision/);
  assert.throws(() => renderHostedConfig(stage, staging, { ...release, static_preview: true }),
    /same-origin hosted console/);
});

test("auth staging rejects live integration settings", () => {
  for (const overrides of [
    { TOKENCRAFT_PROVIDER_PILOT: "true" },
    { TOKENCRAFT_ARTCRAFT_INFERENCE: "true" },
    { TOKENCRAFT_STRIPE_CHECKOUT: "paused" },
    { TOKENCRAFT_CRAFT_WALLET_VPC_SERVICE_ID: staging.TOKENCRAFT_CRAFT_IDENTITY_VPC_SERVICE_ID },
    { TOKENCRAFT_STORAGE_CRAFT_ORIGIN: "https://storage.example.test" },
    { TOKENCRAFT_DISABLE_BYOK_AND_WORKFLOWS: "false" },
  ]) {
    assert.throws(() => renderHostedConfig(stage, { ...staging, ...overrides }, release), /auth staging/);
  }
});

test("production requires Craft Auth and ignores direct issuer settings", () => {
  const production = { image, revision };
  const bindings = {
    ...staging,
    TOKENCRAFT_CRAFT_IDENTITY_ORIGIN: "https://craft-auth.production.example.test:8443",
    TOKENCRAFT_CRAFT_IDENTITY_ISSUER: "https://auth.craft.ing/realms/artcraft",
    TOKENCRAFT_ARTCRAFT_PORTAL_URL: "https://app.getartcraft.com/auth/craft",
  };
  assert.throws(() => renderHostedConfig(production, staging, release), /production identity endpoints/);
  for (const name of ["TOKENCRAFT_CRAFT_IDENTITY_VPC_SERVICE_ID", "TOKENCRAFT_CRAFT_IDENTITY_ORIGIN", "TOKENCRAFT_CRAFT_IDENTITY_ISSUER"]) {
    assert.throws(() => renderHostedConfig(production, { ...bindings, [name]: undefined }, release), /Craft Auth/);
  }
  const config = renderHostedConfig(production, {
    ...bindings,
    TOKENCRAFT_ARTCRAFT_CLIENT_ID: "unused-legacy-client",
    TOKENCRAFT_ARTCRAFT_ISSUER: "https://old.example.test/realms/legacy",
  }, release);
  const selected = renderHostedConfig(production, {
    ...bindings, TOKENCRAFT_PROVIDER_PILOT: "true", TOKENCRAFT_ARTCRAFT_INFERENCE: "true",
    TOKENCRAFT_MANAGED_CATALOG: "private-managed", TOKENCRAFT_BYOK_CATALOG: "private-byok",
  }, release);
  assert.equal(selected.vars.TOKENCRAFT_PROVIDER_CATALOG, "true");
  assert.equal(selected.vars.TOKENCRAFT_ARTCRAFT_INFERENCE, "true");
  assert.doesNotMatch(JSON.stringify(selected), /private-managed|private-byok/);
  assert.equal(config.name, "tokencraft-console");
  assert.equal(config.routes, undefined, "production releases must preserve the existing custom domain");
  assert.equal(config.workers_dev, true);
  assert.ok(config.assets.run_worker_first.includes("/*"));
  assert.ok(config.assets.run_worker_first.includes("!/assets/*"));
  assert.equal(config.vars.CONSOLE_ORIGIN, "https://token.craft.ing");
  assert.equal(config.vars.TOKENCRAFT_CLOUDFLARE_PROFILE, undefined);
  assert.equal(config.vars.TOKENCRAFT_ARTCRAFT_CLIENT_ID, undefined);
  assert.equal(config.vars.TOKENCRAFT_ARTCRAFT_ISSUER, undefined);
  assert.equal(config.vars.TOKENCRAFT_CRAFT_IDENTITY_ISSUER, "https://auth.craft.ing/realms/artcraft");
  assert.deepEqual(config.vpc_services, [{
    binding: "TOKENCRAFT_CRAFT_IDENTITY_SERVICE",
    service_id: bindings.TOKENCRAFT_CRAFT_IDENTITY_VPC_SERVICE_ID,
  }]);
});
