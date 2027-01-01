import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";

const maxCatalogBytes = 64 * 1024;
const maxBindingBytes = 5000;

function checkedOffers(catalog, managed) {
  if (catalog?.version !== 1 || !Array.isArray(catalog.offers) || !catalog.offers.length ||
      Object.keys(catalog).some((key) => key !== "version" && key !== "offers")) {
    throw new Error("Expected a nonempty version 1 hosted offer list");
  }
  let chat = false;
  for (const offer of catalog.offers) {
    if (!offer || typeof offer.id !== "string" || !offer.id || !offer.model || !offer.upstream_model || !offer.pricing) {
      throw new Error("Incomplete hosted offer");
    }
    const { adapter, provider, local_binding: binding } = offer;
    if (managed && provider === "fal" && adapter === "openai_compatible_chat" && binding === "fal-chat" && !chat) {
      chat = true;
      continue;
    }
    const supported = managed ? provider === "fal" && binding === "fal"
      : (provider === "fal" || provider === "kinovi") && binding === provider + "-artcraft";
    if (adapter !== "connector_queue" || !supported) throw new Error("Unsupported hosted provider binding");
  }
  return catalog.offers;
}

function checkCombined(offers) {
  if (new Set(offers.map((offer) => offer.id)).size !== offers.length) throw new Error("Duplicate hosted offer ID");
  if (Buffer.byteLength(JSON.stringify({ version: 1, offers })) > maxCatalogBytes) {
    throw new Error("Hosted catalog exceeds the gateway size limit");
  }
  return offers;
}

// The ID list lets the Worker check the running gateway without putting catalogs in release CI.
function pack(offers) {
  const gzip = gzipSync(JSON.stringify(offers)).toString("base64");
  const value = JSON.stringify({ ids: offers.map((offer) => offer.id), gzip });
  if (Buffer.byteLength(value) > maxBindingBytes) throw new Error("Hosted catalog exceeds the Worker binding limit");
  return value;
}

export function catalogSecrets(managed, artcraft) {
  const fal = managed === undefined ? undefined : checkedOffers(managed, true);
  const byok = artcraft === undefined ? undefined : checkedOffers(artcraft, false);
  if (!fal && !byok) throw new Error("Select a hosted catalog");
  checkCombined([...(fal ?? []), ...(byok ?? [])]);
  return {
    ...(fal && { TOKENCRAFT_MANAGED_CATALOG: pack(fal) }),
    ...(byok && { TOKENCRAFT_BYOK_CATALOG: pack(byok) }),
  };
}

function unpack(value, managed) {
  if (value === undefined) return [];
  try {
    const { gzip, ids } = JSON.parse(value);
    const bytes = gunzipSync(Buffer.from(gzip, "base64"), { maxOutputLength: maxCatalogBytes });
    const offers = checkedOffers({ version: 1, offers: JSON.parse(bytes) }, managed);
    if (JSON.stringify(ids) === JSON.stringify(offers.map((offer) => offer.id))) return offers;
  } catch {
    // JSON and compression errors can contain private input.
  }
  throw new Error("Invalid hosted catalog secret");
}

export function hostedOffers(managed, byok) {
  return checkCombined([...unpack(managed, true), ...unpack(byok, false)]);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , directory, mode = "both"] = process.argv;
  if (!directory || !["fal", "artcraft", "both"].includes(mode) || process.stdout.isTTY) {
    throw new Error("Pipe hosted-catalog.mjs CATALOG_DIRECTORY [fal|artcraft|both] to a Worker secret loader");
  }
  try {
    const load = (name) => {
      const path = join(directory, name);
      if (!lstatSync(path).isFile()) throw new Error("Expected a regular hosted profile file");
      return JSON.parse(readFileSync(path, "utf8"));
    };
    const secrets = catalogSecrets(
      mode === "artcraft" ? undefined : load("provider-pilot.json"),
      mode === "fal" ? undefined : load("artcraft-inference.json"),
    );
    process.stdout.write(JSON.stringify(secrets) + "\n");
  } catch (error) {
    console.error(error instanceof SyntaxError || error.code ? "Cannot read the private hosted catalog" : error.message);
    process.exitCode = 1;
  }
}
