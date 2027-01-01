import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { matchesHostedCatalog } from "../cloudflare/gateway-runtime.mjs";
import { catalogSecrets, hostedOffers } from "./hosted-catalog.mjs";

const offer = (id, provider, local_binding, adapter = "connector_queue") => ({
  id, provider, local_binding, adapter, model: "fixture", upstream_model: "fixture-model",
  pricing: { kind: "image", usd_nanos_per_image: 100, aspect_ratios: ["1:1"] },
});
const managed = { version: 1, offers: [
  offer("image", "fal", "fal"),
  { ...offer("chat", "fal", "fal-chat", "openai_compatible_chat"),
    pricing: { kind: "text", usd_nanos_per_1000_input_tokens: 1, usd_nanos_per_1000_output_tokens: 2 } },
] };
const byok = { version: 1, offers: [
  offer("a", "fal", "fal-artcraft"), offer("b", "kinovi", "kinovi-artcraft"),
] };

test("the release CLI packs only the selected profiles from a private checkout", (t) => {
  const root = mkdtempSync(join(tmpdir(), "tokencraft-catalog-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "catalog");
  mkdirSync(directory);
  const cli = fileURLToPath(new URL("./hosted-catalog.mjs", import.meta.url));
  const run = (mode) => spawnSync(process.execPath, [cli, directory, mode], { encoding: "utf8" });
  const pilot = join(directory, "provider-pilot.json");
  const customer = join(directory, "artcraft-inference.json");
  const research = join(root, "research.json");
  writeFileSync(research, JSON.stringify({ version: 1, offers: [offer("research", "fal", "fal")] }));
  writeFileSync(join(directory, "artcraft-suppliers.json"), '{"models":{"offline-only":{}}}');
  writeFileSync(pilot, JSON.stringify(managed));
  const single = run("fal");
  assert.equal(single.status, 0, single.stderr);
  assert.deepEqual(JSON.parse(single.stdout), catalogSecrets(managed));

  const missing = run("both");
  assert.equal(missing.status, 1);
  assert.equal(missing.stdout, "");
  writeFileSync(customer, JSON.stringify(byok));
  const both = run("both");
  assert.equal(both.status, 0, both.stderr);
  assert.deepEqual(JSON.parse(both.stdout), catalogSecrets(managed, byok));

  rmSync(pilot);
  symlinkSync(research, pilot);
  const linked = run("both");
  assert.equal(linked.status, 1);
  assert.equal(linked.stdout, "");
  assert.match(linked.stderr, /regular hosted profile/);
});

test("round trips private profile data and checks exact visible IDs before readiness", () => {
  for (const [left, right] of [[managed, byok], [managed, undefined], [undefined, byok]]) {
    const secrets = catalogSecrets(left, right);
    const expected = [...(left?.offers ?? []), ...(right?.offers ?? [])];
    const offers = hostedOffers(secrets.TOKENCRAFT_MANAGED_CATALOG, secrets.TOKENCRAFT_BYOK_CATALOG);
    assert.deepEqual(offers, expected);
    assert.ok(matchesHostedCatalog(secrets, { offers: offers.toReversed() }));
    assert.ok(!matchesHostedCatalog(secrets, { offers: offers.slice(1) }));
    assert.ok(!matchesHostedCatalog(secrets, { offers: [...offers, offers[0]] }));
    assert.ok(!matchesHostedCatalog(secrets, { offers: [{ id: "wrong" }, ...offers.slice(1)] }));
  }
  assert.deepEqual(hostedOffers(), []);
  assert.ok(matchesHostedCatalog({}, { offers: [] }));
});

test("rejects malformed catalogs, wrong funding bindings and duplicate IDs", () => {
  for (const invalid of [null, false, { version: 1, offers: [] }, { ...managed, version: 2 },
    { ...managed, connection_access: {} }, byok, { ...managed, offers: [...managed.offers, managed.offers[1]] }]) {
    assert.throws(() => catalogSecrets(invalid, byok));
  }
  assert.throws(() => catalogSecrets(undefined, managed), /binding/);
  assert.throws(() => catalogSecrets(managed, { ...byok, offers: [offer("image", "fal", "fal-artcraft")] }), /Duplicate/);
  assert.throws(() => catalogSecrets({ ...managed, offers: [offer("x".repeat(5001), "fal", "fal")] }), /binding limit/);
});

test("a damaged or swapped secret fails without echoing its contents", () => {
  const secrets = catalogSecrets(managed, byok);
  const value = JSON.parse(secrets.TOKENCRAFT_MANAGED_CATALOG);
  for (const data of ["sensitive", "", JSON.stringify({ ...value, ids: ["other"] }), secrets.TOKENCRAFT_BYOK_CATALOG]) {
    assert.throws(() => hostedOffers(data), { message: "Invalid hosted catalog secret" });
  }
  assert.equal(matchesHostedCatalog({ TOKENCRAFT_MANAGED_CATALOG: "sensitive" }, { offers: [] }), false);
});
