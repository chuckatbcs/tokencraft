import { canonicalOffers } from "../container/catalog-view.mjs";

export const gatewayPort = 4000;
export const journalHost = "tokencraft-provider-state.invalid";
export const walletHost = "tokencraft-wallet.invalid";
export const craftAuthHost = "tokencraft-craft-auth.invalid";

export const stripeCheckoutSecrets = [
  "TOKENCRAFT_CHECKOUT_DATABASE_URL",
  "TOKENCRAFT_STRIPE_LIVE_KEY",
  "TOKENCRAFT_STRIPE_ACCOUNT_ID",
  "TOKENCRAFT_STRIPE_WEBHOOK_SECRET",
];

export function stagesStripeCheckout(mode) {
  if (mode === "paused") return true;
  if (mode === undefined || mode === "off") return false;
  throw new Error("Unknown Cloudflare Stripe checkout setting");
}

function storageCraftRuntime(env) {
  const origin = env.TOKENCRAFT_STORAGE_CRAFT_ORIGIN;
  if (!origin) return {};
  const secret = env.TOKENCRAFT_STORAGE_CRAFT_APP_SECRET;
  const accessId = env.TOKENCRAFT_STORAGE_CRAFT_ACCESS_CLIENT_ID;
  const accessSecret = env.TOKENCRAFT_STORAGE_CRAFT_ACCESS_CLIENT_SECRET;
  if (!secret) throw new Error("Storage Craft app secret is missing");
  if (Boolean(accessId) !== Boolean(accessSecret)) throw new Error("Provide both Storage Craft Access bindings");
  return {
    TOKENCRAFT_STORAGE_CRAFT_ORIGIN: origin,
    TOKENCRAFT_STORAGE_CRAFT_APP_SECRET: secret,
    ...(accessId && {
      TOKENCRAFT_STORAGE_CRAFT_ACCESS_CLIENT_ID: accessId,
      TOKENCRAFT_STORAGE_CRAFT_ACCESS_CLIENT_SECRET: accessSecret,
    }),
  };
}

function stripeRuntime(env) {
  if (!stagesStripeCheckout(env.TOKENCRAFT_STRIPE_CHECKOUT)) return {};
  const secrets = {};
  for (const key of stripeCheckoutSecrets) {
    if (!env[key]?.trim()) throw new Error(`Missing Stripe checkout Worker binding: ${key}`);
    secrets[key] = env[key];
  }
  return {
    ...secrets,
    TOKENCRAFT_ENABLE_MANAGED_CREDITS: "true",
    TOKENCRAFT_CHECKOUT_PROCESSOR: "stripe_live",
    TOKENCRAFT_PAUSE_NEW_CHECKOUTS: "true",
  };
}

const legacyProofSettings = [
  "GITHUB_CLIENT_ID",
  "GITHUB_CLIENT_SECRET",
  "TOKENCRAFT_LEGACY_GOOGLE_CLIENT_ID",
  "TOKENCRAFT_LEGACY_GOOGLE_CLIENT_SECRET",
  "TOKENCRAFT_ARTCRAFT_PORTAL_URL",
];

function craftAuthPrivateOrigin(origin) {
  const target = new URL(origin);
  if (target.protocol !== "https:" || target.username || target.password ||
      target.pathname !== "/" || target.search || target.hash) {
    throw new Error("The Craft Auth VPC target must be an exact HTTPS origin");
  }
  return target;
}

function identityRuntime(env) {
  const {
    TOKENCRAFT_CRAFT_IDENTITY_ORIGIN: origin, TOKENCRAFT_CRAFT_IDENTITY_ISSUER: issuer,
    TOKENCRAFT_CRAFT_IDENTITY_SECRET: secret, TOKENCRAFT_CRAFT_IDENTITY_SERVICE: service,
    TOKENCRAFT_CRAFT_IDENTITY_VPC_SERVICE_ID: serviceId,
  } = env;
  if (!origin || !issuer || !/^[A-Za-z0-9_-]{43}$/.test(secret ?? "") || !service?.fetch || !serviceId) {
    throw new Error("TokenCraft Craft Auth VPC binding and identity settings are incomplete");
  }
  craftAuthPrivateOrigin(origin);
  return {
    // Cloudflare delivers this local request directly to the Worker entrypoint.
    TOKENCRAFT_CRAFT_IDENTITY_ORIGIN: `http://${craftAuthHost}`,
    TOKENCRAFT_CRAFT_IDENTITY_ISSUER: issuer,
    ...Object.fromEntries(legacyProofSettings.flatMap((name) => env[name] ? [[name, env[name]]] : [])),
  };
}

const craftAuthRoutes = new Set([
  "browser/options", "browser/start", "browser/finish",
  "account-links", "account-links/status",
  "provisioning/begin", "provisioning/cancel", "provisioning/complete",
  "account-settings/language", "sessions/issue", "sessions/check", "sessions/revoke",
]);

export function forwardCraftAuth(env, request) {
  const target = craftAuthPrivateOrigin(env.TOKENCRAFT_CRAFT_IDENTITY_ORIGIN);
  const requested = new URL(request.url);
  const prefix = "/v1/products/tokencraft/";
  if (request.method !== "POST" || requested.origin !== `http://${craftAuthHost}`
      || requested.search || !requested.pathname.startsWith(prefix)
      || !craftAuthRoutes.has(requested.pathname.slice(prefix.length))) {
    return new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });
  }
  target.pathname = requested.pathname;
  return env.TOKENCRAFT_CRAFT_IDENTITY_SERVICE.fetch(new Request(target, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.TOKENCRAFT_CRAFT_IDENTITY_SECRET}`,
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
    body: request.body,
    duplex: "half",
    redirect: "manual",
  }));
}

export function gatewayRuntime(env) {
  const { DATABASE_URL, SESSION_SECRET, TOKENCRAFT_DEMO_PAYLOAD_KEY, CONSOLE_ORIGIN } = env;
  const managed = env.TOKENCRAFT_PROVIDER_CATALOG;
  const artcraft = env.TOKENCRAFT_ARTCRAFT_INFERENCE;
  const usesConnectors = Boolean(managed || artcraft);
  const walletServiceId = env.TOKENCRAFT_CRAFT_WALLET_VPC_SERVICE_ID;
  if (walletServiceId && (!env.CRAFT_WALLET?.fetch ||
      !/^[A-Za-z0-9_-]{43}$/.test(env.TOKENCRAFT_CRAFT_WALLET_KEY ?? ""))) {
    throw new Error("Craft Wallet read-only billing requires the private binding and app key");
  }
  const staging = env.TOKENCRAFT_CLOUDFLARE_PROFILE === "staging";
  if (!DATABASE_URL || !SESSION_SECRET || !TOKENCRAFT_DEMO_PAYLOAD_KEY || !CONSOLE_ORIGIN) {
    throw new Error("TokenCraft gateway settings are missing");
  }
  if (staging && (usesConnectors || walletServiceId || stagesStripeCheckout(env.TOKENCRAFT_STRIPE_CHECKOUT) ||
      env.TOKENCRAFT_STORAGE_CRAFT_ORIGIN || env.TOKENCRAFT_DISABLE_BYOK_AND_WORKFLOWS !== "true")) {
    throw new Error("Disable live provider, billing, Storage Craft, BYOK, and Workflows integrations for auth staging");
  }
  if (Boolean(env.TOKENCRAFT_CELL_ID) !== Boolean(env.TOKENCRAFT_CELL_EPOCH)) {
    throw new Error("Set TOKENCRAFT_CELL_ID and TOKENCRAFT_CELL_EPOCH together");
  }
  if ((managed !== undefined && managed !== "true") || (artcraft !== undefined && artcraft !== "true")) {
    throw new Error("Invalid hosted inference setting");
  }
  if ((managed && !env.TOKENCRAFT_MANAGED_CATALOG?.trim()) || (artcraft && !env.TOKENCRAFT_BYOK_CATALOG?.trim())) {
    throw new Error("Missing private hosted catalog");
  }
  if (managed && !env.FAL_KEY?.trim()) throw new Error("fal Worker secret is missing");
  if (artcraft && !env.TOKENCRAFT_PROVIDER_CREDENTIAL_KEY) {
    throw new Error("TokenCraft provider credential key is missing");
  }
  return {
    usesConnectors,
    walletServiceId,
    entrypoint: usesConnectors ? ["/usr/local/bin/node", "/opt/tokencraft/provider-pilot.mjs"] : [
      "/bin/sh", "-ec",
      'umask 077; printf \'%s\\n\' \'{"version":1,"offers":[]}\' > "$TOKENCRAFT_CORE_CATALOG"; exec /usr/local/bin/api-gateway',
    ],
    processEnv: {
      FOUNDATION_ENV: staging ? "staging" : "production",
      API_GATEWAY_PORT: String(gatewayPort),
      TOKENCRAFT_LISTEN_IP: "0.0.0.0",
      TOKENCRAFT_PROCESS_ROLE: "combined",
      TOKENCRAFT_CORE_CATALOG: "/tmp/tokencraft-catalog.json",
      APP_BASE_URL: CONSOLE_ORIGIN,
      COOKIE_SECURE: "true",
      DATABASE_URL,
      SESSION_SECRET,
      TOKENCRAFT_DEMO_PAYLOAD_KEY,
      ...(env.TOKENCRAFT_MCP_CLIENTS && {
        TOKENCRAFT_MCP_ORIGIN: CONSOLE_ORIGIN,
        TOKENCRAFT_MCP_CLIENTS: env.TOKENCRAFT_MCP_CLIENTS,
      }),
      ...stripeRuntime(env),
      ...storageCraftRuntime(env),
      ...(walletServiceId && {
        TOKENCRAFT_CRAFT_WALLET_ORIGIN: `http://${walletHost}`,
        TOKENCRAFT_CRAFT_WALLET_KEY: env.TOKENCRAFT_CRAFT_WALLET_KEY,
        TOKENCRAFT_CRAFT_WALLET_READ_ONLY: "true",
      }),
      ...identityRuntime(env),
      ...(env.TOKENCRAFT_DISABLE_BYOK_AND_WORKFLOWS === "true" && {
        TOKENCRAFT_DISABLE_BYOK_AND_WORKFLOWS: "true",
      }),
      ...(env.TOKENCRAFT_CELL_ID && {
        TOKENCRAFT_CELL_ID: env.TOKENCRAFT_CELL_ID,
        TOKENCRAFT_CELL_EPOCH: env.TOKENCRAFT_CELL_EPOCH,
      }),
      ...(usesConnectors && { TOKENCRAFT_QUEUE_STATE_ORIGIN: `http://${journalHost}` }),
      ...(managed && { FAL_KEY: env.FAL_KEY, TOKENCRAFT_MANAGED_CATALOG: env.TOKENCRAFT_MANAGED_CATALOG }),
      ...(artcraft && {
        TOKENCRAFT_BYOK_CATALOG: env.TOKENCRAFT_BYOK_CATALOG,
        TOKENCRAFT_PROVIDER_CREDENTIAL_KEY: env.TOKENCRAFT_PROVIDER_CREDENTIAL_KEY,
      }),
    },
  };
}

// Check the selected secrets against the gateway before this instance serves traffic.
export async function matchesHostedCatalog(processEnv, catalog) {
  if (!Array.isArray(catalog?.offers) || typeof catalog.revision !== "string" || !catalog.revision ||
      catalog.revision !== catalog.base_revision ||
      Object.keys(catalog).some((key) => !["offers", "revision", "base_revision"].includes(key))) return false;
  const remaining = new Map(catalog.offers.map((offer) => [offer?.id, offer]));
  if (remaining.size !== catalog.offers.length) return false;
  for (const value of [processEnv.TOKENCRAFT_MANAGED_CATALOG, processEnv.TOKENCRAFT_BYOK_CATALOG]) {
    if (value === undefined) continue;
    try {
      const { ids, publicSha256 } = JSON.parse(value);
      if (!Array.isArray(ids) || !ids.length) return false;
      const rows = [];
      for (const id of ids) {
        if (!remaining.has(id)) return false;
        rows.push(remaining.get(id));
        remaining.delete(id);
      }
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonicalOffers(rows)));
      const hex = Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
      if (hex !== publicSha256) return false;
    } catch {
      return false;
    }
  }
  return remaining.size === 0;
}

const names = new WeakMap();

export function gatewayName(env) {
  // Bindings are immutable within a Worker version. Share cold computation within an isolate.
  if (!names.has(env)) names.set(env, nameForRuntime(env));
  return names.get(env);
}

async function nameForRuntime(env) {
  const runtime = gatewayRuntime(env);
  if (!env.TOKENCRAFT_GATEWAY_IMAGE || !env.SOURCE_REVISION) {
    throw new Error("TokenCraft gateway release identity is missing");
  }
  // Keep secret values and unkeyed fingerprints out of the visible instance name.
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.SESSION_SECRET),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const identity = encoder.encode(JSON.stringify([
    "tokencraft/cloudflare-gateway/v1", env.SOURCE_REVISION, env.TOKENCRAFT_GATEWAY_IMAGE,
    env.TOKENCRAFT_CRAFT_IDENTITY_VPC_SERVICE_ID, env.TOKENCRAFT_CRAFT_IDENTITY_ORIGIN, runtime,
    env.TOKENCRAFT_CRAFT_IDENTITY_SECRET,
  ]));
  const signature = await crypto.subtle.sign("HMAC", key, identity);
  const digest = Array.from(new Uint8Array(signature, 0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `gateway-${digest}`;
}
