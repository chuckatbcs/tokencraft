import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gzipSync, gunzipSync } from "node:zlib";
import { canonicalOffers } from "./catalog-view.mjs";

const maxCatalogBytes = 64 * 1024;
const maxBindingBytes = 5000;
const offerFields = new Set([
  "id", "model", "provider", "pricing", "capabilities", "adapter", "upstream_model", "local_binding",
]);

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
    if (Object.keys(offer).some((key) => !offerFields.has(key))) throw new Error("Unexpected hosted offer field");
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

// Match Catalog::load and OperationCapability serialization on the reviewed input only.
// The Worker still hashes the entire response without dropping unexpected fields.
function reducedRatio(value) {
  if (!/^\d{1,3}:\d{1,3}$/.test(value)) throw new Error("Invalid hosted aspect ratio");
  const [width, height] = value.split(":").map(Number);
  if (!width || !height || width > 100 || height > 100) throw new Error("Invalid hosted aspect ratio");
  let a = width, b = height;
  while (b) [a, b] = [b, a % b];
  return `${width / a}:${height / a}`;
}

function publicPricing(pricing) {
  const result = { ...pricing };
  if (pricing.aspect_ratios) result.aspect_ratios = [...new Set(pricing.aspect_ratios.map(reducedRatio))].sort();
  if (pricing.durations_seconds) result.durations_seconds = [...new Set(pricing.durations_seconds)].sort((a, b) => a - b);
  return result;
}

function publicCapability(capability) {
  const result = structuredClone(capability);
  if (!Object.keys(result.inputs ?? {}).length) delete result.inputs;
  for (const input of Object.values(result.inputs ?? {})) {
    input.media_types = [...new Set(input.media_types)].sort();
    if (!input.dimensions?.length) delete input.dimensions;
  }
  if (!result.features?.length) delete result.features;
  else result.features = [...new Set(result.features)];
  result.output ??= {};
  for (const [key, value] of Object.entries(result.output)) {
    if (value === null || value === false || (Array.isArray(value) && !value.length)) delete result.output[key];
  }
  for (const key of ["speech_voices", "transcription_language_hints", "max_output_count"]) {
    if (result[key] === null) delete result[key];
  }
  return result;
}

function publicDigest(offers) {
  const rows = offers.map(({ id, model, provider, pricing, capabilities }) => ({
    id, model, provider, pricing: publicPricing(pricing), fixture: false,
    ...(capabilities?.length && { capabilities: capabilities.map(publicCapability) }),
  }));
  return createHash("sha256").update(canonicalOffers(rows)).digest("hex");
}

function pack(offers) {
  const gzip = gzipSync(JSON.stringify(offers)).toString("base64");
  const value = JSON.stringify({ ids: offers.map((offer) => offer.id), publicSha256: publicDigest(offers), gzip });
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
    const { gzip, ids, publicSha256 } = JSON.parse(value);
    const bytes = gunzipSync(Buffer.from(gzip, "base64"), { maxOutputLength: maxCatalogBytes });
    const offers = checkedOffers({ version: 1, offers: JSON.parse(bytes) }, managed);
    if (publicSha256 === publicDigest(offers) && JSON.stringify(ids) === JSON.stringify(offers.map((offer) => offer.id))) return offers;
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
