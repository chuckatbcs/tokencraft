import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { stagesStripeCheckout } from "./gateway-runtime.mjs";

export function activeVersion(deployments) {
  const active = [...deployments].sort((a, b) => Date.parse(b.created_on) - Date.parse(a.created_on))[0];
  const version = active?.versions?.[0];
  if (active?.versions?.length !== 1 || version?.percentage !== 100 ||
      !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(version.version_id)) {
    throw new Error("Production must have a single active Worker version to plan the release");
  }
  return version.version_id;
}

function plainBinding(version, name) {
  const bindings = version?.resources?.bindings;
  if (!Array.isArray(bindings)) throw new Error("The active Worker configuration is unavailable");
  const matches = bindings.filter((binding) => binding.name === name);
  if (matches.length > 1 ||
      (matches.length === 1 && (matches[0].type !== "plain_text" || typeof matches[0].text !== "string"))) {
    throw new Error(`The active Worker has an unsupported ${name} binding`);
  }
  return matches[0]?.text;
}

export function activeGateway(version, accountId) {
  const revision = plainBinding(version, "SOURCE_REVISION");
  const image = plainBinding(version, "TOKENCRAFT_GATEWAY_IMAGE");
  const disabled = plainBinding(version, "TOKENCRAFT_DISABLE_BYOK_AND_WORKFLOWS");
  const prefix = `registry.cloudflare.com/${accountId}/tokencraft-gateway@sha256:`;
  if (!/^[a-f0-9]{32}$/.test(accountId ?? "") || !/^[a-f0-9]{40}$/.test(revision ?? "") ||
      !image?.startsWith(prefix) || !/^[a-f0-9]{64}$/.test(image.slice(prefix.length))) {
    throw new Error("The active Worker does not identify a verified gateway image and revision");
  }
  if (disabled !== undefined && disabled !== "true" && disabled !== "false") {
    throw new Error("The active Worker has an unsupported BYOK and Workflows setting");
  }
  return { revision, image, disabled: disabled === "true" };
}

// An operator sets the epoch on the Worker during promotion, so a release reads it back.
export function cellIdentity(version) {
  const id = plainBinding(version, "TOKENCRAFT_CELL_ID");
  const epoch = plainBinding(version, "TOKENCRAFT_CELL_EPOCH");
  if (id === undefined && epoch === undefined) return undefined;
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(id ?? "") || !/^[1-9][0-9]{0,15}$/.test(epoch ?? "")) {
    throw new Error("The active Worker has an incomplete or invalid cell identity");
  }
  return { id, epoch };
}

export function checkPublishedGateway(version, env) {
  const { image, revision } = activeGateway(version, env.CLOUDFLARE_ACCOUNT_ID);
  if (image !== env.EXPECTED_IMAGE || revision !== env.TOKENCRAFT_GATEWAY_SOURCE_REVISION) {
    throw new Error("The published gateway differs from the release artifact");
  }
  checkCatalog(version, env);
}

export function checkCatalog(version, env) {
  if (plainBinding(version, "SOURCE_REVISION") !== env.TOKENCRAFT_GATEWAY_SOURCE_REVISION) {
    throw new Error("The active Worker does not point to the expected gateway");
  }
  for (const [enabled, flag, secret] of [
    [env.TOKENCRAFT_PROVIDER_PILOT, "TOKENCRAFT_PROVIDER_CATALOG", "TOKENCRAFT_MANAGED_CATALOG"],
    [env.TOKENCRAFT_ARTCRAFT_INFERENCE, "TOKENCRAFT_ARTCRAFT_INFERENCE", "TOKENCRAFT_BYOK_CATALOG"],
  ]) {
    if (!["true", "false"].includes(enabled) || plainBinding(version, flag) !== (enabled === "true" ? "true" : undefined)) {
      throw new Error("The active Worker has an unexpected catalog setting");
    }
    if (enabled === "true") {
      const bindings = version.resources.bindings.filter((binding) => binding.name === secret);
      if (bindings.length !== 1 || bindings[0].type !== "secret_text") {
        throw new Error("The active Worker needs the selected encrypted catalog");
      }
    }
  }
}

export function productionProfile(mode, version) {
  if (mode === "none") return { fal: false, artcraft: false };
  if (mode === "fal") return { fal: true, artcraft: false };
  if (mode === "artcraft") return { fal: false, artcraft: true };
  if (mode === "both") return { fal: true, artcraft: true };
  if (mode !== "preserve") throw new Error("Unknown Cloudflare inference profile");
  const bindings = version?.resources?.bindings;
  if (!Array.isArray(bindings)) throw new Error("The active Worker configuration is unavailable");
  const binding = (name) => {
    const matches = bindings.filter((item) => item.name === name);
    if (matches.length > 1 || (matches.length &&
        (matches[0].type !== "plain_text" || typeof matches[0].text !== "string"))) {
      throw new Error("The active Worker has an unsupported inference configuration");
    }
    return matches[0]?.text;
  };
  const artcraft = binding("TOKENCRAFT_ARTCRAFT_INFERENCE");
  const catalog = binding("TOKENCRAFT_PROVIDER_CATALOG");
  if (artcraft !== undefined && artcraft !== "true") {
    throw new Error("The active Worker has an unsupported ArtCraft inference setting");
  }
  // Older versions used the managed flag to hold an inline catalog. Read only its mode.
  if (catalog !== undefined && catalog !== "true") {
    let managed;
    try {
      managed = JSON.parse(catalog);
    } catch {
      throw new Error("The active Worker has an invalid managed catalog");
    }
    const offers = Array.isArray(managed?.offers) ? managed.offers : [];
    const queue = offers.filter((offer) => offer?.provider === "fal" && offer.local_binding === "fal"
      && offer.adapter === "connector_queue");
    const chat = offers.filter((offer) => offer?.provider === "fal" && offer.local_binding === "fal-chat"
      && offer.adapter === "openai_compatible_chat");
    if (managed?.version !== 1 || queue.length !== 1 || chat.length > 1 || offers.length !== 1 + chat.length) {
      throw new Error("The active Worker has an unsupported managed catalog");
    }
  }
  return { fal: catalog !== undefined, artcraft: artcraft === "true" };
}

export function stripeProfile(mode, version) {
  if (mode !== "preserve") return stagesStripeCheckout(mode) ? "paused" : "off";
  const bindings = version?.resources?.bindings;
  if (!Array.isArray(bindings)) throw new Error("The active Worker configuration is unavailable");
  const stripe = bindings.filter((item) => item.name === "TOKENCRAFT_STRIPE_CHECKOUT");
  if (!stripe.length) return "off";
  if (stripe.length !== 1 || stripe[0].type !== "plain_text" ||
      !["paused", "off"].includes(stripe[0].text)) {
    throw new Error("The active Worker has an unsupported Stripe checkout setting");
  }
  return stripe[0].text;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const [, , mode, stripeMode = "off"] = process.argv;
  try {
    if (mode === "active-version") {
      console.log(activeVersion(JSON.parse(readFileSync(0, "utf8"))));
    } else if (mode === "active-gateway") {
      console.log(JSON.stringify(activeGateway(JSON.parse(readFileSync(0, "utf8")), process.env.CLOUDFLARE_ACCOUNT_ID)));
    } else if (mode === "check-catalog") {
      checkPublishedGateway(JSON.parse(readFileSync(0, "utf8")), process.env);
    } else if (mode === "cell-identity") {
      const cell = cellIdentity(JSON.parse(readFileSync(0, "utf8")));
      if (cell) console.log(`TOKENCRAFT_CELL_ID=${cell.id}\nTOKENCRAFT_CELL_EPOCH=${cell.epoch}`);
    } else {
      const version = mode === "preserve" || stripeMode === "preserve"
        ? JSON.parse(readFileSync(0, "utf8"))
        : undefined;
      const profile = productionProfile(mode, version);
      const stripe = stripeProfile(stripeMode, version);
      console.log(`TOKENCRAFT_PROVIDER_PILOT=${profile.fal}`);
      console.log(`TOKENCRAFT_ARTCRAFT_INFERENCE=${profile.artcraft}`);
      console.log(`TOKENCRAFT_STRIPE_CHECKOUT=${stripe}`);
    }
  } catch (error) {
    if (error instanceof SyntaxError) console.error("Cloudflare did not return valid release metadata");
    else console.error(error.message);
    process.exitCode = 1;
  }
}
