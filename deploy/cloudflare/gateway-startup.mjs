// Log only bounded phase metadata. Never forward a response, URL or exception.
export async function waitForGateway({
  port, revision, image, checkCatalog, now = Date.now, sleep = (ms) => scheduler.wait(ms),
  report = (event) => console.log("Gateway startup", event),
}) {
  const start = now();
  const deadline = start + 45_000;
  const digest = /@sha256:([a-f0-9]{64})$/.exec(image)?.[1];
  if (!digest || !/^[a-f0-9]{40}$/.test(revision)) throw new Error("Invalid gateway identity");
  const progress = { revision, digest, attempts: 0 };
  const observe = (phase) => report({ ...progress, phase, elapsedMs: now() - start });
  async function read(path) {
    const remaining = deadline - now();
    if (remaining <= 0) return;
    const response = await port.fetch("http://container" + path, {
      redirect: "manual", signal: AbortSignal.timeout(Math.min(1_500, remaining)),
    });
    progress.firstHttpMs ??= now() - start;
    if (response.status !== 200 ||
        (path === "/ready" && response.headers.get("TokenCraft-Source-Revision") !== revision)) {
      await response.body?.cancel();
      return;
    }
    return response.json();
  }
  observe("waiting");
  while (now() < deadline) {
    progress.attempts++;
    try {
      if ((await read("/ready"))?.ready === true) {
        progress.firstReadyMs ??= now() - start;
        if ((!checkCatalog || await checkCatalog(await read("/v1/catalog/offers"))) && now() < deadline) {
          observe("ready");
          return;
        }
      }
    } catch {
      // Port binding, database readiness and catalog setup can finish at different times.
    }
    if (now() < deadline) await sleep(Math.min(300, deadline - now()));
  }
  observe("timeout");
  throw new Error("TokenCraft container did not report release readiness");
}
