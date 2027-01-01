export const gatewayRoutes = [
  "/health",
  "/ready",
  "/openapi.json",
  "/v1",
  "/v1/*",
  "/mcp",
  "/mcp/*",
  "/.well-known/oauth-authorization-server",
  "/.well-known/oauth-protected-resource/mcp",
];

export function consolePage(request, env, url) {
  if (url.hostname === "tokencraft-console.brandon-396.workers.dev" &&
      (request.method === "GET" || request.method === "HEAD")) {
    const destination = new URL(env.CONSOLE_ORIGIN);
    destination.pathname = url.pathname;
    destination.search = url.search;
    return Response.redirect(destination, 308);
  }
  return env.ASSETS.fetch(request);
}

export const releaseManifestRoute = "/release.json";

// The static asset binding can supply its default revalidation policy during a rollout.
export async function releaseManifest(assets, request, gatewayRevision) {
  const asset = await assets.fetch(request);
  const response = new Response(asset.body, asset);
  response.headers.set("Cache-Control", "no-store");
  // A console-only release can retain a previously verified gateway image.
  response.headers.delete("TokenCraft-Gateway-Revision");
  if (response.ok && /^[0-9a-f]{40}$/.test(gatewayRevision)) {
    response.headers.set("TokenCraft-Gateway-Revision", gatewayRevision);
  }
  return response;
}
