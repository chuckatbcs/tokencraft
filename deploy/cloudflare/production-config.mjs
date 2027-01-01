import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { gatewayRoutes, releaseManifestRoute } from "./production-routes.mjs";
import { stagesStripeCheckout } from "./gateway-runtime.mjs";
import { compareRelease } from "./production-release.mjs";

const assets = new URL("../../frontend/dist/", import.meta.url);
const stagingWorker = "tokencraft-console-staging";

function isStagingHost(url) {
  return url?.hostname.split(/[.-]/).includes("staging") ?? false;
}

function stagingConsole(value) {
  const url = URL.parse(value ?? "");
  if (!isStagingHost(url) || url.protocol !== "https:" || url.username || url.password ||
      url.port || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Set TOKENCRAFT_STAGING_CONSOLE_ORIGIN to the exact HTTPS staging console origin");
  }
  if (url.hostname.endsWith(".workers.dev") &&
      !/^tokencraft-console-staging\.[a-z0-9-]+\.workers\.dev$/.test(url.hostname)) {
    throw new Error("Use the tokencraft-console-staging Worker hostname or an approved staging custom domain");
  }
  return url;
}

export function renderHostedConfig({ image, revision, gatewayRevision = revision, staging = false }, env, release) {
  const accountId = env.CLOUDFLARE_ACCOUNT_ID;
  const {
    TOKENCRAFT_CRAFT_IDENTITY_VPC_SERVICE_ID: identityService,
    TOKENCRAFT_CRAFT_IDENTITY_ORIGIN: identityOrigin,
    TOKENCRAFT_CRAFT_IDENTITY_ISSUER: identityIssuer,
    TOKENCRAFT_ARTCRAFT_PORTAL_URL: artcraftPortal,
  } = env;
  if (!/^[a-f0-9]{32}$/.test(accountId ?? "") ||
      !/^[a-f0-9]{40}$/.test(revision ?? "") ||
      !/^[a-f0-9]{40}$/.test(gatewayRevision ?? "") ||
      !image?.startsWith(`registry.cloudflare.com/${accountId}/tokencraft-gateway@sha256:`) ||
      !/@sha256:[a-f0-9]{64}$/.test(image)) {
    throw new Error("Set CLOUDFLARE_ACCOUNT_ID and pass the pinned gateway image and full source revision");
  }

  if (gatewayRevision !== revision && (staging || compareRelease(gatewayRevision, revision) !== "reuse")) {
    throw new Error(staging ? "Use the same console and gateway revision for staging" :
      "Reuse a production gateway only when gateway image inputs are unchanged");
  }

  if (release?.source_revision !== revision || release.static_preview === true || release.launcher_api === true ||
      ![undefined, "/"].includes(release.api_origin)) {
    throw new Error("Build the same-origin hosted console from the gateway revision");
  }

  const privateUrl = URL.parse(identityOrigin ?? "");
  const issuer = URL.parse(identityIssuer ?? "");
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(identityService ?? "")) {
    throw new Error("Set TOKENCRAFT_CRAFT_IDENTITY_VPC_SERVICE_ID to the Craft Auth HTTPS VPC Service ID");
  }
  if (![privateUrl, issuer].every((url) =>
    url?.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash
  ) || privateUrl.pathname !== "/" || !/^\/realms\/[^/]+$/.test(issuer.pathname)) {
    throw new Error("Set the private Craft Auth HTTPS origin and full public Craft ID issuer");
  }
  const portal = artcraftPortal ? new URL(artcraftPortal) : undefined;
  if (portal && (portal.protocol !== "https:" || portal.username || portal.password || portal.search ||
      portal.hash || portal.pathname !== "/auth/craft")) {
    throw new Error("Set the exact HTTPS ArtCraft account migration portal URL");
  }

  const consoleOrigin = staging ? stagingConsole(env.TOKENCRAFT_STAGING_CONSOLE_ORIGIN) : new URL("https://token.craft.ing");
  if (staging) {
    const origins = [consoleOrigin, issuer, privateUrl, ...(portal ? [portal] : [])];
    if (issuer.port || portal?.port || !origins.every(isStagingHost) ||
        new Set(origins.map((url) => url.hostname)).size !== origins.length) {
      throw new Error("Use distinct staging hostnames for TokenCraft, Craft ID and the private Craft Auth service");
    }
  } else if (issuer.href !== "https://auth.craft.ing/realms/artcraft" ||
      [issuer, privateUrl, portal].some(isStagingHost)) {
    throw new Error("Use production identity endpoints for a production Worker");
  }

  const providerPilot = env.TOKENCRAFT_PROVIDER_PILOT === "true";
  const artcraft = env.TOKENCRAFT_ARTCRAFT_INFERENCE === "true";
  const connectors = providerPilot || artcraft;
  const stripe = stagesStripeCheckout(env.TOKENCRAFT_STRIPE_CHECKOUT);
  const walletServiceId = env.TOKENCRAFT_CRAFT_WALLET_VPC_SERVICE_ID || undefined;
  if (walletServiceId && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(walletServiceId)) {
    throw new Error("Set the Craft Wallet VPC service ID to the private service UUID");
  }
  if (staging && (connectors || stripe || walletServiceId || env.TOKENCRAFT_STORAGE_CRAFT_ORIGIN ||
      env.TOKENCRAFT_DISABLE_BYOK_AND_WORKFLOWS === "false")) {
    throw new Error("Disable live provider, billing, Storage Craft, BYOK, and Workflows integrations for auth staging");
  }
  const busyGateway = connectors || stripe;
  const workersDev = !staging || consoleOrigin.hostname.endsWith(".workers.dev");
  const disableByokAndWorkflows = env.TOKENCRAFT_DISABLE_BYOK_AND_WORKFLOWS !== "false";
  const mcpClients = [{
    client_id: "tokencraft-codex",
    name: "Codex",
    redirect_uris: ["http://127.0.0.1:37653/callback"],
  }];

  return {
    name: staging ? stagingWorker : "tokencraft-console",
    account_id: accountId,
    main: fileURLToPath(new URL("production-worker.mjs", import.meta.url)),
    compatibility_date: "2026-12-02",
    compatibility_flags: ["enable_request_signal"],
    workers_dev: workersDev,
    preview_urls: false,
    // Production binds its custom domain once, outside the scoped release credential.
    ...(!workersDev && { routes: [{ pattern: consoleOrigin.hostname, custom_domain: true }] }),
    vars: {
      CONSOLE_ORIGIN: consoleOrigin.origin,
      ...(staging && { TOKENCRAFT_CLOUDFLARE_PROFILE: "staging" }),
      SOURCE_REVISION: gatewayRevision,
      TOKENCRAFT_GATEWAY_IMAGE: image,
      // Overwrite the legacy plaintext catalog even on releases using --keep-vars.
      TOKENCRAFT_PROVIDER_CATALOG: providerPilot ? "true" : undefined,
      TOKENCRAFT_ARTCRAFT_INFERENCE: artcraft ? "true" : undefined,
      TOKENCRAFT_STRIPE_CHECKOUT: stripe ? "paused" : undefined,
      TOKENCRAFT_CRAFT_IDENTITY_ORIGIN: privateUrl.origin,
      TOKENCRAFT_CRAFT_IDENTITY_ISSUER: issuer.href,
      TOKENCRAFT_CRAFT_IDENTITY_VPC_SERVICE_ID: identityService,
      TOKENCRAFT_ARTCRAFT_PORTAL_URL: portal?.href,
      TOKENCRAFT_DISABLE_BYOK_AND_WORKFLOWS: disableByokAndWorkflows ? "true" : undefined,
      TOKENCRAFT_CELL_ID: env.TOKENCRAFT_CELL_ID || undefined,
      TOKENCRAFT_CELL_EPOCH: env.TOKENCRAFT_CELL_EPOCH || undefined,
      TOKENCRAFT_MCP_CLIENTS: JSON.stringify(mcpClients),
      TOKENCRAFT_STORAGE_CRAFT_ORIGIN: env.TOKENCRAFT_STORAGE_CRAFT_ORIGIN || undefined,
      TOKENCRAFT_CRAFT_WALLET_VPC_SERVICE_ID: walletServiceId ?? "",
    },
    vpc_services: [
      { binding: "TOKENCRAFT_CRAFT_IDENTITY_SERVICE", service_id: identityService },
      ...(walletServiceId ? [{ binding: "CRAFT_WALLET", service_id: walletServiceId }] : []),
    ],
    triggers: { crons: busyGateway ? ["* * * * *"] : [] },
    ...((busyGateway || staging) && { observability: { enabled: true, logs: { invocation_logs: false } } }),
    assets: {
      directory: fileURLToPath(assets),
      binding: "ASSETS",
      not_found_handling: "single-page-application",
      // Intercept old console links while keeping static bundles on the asset path.
      run_worker_first: staging ? [...gatewayRoutes, releaseManifestRoute] :
        ["/*", "!/assets/*", "!/brand/*", "!/cdn/*", "!/benchmarks/*", "!/design/*"],
    },
    durable_objects: { bindings: [
      { name: "GATEWAY", class_name: "Gateway" },
      { name: "PROVIDER_JOB_STATE", class_name: "ProviderJobState" },
    ] },
    migrations: [
      { tag: "gateway-v1", new_sqlite_classes: ["Gateway"] },
      { tag: "provider-pilot-v1", new_sqlite_classes: ["ProviderJobState"] },
    ],
    containers: [{
      class_name: "Gateway",
      scheduling_policy: "durable_object",
      images: { gateway: { image } },
    }],
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const args = process.argv.slice(2);
  const staging = args[0] === "--staging";
  const [outputPath, image, revision, gatewayRevision] = staging ? args.slice(1) : args;
  if (!outputPath) throw new Error("Pass the Wrangler configuration output path");
  const release = JSON.parse(readFileSync(new URL("release.json", assets), "utf8"));
  const config = renderHostedConfig({ image, revision, gatewayRevision, staging }, process.env, release);
  writeFileSync(outputPath, JSON.stringify(config, null, 2) + "\n", { mode: 0o600 });
}
