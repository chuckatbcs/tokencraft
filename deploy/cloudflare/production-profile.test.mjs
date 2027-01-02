import assert from "node:assert/strict";
import { test } from "node:test";
import { activeGateway, activeVersion, cellIdentity, checkCatalog, checkPublishedGateway, productionProfile, stripeProfile } from "./production-profile.mjs";

const legacyImage = { id: "fixture_image", provider: "fal", local_binding: "fal", adapter: "connector_queue" };
const legacyChat = { id: "fixture_chat", provider: "fal", local_binding: "fal-chat", adapter: "openai_compatible_chat" };
const fal = { type: "plain_text", name: "TOKENCRAFT_PROVIDER_CATALOG",
  text: JSON.stringify({ version: 1, offers: [legacyImage] }) };
const artcraft = { type: "plain_text", name: "TOKENCRAFT_ARTCRAFT_INFERENCE", text: "true" };
const worker = (bindings) => ({ resources: { bindings } });
const plain = (name, text) => ({ type: "plain_text", name, text });
const account = "a".repeat(32);
const revision = "b".repeat(40);
const image = `registry.cloudflare.com/${account}/tokencraft-gateway@sha256:${"c".repeat(64)}`;
const gateway = [plain("SOURCE_REVISION", revision), plain("TOKENCRAFT_GATEWAY_IMAGE", image)];

test("release verification uses deployed flags and encrypted bindings for all four catalog modes", () => {
  const managed = plain("TOKENCRAFT_PROVIDER_CATALOG", "true");
  const secrets = ["TOKENCRAFT_MANAGED_CATALOG", "TOKENCRAFT_BYOK_CATALOG"].map((name) => ({ name, type: "secret_text" }));
  for (const mode of ["none", "fal", "artcraft", "both"]) {
    const profile = productionProfile(mode);
    const env = {
      TOKENCRAFT_GATEWAY_SOURCE_REVISION: revision,
      TOKENCRAFT_PROVIDER_PILOT: String(profile.fal),
      TOKENCRAFT_ARTCRAFT_INFERENCE: String(profile.artcraft),
    };
    const flags = [...(profile.fal ? [managed] : []), ...(profile.artcraft ? [artcraft] : [])];
    const active = worker([...gateway, ...flags, ...secrets]);
    checkCatalog(active, env);
    assert.throws(() => checkCatalog(active, { ...env, TOKENCRAFT_GATEWAY_SOURCE_REVISION: "old" }), /gateway/);
    assert.throws(() => checkCatalog(active, { ...env, TOKENCRAFT_PROVIDER_PILOT: String(!profile.fal) }), /setting/);
    assert.throws(() => checkCatalog(worker([...gateway, fal]), env), /setting/);
    if (flags.length) {
      assert.throws(() => checkCatalog(worker([...gateway, ...flags]), env), /encrypted/);
      assert.throws(() => checkCatalog(worker([...gateway, ...flags, ...secrets.map(({ name }) => plain(name, "private"))]), env), /encrypted/);
    }
  }
});

test("release planning recovers the active image and feature setting from Worker metadata", () => {
  assert.deepEqual(activeGateway(worker(gateway), account), { revision, image, disabled: false });
  assert.deepEqual(activeGateway(worker([
    ...gateway, plain("TOKENCRAFT_DISABLE_BYOK_AND_WORKFLOWS", "true"),
  ]), account), { revision, image, disabled: true });
});

test("release planning rejects invalid and ambiguous active gateway metadata", () => {
  assert.throws(() => activeGateway(worker([gateway[0]]), account), /verified gateway image and revision/);
  assert.throws(() => activeGateway(worker([...gateway, gateway[0]]), account), /unsupported SOURCE_REVISION/);
  assert.throws(() => activeGateway(worker(gateway), "d".repeat(32)), /verified gateway image and revision/);
  assert.throws(() => activeGateway(worker([
    gateway[0], plain("TOKENCRAFT_GATEWAY_IMAGE", `${image}@sha256:extra`),
  ]), account), /verified gateway image and revision/);
  assert.throws(() => activeGateway(worker([
    ...gateway, { type: "secret_text", name: "TOKENCRAFT_DISABLE_BYOK_AND_WORKFLOWS" },
  ]), account), /unsupported TOKENCRAFT_DISABLE_BYOK_AND_WORKFLOWS/);
});

test("a release keeps the cell identity set on the active Worker", () => {
  const cell = [plain("TOKENCRAFT_CELL_ID", "studio"), plain("TOKENCRAFT_CELL_EPOCH", "2")];
  assert.deepEqual(cellIdentity(worker([...gateway, ...cell])), { id: "studio", epoch: "2" });
  assert.equal(cellIdentity(worker(gateway)), undefined);
  for (const bindings of [[cell[0]], [cell[1]], [cell[0], plain("TOKENCRAFT_CELL_EPOCH", "0")],
    [plain("TOKENCRAFT_CELL_ID", "studio\nINJECTED=1"), cell[1]]]) {
    assert.throws(() => cellIdentity(worker(bindings)), /incomplete or invalid cell identity/);
  }
  assert.throws(() => cellIdentity(worker([...cell, cell[1]])), /unsupported TOKENCRAFT_CELL_EPOCH/);
});

test("preserve retains the modes in the active configuration", () => {
  assert.deepEqual(productionProfile("preserve", worker([fal, artcraft, { name: "FAL_KEY", type: "secret_text" }])),
    productionProfile("both"));
  assert.deepEqual(productionProfile("preserve", worker([{ ...fal, text: "true" }, artcraft,
    { name: "TOKENCRAFT_BYOK_CATALOG", type: "secret_text" },
    { name: "TOKENCRAFT_MANAGED_CATALOG", type: "secret_text" }])), productionProfile("both"));
  assert.deepEqual(productionProfile("preserve", worker([fal])), productionProfile("fal"));
  const current = { ...fal, text: JSON.stringify({ version: 1,
    offers: [legacyChat, legacyImage],
  }) };
  assert.deepEqual(productionProfile("preserve", worker([current])), productionProfile("fal"));
  assert.deepEqual(productionProfile("preserve", worker([artcraft])), productionProfile("artcraft"));
  assert.deepEqual(productionProfile("preserve", worker([])), productionProfile("none"));
});

test("an ambiguous configuration fails without exposing binding contents", () => {
  assert.throws(() => productionProfile("preserve", worker([fal, fal])), /unsupported inference configuration/);
  assert.throws(() => productionProfile("preserve", worker([{ ...artcraft, text: "false" }])),
    /unsupported ArtCraft inference setting/);
  assert.throws(() => productionProfile("preserve", worker([{ ...fal, text: "sensitive fixture" }])),
    { message: "The active Worker has an invalid managed catalog" });
  for (const offers of [[legacyChat], [legacyImage, legacyImage], [{ ...legacyImage, provider: "other" }]]) {
    const unknown = { ...fal, text: JSON.stringify({ version: 1, offers }) };
    assert.throws(() => productionProfile("preserve", worker([unknown])), /unsupported managed catalog/);
  }
  assert.throws(() => productionProfile("preserve"), /configuration is unavailable/);
});

test("production preserves Stripe staging and rejects unsupported configurations", () => {
  const stripe = { type: "plain_text", name: "TOKENCRAFT_STRIPE_CHECKOUT", text: "paused" };
  assert.equal(stripeProfile("preserve", worker([fal, stripe])), "paused");
  assert.equal(stripeProfile("preserve", worker([fal])), "off");
  assert.equal(stripeProfile("off", worker([stripe])), "off");
  assert.equal(stripeProfile("paused"), "paused");
  assert.throws(() => stripeProfile("preserve", worker([stripe, stripe])), /unsupported Stripe/);
  assert.throws(() => stripeProfile("preserve", worker([{ ...stripe, type: "secret_text" }])), /unsupported Stripe/);
  assert.throws(() => stripeProfile("preserve", worker([{ ...stripe, text: "open" }])), /unsupported Stripe/);
});

test("the latest deployment must send all traffic to exactly one version", () => {
  const older = { created_on: "2026-01-01T00:00:00Z", versions: [
    { version_id: "87d75895-6657-4ea2-a4be-78044212a01b", percentage: 100 },
  ] };
  const newer = { created_on: "2026-01-02T00:00:00Z", versions: [
    { version_id: "cbd57497-5eb8-4eed-8130-83b43886bbb3", percentage: 100 },
  ] };
  assert.equal(activeVersion([newer, older]), newer.versions[0].version_id);
  const split = { ...newer, versions: newer.versions.concat(older.versions) };
  assert.throws(() => activeVersion([older, split]), /single active Worker version/);
  assert.throws(() => activeVersion([]), /single active Worker version/);
});

test("published gateway must match the tested image even at the same revision", () => {
  const env = { CLOUDFLARE_ACCOUNT_ID: account, EXPECTED_IMAGE: image,
    TOKENCRAFT_GATEWAY_SOURCE_REVISION: revision, TOKENCRAFT_PROVIDER_PILOT: "false",
    TOKENCRAFT_ARTCRAFT_INFERENCE: "false" };
  checkPublishedGateway(worker(gateway), env);
  assert.throws(() => checkPublishedGateway(worker(gateway), { ...env, EXPECTED_IMAGE: image + "0" }), /artifact/);
});
