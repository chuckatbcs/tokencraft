import assert from "node:assert/strict";
import { test } from "node:test";
import { waitForGateway } from "./gateway-startup.mjs";

const revision = "a".repeat(40);
const image = "gateway@sha256:" + "b".repeat(64);
function fixture(fetch, checkCatalog) {
  let time = 0;
  const events = [];
  return { events, run: () => waitForGateway({
    port: { fetch }, revision, image, checkCatalog, now: () => time, sleep: (ms) => { time += ms; },
    report: (event) => events.push(event),
  }) };
}
function health(ready, source = revision) {
  return Response.json({ ready }, { headers: { "TokenCraft-Source-Revision": source } });
}

test("cold port and unready database must both recover before catalog acceptance", async () => {
  let calls = 0;
  const f = fixture((url) => {
    if (++calls < 80) throw Error("private transport detail");
    if (url.endsWith("/ready")) return health(calls > 80);
    return Response.json({ current: calls > 82 });
  }, (result) => result.current);
  await f.run();
  assert.deepEqual(f.events.map(event => event.phase), ["waiting", "ready"]);
  const last = f.events.at(-1);
  assert.equal(last.firstHttpMs, 23_700);
  assert.equal(last.firstReadyMs, 24_000);
  assert.equal(last.elapsedMs, 24_300);
  assert.equal(last.digest, "b".repeat(64));
  assert.doesNotMatch(JSON.stringify(f.events), /private|http:|gateway@/);
});

test("wrong revision, malformed readiness, unavailable port and stale catalog exhaust a single budget", async () => {
  for (const f of [
    fixture(() => health(true, "b".repeat(40))),
    fixture(() => health("true")),
    fixture(() => { throw Error("private transport detail"); }),
    fixture(() => health(true), () => false),
  ]) {
    await assert.rejects(f.run(), /release readiness/);
    assert.equal(f.events.at(-1).phase, "timeout");
    assert.equal(f.events.at(-1).elapsedMs, 45_000);
    assert.doesNotMatch(JSON.stringify(f.events), /private/);
  }
});
