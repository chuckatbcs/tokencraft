import assert from "node:assert/strict";
import { test } from "node:test";
import { forwardCraftAuth, gatewayName, gatewayRuntime, stripeCheckoutSecrets } from "./gateway-runtime.mjs";

const runtime = {
  CONSOLE_ORIGIN: "https://console.example.test",
  DATABASE_URL: "postgres://runtime:fictitious@database.example.test/tokencraft?sslmode=verify-full",
  SESSION_SECRET: "fixture-session-secret",
  TOKENCRAFT_DEMO_PAYLOAD_KEY: "fixture-payload-key",
  SOURCE_REVISION: "a".repeat(40),
  TOKENCRAFT_GATEWAY_IMAGE: `registry.example.test/gateway@sha256:${"b".repeat(64)}`,
  TOKENCRAFT_PROVIDER_CATALOG: "true",
  TOKENCRAFT_MANAGED_CATALOG: "fixture-managed-catalog",
  TOKENCRAFT_BYOK_CATALOG: "fixture-byok-catalog",
  TOKENCRAFT_ARTCRAFT_INFERENCE: "true",
  TOKENCRAFT_PROVIDER_CREDENTIAL_KEY: "fixture-vault-key",
  FAL_KEY: "fixture-fal-key",
  TOKENCRAFT_CRAFT_IDENTITY_ORIGIN: "https://craft-auth.example.test",
  TOKENCRAFT_CRAFT_IDENTITY_ISSUER: "https://identity.example.test/realms/example",
  TOKENCRAFT_CRAFT_IDENTITY_SECRET: "s".repeat(43),
  TOKENCRAFT_CRAFT_IDENTITY_SERVICE: { fetch() {} },
  TOKENCRAFT_CRAFT_IDENTITY_VPC_SERVICE_ID: "00000000-0000-0000-0000-000000000001",
};

test("a console-only release uses the same gateway name with inference enabled", async () => {
  const previous = { ...runtime, WORKER_VERSION: { id: "old-worker" } };
  const newer = { ...runtime, WORKER_VERSION: { id: "new-worker" } };
  const name = await gatewayName(previous);
  assert.match(name, /^gateway-[\da-f]{32}$/);
  assert.equal(await gatewayName(newer), name);
});

test("changes to shipped runtime inputs select a fresh gateway", async () => {
  const existing = await gatewayName(runtime);
  for (const [key, value] of Object.entries(runtime)) {
    if (["TOKENCRAFT_CRAFT_IDENTITY_SERVICE", "TOKENCRAFT_PROVIDER_CATALOG", "TOKENCRAFT_ARTCRAFT_INFERENCE"].includes(key)) continue;
    const changed = key === "TOKENCRAFT_CRAFT_IDENTITY_SECRET" ? "t".repeat(43) : `${value}-changed`;
    assert.notEqual(await gatewayName({ ...runtime, [key]: changed }), existing, key);
  }
  assert.notEqual(await gatewayName({ ...runtime, TOKENCRAFT_PROVIDER_CATALOG: undefined }), existing);
  assert.notEqual(await gatewayName({ ...runtime, TOKENCRAFT_ARTCRAFT_INFERENCE: undefined }), existing);
});

test("the gateway only receives enabled catalog secrets and rejects legacy inline configuration", async () => {
  const managed = { ...runtime, TOKENCRAFT_ARTCRAFT_INFERENCE: undefined };
  const byok = { ...runtime, TOKENCRAFT_PROVIDER_CATALOG: undefined };
  assert.equal(gatewayRuntime(managed).processEnv.TOKENCRAFT_MANAGED_CATALOG, runtime.TOKENCRAFT_MANAGED_CATALOG);
  assert.equal(gatewayRuntime(managed).processEnv.TOKENCRAFT_BYOK_CATALOG, undefined);
  assert.equal(gatewayRuntime(byok).processEnv.TOKENCRAFT_BYOK_CATALOG, runtime.TOKENCRAFT_BYOK_CATALOG);
  assert.equal(gatewayRuntime(byok).processEnv.TOKENCRAFT_MANAGED_CATALOG, undefined);
  assert.equal(await gatewayName(byok), await gatewayName({ ...byok, TOKENCRAFT_MANAGED_CATALOG: "rotated" }));
  assert.throws(() => gatewayRuntime({ ...managed, TOKENCRAFT_MANAGED_CATALOG: "" }), /Missing private/);
  assert.throws(() => gatewayRuntime({ ...byok, TOKENCRAFT_BYOK_CATALOG: undefined }), /Missing private/);
  assert.throws(() => gatewayRuntime({ ...runtime, TOKENCRAFT_PROVIDER_CATALOG: '{"offers":[]}' }), /inference setting/);
});

test("inactive provider secrets stay out of the runtime and changing them never restarts it", async () => {
  const inactive = { ...runtime, TOKENCRAFT_PROVIDER_CATALOG: undefined, TOKENCRAFT_ARTCRAFT_INFERENCE: undefined };
  const { usesConnectors, processEnv } = gatewayRuntime(inactive);
  assert.equal(usesConnectors, false);
  assert.equal(Object.hasOwn(processEnv, "FAL_KEY"), false);
  assert.equal(Object.hasOwn(processEnv, "TOKENCRAFT_PROVIDER_CREDENTIAL_KEY"), false);
  assert.equal(await gatewayName(inactive), await gatewayName({ ...inactive, FAL_KEY: "other-fixture-key" }));
  await assert.rejects(gatewayName({ ...runtime, FAL_KEY: undefined }), /fal Worker secret is missing/);
  await assert.rejects(gatewayName({ ...runtime, TOKENCRAFT_GATEWAY_IMAGE: undefined }), /release identity is missing/);
});

test("disabling BYOK and Workflows reaches the gateway and selects a fresh instance", async () => {
  const disabled = { ...runtime, TOKENCRAFT_DISABLE_BYOK_AND_WORKFLOWS: "true" };
  assert.equal(gatewayRuntime(runtime).processEnv.TOKENCRAFT_DISABLE_BYOK_AND_WORKFLOWS, undefined);
  assert.equal(gatewayRuntime(disabled).processEnv.TOKENCRAFT_DISABLE_BYOK_AND_WORKFLOWS, "true");
  assert.notEqual(await gatewayName(disabled), await gatewayName(runtime));
});

test("a cell epoch reaches the gateway, selects a fresh instance, and requires a cell ID", async () => {
  const named = { ...runtime, TOKENCRAFT_CELL_ID: "fixture-cell", TOKENCRAFT_CELL_EPOCH: "1" };
  const { processEnv } = gatewayRuntime(named);
  assert.deepEqual([processEnv.TOKENCRAFT_CELL_ID, processEnv.TOKENCRAFT_CELL_EPOCH], ["fixture-cell", "1"]);
  assert.notEqual(await gatewayName(named), await gatewayName({ ...named, TOKENCRAFT_CELL_EPOCH: "2" }));
  assert.throws(() => gatewayRuntime({ ...runtime, TOKENCRAFT_CELL_EPOCH: "1" }), /together/);
});

test("MCP registration reaches the gateway and selects a fresh instance", async () => {
  const clients = JSON.stringify([{
    client_id: "fixture-mcp",
    name: "Fixture MCP client",
    redirect_uris: ["http://127.0.0.1:37653/callback"],
  }]);
  const enabled = { ...runtime, TOKENCRAFT_MCP_CLIENTS: clients };
  assert.equal(gatewayRuntime(runtime).processEnv.TOKENCRAFT_MCP_ORIGIN, undefined);
  assert.equal(gatewayRuntime(runtime).processEnv.TOKENCRAFT_MCP_CLIENTS, undefined);
  const { processEnv } = gatewayRuntime(enabled);
  assert.equal(processEnv.TOKENCRAFT_MCP_ORIGIN, runtime.CONSOLE_ORIGIN);
  assert.equal(processEnv.TOKENCRAFT_MCP_CLIENTS, clients);
  assert.notEqual(await gatewayName(enabled), await gatewayName(runtime));
  assert.notEqual(await gatewayName(enabled), await gatewayName({
    ...enabled,
    TOKENCRAFT_MCP_CLIENTS: clients.replace("fixture-mcp", "updated-mcp"),
  }));
});

test("Storage Craft credentials reach the gateway only when the import origin is configured", async () => {
  const secret = "fixture-storage-app-secret";
  const unused = { ...runtime, TOKENCRAFT_STORAGE_CRAFT_APP_SECRET: secret };
  assert.equal(gatewayRuntime(unused).processEnv.TOKENCRAFT_STORAGE_CRAFT_APP_SECRET, undefined);
  assert.equal(await gatewayName(unused), await gatewayName(runtime));
  const enabled = { ...unused, TOKENCRAFT_STORAGE_CRAFT_ORIGIN: "https://storage.example.test" };
  assert.equal(gatewayRuntime(enabled).processEnv.TOKENCRAFT_STORAGE_CRAFT_APP_SECRET, secret);
  assert.notEqual(await gatewayName(enabled), await gatewayName(runtime));
  assert.throws(() => gatewayRuntime({ ...enabled, TOKENCRAFT_STORAGE_CRAFT_APP_SECRET: undefined }), /app secret is missing/);
  assert.throws(() => gatewayRuntime({ ...enabled, TOKENCRAFT_STORAGE_CRAFT_ACCESS_CLIENT_ID: "fixture-access" }), /both Storage Craft Access/);
  const access = { ...enabled, TOKENCRAFT_STORAGE_CRAFT_ACCESS_CLIENT_ID: "fixture-access",
    TOKENCRAFT_STORAGE_CRAFT_ACCESS_CLIENT_SECRET: "fixture-access-secret" };
  assert.equal(gatewayRuntime(access).processEnv.TOKENCRAFT_STORAGE_CRAFT_ACCESS_CLIENT_SECRET, "fixture-access-secret");
  assert.notEqual(await gatewayName(access), await gatewayName(enabled));
});

test("staged Stripe reaches the gateway with checkout purchases paused", async () => {
  const secrets = Object.fromEntries(stripeCheckoutSecrets.map((key) => [key, `fixture-${key}`]));
  const unconfigured = { ...runtime, ...secrets };
  for (const key of stripeCheckoutSecrets) {
    assert.equal(Object.hasOwn(gatewayRuntime(unconfigured).processEnv, key), false);
  }
  assert.equal(await gatewayName(unconfigured), await gatewayName(runtime));

  const staged = { ...unconfigured, TOKENCRAFT_STRIPE_CHECKOUT: "paused" };
  const { processEnv } = gatewayRuntime(staged);
  assert.equal(processEnv.TOKENCRAFT_ENABLE_MANAGED_CREDITS, "true");
  assert.equal(processEnv.TOKENCRAFT_CHECKOUT_PROCESSOR, "stripe_live");
  assert.equal(processEnv.TOKENCRAFT_PAUSE_NEW_CHECKOUTS, "true");
  assert.notEqual(await gatewayName(staged), await gatewayName(unconfigured));
  for (const [key, value] of Object.entries(secrets)) {
    assert.equal(processEnv[key], value);
    assert.throws(() => gatewayRuntime({ ...staged, [key]: "" }), new RegExp(key));
    assert.notEqual(await gatewayName({ ...staged, [key]: `${value}-rotated` }), await gatewayName(staged));
  }
  assert.throws(() => gatewayRuntime({ ...staged, TOKENCRAFT_STRIPE_CHECKOUT: "open" }), /Unknown Cloudflare Stripe/);
});

test("the Wallet VPC binding enables billing reads without hosted checkout", async () => {
  const secret = "a".repeat(43);
  const disabled = { ...runtime, TOKENCRAFT_CRAFT_WALLET_KEY: secret };
  assert.equal(gatewayRuntime(disabled).processEnv.TOKENCRAFT_CRAFT_WALLET_ORIGIN, undefined);
  const enabled = { ...disabled, TOKENCRAFT_CRAFT_WALLET_VPC_SERVICE_ID: "service-id", CRAFT_WALLET: { fetch() {} } };
  const { processEnv } = gatewayRuntime(enabled);
  assert.equal(processEnv.TOKENCRAFT_CRAFT_WALLET_ORIGIN, "http://tokencraft-wallet.invalid");
  assert.equal(processEnv.TOKENCRAFT_CRAFT_WALLET_READ_ONLY, "true");
  assert.equal(processEnv.TOKENCRAFT_CHECKOUT_PROCESSOR, undefined);
  assert.throws(() => gatewayRuntime({ ...enabled, CRAFT_WALLET: undefined }), /private binding/);
  assert.notEqual(await gatewayName(enabled), await gatewayName({
    ...enabled, TOKENCRAFT_CRAFT_WALLET_VPC_SERVICE_ID: "replacement",
  }));
});

test("Craft Auth fails closed without the private binding and keeps identity inputs out of unrelated variables", () => {
  const { processEnv } = gatewayRuntime(runtime);
  assert.equal(processEnv.TOKENCRAFT_CRAFT_IDENTITY_ORIGIN, "http://tokencraft-craft-auth.invalid");
  assert.equal(Object.hasOwn(processEnv, "TOKENCRAFT_CRAFT_IDENTITY_SECRET"), false);
  assert.equal(Object.hasOwn(processEnv, "TOKENCRAFT_CRAFT_IDENTITY_SERVICE"), false);
  const legacyOnly = Object.fromEntries(Object.entries(runtime).filter(([name]) => !name.startsWith("TOKENCRAFT_CRAFT_IDENTITY_")));
  Object.assign(legacyOnly, {
    TOKENCRAFT_ARTCRAFT_ISSUER: "https://old.example.test/realms/legacy",
    TOKENCRAFT_ARTCRAFT_CLIENT_ID: "unused-legacy-client",
    TOKENCRAFT_ARTCRAFT_CLIENT_SECRET: "unused-fixture-secret",
  });
  assert.throws(() => gatewayRuntime(legacyOnly), /Craft Auth VPC binding/);
  assert.deepEqual(gatewayRuntime({ ...legacyOnly, ...runtime }).processEnv, processEnv);
  assert.throws(() => gatewayRuntime({ ...runtime, TOKENCRAFT_CRAFT_IDENTITY_SERVICE: undefined }), /Craft Auth VPC binding/);
  assert.throws(() => gatewayRuntime({ ...runtime, TOKENCRAFT_CRAFT_IDENTITY_ORIGIN: "http://craft-auth.example.test" }), /exact HTTPS origin/);
});

test("Craft Auth egress forwards a scoped session check to the configured private port", async () => {
  const env = {
    ...runtime,
    TOKENCRAFT_CRAFT_IDENTITY_ORIGIN: "https://craft-auth.example.test:8443",
    TOKENCRAFT_CRAFT_IDENTITY_SERVICE: {
      async fetch(request) {
        assert.equal(request.url, "https://craft-auth.example.test:8443/v1/products/tokencraft/sessions/check");
        assert.equal(request.redirect, "manual");
        assert.equal(request.headers.get("Cache-Control"), "no-store");
        assert.equal(request.headers.get("Authorization"), `Bearer ${runtime.TOKENCRAFT_CRAFT_IDENTITY_SECRET}`);
        assert.deepEqual(await request.json(), { session: "fixture" });
        return Response.json({ localAccountId: "fixture" });
      },
    },
  };
  assert.equal(gatewayRuntime(env).processEnv.TOKENCRAFT_CRAFT_IDENTITY_ORIGIN, "http://tokencraft-craft-auth.invalid");
  const check = new Request("http://tokencraft-craft-auth.invalid/v1/products/tokencraft/sessions/check", {
    method: "POST", body: JSON.stringify({ session: "fixture" }), headers: { Authorization: "Bearer fixture" },
  });
  assert.equal((await forwardCraftAuth(env, check)).status, 200);
  const unrelated = new Request("http://tokencraft-craft-auth.invalid/v1/products/craft-hub/sessions/check", { method: "POST" });
  assert.equal((await forwardCraftAuth(env, unrelated)).status, 403);
});
