import { DurableObject, WorkerEntrypoint } from "cloudflare:workers";
import { consolePage, gatewayRoutes, releaseManifest, releaseManifestRoute } from "./production-routes.mjs";
import {
  craftAuthHost, forwardCraftAuth, gatewayName, gatewayPort, gatewayRuntime, journalHost,
  matchesHostedCatalog, stagesStripeCheckout, walletHost,
} from "./gateway-runtime.mjs";
import { bridgeKey, craftRequest, proofHeader } from "./craft-access.mjs";
import { forwardWalletRead } from "./wallet-outbound.mjs";

export { ProviderJobState, ProviderStateOutbound } from "./provider-job-state.mjs";

// This is a private service binding, not a public Worker route.
export class CraftAccess extends WorkerEntrypoint {
  async fetch(request) {
    const forwarded = await craftRequest(this.env, request);
    if (!forwarded) return new Response(null, {status: 403});
    return (await gatewayInstance(this.env)).fetch(forwarded);
  }
}

export class WalletOutbound extends WorkerEntrypoint {
  fetch(request) {
    return forwardWalletRead(request, this.env.CRAFT_WALLET, this.env.TOKENCRAFT_CRAFT_WALLET_KEY);
  }
}

async function gatewayInstance(env) {
  return env.GATEWAY.getByName(await gatewayName(env), { locationHint: "enam" });
}

const idleTimeoutMs = 60_000;

function gatewayUnavailable() {
  return Response.json(
    { error: { code: "gateway_unavailable", message: "The gateway is starting or temporarily unavailable." } },
    { status: 503, headers: { "Cache-Control": "private, no-store", "Retry-After": "5" } },
  );
}

export class CraftAuthOutbound extends WorkerEntrypoint {
  async fetch(request) {
    try {
      const response = await forwardCraftAuth(this.env, request);
      if (response.status >= 500) console.error("Craft Auth VPC service returned an error", { status: response.status });
      return response;
    } catch {
      console.error("Craft Auth VPC service request failed");
      return new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } });
    }
  }
}

export class Gateway extends DurableObject {
  startup;
  ready = false;

  async start(container) {
    const { usesConnectors, walletServiceId, entrypoint, processEnv } = gatewayRuntime(this.env);
    if (usesConnectors) {
      await container.interceptOutboundHttp(journalHost, this.ctx.exports.ProviderStateOutbound);
    }
    if (walletServiceId) {
      await container.interceptOutboundHttp(walletHost, this.ctx.exports.WalletOutbound);
    }
    if (!container.running) {
      if (processEnv.TOKENCRAFT_CRAFT_IDENTITY_ORIGIN) {
        await container.interceptOutboundHttp(craftAuthHost, this.ctx.exports.CraftAuthOutbound);
      }
      container.start({
        image: container.images.gateway,
        instance: "basic",
        enableInternet: true,
        env: { ...processEnv, TOKENCRAFT_PRIVATE_CRAFT_KEY: await bridgeKey(this.env) },
        entrypoint,
      });
    }
    const keepWarm = usesConnectors || stagesStripeCheckout(this.env.TOKENCRAFT_STRIPE_CHECKOUT);
    await container.setInactivityTimeout(keepWarm ? 90_000 : idleTimeoutMs);
    const port = container.getTcpPort(gatewayPort);
    const deadline = Date.now() + 45_000;
    while (Date.now() < deadline) {
      try {
        const ready = await port.fetch("http://container/ready", { signal: AbortSignal.timeout(1_500) });
        const healthy = ready.ok && ready.headers.get("TokenCraft-Source-Revision") === this.env.SOURCE_REVISION;
        await ready.body?.cancel();
        if (healthy) {
          if (!usesConnectors) return;
          const catalog = await port.fetch("http://container/v1/catalog/offers", { signal: AbortSignal.timeout(1_500) });
          if (catalog.ok && await matchesHostedCatalog(processEnv, await catalog.json())) return;
          if (!catalog.ok) await catalog.body?.cancel();
        }
      } catch {
        // A cold container may take time to bind its HTTP port.
      }
      await scheduler.wait(300);
    }
    throw new Error("TokenCraft container did not report release readiness");
  }

  async warm() {
    const container = this.ctx.container;
    if (!this.startup && (!container.running || !this.ready)) {
      this.ready = false;
      this.startup = this.start(container).then(() => {
        this.ready = true;
      }).catch((error) => {
        console.error("TokenCraft container startup failed", { release: this.env.SOURCE_REVISION });
        throw error;
      }).finally(() => {
        this.startup = undefined;
      });
    }
    await this.startup;
  }

  async fetch(request) {
    try {
      await this.warm();
      const container = this.ctx.container;
      const { pathname, search } = new URL(request.url);
      const upstream = new URL("http://container");
      upstream.pathname = pathname;
      upstream.search = search;
      return await container.getTcpPort(gatewayPort).fetch(new Request(upstream, request));
    } catch {
      return gatewayUnavailable();
    }
  }
}

export default {
  async scheduled(_event, env) {
    if (!env.TOKENCRAFT_PROVIDER_CATALOG && !env.TOKENCRAFT_ARTCRAFT_INFERENCE &&
        !stagesStripeCheckout(env.TOKENCRAFT_STRIPE_CHECKOUT)) return;
    const instance = await gatewayInstance(env);
    const response = await instance.fetch(new Request(`${env.CONSOLE_ORIGIN}/ready`));
    await response.body?.cancel();
    if (!response.ok) throw new Error("TokenCraft gateway is unavailable");
  },

  fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === releaseManifestRoute) return releaseManifest(env.ASSETS, request, env.SOURCE_REVISION);
    const isGatewayRoute = gatewayRoutes.some((path) =>
      path.endsWith("*") ? url.pathname.startsWith(path.slice(0, -1)) : url.pathname === path);
    if (!isGatewayRoute) return consolePage(request, env, url);

    const headers = new Headers(request.headers);
    const verifiedIp = headers.get("CF-Connecting-IP");
    headers.delete(proofHeader);
    headers.delete("Forwarded");
    headers.delete("X-Forwarded-For");
    if (verifiedIp && !verifiedIp.includes(",")) headers.set("X-Forwarded-For", verifiedIp);
    headers.set("X-Forwarded-Proto", "https");
    headers.set("X-Forwarded-Host", url.host);
    const forwarded = new Request(request, { headers, redirect: "manual" });
    return gatewayInstance(env).then((instance) => instance.fetch(forwarded)).catch(gatewayUnavailable);
  },
};
