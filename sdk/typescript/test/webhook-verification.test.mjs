import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import test from "node:test";
import { verifyCatalogWebhook, verifyOtlpTest, verifyWebhook, verifyWebhookTest } from "@tokencraft/sdk";

test("verifies project catalog releases and rejects unexpected alias fields", async () => {
  const id = "whd_01m881w0c8np13xfvetqsbk8m0";
  const now = 1_795_565_000;
  const key = Buffer.alloc(32, 37);
  const secret = `whsec_${key.toString("base64")}`;
  const headers = (body) => ({
    "webhook-id": id, "webhook-timestamp": String(now),
    "webhook-signature": "v1," + createHmac("sha256", key).update(`${id}.${now}.`).update(body).digest("base64"),
  });
  const event = { id, schema_version: 1, type: "catalog.release", occurred_at: new Date(now * 1000).toISOString(),
    sequence: 43, data: { project_id: "proj_01m881w0c8np13xfvetqsbk8m0", channel: "reviewed",
      alias_promotions: [{ alias: "stable", model: "new-model" }], added_models: ["new-model"], omitted_entries: 0 } };
  const raw = Buffer.from(JSON.stringify(event));
  assert.deepEqual(await verifyCatalogWebhook(raw, headers(raw), secret, { now }), event);
  event.data.alias_promotions[0].previous_model = "old-model";
  const changed = Buffer.from(JSON.stringify(event));
  await assert.rejects(verifyCatalogWebhook(changed, headers(raw), secret, { now }), { code: "signature" });
  await assert.rejects(verifyCatalogWebhook(changed, headers(changed), secret, { now }), { code: "payload" });
});

test("verifies signed destination tests separately from request and trace payloads", async () => {
  const id = "whd_01m881w0c8np13xfvetqsbk8m0";
  const now = 1_795_565_000;
  const key = Buffer.alloc(32, 37);
  const secret = `whsec_${key.toString("base64")}`;
  const headers = (body) => ({
    "webhook-id": id, "webhook-timestamp": String(now),
    "webhook-signature": "v1," + createHmac("sha256", key).update(`${id}.${now}.`).update(body).digest("base64"),
  });
  const event = { id, schema_version: 1, type: "webhook.test", occurred_at: new Date(now * 1000).toISOString(),
    sequence: 1, data: { synthetic: true } };
  const eventBytes = Buffer.from(JSON.stringify(event));
  assert.deepEqual(await verifyWebhookTest(eventBytes, headers(eventBytes), secret, { now }), event);
  await assert.rejects(verifyWebhook(eventBytes, headers(eventBytes), secret, { now }), { code: "payload" });

  const span = { name: "tokencraft.webhook.test", kind: 1, traceId: "1".repeat(32), spanId: "2".repeat(16),
    startTimeUnixNano: "1795565000000000000", endTimeUnixNano: "1795565000000000000",
    attributes: [{ key: "tokencraft.synthetic", value: { boolValue: true } }] };
  const otlp = { resourceSpans: [{
    resource: { attributes: [{ key: "service.name", value: { stringValue: "tokencraft" } }] },
    scopeSpans: [{ scope: { name: "tokencraft.webhook.verification" }, spans: [span] }],
  }] };
  const otlpBytes = Buffer.from(JSON.stringify(otlp));
  assert.deepEqual(await verifyOtlpTest(otlpBytes, headers(otlpBytes), secret, { now }), {
    id, trace_id: span.traceId, span_id: span.spanId, time_unix_nano: span.startTimeUnixNano,
  });
  span.attributes[0].value.boolValue = false;
  const changed = Buffer.from(JSON.stringify(otlp));
  await assert.rejects(verifyOtlpTest(changed, headers(otlpBytes), secret, { now }), { code: "signature" });
  await assert.rejects(verifyOtlpTest(changed, headers(changed), secret, { now }), { code: "payload" });
});
