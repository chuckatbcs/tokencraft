import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import test from "node:test";
import {
  TokenCraft, TokenCraftError, TokenCraftTimeoutError, chatPresetAlias, inferenceAppProof, planOfferComparison, refreshOfferComparison, runOfferComparison,
  verifyBudgetWebhook, verifyWebhook, verifyWorkflowWebhook,
} from "@tokencraft/sdk";

const requestId = "req_01m881w0c8np13xfvetqsbk8m0";
const projectId = requestId.replace("req_", "proj_");
const admissionReceipt = (id = requestId) => ({ id, project_id: projectId, status_url: `/v1/requests/${id}` });
const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
const image = { model: "studio_image_demo", workload: { kind: "image", count: 1, aspect_ratio: "7:5" } };
const options = { baseUrl: "https://gateway.example/edge/", apiKey: "fixture_key" };

const chatHeaders = { "TokenCraft-Request-Id": requestId, Location: `/v1/requests/${requestId}` };
const chatInput = { model: "fixture-chat", messages: [{ role: "user", content: "Describe this test." }] };

test("retirement impact uses a scoped client and exact concrete route", async () => {
  const model = "older:release";
  const report = { retirement: { model, aliases: [] }, range: "7d", client_ref: "studio.retirement", requests: 0 };
  let reads = 0;
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    reads++;
    assert.equal(url.pathname, "/edge/v1/catalog/retirements/scoped/older%3Arelease/impact");
    assert.equal(url.search, "?range=7d");
    assert.equal(init.headers.get("Authorization"), "Bearer fixture_key");
    assert.equal(init.headers.get("X-TokenCraft-Client-Ref"), report.client_ref);
    assert.equal(init.cache, "no-store");
    return Response.json(report);
  } });
  assert.throws(() => client.modelRetirementImpact("older/alias"), TypeError);
  assert.throws(() => client.modelRetirementImpact(model, { range: "90d" }), TypeError);
  assert.deepEqual(await client.modelRetirementImpact(model, { range: "7d", clientRef: report.client_ref }), report);
  assert.equal(reads, 1);
});

test("evaluation suite reads use exact revision paths and scope headers", async () => {
  const account = requestId.replace("req_", "acct_");
  const slug = "fixture-golden";
  const metadata = { slug, revision: 1, case_count: 1, created_at: "2026-12-06T00:00:00Z" };
  const exact = { ...metadata, client_ref: "fixture.client", cases: [{ name: "Case", prompt: "Fixture input", check: { exact: "Fixture answer" } }] };
  const scope = { accountId: account, clientRef: exact.client_ref };
  const requests = [];
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(init.headers.get("Authorization"), "Bearer fixture_key");
    assert.equal(init.headers.get("X-TokenCraft-Client-Ref"), exact.client_ref);
    assert.equal(init.cache, "no-store");
    requests.push([url.pathname, url.searchParams.get("account_id"), url.searchParams.get("after"), url.searchParams.get("before")]);
    return Response.json(url.pathname.endsWith("/versions/1") ? exact
      : url.pathname.endsWith("/versions") ? { versions: [metadata], next_before: null }
        : { suites: [metadata], next_after: null });
  } });
  assert.throws(() => client.evaluationSuite(projectId, "../wrong", scope), TypeError);
  assert.throws(() => client.evaluationSuite(projectId, slug, { ...scope, revision: 0 }), TypeError);
  assert.deepEqual((await client.evaluationSuites(projectId, { ...scope, after: "first" })).suites, [metadata]);
  assert.deepEqual((await client.evaluationSuiteVersions(projectId, slug, { ...scope, before: 2 })).versions, [metadata]);
  assert.deepEqual(await client.evaluationSuite(projectId, slug, { ...scope, revision: 1 }), exact);
  const base = `/edge/v1/projects/${projectId}/evaluation-suites`;
  assert.deepEqual(requests, [
    [base, account, "first", null], [`${base}/${slug}/versions`, account, null, "2"],
    [`${base}/${slug}/versions/1`, account, null, null],
  ]);
});

test("request metadata uses an explicit scoped private receipt read", async () => {
  const value = { metadata: { episode: "fixture-private-value" }, expires_at: "2099-01-01T00:00:00Z" };
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(url.pathname, `/edge/v1/requests/${requestId}/metadata`);
    assert.equal(init.headers.get("authorization"), "Bearer fixture_key");
    assert.equal(init.headers.get("X-TokenCraft-Client-Ref"), "scope:fixture");
    assert.equal(init.cache, "no-store");
    return Response.json(value);
  } });
  assert.deepEqual(await client.requestMetadata(requestId, { clientRef: "scope:fixture" }), value);
});

test("background Responses uses a durable scoped receipt and retains typed results", async () => {
  const id = requestId.replace("req_", "resp_");
  const previous = "resp_01m881w0c8np13xfvetqsbk8m1";
  const receipt = { object: "response", background: true, id, request_id: requestId, project_id: projectId,
    status: "queued", response_url: `/v1/responses/${id}?client_ref=writer`, status_url: `/v1/requests/${requestId}`,
    store: true, previous_response_id: previous };
  const body = { model: "fixture-chat", input: "A synthetic request", max_output_tokens: 24,
    store: true, previous_response_id: previous };
  const done = { ...receipt, status: "completed", request_status: "succeeded", created_at: 123, completed_at: 124,
    result_status: "available", result_expires_at: "2090-01-01T00:00:00Z", model: body.model, service_tier: "default",
    can_cancel: false, error: null, incomplete_details: null, usage: null,
    output: [{ id: "message-1", type: "message", role: "assistant", status: "completed",
      content: [{ type: "output_text", text: "Done", annotations: [] }] }] };
  let admitted = false;
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(init.headers.get("authorization"), "Bearer fixture_key");
    assert.equal(init.cache, "no-store");
    if (url.pathname === "/edge/v1/responses") {
      assert.equal(init.headers.get("idempotency-key"), "queue-response-once");
      assert.equal(init.headers.get("X-TokenCraft-Max-Cost-Nanos"), "100000");
      assert.equal(init.headers.get("X-TokenCraft-Client-Ref"), "writer");
      assert.deepEqual(JSON.parse(init.body), { ...body, background: true });
      const status = admitted ? 200 : 202;
      admitted = true;
      return Response.json(receipt, { status, headers: {
        Location: receipt.response_url, "TokenCraft-Request-Id": requestId,
      } });
    }
    assert.equal(url.search, "?client_ref=writer");
    if (init.method === "POST") {
      assert.equal(url.pathname, `/edge/v1/responses/${id}/cancel`);
      return Response.json({ ...done, status: "cancelled", request_status: "canceled", output: [] });
    }
    assert.equal(url.pathname, `/edge/v1/responses/${id}`);
    return Response.json(done);
  } });
  const admission = { idempotencyKey: "queue-response-once", maxCostNanos: 100000, clientRef: "writer" };
  assert.deepEqual(await client.submitBackgroundResponse(body, admission), receipt);
  assert.deepEqual(await client.submitBackgroundResponse(body, admission), receipt);
  assert.deepEqual(await client.backgroundResponse(id, { clientRef: "writer" }), done);
  assert.equal((await client.cancelBackgroundResponse(id, { clientRef: "writer" })).status, "cancelled");
  await assert.rejects(client.backgroundResponse(requestId), TypeError);
});

test("router activity carries the exact UTC range and scoped client selector", async () => {
  const report = { project_id: projectId, client_ref: "route:client", router: "auto-code", from: "2026-12-01", to: "2026-12-02",
    buckets: [{ day: "2026-12-01", model: "fixture-chat", provider: "self_hosted", requests: 1, succeeded: 1, failed: 0,
      pending: 0, unconfirmed: 0, canceled: 0, fell_back: 1, provider_cost_requests: 1, estimated_usd_nanos: "2000",
      provider_reported_usd_nanos: "0", latest_request_id: requestId, latest_request_at: "2026-12-01T06:00:00Z" }],
  };
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(url.pathname, "/edge/v1/requests/router-activity");
    assert.equal(url.searchParams.get("client_ref"), "route:client");
    assert.equal(url.searchParams.get("router"), "auto-code");
    assert.equal(url.searchParams.get("from"), report.from);
    assert.equal(url.searchParams.get("to"), report.to);
    assert.equal(init.cache, "no-store");
    return Response.json(report);
  } });
  assert.deepEqual(await client.routerActivity("auto-code", { clientRef: "route:client", from: report.from, to: report.to }), report);
});

test("dedicated video preview, receipt and download preserve project scope and verify the MP4", async () => {
  const input = { model: "studio-video", prompt: "Synthetic vase", duration_seconds: 5,
    aspect_ratio: "16:9", resolution: "720p", client_ref: "studio", seed: 0 };
  const receipt = { ...admissionReceipt(), video_url: `/v1/videos/${requestId}?client_ref=studio` };
  const bytes = new TextEncoder().encode("synthetic");
  const checksum = createHash("sha256").update(bytes).digest("hex");
  const job = { ...admissionReceipt(), model: "studio-video", provider: "fal", status: "succeeded",
    created: 123, client_ref: "studio", app_ref: null, duration_seconds: 5, resolution: "720p",
    requested_aspect_ratio: "16:9", requested_seed: 0, cost_state: "estimated" };
  const page = { videos: [job], next_after: null };
  const output = { ...job, content_status: "available",
    video: { url: "https://untrusted.example/movie", content_type: "video/mp4", provider_reported_seed: 7,
      artifact: { slot: 0, byte_length: bytes.byteLength, sha256: checksum } } };
  let corrupt = false;
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(url.origin, "https://gateway.example");
    assert.equal(init.headers.get("authorization"), "Bearer fixture_key");
    if (init.method === "POST") {
      assert.equal(url.pathname, "/edge/v1/videos");
      const body = JSON.parse(init.body);
      if (body.dry_run) {
        assert.deepEqual(body, { ...input, dry_run: true });
        assert.equal(init.headers.has("idempotency-key"), false);
        return Response.json({ id: "quote1", catalog_revision: "v1", candidates: [] });
      }
      assert.equal(init.headers.get("idempotency-key"), "video-once");
      assert.deepEqual(body, { ...input, quote_id: "quote1" });
      return Response.json(receipt, { status: 202, headers: {
        Location: receipt.video_url, "TokenCraft-Request-Id": requestId,
      } });
    }
    assert.equal(init.cache, "no-store");
    if (url.pathname === "/edge/v1/videos") {
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        client_ref: "studio", model: "studio-video", status: "succeeded", after: requestId,
      });
      return Response.json(page);
    }
    assert.equal(url.search, "?client_ref=studio");
    if (url.pathname === `/edge/v1/videos/${requestId}`) return Response.json(output);
    assert.equal(url.pathname, `/edge/v1/videos/${requestId}/content`);
    return new Response(corrupt ? new Uint8Array(bytes.length) : bytes, { headers: {
      "Content-Type": "video/mp4", "X-TokenCraft-Content-Sha256": checksum,
    } });
  } });
  const quote = await client.previewVideo(input);
  assert.deepEqual(await client.submitVideo({ ...input, quote_id: quote.id }, { idempotencyKey: "video-once" }), receipt);
  assert.deepEqual(await client.listVideos({ clientRef: "studio", model: "studio-video", status: "succeeded", after: requestId }), page);
  const saved = await client.video(requestId, { clientRef: "studio" });
  assert.equal(saved.requested_seed, 0);
  assert.equal(saved.video.provider_reported_seed, 7);
  assert.deepEqual((await client.downloadVideo(saved, { clientRef: "studio" })).bytes, bytes);
  corrupt = true;
  await assert.rejects(client.downloadVideo(saved, { clientRef: "studio" }), { code: "invalid_artifact" });
});

test("tool checks preserve empty expected sequences and return diagnostics without a receipt", async () => {
  const suite = { tools: [], cases: [{ tool_calls: [], expected_tools: [] }] };
  const report = { cases: [{ status: "passed", issues: [] }] };
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(url.pathname, "/edge/v1/chat/tool-checks");
    assert.equal(init.method, "POST");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers.get("authorization"), "Bearer fixture_key");
    assert.equal(init.headers.get("X-TokenCraft-Client-Ref"), "studio:fixture");
    assert.equal(init.headers.has("idempotency-key"), false);
    assert.deepEqual(JSON.parse(init.body), suite);
    return Response.json(report);
  } });
  assert.deepEqual(await client.checkChatToolCalls(suite, { clientRef: "studio:fixture" }), report);
});

test("inference app consent uses S256 and the one-time exchange sends only the registered grant", async () => {
  const proof = await inferenceAppProof();
  assert.equal(createHash("sha256").update(proof.codeVerifier).digest("base64url"), proof.codeChallenge);
  const clientId = requestId.replace("req_", "svc_");
  const keyId = requestId.replace("req_", "pkey_");
  const redirectUri = "https://fixture.example/authorized";
  const code = "A".repeat(43);
  const token = { access_token: "tc_project_" + "a".repeat(64), token_type: "Bearer", expires_in: 3600,
    expires_at: "2099-01-01T00:00:00Z", key_id: keyId, client_id: clientId };
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(url.pathname, "/edge/v1/auth/inference/token");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers.has("Authorization"), false);
    assert.deepEqual(JSON.parse(init.body), { grant_type: "authorization_code", client_id: clientId,
      redirect_uri: redirectUri, code, code_verifier: proof.codeVerifier });
    return Response.json(token);
  } });
  const browserUrl = client.inferenceAppAuthorizationUrl({ clientId, redirectUri, ...proof });
  assert.equal(browserUrl.pathname, "/edge/inference/oauth/authorize");
  assert.deepEqual(Object.fromEntries(browserUrl.searchParams), { response_type: "code", client_id: clientId,
    redirect_uri: redirectUri, state: proof.state, code_challenge: proof.codeChallenge, code_challenge_method: "S256" });
  assert.throws(() => client.inferenceAppAuthorizationUrl({ clientId, redirectUri: redirectUri + "?changed", ...proof }), TypeError);
  assert.deepEqual(await client.exchangeInferenceAppCode({ clientId, redirectUri, code, codeVerifier: proof.codeVerifier }), token);
});

test("request histograms use exact project filters and public releases omit credentials", async () => {
  const histogram = { project_id: projectId, client_ref: "studio", from: "2026-12-01", to: "2026-12-02",
    total: 5, buckets: [{ day: "2026-12-01", total: 5, succeeded: 4, failed: 1,
      canceled: 0, queued: 0, running: 0, awaiting_reconciliation: 0 }] };
  const observed_at = "2026-12-05T00:00:00Z";
  const feed = { enabled: true, latest: { sequence: 5, observed_at },
    releases: [{ sequence: 3, previous_sequence: 2, observed_at, added_models: ["fixture-v3"],
      retired_models: ["fixture-v2"], alias_promotions: [{ alias: "fixture", previous_model: "fixture-v2", model: "fixture-v3" }] }],
    next_before: null, rss_path: "/v1/catalog/releases.rss" };
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(init.cache, "no-store");
    if (url.pathname === "/edge/v1/requests/histogram") {
      assert.equal(init.headers.get("Authorization"), "Bearer fixture_key");
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        client_ref: "studio", from: histogram.from, to: histogram.to, api_key_ref: "svc_fixture",
      });
      return Response.json(histogram);
    }
    assert.equal(url.pathname + url.search, "/edge/v1/catalog/releases?before=5&limit=2");
    assert.equal(init.headers.has("Authorization"), false);
    return Response.json(feed);
  } });
  assert.deepEqual(await client.requestHistogram({ clientRef: "studio", from: histogram.from, to: histogram.to, apiKeyRef: "svc_fixture" }), histogram);
  assert.deepEqual(await client.catalogReleases({ before: 5, limit: 2 }), feed);
});

test("provider performance reads scoped endpoint history and preserves missing and zero measurements", async () => {
  const endpoint = { model: "fixture-chat", offer_id: "fixture:offer", provider: "self_hosted",
    service_tier: "default", latency_basis: "provider_send_to_completion" };
  const from = "2026-12-01T00:00:00Z";
  const to = "2026-12-01T00:04:00Z";
  const history = { ...endpoint, range: "24h", interval: "hour", from, to, observed_at: to,
    sample_limit_per_bucket: 500, minimum_tail_samples: 20, buckets: [{ start: from, end: to,
      samples: 1, succeeded: 1, failed: 0, unconfirmed: 0, truncated: false,
      completion: { samples: 1, p50_ms: 0, p90_ms: null },
      first_output: { samples: 0, p50_ms: null, p90_ms: null },
      throughput: { samples: 0, p10_tokens_per_second: null, p50_tokens_per_second: null },
    }] };
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(init.headers.get("authorization"), "Bearer fixture_key");
    assert.equal(init.cache, "no-store");
    assert.equal(url.searchParams.get("client_ref"), "studio");
    if (url.pathname === "/edge/v1/catalog/performance/endpoints") return Response.json({ endpoints: [endpoint] });
    assert.equal(url.pathname, "/edge/v1/catalog/models/fixture-chat/offers/fixture%3Aoffer/performance");
    assert.equal(url.searchParams.get("range"), "24h");
    return Response.json(history);
  } });
  assert.deepEqual(await client.performanceEndpoints({ clientRef: "studio" }), { endpoints: [endpoint] });
  assert.deepEqual(await client.endpointPerformance("fixture-chat", "fixture:offer", { clientRef: "studio", range: "24h" }), history);
  assert.throws(() => client.endpointPerformance("fixture-chat", "../sibling"), TypeError);
});

test("the project provider directory uses only the credential's scope and preserves missing declarations", async () => {
  const directory = { account_id: "acct_fixture", project_id: projectId, client_ref: "studio",
    catalog_revision: "fixture-revision", data_requirements: { max_retention_seconds: 0 },
    offers: [{ offer_id: "declared", model: "fixture-chat", provider: "self_hosted", adapter: "openai_compatible_chat",
      service_tier: "default", consumer_funding_required: false, data_handling: { retention_seconds: 0 }, data_policy: "meets_requirements" },
    { offer_id: "unknown", model: "fixture-chat", provider: "self_hosted", adapter: "openai_compatible_chat",
      service_tier: "default", consumer_funding_required: false, data_policy: "retention_unmet" }] };
  const directoryPaths = [];
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    directoryPaths.push(url.pathname + url.search);
    assert.equal(init.headers.get("authorization"), "Bearer fixture_key");
    assert.equal(init.cache, "no-store");
    return Response.json(directory);
  } });
  assert.deepEqual(await client.projectProviderDirectory(), directory);
  assert.deepEqual(await client.projectProviderDirectory({ retentionTier: "abuse_prevention_only" }), directory);
  assert.deepEqual(directoryPaths, ["/edge/v1/catalog/providers/scoped",
    "/edge/v1/catalog/providers/scoped?retention_tier=abuse_prevention_only"]);
});

test("decisions submit a native receipt and read a scoped typed answer", async () => {
  const input = { model: "fixture-chat", input: "Synthetic data", question: "Ready?", answer: { type: "boolean" } };
  const receipt = { ...admissionReceipt(), decision_url: `/v1/decisions/${requestId}` };
  const view = { id: requestId, project_id: projectId, status: "succeeded", model: input.model,
    provider: "self_hosted", status_url: receipt.status_url, answer_spec: input.answer,
    answer: { type: "boolean", value: false }, cost_state: "provider_reported", provider_reported_usd_nanos: "0" };
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    if (init.method === "POST") {
      assert.equal(url.pathname, "/edge/v1/decisions");
      assert.equal(init.headers.get("idempotency-key"), "decision-fixture");
      assert.deepEqual(JSON.parse(init.body), input);
      return Response.json(receipt, { status: 202, headers: { Location: receipt.decision_url, "TokenCraft-Request-Id": requestId } });
    }
    assert.equal(url.pathname + url.search, `/edge/v1/decisions/${requestId}?client_ref=studio`);
    assert.equal(init.cache, "no-store");
    return Response.json(view);
  } });
  assert.deepEqual(await client.submitDecision(input, { idempotencyKey: "decision-fixture" }), receipt);
  assert.deepEqual(await client.decision(requestId, { clientRef: "studio" }), view);
});

test("management issuance returns the secret once and recovers masked metadata", async () => {
  const metadata = { id: requestId.replace("req_", "pkey_"), principal_id: requestId.replace("req_", "svc_"),
    name: "Pipeline", client_ref: "studio", scopes: ["requests:read"], key_prefix: "tc_project_" + "a".repeat(8),
    created_at: "2026-12-06T00:00:00Z", expires_at: "2026-12-07T00:00:00Z", revoked_at: null };
  const token = "tc_project_" + "a".repeat(64);
  const input = { name: "Pipeline", scopes: ["requests:read"], budget: { limit_usd_nanos: 0, period: "weekly" } };
  let issued = false;
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(init.cache, "no-store");
    if (init.method === "DELETE") {
      assert.equal(url.pathname, `/edge/v1/management/inference-keys/${metadata.id}`);
      return new Response(null, { status: 204 });
    }
    assert.equal(url.pathname, "/edge/v1/management/inference-keys");
    assert.equal(init.headers.get("Idempotency-Key"), "management-fixture");
    assert.deepEqual(JSON.parse(init.body), input);
    if (issued) return Response.json(metadata);
    issued = true;
    return Response.json({ ...metadata, token }, { status: 201 });
  } });
  const opts = { idempotencyKey: "management-fixture" };
  assert.deepEqual(await client.issueManagedInferenceKey(input, opts), { ...metadata, token });
  assert.deepEqual(await client.issueManagedInferenceKey(input, opts), metadata);
  await client.revokeManagedInferenceKey(metadata.id);
});

test("compatible speech verifies the WAV digest and transcriptions use a bounded multipart file", async () => {
  const bytes = new TextEncoder().encode("RIFF0000WAVE");
  const digest = createHash("sha256").update(bytes).digest("hex");
  const voice = { model: "fixture-speech", voice: "studio", input: "Synthetic source" };
  const recording = new Blob([bytes], { type: "audio/wav" });
  let replies = 0;
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(init.headers.get("idempotency-key"), "audio-fixture");
    if (url.pathname === "/edge/v1/audio/speech") {
      assert.equal(init.headers.get("accept"), "audio/wav");
      assert.deepEqual(JSON.parse(init.body), voice);
      return new Response(bytes, { headers: { ...chatHeaders, "Content-Type": "audio/wav",
        "X-TokenCraft-Content-Sha256": replies++ === 0 ? digest : "0".repeat(64) } });
    }
    assert.equal(url.pathname, "/edge/v1/audio/transcriptions");
    assert.equal(init.headers.get("content-type"), null);
    assert.equal(init.body.get("model"), "fixture-transcribe");
    assert.equal(init.body.get("language"), "en");
    const file = init.body.get("file");
    assert.equal(file.type, "audio/wav");
    assert.deepEqual(new Uint8Array(await file.arrayBuffer()), bytes);
    return Response.json({ text: "Synthetic transcript" }, { headers: chatHeaders });
  } });
  const opts = { idempotencyKey: "audio-fixture" };
  const spoken = await client.speech(voice, opts);
  assert.equal(spoken.receipt.requestId, requestId);
  assert.deepEqual(spoken.audio, { contentType: "audio/wav", bytes });
  await assert.rejects(client.speech(voice, opts), { code: "invalid_artifact", requestId });
  const transcribed = await client.transcribe({ model: "fixture-transcribe", file: recording, language: "en" }, opts);
  assert.deepEqual(transcribed, { transcript: { text: "Synthetic transcript" }, receipt: spoken.receipt });
});

test("request sessions preserve a fixed scoped window and zero provider evidence", async () => {
  const id = `ses_${"1".repeat(64)}`;
  const window = { from: "2026-12-06T14:00:00Z", to: "2026-12-06T15:00:00Z" };
  const session = { id, first_request_at: window.from, last_request_at: window.from, requests: 1,
    statuses: { queued: 0, running: 0, succeeded: 1, failed: 0, canceled: 0, awaiting_reconciliation: 0 } };
  const detail = { window, session, estimated_usd_nanos: "123", provider_reported_usd_nanos: "0", provider_reported_requests: 1,
    tokens: { reported_requests: 1, input: 4, output: 1, cached_input: 0, cache_write_input: null, reasoning: null },
    providers: [], requests: [], next_after: null };
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(init.cache, "no-store");
    assert.ok(init.headers.has("Authorization"));
    assert.equal(url.searchParams.get("client_ref"), "studio");
    if (url.pathname.endsWith("/sessions")) return Response.json({ window, requests: 1, total_sessions: 1, sessions: [session], next_after: null });
    assert.equal(url.pathname, `/edge/v1/requests/sessions/${id}`);
    assert.equal(url.searchParams.get("from"), window.from);
    assert.equal(url.searchParams.get("to"), window.to);
    assert.equal(url.searchParams.get("after"), requestId);
    return Response.json(detail);
  } });
  assert.deepEqual((await client.requestSessions({ clientRef: "studio" })).sessions, [session]);
  assert.deepEqual(await client.requestSession(id, { clientRef: "studio", ...window, after: requestId }), detail);
  assert.throws(() => client.requestSession("caller-sent-label"), TypeError);
  assert.throws(() => client.requestSessions({ after: id }), TypeError);
});

test("audio discovery reads exact project offers and preserves undeclared voices", async () => {
  const model = { object: "model", id: "release:stt", operation: "transcription", resolved_model: "real-stt", offers: [
    { id: "fixture", provider: "self_hosted", response_formats: ["json", "verbose_json"], timestamp_granularities: ["word"],
      input_audio: { media_types: ["audio/wav"], max_bytes: 65536 }, language_hints: ["en"] },
  ] };
  const routes = [];
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    routes.push(url.pathname + url.search);
    assert.equal(init.cache, "no-store");
    assert.ok(init.headers.has("Authorization"));
    return Response.json(url.pathname.endsWith("/models") ? { object: "list", data: [model] } : model);
  } });
  assert.deepEqual(await client.audioModels("transcription", { clientRef: "studio" }), { object: "list", data: [model] });
  assert.deepEqual(await client.audioModel("transcription", model.id, { clientRef: "studio" }), model);
  assert.deepEqual(routes, ["/edge/v1/audio/transcriptions/models?client_ref=studio", "/edge/v1/audio/transcriptions/models/release%3Astt?client_ref=studio"]);
  assert.throws(() => client.audioModel("speech_synthesis", "../bad"), TypeError);
});

test("timestamped transcription sends repeated multipart controls and requires the requested arrays", async () => {
  const recording = new Blob(["RIFF0000WAVE"], { type: "audio/wav" });
  const timed = { text: "Fixture label", language: "english", duration: 0.875,
    segments: [{ start: 0.125, end: 0.875, text: "Fixture label" }],
    words: [{ start: 0.125, end: 0.375, word: "Fixture" }] };
  let responses = 0;
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(url.pathname, "/edge/v1/audio/transcriptions");
    assert.equal(init.body.get("response_format"), "verbose_json");
    assert.deepEqual(init.body.getAll("timestamp_granularities[]"), ["segment", "word"]);
    return Response.json(responses++ === 0 ? timed : { text: timed.text, segments: [] }, { headers: chatHeaders });
  } });
  const input = { model: "fixture-transcribe", file: recording, response_format: "verbose_json", timestamp_granularities: ["segment", "word"] };
  assert.deepEqual((await client.transcribe(input)).transcript, timed);
  await assert.rejects(client.transcribe(input), { code: "invalid_response", requestId });
});

test("extractions send the typed field contract and preserve null, zero and empty lists", async () => {
  const fields = { missing: { type: "text" }, count: { type: "integer" }, items: { type: "list", items: "text" } };
  const input = { model: "fixture-chat", input: "Synthetic document. Count 0.", fields, max_output_tokens: 100, source_evidence: true };
  const receipt = { ...admissionReceipt(), extraction_url: `/v1/extractions/${requestId}` };
  const view = { ...admissionReceipt(), status: "succeeded", model: input.model, provider: "self_hosted",
    fields, values: { missing: null, count: 0, items: [] }, cost_state: "provider_reported", provider_reported_usd_nanos: "0",
    source_evidence: { missing: null, count: { start: 20, end: 27, excerpt: "Count 0" }, items: [] } };
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    if (init.method === "POST") {
      assert.equal(url.pathname, "/edge/v1/extractions");
      assert.equal(init.headers.get("idempotency-key"), "extraction-fixture");
      assert.deepEqual(JSON.parse(init.body), input);
      return Response.json(receipt, { status: 202, headers: { Location: receipt.extraction_url } });
    }
    assert.equal(url.pathname + url.search, `/edge/v1/extractions/${requestId}?client_ref=studio`);
    assert.equal(init.cache, "no-store");
    return Response.json(view);
  } });
  assert.deepEqual(await client.submitExtraction(input, { idempotencyKey: "extraction-fixture" }), receipt);
  assert.deepEqual(await client.extraction(requestId, { clientRef: "studio" }), view);
});

test("reranking verifies each document position and retains its native receipt", async () => {
  const input = { model: "fixture-rerank", query: "What is blue?", documents: ["red", { text: "blue" }], top_n: 1 };
  const headers = { Location: `/v1/requests/${requestId}`, "TokenCraft-Request-Id": requestId };
  const ranking = { id: requestId, model: input.model,
    results: [{ index: 1, relevance_score: 1, document: { text: "blue" } }] };
  let calls = 0;
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(url.pathname, "/edge/v1/rerank");
    assert.equal(init.headers.get("idempotency-key"), "rerank-fixture");
    assert.deepEqual(JSON.parse(init.body), input);
    return Response.json(++calls === 1 ? ranking : { ...ranking, results: [{ ...ranking.results[0], index: 0 }] }, { headers });
  } });
  const request = { idempotencyKey: "rerank-fixture" };
  const received = await client.rerank(input, request);
  assert.deepEqual(received.ranking, ranking);
  assert.equal(received.receipt.requestId, requestId);
  await assert.rejects(client.rerank(input, request), { code: "invalid_response", requestId });
});

test("reranking checks the exact scoped image reference and optional caption at its original position", async () => {
  const document = { image: { type: "upload", id: requestId.replace("req_", "asset_") }, text: "Blue fixture" };
  const input = { model: "fixture-visual-rerank", query: "What is blue?", documents: ["red", document], top_n: 1 };
  const headers = { Location: `/v1/requests/${requestId}`, "TokenCraft-Request-Id": requestId };
  const item = { index: 1, relevance_score: 1, document };
  const ranking = { id: requestId, model: input.model, results: [item] };
  let calls = 0;
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(url.pathname, "/edge/v1/rerank");
    assert.equal(init.headers.get("x-tokencraft-client-ref"), "studio");
    assert.deepEqual(JSON.parse(init.body), input);
    return Response.json(++calls === 1 ? ranking : { ...ranking, results: [
      { ...item, document: { ...document, image: { ...document.image, id: "asset_substituted" } } },
    ] }, { headers });
  } });
  assert.deepEqual((await client.rerank(input, { clientRef: "studio" })).ranking, ranking);
  await assert.rejects(client.rerank(input, { clientRef: "studio" }), { code: "invalid_response", requestId });
});

test("workload exchange sends the assertion without a configured API key", async () => {
  const scope = requestId.slice(4);
  const grant = { access_token: `tc_project_${"a".repeat(64)}`, token_type: "Bearer", expires_in: 80,
    expires_at: "2026-12-07T00:00:00Z", account_id: `acct_${scope}`, project_id: projectId,
    principal_id: `svc_${scope}`, credential_id: `pkey_${scope}` };
  let calls = 0;
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(url.pathname, "/edge/v1/auth/workload-exchange");
    assert.equal(init.headers.get("authorization"), null);
    assert.equal(init.cache, "no-store");
    assert.deepEqual(JSON.parse(init.body), { binding: "fixture-build", subject_token: "test.subject.assertion" });
    return Response.json(++calls === 1 ? grant : { ...grant, expires_in: 0 });
  } });
  assert.deepEqual(await client.exchangeWorkloadIdentity("fixture-build", "test.subject.assertion"), grant);
  await assert.rejects(client.exchangeWorkloadIdentity("fixture-build", "test.subject.assertion"), { code: "invalid_response" });
});

test("generation metadata follows the requested receipt scope and preserves zero evidence", async () => {
  const accountId = requestId.replace("req_", "acct_");
  const query = `?account_id=${accountId}&project_id=${projectId}`;
  const generation = { id: requestId, account_id: accountId, project_id: projectId, status: "succeeded",
    route: { model: "fixture-chat", provider: "self_hosted", requested_performance_sort: "latency", performance_sort_applied: false,
      requested_performance_targets: { max_first_output_p90_ms: 350 }, performance_targets_outcome: "insufficient_evidence" },
    response_healing: "repaired",
    request_url: `/v1/requests/${requestId}${query}`, trace_url: `/v1/requests/${requestId}/trace${query}`,
    costs: { state: "provider_reported", currency: "USD", provider_reported_usd_nanos: "0" }, tokens: { cached_input: 0 } };
  let calls = 0;
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(url.pathname, `/edge/v1/generations/${requestId}`);
    assert.equal(init.headers.get("x-tokencraft-client-ref"), "studio");
    assert.equal(init.cache, "no-store");
    calls++;
    return Response.json(calls === 1 ? generation : { ...generation, trace_url: "https://other.example/trace" });
  } });
  assert.deepEqual(await client.generationMetadata(requestId, { clientRef: "studio" }), generation);
  await assert.rejects(client.generationMetadata(requestId, { clientRef: "studio" }), { code: "invalid_response", requestId });
});

test("chat batches replay one write intent and validate scoped child receipts", async () => {
  const suffix = requestId.slice(4);
  const batch = "batch_" + suffix;
  const scope = `?account_id=acct_${suffix}&project_id=${projectId}`;
  const path = `/edge/v1/chat/batches`;
  const suite = { slug: "support-regression", revision: 3 };
  const item = { ordinal: 0, custom_id: "review-1", status: "queued", request_id: requestId,
    status_url: `/v1/requests/${requestId}${scope}`, can_cancel: true, error_code: null };
  const summary = { id: batch, status_url: `/v1/chat/batches/${batch}${scope}`, item_count: 1,
    status: "in_progress", progress: { submitting: 0, queued: 1, running: 0, succeeded: 0, failed: 0, canceled: 0, awaiting_reconciliation: 0 } };
  const routes = [];
  const client = new TokenCraft({ ...options, submitMaxAttempts: 2, fetch: async (url, init) => {
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers.get("x-tokencraft-client-ref"), "fixture");
    routes.push([init.method, url.pathname + url.search, init.headers.get("idempotency-key"), init.body]);
    if (routes.length === 1) return Response.json({}, { status: 503, headers: { "Retry-After": "0" } });
    if (url.search) return Response.json({ batches: [summary], next_cursor: null });
    if (url.pathname.endsWith("/cancel")) return Response.json({ ...summary, status: "completed", items: [{ ...item, status: "canceled" }] });
    if (url.pathname.endsWith(batch)) return Response.json({ ...summary, items: [{ ...item, status_url: `/v1/requests/${requestId}` }] });
    if (init.headers.get("idempotency-key") === "with-suite") {
      assert.deepEqual(JSON.parse(init.body), { requests, evaluation_suite: suite });
      return Response.json({ ...summary, evaluation_suite: suite, items: [item] }, { status: 202 });
    }
    return Response.json({ ...summary, items: [item] }, { status: 202 });
  } });
  const requests = [{ custom_id: "review-1", body: chatInput }];
  const read = { clientRef: "fixture" };
  assert.deepEqual((await client.createChatBatch(requests, { ...read, idempotencyKey: "test-batch-1" })).items, [item]);
  assert.deepEqual(routes.slice(0, 2), Array(2).fill(["POST", path, "test-batch-1", JSON.stringify({ requests })]));
  assert.equal((await client.chatBatches({ ...read, before: batch, limit: 1 })).batches[0].id, batch);
  assert.equal(routes[2][1], `${path}?before=${batch}&limit=1`);
  assert.equal((await client.cancelQueuedChatBatch(batch, read)).items[0].status, "canceled");
  await assert.rejects(client.chatBatch(batch, read), { code: "invalid_response" });
  assert.deepEqual((await client.createChatBatch(requests, { ...read, idempotencyKey: "with-suite", evaluationSuite: suite })).evaluation_suite, suite);
  await assert.rejects(client.createChatBatch(requests, { ...read, idempotencyKey: "missing-suite", evaluationSuite: suite }), { code: "invalid_response" });
});

test("chat synthesis quotes scoped evidence and retries the same signed input", async () => {
  const batch = requestId.replace("req_", "batch_");
  const input = { model: "third-fixture", question: "What do they agree on?", ordinals: [1, 0], max_total_usd_nanos: 1000 };
  const quote = { id: `quo_s1_${"a".repeat(96)}`, expires_at: "2099-01-01T00:00:00Z", input: { ...input },
    synthesis: { batch_id: batch, sources: [
      { ordinal: 0, request_id: requestId, model: "first-fixture" },
      { ordinal: 1, request_id: requestId.slice(0, -1) + "1", model: "second-fixture" },
    ] },
  };
  const writes = [];
  const client = new TokenCraft({ ...options, submitMaxAttempts: 2, fetch: async (url, init) => {
    assert.equal(init.headers.get("x-tokencraft-client-ref"), "fixture");
    assert.equal(init.cache, "no-store");
    if (url.pathname.endsWith("/quote")) {
      assert.equal(url.pathname, `/edge/v1/chat/batches/${batch}/synthesis/quote`);
      assert.deepEqual(JSON.parse(init.body), input);
      return Response.json(quote);
    }
    assert.equal(url.pathname, `/edge/v1/chat/batches/${batch}/synthesis`);
    writes.push([init.headers.get("idempotency-key"), JSON.parse(init.body)]);
    return writes.length === 1 ? Response.json({}, { status: 503, headers: { "Retry-After": "0" } })
      : Response.json(admissionReceipt(), { status: 200, headers: chatHeaders });
  } });
  const estimate = await client.quoteChatSynthesis(batch, input, { clientRef: "fixture" });
  const receipt = await client.submitChatSynthesis(batch, input, estimate, { clientRef: "fixture", idempotencyKey: "synthesis-once" });
  assert.equal(receipt.id, requestId);
  assert.deepEqual(writes, Array(2).fill(["synthesis-once", { input, quote_id: quote.id }]));
});

test("current key uses only the configured credential and follows the typed envelope", async () => {
  const suffix = requestId.slice(4);
  const key = { kind: "project", credential_id: "pkey_" + suffix, api_key_ref: "svc_" + suffix,
    principal_id: "svc_" + suffix, project_id: projectId, account_id: "acct_" + suffix, label: "Automation",
    client_ref: "studio-a", scopes: ["requests:read"], created_at: "2026-12-06T12:00:00Z", expires_at: "2026-12-13T12:00:00Z" };
  const capped = { ...key, budget: { limit_usd_nanos: 0, period: "daily", resets_at: "2026-12-07T00:00:00Z" } };
  const day = { from: "2026-12-06", to: "2026-12-07" };
  const week = { from: "2026-11-30", to: "2026-12-07" };
  const month = { from: "2026-12-01", to: "2027-01-01" };
  const totals = { requests: 1, estimated_usd_nanos: "9007199254740995", provider_reported_usd_nanos: null };
  const funding = { provider_account: { requests: 1, estimated_usd_nanos: "9007199254740995" } };
  const as_of = "2026-12-06T12:30:00Z";
  const detailed = { ...key, scopes: ["usage:read"], monthly_usage: { window: month, currency: "USD", as_of, totals },
    usage_windows: { currency: "USD", as_of, daily: { window: day, totals, funding }, weekly: { window: week, totals, funding },
      monthly: { window: month, totals, funding }, lifetime: { window: null, totals, funding } } };
  const replies = [key, capped, detailed, { ...capped, budget: { ...capped.budget, reserved_usd_nanos: 10 } }, { ...key, principal_id: null }];
  const read = async (url, init) => {
    assert.equal(url.pathname + url.search, "/edge/v1/key");
    assert.equal(init.method, "GET");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers.get("authorization"), "Bearer fixture_key");
    return Response.json({ data: replies.shift() });
  };
  const client = new TokenCraft({ ...options, fetch: read });
  assert.deepEqual(await client.currentKey(), key);
  assert.deepEqual(await client.currentKey(), capped);
  assert.deepEqual(await client.currentKey(), detailed);
  await assert.rejects(client.currentKey(), { code: "invalid_response" });
  await assert.rejects(client.currentKey(), { code: "invalid_response" });
  await assert.rejects(new TokenCraft({ baseUrl: options.baseUrl, fetch: read }).currentKey(), { code: "missing_key" });
});

test("compatible embeddings keep the receipt and validate little-endian base64 vector dimensions", async () => {
  const input = { model: "fixture-embeddings", input: ["red"], dimensions: 2, encoding_format: "base64" };
  const vector = Buffer.alloc(8);
  vector.writeFloatLE(0.125);
  vector.writeFloatLE(-0.25, 4);
  const payload = { model: input.model, object: "list", usage: { prompt_tokens: 0, total_tokens: 0 },
    data: [{ index: 0, object: "embedding", embedding: vector.toString("base64") }] };
  let writes = 0;
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(url.pathname, "/edge/v1/embeddings");
    assert.equal(init.headers.get("idempotency-key"), "embedding-test-key");
    assert.equal(init.headers.get("x-tokencraft-max-cost-nanos"), "50");
    assert.deepEqual(JSON.parse(init.body), input);
    writes++;
    const body = writes === 1 ? payload : { ...payload,
      data: [{ ...payload.data[0], embedding: vector.subarray(0, 4).toString("base64") }] };
    return Response.json(body, { headers: chatHeaders });
  } });
  const call = () => client.embeddings(input, { idempotencyKey: "embedding-test-key", maxCostNanos: 50 });
  assert.deepEqual(await call(), { embeddings: payload, receipt: { requestId, location: chatHeaders.Location } });
  await assert.rejects(call, { code: "invalid_response", requestId });
});

test("compatible chat preserves reasoning effort, sampling, token usage, and the scoped receipt", async () => {
  let writes = 0;
  const usage = { prompt_tokens: 4, completion_tokens: 8, total_tokens: 12,
    completion_tokens_details: { reasoning_tokens: 0 } };
  const completion = { id: requestId, object: "chat.completion", created: 1, model: "fixture-chat", choices: [], service_tier: "priority", usage };
  const input = { ...chatInput, service_tier: "fast", reasoning: { effort: "high" },
    response_format: { type: "json_object" }, response_healing: true, context_compression: true,
    prompt_cache_key: "fixture-shared-prefix", frequency_penalty: 0, presence_penalty: -0.875, seed: 0 };
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    writes++;
    assert.equal(url.pathname, "/edge/v1/chat/completions");
    assert.equal(init.headers.get("authorization"), "Bearer fixture_key");
    assert.equal(init.headers.get("x-tokencraft-cache"), "true");
    assert.equal(init.headers.get("x-tokencraft-max-cost-nanos"), "500000");
    assert.equal(init.headers.get("traceparent"), traceparent);
    assert.equal(init.cache, "no-store");
    assert.deepEqual(JSON.parse(init.body), { ...input, stream: false });
    return Response.json({ ...completion, id: writes === 1 ? requestId : "wrong" }, {
      headers: { ...chatHeaders, "TokenCraft-Cache-Status": "BYPASS", "TokenCraft-Response-Healing": "repaired", "TokenCraft-Service-Tier": "priority",
        "TokenCraft-Context-Messages-Dropped": "0" },
    });
  } });
  const opts = { traceparent, cacheResponse: true, maxCostNanos: 500_000 };
  await assert.rejects(client.chatCompletion(chatInput, { idempotencyKey: "bad" }), TypeError);
  await assert.rejects(client.chatCompletion(chatInput, { maxCostNanos: -1 }), RangeError);
  assert.equal(writes, 0);
  const result = await client.chatCompletion(input, opts);
  assert.deepEqual(result.completion, completion);
  assert.equal(result.receipt.requestId, requestId);
  assert.equal(result.receipt.location, chatHeaders.Location);
  assert.equal(result.receipt.cacheStatus, "BYPASS");
  assert.equal(result.receipt.responseHealing, "repaired");
  assert.equal(result.receipt.contextMessagesDropped, 0);
  assert.equal(result.receipt.serviceTier, "priority");
  await assert.rejects(client.chatCompletion(input, opts), { code: "invalid_response", requestId });
});

test("compatible chat preserves requested zero alternatives and returned token logprobs", async () => {
  const input = { ...chatInput, logprobs: true, top_logprobs: 0 };
  const logprobs = { content: [{ token: "Value", logprob: -0.125, bytes: [86, 97, 108, 117, 101], top_logprobs: [] }] };
  const completion = { id: requestId, object: "chat.completion", created: 1, model: input.model,
    choices: [{ index: 0, message: { role: "assistant", content: "Value" }, finish_reason: "stop", logprobs }] };
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(url.pathname, "/edge/v1/chat/completions");
    assert.deepEqual(JSON.parse(init.body), { ...input, stream: false });
    return Response.json(completion, { headers: chatHeaders });
  } });
  assert.deepEqual((await client.chatCompletion(input)).completion.choices[0].logprobs, logprobs);
});

test("compatible chat sends the custom cache lifetime as a standalone opt-in", async () => {
  let calls = 0;
  const client = new TokenCraft({ ...options, fetch: async (_url, init) => {
    calls++;
    assert.equal(init.headers.get("x-tokencraft-cache-ttl"), "12");
    assert.equal(init.headers.get("x-tokencraft-cache"), null);
    assert.equal(init.headers.get("x-tokencraft-routing-metadata"), calls === 2 ? "enabled" : null);
    return Response.json({ id: requestId, object: "chat.completion", created: 1, model: "fixture-chat", choices: [] },
      { headers: { ...chatHeaders, "TokenCraft-Cache-Status": "HIT" } });
  } });
  for (const cacheTtlSeconds of [0, 301, 2.5]) {
    await assert.rejects(client.chatCompletion(chatInput, { cacheTtlSeconds }), RangeError);
  }
  assert.equal(calls, 0);
  assert.equal((await client.chatCompletion(chatInput, { cacheTtlSeconds: 12, cacheResponse: true })).receipt.cacheStatus, "HIT");
  assert.equal((await client.chatCompletion(chatInput, { cacheTtlSeconds: 12, cacheResponse: true, routingMetadata: true })).receipt.cacheStatus, "HIT");
  assert.equal(calls, 2);
});

test("compatible chat reads opt-in routing evidence and a bounded admission rejection", async () => {
  const metadata = { stage: "terminal", model_selection: "explicit", service_tier: "default", offer_switches: 0 };
  let calls = 0;
  const client = new TokenCraft({ ...options, fetch: async (_url, init) => {
    assert.equal(init.headers.get("x-tokencraft-routing-metadata"), "enabled");
    if (++calls === 2) {
      return Response.json({ error: { code: "invalid_request", message: "No offer" },
        tokencraft_metadata: { admission_rejection: "estimate_cap" } }, { status: 400 });
    }
    return Response.json({ id: requestId, object: "chat.completion", created: 1, model: "fixture-chat",
      choices: [], tokencraft_metadata: metadata }, { headers: chatHeaders });
  } });
  const submit = () => client.chatCompletion(chatInput, { routingMetadata: true });
  assert.deepEqual((await submit()).completion.tokencraft_metadata, metadata);
  await assert.rejects(submit, { code: "invalid_request", admissionRejection: "estimate_cap" });
});

test("compatible chat streams verified frames and keeps the request ID on interruptions", async () => {
  const chunk = { id: requestId, object: "chat.completion.chunk", created: 1, model: "backup-chat", choices: [
    { index: 0, delta: { content: "café" }, finish_reason: null },
  ] };
  const event = `data: ${JSON.stringify(chunk)}\r\n\r\n`;
  const encoder = new TextEncoder();
  const replies = [event + ": saved\r\n\r\ndata: [DONE]\r\n\r\n", event,
    event + 'data: {"error":{"code":"provider_interrupted","message":"Interrupted"}}\n\n'];
  const client = new TokenCraft({ ...options, submitMaxAttempts: 4, fetch: async (_url, init) => {
    assert.equal(init.headers.get("accept"), "text/event-stream");
    assert.deepEqual(JSON.parse(init.body), { models: ["primary-chat", "backup-chat"], messages: chatInput.messages,
      tool_result_max_bytes: 64, stream: true, stream_options: { include_usage: true } });
    const message = replies.shift();
    const bytes = encoder.encode(message);
    const split = encoder.encode(message.slice(0, message.indexOf("é"))).length + 1;
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(bytes.subarray(0, split));
      controller.enqueue(bytes.subarray(split));
      controller.close();
    } }), { headers: { ...chatHeaders, "content-type": "text/event-stream; charset=utf-8", "tokencraft-tool-results-truncated": "0" } });
  } });
  const input = { models: ["primary-chat", "backup-chat"], messages: chatInput.messages, tool_result_max_bytes: 64 };
  const frames = [];
  const collect = (frame, receipt) => { assert.equal(receipt.requestId, requestId); frames.push(frame); };
  const receipt = await client.streamChatCompletion(input, collect, { includeUsage: true });
  assert.equal(receipt.requestId, requestId);
  assert.equal(receipt.toolResultsTruncated, 0);
  assert.deepEqual(frames, [chunk]);
  for (const code of ["stream_interrupted", "provider_interrupted"]) {
    await assert.rejects(client.streamChatCompletion(input, collect, { includeUsage: true }), { code, requestId });
  }
  assert.deepEqual(frames, [chunk, chunk, chunk]);
  assert.equal(replies.length, 0);
});

test("reads scoped chat presets, revision cursors, and pins a model alias", async () => {
  const routes = [];
  const preset = { slug: "review-bot", revision: 2, config: { model: "fixture-chat", temperature: 0.25 }, created_at: "2026-12-05T12:00:00Z" };
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    routes.push(url.pathname + url.search);
    assert.equal(init.headers.get("authorization"), "Bearer fixture_key");
    assert.equal(init.cache, "no-store");
    return Response.json(url.searchParams.has("after") ? { presets: [preset], next_after: null }
      : url.searchParams.has("before") ? { versions: [preset], next_before: 2 } : preset);
  } });
  assert.deepEqual((await client.chatPresets(projectId, { after: "old-bot" })).presets, [preset]);
  assert.equal((await client.chatPresetVersions(projectId, "review-bot", { before: 3 })).next_before, 2);
  assert.deepEqual(await client.chatPreset(projectId, "review-bot", { revision: 2 }), preset);
  assert.equal(chatPresetAlias(preset.slug, preset.revision), "@preset/review-bot@2");
  assert.throws(() => client.chatPreset(projectId, "../other"), TypeError);
  assert.throws(() => chatPresetAlias(preset.slug, 0), TypeError);
  assert.deepEqual(routes, [
    `/edge/v1/projects/${projectId}/presets?after=old-bot`,
    `/edge/v1/projects/${projectId}/presets/review-bot/versions?before=3`,
    `/edge/v1/projects/${projectId}/presets/review-bot/versions/2`,
  ]);
});

test("usage sends scoped key attribution, page size and opaque cursor", async () => {
  let request;
  let authentication;
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    request = url;
    authentication = init.headers.get("authorization");
    return Response.json({
      project_id: projectId, group_by: "api_key", client_ref: "studio-a", app_ref: "craft:film",
      api_key_ref: "svc_fixture", credential_id: "gpk_fixture",
      totals: { requests: 1, estimated_usd_nanos: "9007199254740995" },
      groups: [{ key: "svc_fixture", key_label: "Rendering", requests: 1 }],
      next_after: null,
    });
  } });
  const page = await client.usage({
    clientRef: "studio-a", appRef: "craft:film", apiKeyRef: "svc_fixture", credentialId: "gpk_fixture",
    groupBy: "api_key", limit: 1, after: "!", from: "2026-11-01", to: "2026-11-10",
  });
  assert.equal(request.pathname, "/edge/v1/usage");
  assert.deepEqual(Object.fromEntries(request.searchParams), {
    client_ref: "studio-a", app_ref: "craft:film", api_key_ref: "svc_fixture", credential_id: "gpk_fixture",
    group_by: "api_key", limit: "1", after: "!", from: "2026-11-01", to: "2026-11-10",
  });
  assert.equal(authentication, "Bearer fixture_key");
  assert.equal(page.groups[0].key_label, "Rendering");
  assert.equal(page.totals.estimated_usd_nanos, "9007199254740995");
  assert.equal(page.credential_id, "gpk_fixture");
  assert.equal(page.next_after, null);
});

test("exact-response cache activity carries credential filters and preserves recorded zero", async () => {
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(url.pathname, "/edge/v1/usage/response-cache");
    assert.equal(init.headers.get("authorization"), "Bearer fixture_key");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      client_ref: "studio-a", app_ref: "craft:film", credential_id: "pkey_fixture", from: "2026-12-01", to: "2026-12-02",
    });
    return Response.json({ project_id: projectId, window: { from: "2026-12-01", to: "2026-12-02" },
      as_of: "2026-12-06T12:00:00Z", coverage: { from: "2026-12-01T00:00:00Z", to: "2026-12-02T00:00:00Z" },
      totals: { hits: 4, coalesced: 0 } });
  } });
  const report = await client.responseCacheActivity({ clientRef: "studio-a", appRef: "craft:film",
    credentialId: "pkey_fixture", from: "2026-12-01", to: "2026-12-02" });
  assert.deepEqual(report.totals, { hits: 4, coalesced: 0 });
});

test("asset inventory, retention, and retirement keep the exact scoped client", async () => {
  const id = "asset_01m881w0c8np13xfvetqsbk8m0";
  const kept = { id, content_type: "text/plain", byte_length: 100, retained_at: "2026-12-06T09:00:00Z",
    expires_at: "2027-01-05T09:00:00Z" };
  const seen = [];
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(init.headers.get("x-tokencraft-client-ref"), "studio-a");
    seen.push([init.method, url.pathname]);
    if (init.method === "DELETE") return new Response(null, { status: 204 });
    if (init.method === "POST") return Response.json({ ...kept, sha256: "a".repeat(64) });
    assert.deepEqual(Object.fromEntries(url.searchParams), { before: id, limit: "2", include_retired: "true", retained_only: "true" });
    return Response.json({ client_ref: "studio-a", items: [{ ...kept, retired_at: null }], next_before: null });
  } });
  const page = await client.listAssets({ clientRef: "studio-a", before: id, limit: 2, includeRetired: true, retainedOnly: true });
  assert.equal(page.items[0].id, id);
  assert.equal((await client.retainAsset(id, { clientRef: "studio-a" })).retained_at, kept.retained_at);
  await client.retireAsset(id, { clientRef: "studio-a" });
  assert.deepEqual(seen, [["GET", "/edge/v1/assets"], ["POST", `/edge/v1/assets/${id}/retain`], ["DELETE", `/edge/v1/assets/${id}`]]);
});

test("usage groups by pairs and reads a bounded CSV in the authorized scope", async () => {
  const body = "row_type,key_label,estimated_usd_nanos\r\ngroup,Studio café,9007199254740995\r\n";
  const encoded = new TextEncoder().encode(body);
  const requests = [];
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    requests.push({ url, init });
    if (!url.pathname.endsWith(".csv")) return Response.json({
      group_by: "api_key", secondary_group_by: "app", groups: [{ key: "svc_fixture", secondary_key: null }],
    });
    const split = encoded.indexOf(0xc3) + 1;
    const stream = new ReadableStream({ start(controller) {
      controller.enqueue(encoded.subarray(0, split));
      controller.enqueue(encoded.subarray(split));
      controller.close();
    } });
    return new Response(stream, { headers: { "Content-Type": "text/csv; charset=utf-8" } });
  } });
  const filters = { clientRef: "studio-a", groupBy: "api_key", secondaryGroupBy: "app" };
  const report = await client.usage(filters);
  assert.equal(report.secondary_group_by, "app");
  assert.equal(report.groups[0].secondary_key, null);
  assert.equal(await client.usageCsv(filters), body);
  for (const { url, init } of requests) {
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      client_ref: "studio-a", group_by: "api_key", secondary_group_by: "app",
    });
    assert.equal(init.headers.get("authorization"), "Bearer fixture_key");
    assert.equal(init.cache, "no-store");
  }
  assert.equal(requests[1].url.pathname, "/edge/v1/usage.csv");
  assert.equal(requests[1].init.headers.get("accept"), "text/csv");
  const oversized = new TokenCraft({ ...options, fetch: async () => new Response(body, {
    headers: { "Content-Type": "text/csv", "Content-Length": String(8 * 1024 * 1024 + 1) },
  }) });
  await assert.rejects(oversized.usageCsv(), { code: "invalid_usage_csv" });
});

test("usage rejects invalid page sizes before fetching", async () => {
  let reads = 0;
  const client = new TokenCraft({ ...options, fetch: async () => {
    reads++;
    return Response.json({});
  } });
  for (const limit of [0, 93, 1.5, Number.NaN]) {
    await assert.rejects(client.usage({ limit }), RangeError);
  }
  assert.equal(reads, 0);
  await client.usage();
  assert.equal(reads, 1);
});

test("usage retries the same scoped page after backpressure", async () => {
  const queries = [];
  const client = new TokenCraft({ ...options, usageMaxAttempts: 3, fetch: async (url, init) => {
    assert.equal(init.method, "GET");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers.get("Authorization"), "Bearer fixture_key");
    queries.push(url.href);
    if (queries.length === 1) {
      return Response.json({}, { status: 503, headers: { "Retry-After": "0" } });
    }
    if (queries.length === 2) {
      return Response.json({}, { status: 429, headers: { "Retry-After": "Sun, 06 Nov 1994 08:49:37 GMT" } });
    }
    return Response.json({ groups: [{ key_label: "Rendering" }] });
  } });
  const report = await client.usage({
    clientRef: "studio-a", appRef: "craft:film", apiKeyRef: "svc_fixture", credentialId: "gpk_fixture",
    groupBy: "api_key", limit: 1, after: "!",
  });
  assert.equal(report.groups[0].key_label, "Rendering");
  assert.equal(queries.length, 3);
  assert.match(queries[0], /[?&]after=%21(?:&|$)/);
  assert.ok(queries.every(query => query === queries[0]));
});

test("usage retries respect attempt limits, hints, and the original deadline", async () => {
  for (const [usageMaxAttempts, status, hint, expected] of [
    [undefined, 503, "0", 1], [2, 503, undefined, 1], [2, 503, "0, 1", 1],
    [2, 404, "0", 1], [2, 503, "0", 2],
  ]) {
    let reads = 0;
    const client = new TokenCraft({ ...options, usageMaxAttempts, submitMaxAttempts: 3, fetch: async () => {
      reads++;
      return Response.json({ error: { code: "usage_capacity" } },
        { status, headers: hint === undefined ? {} : { "Retry-After": hint } });
    } });
    await assert.rejects(client.usage(), { status, code: "usage_capacity" });
    assert.equal(reads, expected);
  }
  assert.throws(() => new TokenCraft({ ...options, usageMaxAttempts: 9 }), RangeError);

  const controller = new AbortController();
  const reason = new Error("stop reading usage");
  let reads = 0;
  const client = new TokenCraft({ ...options, timeoutMs: 100, usageMaxAttempts: 2, fetch: async () => {
    if (++reads === 2) setTimeout(() => controller.abort(reason), 0);
    return Response.json({}, { status: 503, headers: { "Retry-After": "60" } });
  } });
  await assert.rejects(client.usage(), { name: "TokenCraftTimeoutError" });
  await assert.rejects(client.usage({ signal: controller.signal }), error => error === reason);
  assert.equal(reads, 2);
});

test("unusable error bodies preserve the HTTP status and request ID", async () => {
  const diagnostic = JSON.stringify({ error: { code: "proxy_diagnostic", message: "diagnostic line\n".repeat(5_000) } });
  const headers = { "TokenCraft-Request-Id": requestId };
  let canceled = false;
  const streamed = new ReadableStream({
    start(controller) {
      const bytes = new TextEncoder().encode(diagnostic);
      controller.enqueue(bytes.subarray(0, 32 * 1024));
      controller.enqueue(bytes.subarray(32 * 1024));
    },
    cancel() { canceled = true; },
  });
  const replies = [
    new Response(diagnostic, { status: 502, headers: { ...headers, "Content-Length": String(diagnostic.length) } }),
    new Response(streamed, { status: 502, headers }),
    new Response("<h1>Upstream unavailable</h1>", { status: 502, headers }),
  ];
  const client = new TokenCraft({ ...options, fetch: async () => replies.shift() });
  for (let i = 0; i < 3; i++) {
    await assert.rejects(client.quote(image), { status: 502, code: "http_error", requestId });
  }
  assert.ok(canceled);
});

test("stalled HTTP error bodies are canceled while the known status is returned", { timeout: 4_000 }, async (t) => {
  let closeResponse;
  const closed = new Promise((resolve) => { closeResponse = resolve; });
  const server = createServer((request, response) => {
    request.resume();
    response.once("close", closeResponse);
    response.writeHead(502, { "Content-Length": "32", "TokenCraft-Request-Id": requestId });
    response.write("{");
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  await once(server, "listening");
  const client = new TokenCraft({
    ...options, baseUrl: `http://127.0.0.1:${server.address().port}`, timeoutMs: 5_000,
  });
  await assert.rejects(client.quote(image), { status: 502, code: "http_error", requestId });
  await closed;
});

test("caller cancellation interrupts error decoding", async () => {
  let canceled = 0;
  const client = new TokenCraft({ ...options, timeoutMs: 5_000, fetch: async () => {
    const stream = new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode("{")); },
      cancel() { canceled++; },
    });
    return new Response(stream, { status: 502, headers: { "TokenCraft-Request-Id": requestId } });
  } });
  const controller = new AbortController();
  const reason = new Error("stop waiting on the response");
  const operation = client.quote(image, { signal: controller.signal });
  await Promise.resolve();
  controller.abort(reason);
  await assert.rejects(operation, (error) => error === reason);
  assert.equal(canceled, 1);
});

test("chunked TokenCraft errors retain their UTF-8 details", async () => {
  const message = "Le fichier est prêt.";
  const encoded = new TextEncoder().encode(JSON.stringify({ error: { code: "fixture", message } }));
  const split = encoded.indexOf(0xc3) + 1;
  const stream = new ReadableStream({ start(controller) {
    controller.enqueue(encoded.subarray(0, split));
    controller.enqueue(encoded.subarray(split));
    controller.close();
  } });
  const client = new TokenCraft({ ...options, fetch: async () => new Response(stream, {
    status: 409, headers: { "TokenCraft-Request-Id": requestId },
  }) });
  await assert.rejects(client.quote(image), { status: 409, code: "fixture", requestId, message });
});

test("uses scoped quotes, preserves the base path, and sends no secret for public calls", async () => {
  const seen = [];
  const client = new TokenCraft({
    ...options,
    fetch: async (url, init) => {
      seen.push([url.pathname + url.search, init.headers.get("Authorization"), init.redirect, init.credentials]);
      return Response.json({});
    },
  });
  await client.catalog();
  await client.quote(image);
  await client.quote(image, { clientRef: "studio.alpha:23" });
  await client.quote(image, { scope: "public" });
  assert.throws(() => client.quote(image, { scope: "public", clientRef: "studio.alpha:23" }), TypeError);
  assert.deepEqual(seen, [
    ["/edge/v1/catalog/offers", null, "error", "omit"],
    ["/edge/v1/quotes/scoped", "Bearer fixture_key", "error", "omit"],
    ["/edge/v1/quotes/scoped?client_ref=studio.alpha%3A23", "Bearer fixture_key", "error", "omit"],
    ["/edge/v1/quotes", null, "error", "omit"],
  ]);
  assert.equal(JSON.stringify(client), "{}");
  const anonymous = new TokenCraft({ baseUrl: options.baseUrl, fetch: async () => assert.fail("must not dispatch") });
  await assert.rejects(anonymous.get(requestId), { name: "TokenCraftError", code: "missing_key", requestId });
  for (const baseUrl of ["http://gateway.example", "https://secret@gateway.example", "https://gateway.example?private=1"]) {
    assert.throws(() => new TokenCraft({ baseUrl }), TypeError);
  }
});

test("discovers models with project authentication only on the scoped endpoint", async () => {
  const seen = [];
  const animation = { durations_seconds: [5], aspect_ratios: ["16:9"], resolution: "720p" };
  const legacy = { id: "fixture_operation_workloads", text: false, image: true, aspect_ratios: ["4:3"],
    image_edit_aspect_ratios: ["1:1"], video: [
      animation, { durations_seconds: [10], aspect_ratios: ["9:16"], resolution: "1080p" },
    ],
  };
  const model = {
    ...legacy,
    operation_workloads: {
      image_edit: [{ kind: "image", aspect_ratios: ["1:1"] }],
      image_to_video: [{ kind: "video", ...animation }],
    },
    operation_profiles: {
      image_to_video: [{
        capability: {
          kind: "image_to_video",
          inputs: { first_frame: { media_types: ["image/png"], min_count: 1, max_count: 1, max_bytes: 4096 } },
          output: { formats: ["mp4"] },
        },
        workload: { kind: "video", ...animation },
      }],
    },
  };
  const fetchModel = (entry) => async (url, init) => {
    seen.push([url.pathname, init.headers.get("Authorization"), init.cache, init.credentials]);
    const providers = url.pathname.endsWith("/scoped") ? ["private-connector"] : undefined;
    return Response.json({ revision: "fixture", models: [entry], providers });
  };
  const client = new TokenCraft({ ...options, fetch: fetchModel(model) });
  const scoped = await client.models();
  assert.deepEqual(scoped.models, [model]);
  assert.deepEqual(scoped.providers, ["private-connector"]);
  const published = await client.models({ scope: "public" });
  assert.equal(published.providers, undefined);
  assert.deepEqual(published.models[0].operation_workloads.image_to_video, [{ kind: "video", ...animation }]);
  assert.deepEqual(published.models[0].video, legacy.video);
  const anonymous = new TokenCraft({ baseUrl: options.baseUrl, fetch: fetchModel(legacy) });
  assert.equal((await anonymous.models()).models[0].operation_workloads, undefined);
  await assert.rejects(anonymous.models({ scope: "project" }), { code: "missing_key" });
  assert.deepEqual(seen, [
    ["/edge/v1/catalog/models/scoped", "Bearer fixture_key", "no-store", "omit"],
    ["/edge/v1/catalog/models", null, undefined, "omit"],
    ["/edge/v1/catalog/models", null, undefined, "omit"],
  ]);
});

test("model benchmark reads use catalog scope and only send credentials to the project route", async () => {
  const names = ["fixture-stable", "fixture-release-v2"];
  const report = { version: 1, models: [
    { requested_model: names[0], resolved_model: names[1] },
    { requested_model: names[1], resolved_model: names[1] },
  ], series: [{ id: "fixture-series", source: "Synthetic publisher", task: "Synthetic task",
    metric: "Pass rate", unit: "percent", direction: "higher_is_better", as_of: "2025-07-18",
    minimum: 0, maximum: 100, scores: [{ model: names[1], value: 71.25 }] }] };
  let reads = 0;
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    reads += 1;
    const scoped = url.pathname.endsWith("/scoped");
    assert.equal(url.pathname, scoped ? "/edge/v1/catalog/benchmarks/scoped" : "/edge/v1/catalog/benchmarks");
    assert.equal(init.headers.get("authorization"), scoped ? "Bearer fixture_key" : null);
    assert.equal(init.cache, "no-store");
    assert.equal(url.searchParams.get("models"), names.join(","));
    assert.equal(url.searchParams.get("series"), "fixture-series");
    assert.equal(url.searchParams.get("client_ref"), scoped ? "fixture-client" : null);
    return Response.json(report);
  } });
  assert.throws(() => client.modelBenchmarks([names[0], names[0]]), TypeError);
  assert.throws(() => client.modelBenchmarks(names, { scope: "public", clientRef: "fixture-client" }), TypeError);
  assert.deepEqual(await client.modelBenchmarks(names, { series: "fixture-series", scope: "public" }), report);
  assert.deepEqual(await client.modelBenchmarks(names, { series: "fixture-series", clientRef: "fixture-client" }), report);
  assert.equal(reads, 2);
});

test("model discovery serializes typed filters and requires a key for offer detail", async () => {
  const fetch = async (url, init) => {
    if (url.pathname.endsWith("/offers")) {
      assert.equal(url.pathname, "/edge/v1/catalog/models/fixture%3Achat/offers");
      assert.equal(init.headers.get("Authorization"), "Bearer fixture_key");
      assert.equal(init.cache, "no-store");
      return Response.json({ model: "fixture:chat", catalog_revision: "fixture", offers: [{
        id: "fixture-offer", provider: "openrouter", fixture: false, consumer_funding_required: false,
        pricing: { kind: "text", usd_nanos_per_1000_input_tokens: 1, usd_nanos_per_1000_output_tokens: 2 },
        capabilities: [{ kind: "chat", features: ["tool_calls"] }],
      }] });
    }
    assert.equal(url.pathname, "/edge/v1/catalog/models");
    assert.equal(init.headers.get("Authorization"), null);
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      q: "fixture model", input_modalities: "text,image", output_modalities: "text",
      operation: "chat", features: "tool_calls,structured_output", provider: "openrouter",
      region: "eu-west-1", zdr: "false",
    });
    return Response.json({ revision: "fixture", models: [] });
  };
  const client = new TokenCraft({ ...options, fetch });
  await client.models({ scope: "public", q: "fixture model", inputModalities: ["text", "image"],
    outputModalities: ["text"], operation: "chat", features: ["tool_calls", "structured_output"], provider: "openrouter",
    region: "eu-west-1", zdr: false });
  assert.throws(() => client.modelOffers("../bad"), TypeError);
  const anonymous = new TokenCraft({ baseUrl: options.baseUrl, fetch });
  await assert.rejects(anonymous.modelOffers("fixture:chat"), { code: "missing_key" });
  const result = await client.modelOffers("fixture:chat");
  assert.equal(result.offers[0].capabilities[0].kind, "chat");
});

test("compatible model discovery passes chat filters and reads scoped offer details", async () => {
  const architecture = { input_modalities: ["text", "image"], output_modalities: ["text"] };
  const model = { id: "fixture", object: "model", created: 0, owned_by: "unknown", architecture, operations: ["chat"],
    model_metadata: { author: "studio-labs", family: "studio-chat" },
    chat_offers: [{ offer_id: "fixture-offer", provider: "self_hosted", service_tier: "default", architecture,
      chat_limits: { context_length: 8192, max_completion_tokens: 256 }, quantization: "mxfp8",
      data_handling: { processing_regions: ["us-east-1"], retention_seconds: 0 },
      supported_parameters: ["tools", "frequency_penalty", "presence_penalty", "seed"] }] };
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(url.pathname, "/edge/v1/models");
    assert.equal(init.headers.get("Authorization"), "Bearer fixture_key");
    assert.equal(init.cache, "no-store");
    assert.deepEqual(Object.fromEntries(url.searchParams), {
      input_modalities: "text,image", operation: "chat", context: "8192", min_completion_tokens: "256",
      supported_parameters: "tools,frequency_penalty,presence_penalty,seed", quantizations: "fp8,bf16",
      region: "us-east-1", zdr: "true", model_authors: "studio-labs,other-lab", arch: "studio-chat",
      sort: "context-high-to-low", limit: "1", offset: "0",
    });
    return Response.json({ object: "list", data: [model], total_count: 1 });
  } });
  const listing = await client.compatibleModels({ inputModalities: ["text", "image"], operation: "chat",
    context: 8192, minCompletionTokens: 256, supportedParameters: ["tools", "frequency_penalty", "presence_penalty", "seed"],
    quantizations: ["fp8", "bf16"],
    region: "us-east-1", zdr: true, modelAuthors: ["studio-labs", "other-lab"], arch: "studio-chat",
    sort: "context-high-to-low", limit: 1, offset: 0 });
  assert.deepEqual(listing, { object: "list", data: [model], total_count: 1 });
  assert.throws(() => client.compatibleModels({ region: "US East" }), TypeError);
  assert.throws(() => client.compatibleModels({ modelAuthors: ["studio-labs", "studio-labs"] }), TypeError);
});

test("native chat keeps an ordered scoped upload and prior artifact in the quote and messages", async () => {
  const upload = { kind: "document", source: { type: "upload", id: "asset_01m881w0c8np13xfvetqsbk8m0" } };
  const prior = { kind: "reference_audio", source: { type: "artifact", request_id: requestId, slot: 0 } };
  const input = {
    model: "studio-chat", workload: { kind: "text", max_input_tokens: 16000, max_output_tokens: 200 },
    operation: { kind: "chat", assets: [upload, prior], features: ["text_output"] },
  };
  const messages = [{ role: "user", content: [
    { type: "asset", asset: upload }, { type: "text", text: "Compare these inputs." },
    { type: "asset", asset: prior },
  ] }];
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(url.pathname, "/edge/v1/requests");
    assert.equal(init.headers.get("Idempotency-Key"), "studio-scoped-chat");
    const body = JSON.parse(init.body);
    assert.deepEqual(body.input, input);
    assert.deepEqual(body.messages, messages);
    assert.equal(body.client_ref, "studio-a");
    return Response.json(admissionReceipt(), {status: 202});
  } });
  const receipt = await client.submit({ id: "quo_fixture", input }, {
    idempotencyKey: "studio-scoped-chat", clientRef: "studio-a", messages,
  });
  assert.equal(receipt.id, requestId);
});

test("reuses the supplied intent on explicit replay and preserves scoped filter values", async () => {
  const sent = [];
  const client = new TokenCraft({
    ...options,
    fetch: async (url, init) => {
      sent.push({ url, body: init.body, key: init.headers.get("Idempotency-Key") });
      return Response.json(url.pathname.endsWith("/v1/requests") && init.method === "POST"
        ? admissionReceipt() : { requests: [], next_after: null });
    },
  });
  const quote = { id: "quo_fixture", input: image };
  const submission = {
    idempotencyKey: "fixture-job-123", clientRef: "studio.alpha:23", appRef: "filmcraft",
    webhookSubscriptionId: "whs_fixture",
  };
  assert.throws(() => client.submit(quote, { idempotencyKey: "short" }), TypeError);
  assert.throws(() => client.get("../requests"), TypeError);
  await client.submit(quote, submission);
  await client.submit(quote, submission);
  assert.equal(sent[0].body, sent[1].body);
  assert.equal(sent[0].key, sent[1].key);
  assert.deepEqual(JSON.parse(sent[0].body), {
    quote_id: quote.id, input: image, client_ref: submission.clientRef, app_ref: submission.appRef,
    delivery: { webhook_subscription_id: submission.webhookSubscriptionId },
  });
  const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
  await client.list({
    clientRef: submission.clientRef, appRef: submission.appRef, after: requestId, model: image.model, traceId,
    provider: "fal", status: "succeeded", costState: "mock_reported", from: "2026-11-24", to: "2026-11-25",
  });
  assert.deepEqual(Object.fromEntries(sent[2].url.searchParams), {
    client_ref: submission.clientRef, app_ref: submission.appRef, after: requestId, model: image.model, trace_id: traceId,
    provider: "fal", status: "succeeded", cost_state: "mock_reported", from: "2026-11-24", to: "2026-11-25",
  });
  await client.list({ clientUnattributed: true, appUnattributed: true, model: image.model, exactModel: true });
  assert.deepEqual(Object.fromEntries(sent[3].url.searchParams), {
    client_unattributed: "true", app_unattributed: "true", model: image.model, exact_model: "true",
  });
});

test("request history sends key filters and returns credential attribution", async () => {
  const queries = [];
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(url.pathname, "/edge/v1/requests");
    assert.equal(init.cache, "no-store");
    queries.push(Object.fromEntries(url.searchParams));
    return Response.json({
      requests: [{ id: requestId, api_key_ref: "svc_fixture", credential_id: "gpk_fixture" }],
      next_after: requestId,
    });
  } });
  const page = await client.list({ clientRef: "studio-a", apiKeyRef: "svc_fixture", credentialId: "gpk_fixture" });
  assert.equal(page.requests[0].api_key_ref, "svc_fixture");
  assert.equal(page.requests[0].credential_id, "gpk_fixture");
  await client.list({ clientRef: "studio-a", apiKeyUnattributed: true, after: page.next_after });
  assert.deepEqual(queries, [
    { client_ref: "studio-a", api_key_ref: "svc_fixture", credential_id: "gpk_fixture" },
    { client_ref: "studio-a", api_key_unattributed: "true", after: requestId },
  ]);
});

test("diagnostic history requires confirmation that the scoped filter was applied", async () => {
  let confirm = true;
  const client = new TokenCraft({
    ...options,
    fetch: async (url) => {
      assert.deepEqual(Object.fromEntries(url.searchParams), {
        client_ref: "studio_a", after: requestId, diagnostic: "warnings",
      });
      return Response.json({ requests: [], next_after: null, diagnostic: confirm ? "warnings" : undefined });
    },
  });
  const filters = { clientRef: "studio_a", after: requestId, diagnostic: "warnings" };
  assert.equal((await client.list(filters)).diagnostic, "warnings");
  confirm = false;
  await assert.rejects(client.list(filters), /did not confirm the requested diagnostic/);
});

test("reads the scoped provider path and tolerates older trace responses", async () => {
  const path = {
    admitted_offer_id: "openrouter_fixture",
    attempts: [{
      offer_id: "openrouter_fixture", provider: "openrouter", state: "succeeded",
      step_id: "provider", correlation_id: "gen_fixture",
    }],
    downstream: { status: "reported", provider: "Fixture Provider" },
  };
  const traces = [{ provider_path: path }, {}];
  const client = new TokenCraft({
    ...options,
    fetch: async (url, init) => {
      assert.equal(init.method, "GET");
      assert.equal(url.pathname, `/edge/v1/requests/${requestId}/trace`);
      assert.equal(init.headers.get("Authorization"), "Bearer fixture_key");
      return Response.json(traces.shift());
    },
  });
  assert.deepEqual(await client.providerPath(requestId), path);
  assert.equal(await client.providerPath(requestId), null);
  assert.equal(traces.length, 0);
});

test("reads the trace, its comparison, and OTLP with the same scoped key", async () => {
  const step = { id: "provider", parent_id: "routing", kind: "interval", status: "Response started" };
  const evidence = { request_id: requestId, status: "succeeded", steps: [step] };
  const snapshot = { revision: "trace-v1", evidence };
  const otlp = { resourceSpans: [{ scopeSpans: [{ spans: [{ startTimeUnixNano: "1795629600000000000" }] }] }] };
  const baseline = { provider: "example-custom", offer_id: "image_exact", request_ids: [], timings: [] };
  const outbound = [];
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.get("Authorization"), "Bearer fixture_key");
    outbound.push(url.pathname);
    return Response.json(url.pathname.endsWith("/otlp") ? otlp
      : url.pathname.endsWith("/baseline") ? baseline : snapshot);
  } });
  assert.deepEqual(await client.trace(requestId), snapshot);
  assert.deepEqual(await client.traceOtlp(requestId), otlp);
  assert.deepEqual(await client.traceBaseline(requestId), baseline);
  assert.deepEqual(outbound, [
    `/edge/v1/requests/${requestId}/trace`, `/edge/v1/requests/${requestId}/trace/otlp`,
    `/edge/v1/requests/${requestId}/trace/baseline`,
  ]);
});

test("carries the gateway error code and receipt header without retrying a submission", async () => {
  let calls = 0;
  const client = new TokenCraft({
    ...options,
    fetch: async () => {
      calls++;
      return Response.json({ error: { code: "conflict", message: "quote changed" } }, {
        status: 409, headers: { "TokenCraft-Request-Id": requestId },
      });
    },
  });
  await assert.rejects(client.submit({ id: "quo_fixture", input: image }, { idempotencyKey: "fixture-job" }), (error) =>
    error instanceof TokenCraftError && error.status === 409 && error.code === "conflict" && error.requestId === requestId);
  assert.equal(calls, 1);
});

test("opt-in submission retries reuse the serialized intent and idempotency key", async () => {
  const quote = { id: "quo_pinned", input: structuredClone(image), pinned_offer_id: "fal_image" };
  const submission = { idempotencyKey: "fixture-retry", clientRef: "customer-1", appRef: "studio", imagePrompt: "Violet kite", traceparent };
  const sent = [];
  const client = new TokenCraft({ ...options, submitMaxAttempts: 3, fetch: async (url, init) => {
    sent.push({ url: url.href, method: init.method, headers: [...init.headers], body: init.body });
    if (sent.length === 1) {
      quote.input.workload.count = 2;
      submission.idempotencyKey = "fixture-changed";
      submission.traceparent = traceparent.replace("01", "00");
      init.headers.set("Idempotency-Key", "fixture-changed");
      init.headers.delete("traceparent");
      url.pathname = "/changed";
      return Response.json({}, { status: 503, headers: { "Retry-After": "Sunday, 06-Nov-94 08:49:37 GMT" } });
    }
    if (sent.length === 2) return Response.json({}, { status: 429, headers: { "Retry-After": "0" } });
    return Response.json(admissionReceipt(), { status: 202 });
  } });
  assert.equal((await client.submit(quote, submission)).id, requestId);
  assert.deepEqual(sent, [sent[0], sent[0], sent[0]]);
  assert.ok(sent[0].headers.some(([key, value]) => key === "idempotency-key" && value === "fixture-retry"));
  assert.ok(sent[0].headers.some(([key, value]) => key === "traceparent" && value === traceparent));
  const body = JSON.parse(sent[0].body);
  assert.equal(body.input.workload.count, 1);
  assert.equal(body.pinned_offer_id, "fal_image");
  assert.equal(body.client_ref, "customer-1");
  assert.equal(body.app_ref, "studio");
});

test("opt-in submission recovers a receipt after connection loss", async (t) => {
  const sent = [];
  const receipt = JSON.stringify(admissionReceipt());
  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    sent.push({
      method: request.method, path: request.url, key: request.headers["idempotency-key"],
      authorization: request.headers.authorization, traceparent: request.headers.traceparent,
      body: Buffer.concat(chunks).toString(),
    });
    if (sent.length === 1) {
      request.socket.destroy();
      return;
    }
    response.writeHead(sent.length === 2 ? 202 : 200, {
      "Content-Type": "application/json", "Content-Length": Buffer.byteLength(receipt),
      "TokenCraft-Request-Id": requestId, Connection: "close",
    });
    response.end(sent.length === 2 ? receipt.slice(0, -8) : receipt);
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  await once(server, "listening");
  const client = new TokenCraft({
    ...options, baseUrl: `http://127.0.0.1:${server.address().port}/edge/`, submitMaxAttempts: 3, timeoutMs: 2000,
  });
  const quote = { id: "quo_fixture", input: image, pinned_offer_id: "fal_image" };
  const submission = { idempotencyKey: "fixture-recover", clientRef: "customer-1", traceparent };
  assert.equal((await client.submit(quote, submission)).id, requestId);
  assert.deepEqual(sent, [sent[0], sent[0], sent[0]]);
  assert.equal(sent[0].method, "POST");
  assert.equal(sent[0].path, "/edge/v1/requests");
  assert.equal(sent[0].key, "fixture-recover");
  assert.equal(sent[0].authorization, "Bearer fixture_key");
  assert.equal(sent[0].traceparent, traceparent);
  assert.equal(JSON.parse(sent[0].body).client_ref, "customer-1");
});

test("submission leaves complete invalid receipts terminal", async () => {
  let calls = 0;
  const client = new TokenCraft({ ...options, submitMaxAttempts: 3, fetch: async () => {
    calls++;
    return new Response("{", { status: 202, headers: { "TokenCraft-Request-Id": requestId } });
  } });
  const quote = { id: "quo_fixture", input: image };
  await assert.rejects(client.submit(quote, { idempotencyKey: "fixture-invalid" }), {
    code: "invalid_response", requestId,
  });
  assert.equal(calls, 1);
});

test("native admission rejects inconsistent receipt evidence without another attempt", async () => {
  const original = admissionReceipt();
  const other = "req_00000000000000000000000000";
  const replies = [
    [202, { ...original, status_url: `/v1/requests/${other}` }, {}],
    [202, { ...original, status_url: `https://other.example${original.status_url}` }, {}],
    [202, { ...original, id: projectId }, {}],
    [202, { ...original, project_id: requestId }, {}],
    [201, original, {}],
    [202, original, { "TokenCraft-Request-Id": other }],
    [202, original, { "TokenCraft-Request-Id": `${requestId}, ${requestId}` }],
  ];
  let calls = 0;
  const client = new TokenCraft({ ...options, submitMaxAttempts: 3, fetch: async () => {
    const [status, body, headers] = replies[calls++];
    return Response.json(body, { status, headers });
  } });
  for (const [index, [status]] of replies.entries()) {
    await assert.rejects(client.submit({ id: "quo_fixture", input: image }, { idempotencyKey: "receipt-check" }),
      { status, code: "invalid_response", requestId: undefined });
    assert.equal(calls, index + 1);
  }
});

test("validates caller trace context and keeps it local to the supplied submission", async () => {
  const seen = [];
  const client = new TokenCraft({ ...options, fetch: async (_, init) => {
    seen.push([init.headers.get("traceparent"), init.headers.get("tracestate"), init.headers.get("baggage")]);
    return Response.json(admissionReceipt());
  } });
  const quote = { id: "quo_fixture", input: image };
  const future = traceparent.replace(/^00-/, "01-") + "-extension";
  for (const invalid of [
    traceparent.replace(/^00-/, "ff-"),
    traceparent.replace("00f067aa0ba902b7", "0".repeat(16)),
    traceparent.replace("4bf92f3577b34da6a3ce929d0e0e4736", "0".repeat(32)),
    traceparent + ", " + traceparent,
    traceparent + "-extra",
    future + "a".repeat(256),
    traceparent + "\r\nX-Other: discarded",
  ]) {
    assert.throws(() => client.submit(quote, { idempotencyKey: "fixture-linked", traceparent: invalid }), TypeError);
  }
  await client.submit(quote, { idempotencyKey: "fixture-linked", traceparent: future });
  await client.catalog();
  await client.submit(quote, { idempotencyKey: "fixture-unlinked" });
  assert.deepEqual(seen, [[future, null, null], [null, null, null], [null, null, null]]);
});

test("submission preserves terminal gateway errors and enforces the attempt limit", async () => {
  const quote = { id: "quo_fixture", input: image };
  for (const [status, hint, maxAttempts, expectedCalls] of [
    [503, "0", undefined, 1],
    [503, undefined, 3, 1],
    [503, "0, 1", 3, 1],
    [503, "Sun, 06 Nov 1994 08:49:37 GMT, 0", 3, 1],
    [503, "2026-01-01T00:00:00Z", 3, 1],
    [503, "Mon, 06 Nov 1994 08:49:37 GMT", 3, 1],
    [409, "0", 3, 1],
    [503, "0", 2, 2],
  ]) {
    let calls = 0;
    const client = new TokenCraft({ ...options, submitMaxAttempts: maxAttempts, fetch: async () => {
      calls++;
      const headers = hint === undefined ? {} : { "Retry-After": hint };
      return Response.json({ error: { code: "fixture", message: "try later" } }, { status, headers });
    } });
    await assert.rejects(client.submit(quote, { idempotencyKey: "fixture-retry" }), {
      name: "TokenCraftError", status, code: "fixture",
    });
    assert.equal(calls, expectedCalls);
  }
  assert.throws(() => new TokenCraft({ ...options, submitMaxAttempts: 9 }), RangeError);
});

test("submission retry delays honor the total deadline and caller cancellation", async () => {
  let calls = 0;
  const controller = new AbortController();
  const reason = new Error("client canceled");
  const client = new TokenCraft({ ...options, submitMaxAttempts: 3, timeoutMs: 30, fetch: async () => {
    if (++calls === 2) setTimeout(() => controller.abort(reason), 0);
    return Response.json({}, { status: 503, headers: {
      "Retry-After": new Date(Date.now() + 60_000).toUTCString(),
      "TokenCraft-Request-Id": "invalid",
      "X-Request-Id": requestId,
    } });
  } });
  const quote = { id: "quo_fixture", input: image };
  await assert.rejects(client.submit(quote, { idempotencyKey: "fixture-retry" }), (error) =>
    error instanceof TokenCraftTimeoutError && error.requestId === requestId);
  assert.equal(calls, 1);
  await assert.rejects(client.submit(quote, { idempotencyKey: "fixture-retry", signal: controller.signal }),
    (error) => error === reason);
  assert.equal(calls, 2);
});

test("wait polls in-flight requests and exposes uncertain provider acceptance to the caller", async () => {
  const states = ["queued", "running", "awaiting_reconciliation"];
  const client = new TokenCraft({ ...options, fetch: async () => Response.json({ id: requestId, status: states.shift() }) });
  assert.equal((await client.wait(requestId, { pollIntervalMs: 1 })).status, "awaiting_reconciliation");
  assert.equal(states.length, 0);
});

test("wait reuses the validator across a rollout response and an empty 304", async () => {
  const reads = [
    { validator: null, response: Response.json({ id: requestId, status: "queued" }, { headers: { ETag: 'W/"queued"' } }) },
    { validator: 'W/"queued"', response: Response.json({}, { status: 503, headers: {
      ETag: '"wrong"', "Retry-After": "Sun Nov  6 08:49:37 1994",
    } }) },
    { validator: 'W/"queued"', response: new Response(null, { status: 304 }) },
    { validator: 'W/"queued"', response: Response.json({ id: requestId, status: "succeeded" }) },
  ];
  const client = new TokenCraft({ ...options, fetch: async (_, init) => {
    const next = reads.shift();
    assert.equal(init.headers.get("If-None-Match"), next.validator);
    return next.response;
  } });
  assert.equal((await client.wait(requestId, { pollIntervalMs: 1 })).status, "succeeded");
  assert.equal(reads.length, 0);
});

test("wait resumes after disconnected, truncated, and stalled status reads", { timeout: 5_000 }, async (t) => {
  const reads = [];
  const server = createServer((request, response) => {
    reads.push({ path: request.url, method: request.method, validator: request.headers["if-none-match"] });
    const complete = (status, headers = {}) => {
      response.writeHead(200, { "Content-Type": "application/json", Connection: "close", ...headers });
      response.end(JSON.stringify({ id: requestId, status }));
    };
    if (reads.length === 1) return complete("queued", { ETag: 'W/"queued"' });
    if (reads.length === 2) return request.socket.destroy();
    if (reads.length === 3 || reads.length === 4) {
      response.writeHead(200, { "Content-Type": "application/json", Connection: "close",
        "Content-Length": "80", ETag: '"invalidated"' });
      if (reads.length === 3) return response.end("{");
      response.write("{");
      return;
    }
    if (reads.length === 5) {
      response.writeHead(304, { Connection: "close" });
      return response.end();
    }
    complete("succeeded");
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  await once(server, "listening");
  const client = new TokenCraft({
    ...options, baseUrl: "http://127.0.0.1:" + server.address().port, timeoutMs: 300,
  });

  assert.equal((await client.wait(requestId, { pollIntervalMs: 5, timeoutMs: 3_000 })).status, "succeeded");
  assert.equal(reads.length, 6);
  assert.equal(reads[0].validator, undefined);
  assert.ok(reads.every(({ path, method }) => path === "/v1/requests/" + requestId && method === "GET"));
  assert.ok(reads.slice(1).every(({ validator }) => validator === 'W/"queued"'));
});

test("wait returns invalid status documents once", async () => {
  let reads = 0;
  const client = new TokenCraft({ ...options, fetch: async () => {
    reads++;
    return new Response("{", { status: 200 });
  } });
  await assert.rejects(client.wait(requestId), { code: "invalid_response", requestId });
  assert.equal(reads, 1);
});

test("native request reads reject evidence for a different request", async () => {
  const otherId = "req_00000000000000000000000000";
  let calls = 0;
  const client = new TokenCraft({ ...options, fetch: async (url) => {
    assert.ok(url.pathname.startsWith("/edge/v1/requests/" + requestId));
    calls += 1;
    return Response.json(url.pathname.endsWith("/trace")
      ? { evidence: { request_id: otherId }, provider_path: { attempts: [] } }
      : { id: otherId, status: "succeeded", events: [] });
  } });
  for (const operation of ["wait", "get", "events", "trace", "providerPath", "cancel"]) {
    const before = calls;
    await assert.rejects(client[operation](requestId), { code: "invalid_response", requestId });
    assert.equal(calls, before + 1);
  }
});

test("wait stops at a denied status even if its error body stalls", async () => {
  let reads = 0;
  let canceled = false;
  const client = new TokenCraft({ ...options, timeoutMs: 100, fetch: async () => {
    reads++;
    const body = new ReadableStream({ cancel() { canceled = true; } });
    return new Response(body, { status: 403 });
  } });
  await assert.rejects(client.wait(requestId, { timeoutMs: 1_000, pollIntervalMs: 5 }), {
    status: 403, code: "http_error", requestId,
  });
  assert.equal(reads, 1);
  assert.equal(canceled, true);
});

test("wait reports a 503 without a retry hint", async () => {
  const client = new TokenCraft({ ...options, fetch: async () => Response.json({}, { status: 503 }) });
  await assert.rejects(client.wait(requestId), { name: "TokenCraftError", status: 503, requestId });
});

test("the polling deadline still applies while respecting Retry-After", async () => {
  let reads = 0;
  const client = new TokenCraft({ ...options, fetch: async () => {
    reads++;
    const later = new Date(Date.now() + 60_000).toUTCString();
    return Response.json({ id: requestId, status: "running" }, { headers: { "Retry-After": later } });
  } });
  await assert.rejects(client.wait(requestId, { pollIntervalMs: 1, timeoutMs: 40 }), TokenCraftTimeoutError);
  assert.equal(reads, 1);
});

test("an overall wait deadline aborts the active read and identifies the request", async () => {
  let aborted = false;
  const client = new TokenCraft({
    ...options,
    fetch: async (_, { signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => { aborted = true; reject(signal.reason); }, { once: true });
    }),
  });
  await assert.rejects(client.wait(requestId, { timeoutMs: 20 }), (issue) =>
    issue instanceof TokenCraftTimeoutError && issue.requestId === requestId && issue.timeoutMs === 20);
  assert.equal(aborted, true);
});

test("caller abort propagates through polling", async () => {
  const controller = new AbortController();
  const reason = new Error("caller disconnected");
  const client = new TokenCraft({
    ...options,
    fetch: async () => {
      controller.abort(reason);
      return Response.json({ id: requestId, status: "queued" });
    },
  });
  await assert.rejects(client.wait(requestId, { signal: controller.signal }), (issue) => issue === reason);
});

test("a deadline during body read preserves an already received request ID", async () => {
  const client = new TokenCraft({
    ...options, timeoutMs: 20,
    fetch: async (_, { signal }) => new Response(new ReadableStream({
      start(stream) {
        signal.addEventListener("abort", () => stream.error(signal.reason), { once: true });
      },
    }), { status: 202, headers: { "TokenCraft-Request-Id": requestId } }),
  });
  await assert.rejects(client.submit({ id: "quo_fixture", input: image }, { idempotencyKey: "fixture-job" }), (issue) =>
    issue instanceof TokenCraftTimeoutError && issue.requestId === requestId);
});

test("verifies exact webhook bytes during signing-key overlap and rejects tampered or expired requests", async () => {
  const now = 1_795_565_000;
  const first = Buffer.alloc(32, 23);
  const second = Buffer.alloc(32, 42);
  const secret = (key) => `whsec_${key.toString("base64")}`;
  const id = requestId.replace(/^req_/, "whd_");
  const scoped = { project_id: requestId.replace(/^req_/, "proj_"), status: "succeeded", fetch_url: "/v1/requests/" + requestId };
  const event = {
    id, schema_version: 1, occurred_at: new Date(now * 1000).toISOString(), sequence: 3,
    type: "request.succeeded", data: { request_id: requestId, ...scoped },
  };
  const body = Buffer.from(JSON.stringify(event, null, 2));
  const sign = (key, value) => "v1," + createHmac("sha256", key).update(`${id}.${now}.`).update(value).digest("base64");
  const headers = {
    "Webhook-Id": id, "Webhook-Timestamp": String(now),
    "Webhook-Signature": [sign(second, body), sign(first, body)].join(" "),
  };
  assert.deepEqual(await verifyWebhook(body, headers, secret(first), { now }), event);
  assert.deepEqual(await verifyWebhook(body, headers, [secret(second), secret(first)], { now }), event);
  const verify = (input) => {
    const raw = Buffer.from(JSON.stringify(input));
    return verifyWebhook(raw, { ...headers, "Webhook-Signature": sign(first, raw) }, secret(first), { now });
  };
  for (const status of ["succeeded", "failed", "canceled"]) {
    const terminal = { ...event, type: "request." + status, data: { ...event.data, status } };
    assert.deepEqual(await verify(terminal), terminal);
  }
  const otherId = "req_00000000000000000000000000";
  for (const fields of [
    { status: "failed" }, { project_id: undefined }, { project_id: requestId },
    { fetch_url: "/v1/requests/" + otherId }, { fetch_url: undefined },
    { request_id: otherId, fetch_url: "/v1/requests/" + otherId },
  ]) {
    await assert.rejects(verify({ ...event, data: { ...event.data, ...fields } }), { code: "payload" });
  }
  const tagged = { ...event, data: { ...event.data, client_ref: "studio:customer-42" } };
  const taggedBody = Buffer.from(JSON.stringify(tagged));
  assert.deepEqual(await verifyWebhook(taggedBody, { ...headers, "Webhook-Signature": sign(first, taggedBody) }, secret(first), { now }), tagged);
  const malformed = Buffer.from(JSON.stringify({ ...event, data: { ...event.data, client_ref: 42 } }));
  await assert.rejects(verifyWebhook(malformed, { ...headers, "Webhook-Signature": sign(first, malformed) }, secret(first), { now }), { code: "payload" });
  await assert.rejects(verifyWebhook(Buffer.from(JSON.stringify(event)), headers, secret(first), { now }), { code: "signature" });
  await assert.rejects(verifyWebhook(body, headers, secret(first), { now: now + 301 }), { code: "timestamp" });
  await assert.rejects(verifyWebhook(body, headers, secret(Buffer.alloc(32)), { now }), { code: "signature" });
  await assert.rejects(verifyWebhook(body, headers, undefined, { now }), { code: "secret" });
  const mismatched = Buffer.from(JSON.stringify({ ...event, id: "another_event" }));
  await assert.rejects(verifyWebhook(mismatched, { ...headers, "Webhook-Signature": sign(first, mismatched) }, secret(first), { now }), { code: "payload" });
});


test("verifies workflow terminal events without changing the request event contract", async () => {
  const now = 1_795_565_000;
  const key = Buffer.alloc(32, 23);
  const secret = `whsec_${key.toString("base64")}`;
  const id = requestId.replace("req_", "whd_");
  const project = requestId.replace("req_", "proj_");
  const workflow = requestId.replace("req_", "wf_");
  const run = requestId.replace("req_", "wfr_");
  const event = {
    id, schema_version: 1, type: "workflow.run.expired", occurred_at: new Date(now * 1000).toISOString(), sequence: 4,
    data: { run_id: run, workflow_id: workflow, project_id: project, workflow_version: 2, status: "expired",
      fetch_url: `/v1/projects/${project}/workflow-endpoints/${workflow}/runs/${run}` },
  };
  const headers = (body) => ({
    "webhook-id": id, "webhook-timestamp": String(now),
    "webhook-signature": "v1," + createHmac("sha256", key).update(`${id}.${now}.`).update(body).digest("base64"),
  });
  const body = Buffer.from(JSON.stringify(event, null, 2));
  assert.deepEqual(await verifyWorkflowWebhook(body, headers(body), secret, { now }), event);
  await assert.rejects(verifyWebhook(body, headers(body), secret, { now }), { code: "payload" });

  const tagged = { ...event, data: { ...event.data, client_ref: "studio:customer-42" } };
  const taggedBody = Buffer.from(JSON.stringify(tagged));
  await assert.rejects(verifyWorkflowWebhook(taggedBody, headers(body), secret, { now }), { code: "signature" });
  assert.deepEqual(await verifyWorkflowWebhook(taggedBody, headers(taggedBody), secret, { now }), tagged);
  const malformed = Buffer.from(JSON.stringify({ ...event, data: { ...event.data, client_ref: "studio\n" } }));
  await assert.rejects(verifyWorkflowWebhook(malformed, headers(malformed), secret, { now }), { code: "payload" });

  const mismatched = Buffer.from(JSON.stringify({ ...event, data: { ...event.data, fetch_url: "/wrong-run" } }));
  await assert.rejects(verifyWorkflowWebhook(mismatched, headers(mismatched), secret, { now }), { code: "payload" });
});

test("verifies original budget webhook bytes and exact thresholds", async () => {
  const now = 1_795_565_000;
  const key = Buffer.alloc(32, 37);
  const secret = `whsec_${key.toString("base64")}`;
  const id = requestId.replace("req_", "whd_");
  const event = {
    id, schema_version: 1, type: "budget.threshold_reached", occurred_at: new Date(now * 1000).toISOString(), sequence: 1,
    data: { budget_alert_id: "88fcac40-8cbd-45c4-b976-ce768d090c3a", project_id: projectId, scope: "client",
      subject_ref: "studio:customer-42", period: "monthly", resets_at: "2026-12-01T00:00:00Z",
      threshold_percent: 80, reserved_usd_nanos: "8000000000", limit_usd_nanos: "10000000000" },
  };
  const headers = (body) => ({
    "webhook-id": id, "webhook-timestamp": String(now),
    "webhook-signature": "v1," + createHmac("sha256", key).update(`${id}.${now}.`).update(body).digest("base64"),
  });
  const body = Buffer.from(JSON.stringify(event));
  assert.deepEqual(await verifyBudgetWebhook(body, headers(body), secret, { now }), event);
  await assert.rejects(verifyWebhook(body, headers(body), secret, { now }), { code: "payload" });
  event.data.budget_alert_id = "bal_4m7q2h9x5k3d8t6way0vc1sbne";
  const crockford = Buffer.from(JSON.stringify(event));
  assert.deepEqual(await verifyBudgetWebhook(crockford, headers(crockford), secret, { now }), event);
  for (const [period, resets_at] of [["daily", "2026-11-25T00:00:00Z"], ["weekly", "2026-11-30T00:00:00Z"], ["lifetime", null]]) {
    const window = { ...event, data: { ...event.data, period, resets_at } };
    const encoded = Buffer.from(JSON.stringify(window));
    assert.deepEqual(await verifyBudgetWebhook(encoded, headers(encoded), secret, { now }), window);
    const projectAlert = { ...window, data: { ...window.data, scope: "project", subject_ref: null } };
    const project = Buffer.from(JSON.stringify(projectAlert));
    assert.deepEqual(await verifyBudgetWebhook(project, headers(project), secret, { now }), projectAlert);
    const invalid = Buffer.from(JSON.stringify({ ...projectAlert, data: {
      ...projectAlert.data, resets_at: resets_at === null ? "2026-12-01T00:00:00Z" : null,
    } }));
    await assert.rejects(verifyBudgetWebhook(invalid, headers(invalid), secret, { now }), { code: "payload" });
  }
  event.data.reserved_usd_nanos = "7999999999";
  const below = Buffer.from(JSON.stringify(event));
  await assert.rejects(verifyBudgetWebhook(below, headers(body), secret, { now }), { code: "signature" });
  await assert.rejects(verifyBudgetWebhook(below, headers(below), secret, { now }), { code: "payload" });
});

test("checks equivalent pinned quotes and combined estimates before submitting comparison samples", async () => {
  let downstreamCalls = 0;
  let secondRatio = "7:5";
  const client = new TokenCraft({
    ...options,
    fetch: async (url, init) => {
      if (!url.pathname.endsWith("/v1/quotes/scoped")) {
        downstreamCalls++;
        return Response.json({});
      }
      const offer = url.searchParams.get("pinned_offer_id");
      assert.equal(url.searchParams.get("client_ref"), "studio_a");
      return Response.json({
        id: `quo_${offer}`, input: JSON.parse(init.body), currency: "USD",
        catalog_revision: "fixture", pinned_offer_id: offer, selected_offer_id: offer,
        candidates: [{
          offer_id: offer, reason: "eligible", estimated_usd_nanos: 7,
          applied_aspect_ratio: offer === "offer_a" ? "7:5" : secondRatio,
        }],
      });
    },
  });
  const settings = {
    runId: "fixture-compare",
    input: image,
    offerIds: ["offer_a", "offer_b"],
    prompts: ["identical input", "one more shared input"],
    maxEstimatedUsdNanos: 28,
    clientRef: "studio_a",
  };
  await assert.rejects(planOfferComparison(client, { ...settings, maxEstimatedUsdNanos: 27 }), RangeError);
  secondRatio = "4:3";
  await assert.rejects(planOfferComparison(client, settings), /quoted output shape/);
  secondRatio = "7:5";
  const plan = await planOfferComparison(client, settings);
  assert.equal(plan.estimatedUsdNanos, 28);
  await assert.rejects(runOfferComparison(client, { ...plan, maxEstimatedUsdNanos: 27 }), RangeError);
  assert.equal(downstreamCalls, 0);
});


test("keeps an execution slot occupied when an accepted comparison request remains unresolved", async () => {
  const submitted = [];
  const client = new TokenCraft({
    ...options,
    fetch: async (url, init) => {
      if (url.pathname.endsWith("/v1/quotes/scoped")) {
        const offer = url.searchParams.get("pinned_offer_id");
        return Response.json({
          id: `quo_${offer}`, input: JSON.parse(init.body), currency: "USD",
          catalog_revision: "fixture", pinned_offer_id: offer, selected_offer_id: offer,
          candidates: [{ offer_id: offer, reason: "eligible", estimated_usd_nanos: 1 }],
        });
      }
      if (url.pathname.endsWith("/v1/requests")) {
        if (init.method === "GET") return Response.json({ requests: [], next_after: null });
        const body = JSON.parse(init.body);
        assert.equal(body.quote_id, `quo_${body.pinned_offer_id}`);
        submitted.push(init.headers.get("Idempotency-Key"));
        return Response.json(admissionReceipt());
      }
      return Response.json({ id: requestId, status: "awaiting_reconciliation", events: [] });
    },
  });
  const plan = await planOfferComparison(client, {
    runId: "fixture-unresolved",
    input: image,
    offerIds: ["offer_a", "offer_b"],
    prompts: [null, null, null],
    maxEstimatedUsdNanos: 6,
  });
  const report = await runOfferComparison(client, plan);
  assert.equal(new Set(submitted).size, 4);
  assert.deepEqual(report.map(arm => arm.statuses), [
    { awaiting_reconciliation: 2, not_started: 1 },
    { awaiting_reconciliation: 2, not_started: 1 },
  ]);
});

test("refreshes saved comparison costs and native charges through scoped request reads", async () => {
  const quotes = new Map();
  const requests = new Map();
  const reads = [];
  let refreshing = false;
  let denyLast = true;
  const observedAt = "2026-11-25T00:00:01Z";
  const client = new TokenCraft({
    ...options,
    fetch: async (url, init) => {
      if (!refreshing && url.pathname.endsWith("/v1/quotes/scoped")) {
        const offer = url.searchParams.get("pinned_offer_id");
        const quote = {
          id: `quo_${offer}`, input: JSON.parse(init.body), currency: "USD",
          catalog_revision: "fixture", pinned_offer_id: offer, selected_offer_id: offer,
          candidates: [{ offer_id: offer, reason: "eligible", estimated_usd_nanos: 7 }],
        };
        quotes.set(quote.id, quote);
        return Response.json(quote);
      }
      if (!refreshing && url.pathname.endsWith("/v1/requests")) {
        if (init.method === "GET") return Response.json({ requests: [], next_after: null });
        const body = JSON.parse(init.body);
        const id = requestId.slice(0, -1) + (requests.size + 1);
        const first = init.headers.get("Idempotency-Key").endsWith(":0");
        const earlierCharge = body.pinned_offer_id === "offer_a" && first;
        requests.set(id, {
          id, client_ref: body.client_ref, app_ref: body.app_ref, provider: "fixture-provider",
          status: "succeeded", cost_state: "provider_reported", quote: quotes.get(body.quote_id),
          events: [
            { kind: "accepted", at: "2026-11-25T00:00:00Z" },
            { kind: "provider_completed", at: observedAt },
          ],
          mock_result: { kind: "image", count: 1, aspect_ratio: "7:5" },
          upstream: {
            reported_usd_nanos: "8",
            provider_charge: earlierCharge ? { unit: "credits", quantity: "0.17", observed_at: observedAt } : undefined,
          },
        });
        return Response.json(admissionReceipt(id));
      }
      const id = url.pathname.split("/").at(-1);
      assert.equal(init.method, "GET");
      assert.equal(init.headers.get("Authorization"), "Bearer fixture_key");
      assert.ok(requests.has(id));
      const trace = requests.get(id);
      if (!refreshing) return Response.json(trace);
      reads.push(id);
      if (id.endsWith("4") && denyLast) return Response.json({ ...trace, client_ref: "wrong_client" });
      const sameArm = trace.quote.selected_offer_id === "offer_a";
      return Response.json({
        ...trace, events: [], mock_result: null,
        cost_state: sameArm ? "supplier_settled" : "estimated",
        supplier_settlement: sameArm ? { revision: 1, amount_usd_nanos: "9", recorded_at: observedAt } : undefined,
        upstream: {
          provider_charge: {
            unit: sameArm ? "credits" : "units",
            quantity: sameArm ? (id.endsWith("1") ? "0.17" : "0.000000001") : "0",
            observed_at: observedAt,
          },
        },
      });
    },
  });

  const plan = await planOfferComparison(client, {
    runId: "fixture-refresh", input: image, offerIds: ["offer_a", "offer_b"], prompts: ["one", "two"],
    maxEstimatedUsdNanos: 28, clientRef: "studio_a", appRef: "fixture",
  });
  const report = await runOfferComparison(client, plan);
  assert.deepEqual(report[0].providerCharges, [
    { provider: "fixture-provider", unit: "credits", quantity: "0.17", observations: 1 },
  ]);
  assert.equal(report[1].providerCharges, undefined);
  assert.equal(report[0].spentUsdNanos.provider_reported, "16");

  refreshing = true;
  const savedPlan = JSON.parse(JSON.stringify(plan));
  for (const quote of savedPlan.quotes) quote.expires_at = "2000-01-01T00:00:00Z";
  const savedReport = JSON.parse(JSON.stringify(report));
  const wrongPlan = { ...savedPlan, runId: "unrelated-run" };
  await assert.rejects(refreshOfferComparison(client, wrongPlan, savedReport), /report does not match/);
  assert.deepEqual(reads, []);
  const refreshed = await refreshOfferComparison(client, savedPlan, savedReport);
  assert.deepEqual(reads.sort(), [...requests.keys()].sort());
  assert.deepEqual(refreshed[0].spentUsdNanos, { supplier_settled: "18", provider_reported: "0", mock_reported: "0" });
  assert.deepEqual(refreshed[0].providerCharges, [
    { provider: "fixture-provider", unit: "credits", quantity: "0.170000001", observations: 2 },
  ]);
  assert.equal(refreshed[0].medianCompletionMs, 1000);
  assert.deepEqual(refreshed[0].samples.map(row => row.output), report[0].samples.map(row => row.output));
  assert.equal(refreshed[1].samples[1].refreshErrorCode, "trace_evidence_mismatch");
  assert.equal(refreshed[1].spentUsdNanos.provider_reported, "16");
  assert.equal(savedReport[1].samples[1].refreshErrorCode, undefined);
  assert.equal(savedReport[0].spentUsdNanos.provider_reported, "16");

  denyLast = false;
  const retry = await refreshOfferComparison(client, savedPlan, refreshed);
  assert.equal(retry[1].samples[1].refreshErrorCode, undefined);
  assert.deepEqual(retry[1].providerCharges, [
    { provider: "fixture-provider", unit: "units", quantity: "0", observations: 2 },
  ]);
});


test("previews routing with authenticated request scope and an explicit price order", async () => {
  const client = new TokenCraft({
    ...options,
    fetch: async (url, init) => {
      assert.equal(url.pathname, `/edge/v1/requests/${requestId}/route-preview`);
      assert.equal(init.method, "POST");
      assert.equal(init.headers.get("Authorization"), "Bearer fixture_key");
      assert.equal(init.headers.get("Idempotency-Key"), null);
      assert.deepEqual(JSON.parse(init.body), { max_total_usd_nanos: 0, preferred_providers: [] });
      return Response.json({ observed_at: "2026-11-25T00:00:00Z", recorded: {}, current: null, unavailable_reason: "pinned_offer_unavailable" });
    },
  });
  const preview = await client.previewRoute(requestId, { maxTotalUsdNanos: 0, preferredProviders: [] });
  assert.equal(preview.current, null);
  assert.equal(preview.unavailable_reason, "pinned_offer_unavailable");
});

test("keeps metadata, warm content, and archived retrieval explicit", async () => {
  const progress = { state: "pending", ready_objects: 1, total_objects: 3,
    requested_at: "2026-12-25T00:00:00Z", retry_at: "2026-12-26T00:00:00Z" };
  const metadata = { phase: "archived", media: true, archive_at: null, expires_at: null, restore: progress };
  const saved = { phase: "available", archive_at: null, expires_at: null, result: { text: "Synthetic result" } };
  const replies = [Response.json(metadata), Response.json(saved), Response.json({
    error: { code: "archive_retrieval_required", message: "Restore the object first." },
  }, { status: 409 })];
  const routes = [];
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(init.headers.get("Authorization"), "Bearer fixture_key");
    assert.equal(init.cache, "no-store");
    assert.equal(init.body, undefined);
    routes.push([init.method, url.pathname + url.search]);
    return replies.shift();
  } });
  assert.deepEqual(await client.contentMetadata(requestId), metadata);
  assert.deepEqual(await client.warmContent(requestId), saved);
  await assert.rejects(client.retrieveContent(requestId), { code: "archive_retrieval_required", requestId, status: 409 });
  assert.deepEqual(routes, [
    ["GET", `/edge/v1/requests/${requestId}/content?metadata_only=true`],
    ["GET", `/edge/v1/requests/${requestId}/content`],
    ["POST", `/edge/v1/requests/${requestId}/content/retrieve`],
  ]);
});

test("downloads only bounded artifacts matching their saved references", async () => {
  const bytes = new TextEncoder().encode("abc");
  const reference = { slot: 1, byte_length: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  const binary = (body, headers = {}) => new Response(body, { headers: {
    "Content-Type": "image/png", "X-TokenCraft-Content-Sha256": reference.sha256, ...headers,
  } });
  const oversized = new ReadableStream({ start(controller) {
    controller.enqueue(bytes);
    controller.enqueue(Uint8Array.of(4));
    controller.close();
  } });
  const replies = [binary(bytes), binary(bytes), binary("abd"), binary(oversized),
    binary(bytes, { "Content-Length": "4" }), binary(bytes, { "Content-Type": "text/html" }),
    Response.json({ error: { code: "archive_retrieval_required" } }, { status: 409 })];
  const seen = [];
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    seen.push(url.pathname);
    assert.equal(url.origin, "https://gateway.example");
    assert.equal(init.headers.get("Accept"), "application/octet-stream");
    assert.equal(init.headers.get("Authorization"), "Bearer fixture_key");
    assert.equal(init.redirect, "error");
    return replies.shift();
  } });
  for (const invalid of [{ ...reference, slot: 8 }, { ...reference, byte_length: 8 * 1024 * 1024 + 1 }]) {
    await assert.rejects(client.downloadArtifact(requestId, invalid), TypeError);
  }
  assert.equal(seen.length, 0);
  assert.deepEqual(await client.downloadArtifact(requestId, reference), { contentType: "image/png", bytes });
  const location = { location: "archived" };
  assert.deepEqual(await client.downloadArtifact(requestId, reference, location), { contentType: "image/png", bytes });
  assert.equal(seen[0], `/edge/v1/requests/${requestId}/artifacts/1`);
  assert.equal(seen[1], `/edge/v1/requests/${requestId}/content/artifacts/1`);
  for (let i = 0; i < 4; i++) {
    await assert.rejects(client.downloadArtifact(requestId, reference, location), { code: "invalid_artifact", requestId });
  }
  await assert.rejects(client.downloadArtifact(requestId, reference, location), { code: "archive_retrieval_required", requestId });
});

test("preserves explicit zero on a compressed image submission and verifies both compressed formats", async () => {
  const output = { format: "jpeg", output_compression: 0 };
  const expected = { model: "image-fixture", prompt: "Synthetic compressed image.", output };
  for (const [filename, mime] of [["solid.jpg", "image/jpeg"], ["translucent.webp", "image/webp"]]) {
    const bytes = new Uint8Array(await readFile(new URL(`../../../scripts/fixtures/image_outputs/${filename}`, import.meta.url)));
    const checksum = createHash("sha256").update(bytes).digest("hex");
    const imageUrl = `/v1/images/${requestId}`;
    const client = new TokenCraft({ ...options, fetch: async (url, init) => {
      if (init.method === "POST") {
        assert.equal(url.pathname, "/edge/v1/images");
        assert.deepEqual(JSON.parse(init.body), expected);
        return Response.json({ ...admissionReceipt(), image_url: imageUrl }, {
          status: 202, headers: { "TokenCraft-Request-Id": requestId, Location: imageUrl },
        });
      }
      assert.equal(url.pathname, `/edge/v1/requests/${requestId}/artifacts/0`);
      return new Response(bytes, { headers: { "Content-Type": mime, "X-TokenCraft-Content-Sha256": checksum } });
    } });
    assert.equal((await client.submitImage(expected, { idempotencyKey: "compressed-test" })).id, requestId);
    assert.deepEqual(await client.downloadArtifact(requestId, { slot: 0, sha256: checksum, byte_length: bytes.length }),
      { contentType: mime, bytes });
  }
});

test("preserves GIF animation settings and downloads the verified animation", async () => {
  const animation = { frame_count: 3, frame_duration_ms: 120 };
  const dimensions = { width: 1024, height: 1024 };
  const input = { model: "animation-fixture", prompt: "Synthetic animation", output: { format: "gif", dimensions, animation } };
  const bytes = new Uint8Array(await readFile(new URL("../../../scripts/fixtures/image_outputs/animated.gif", import.meta.url)));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const imageUrl = `/v1/images/${requestId}`;
  const artifact = { slot: 0, sha256, byte_length: bytes.length };
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    if (init.method === "POST") {
      assert.equal(url.pathname, "/edge/v1/images");
      assert.deepEqual(JSON.parse(init.body), input);
      return Response.json({ ...admissionReceipt(), image_url: imageUrl }, {
        status: 202, headers: { "TokenCraft-Request-Id": requestId, Location: imageUrl },
      });
    }
    if (url.pathname === `/edge${imageUrl}`) return Response.json({ id: requestId, status: "succeeded", data: [{
      url: `/v1/requests/${requestId}/artifacts/0`, ...dimensions, content_type: "image/gif", animation, artifact,
    }] });
    assert.equal(url.pathname, `/edge/v1/requests/${requestId}/artifacts/0`);
    return new Response(bytes, { headers: { "Content-Type": "image/gif", "X-TokenCraft-Content-Sha256": sha256 } });
  } });
  const receipt = await client.submitImage(input, { idempotencyKey: "animation-test" });
  const result = await client.image(receipt.id);
  assert.deepEqual(result.data[0].animation, animation);
  assert.deepEqual(await client.downloadArtifact(receipt.id, result.data[0].artifact), { contentType: "image/gif", bytes });
});

test("opted-in downloads retry scoped backpressure and verify the returned bytes", async () => {
  const bytes = new TextEncoder().encode("abc");
  const reference = { slot: 1, byte_length: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  const project = requestId.replace("req_", "proj_");
  const workflow = requestId.replace("req_", "wf_");
  const run = requestId.replace("req_", "wfr_");
  const routes = [
    `/edge/v1/requests/${requestId}/artifacts/1`,
    `/edge/v1/requests/${requestId}/content/artifacts/1`,
    `/edge/v1/projects/${project}/workflow-endpoints/${workflow}/runs/${run}/outputs/captions`,
  ];
  const seen = [];
  const client = new TokenCraft({ ...options, downloadMaxAttempts: 2, fetch: async (url, init) => {
    const index = seen.length;
    seen.push(url.pathname);
    assert.equal(init.method, "GET");
    assert.equal(init.body, undefined);
    assert.equal(init.headers.get("Authorization"), "Bearer fixture_key");
    assert.equal(init.headers.get("Accept"), "application/octet-stream");
    assert.equal(init.cache, "no-store");
    if (index % 2 === 0) {
      return Response.json({ error: { code: "artifact_download_capacity" } }, {
        status: index === 2 ? 429 : 503,
        headers: { "Retry-After": index === 4 ? "Sun, 06 Nov 1994 08:49:37 GMT" : "0" },
      });
    }
    return new Response(bytes, { headers: {
      "Content-Type": index === 5 ? "text/vtt" : "image/png",
      "X-TokenCraft-Content-Sha256": reference.sha256,
    } });
  } });
  assert.deepEqual(await client.downloadArtifact(requestId, reference), { contentType: "image/png", bytes });
  assert.deepEqual(await client.downloadArtifact(requestId, reference, { location: "archived" }), { contentType: "image/png", bytes });
  assert.deepEqual(await client.workflow(project, workflow).downloadOutput(run, "captions"), { contentType: "text/vtt", bytes });
  assert.deepEqual(seen, routes.flatMap((route) => [route, route]));
});

test("downloads recover interrupted transfers on the same scoped route", { timeout: 5_000 }, async (t) => {
  const bytes = new TextEncoder().encode("abc");
  const reference = { slot: 1, byte_length: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  const project = requestId.replace("req_", "proj_");
  const workflow = requestId.replace("req_", "wf_");
  const run = requestId.replace("req_", "wfr_");
  const warm = `/edge/v1/requests/${requestId}/artifacts/1`;
  const archived = `/edge/v1/requests/${requestId}/content/artifacts/1`;
  const output = `/edge/v1/projects/${project}/workflow-endpoints/${workflow}/runs/${run}/outputs/captions`;
  const counts = new Map();
  const seen = [];
  const server = createServer((request, response) => {
    seen.push({ path: request.url, method: request.method, authorization: request.headers.authorization,
      accept: request.headers.accept });
    request.resume();
    const attempt = (counts.get(request.url) ?? 0) + 1;
    counts.set(request.url, attempt);
    if (request.url === archived && attempt === 1) {
      request.socket.destroy();
      return;
    }
    response.writeHead(200, {
      "Content-Type": request.url === output ? "text/vtt" : "image/png",
      "Content-Length": "3",
      "X-TokenCraft-Content-Sha256": reference.sha256,
      Connection: "close",
    });
    if (attempt === (request.url === archived ? 2 : 1)) {
      response.write("a", () => response.destroy());
      return;
    }
    response.end(bytes);
  });
  server.listen(0, "127.0.0.1");
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  await once(server, "listening");
  const client = new TokenCraft({
    ...options, baseUrl: `http://127.0.0.1:${server.address().port}/edge/`, downloadMaxAttempts: 3,
  });
  assert.deepEqual(await client.downloadArtifact(requestId, reference), { contentType: "image/png", bytes });
  assert.deepEqual(await client.downloadArtifact(requestId, reference, { location: "archived" }), { contentType: "image/png", bytes });
  assert.deepEqual(await client.workflow(project, workflow).downloadOutput(run, "captions"), { contentType: "text/vtt", bytes });
  assert.deepEqual(seen, [warm, warm, archived, archived, archived, output, output].map((path) => ({
    path, method: "GET", authorization: "Bearer fixture_key", accept: "application/octet-stream",
  })));
});

test("downloads honor attempt limits, valid retry hints, and cancellation", async () => {
  const reference = { slot: 0, byte_length: 3, sha256: "a".repeat(64) };
  for (const [downloadMaxAttempts, status, hint, expectedCalls] of [
    [undefined, 503, "0", 1], [2, 503, undefined, 1], [2, 503, "0, 1", 1],
    [2, 409, "0", 1], [2, 503, "0", 2],
  ]) {
    let calls = 0;
    const client = new TokenCraft({ ...options, downloadMaxAttempts, submitMaxAttempts: 3, fetch: async () => {
      calls++;
      return Response.json({ error: { code: "fixture" } }, { status, headers: hint ? { "Retry-After": hint } : {} });
    } });
    await assert.rejects(client.downloadArtifact(requestId, reference), { code: "fixture", status, requestId });
    assert.equal(calls, expectedCalls);
  }
  assert.throws(() => new TokenCraft({ ...options, downloadMaxAttempts: 9 }), RangeError);

  for (const downloadMaxAttempts of [undefined, 2]) {
    let transportCalls = 0;
    const transport = new TokenCraft({ ...options, downloadMaxAttempts, fetch: async () => {
      transportCalls++;
      throw new TypeError("fixture connection closed");
    } });
    await assert.rejects(transport.downloadArtifact(requestId, reference), { code: "transport_error", requestId });
    assert.equal(transportCalls, downloadMaxAttempts ?? 1);
  }

  let interruptedCalls = 0;
  const interrupted = new TokenCraft({ ...options, downloadMaxAttempts: 2, timeoutMs: 50, fetch: async () => {
    interruptedCalls++;
    throw new TypeError("fixture connection closed");
  } });
  await assert.rejects(interrupted.downloadArtifact(requestId, reference), { name: "TokenCraftTimeoutError", requestId });
  assert.equal(interruptedCalls, 1);

  let corruptCalls = 0;
  const corrupt = new TokenCraft({ ...options, downloadMaxAttempts: 2, fetch: async () => {
    corruptCalls++;
    return new Response("abc", { headers: {
      "Content-Type": "image/png", "Content-Length": "3", "X-TokenCraft-Content-Sha256": reference.sha256,
    } });
  } });
  await assert.rejects(corrupt.downloadArtifact(requestId, reference), { code: "invalid_artifact", requestId });
  assert.equal(corruptCalls, 1);

  const controller = new AbortController();
  const reason = new Error("stop waiting for output");
  let calls = 0;
  const client = new TokenCraft({ ...options, downloadMaxAttempts: 2, timeoutMs: 50, fetch: async () => {
    if (++calls === 2) setTimeout(() => controller.abort(reason), 0);
    return Response.json({}, { status: 503, headers: { "Retry-After": "60" } });
  } });
  await assert.rejects(client.downloadArtifact(requestId, reference), { name: "TokenCraftTimeoutError", requestId });
  await assert.rejects(client.downloadArtifact(requestId, reference, { signal: controller.signal }), (error) => error === reason);
  assert.equal(calls, 2);
});

test("published workflows replay the same intent and poll through reconciliation", async () => {
  const project = requestId.replace("req_", "proj_");
  const workflow = requestId.replace("req_", "wf_");
  const run = requestId.replace("req_", "wfr_");
  const prior = run.replace(/0$/, "1");
  const path = `/v1/projects/${project}/workflow-endpoints/${workflow}/runs`;
  const statusUrl = `${path}/${run}`;
  const status = (state) => ({ id: run, status: state, workflow_version: 3, steps: [],
    draft_revision: 8, created_at: "2026-11-26T00:00:00Z", client_ref: "studio.23", error: null });
  const responses = [
    Response.json({}, { status: 429, headers: { "Retry-After": "0" } }),
    Response.json({ id: run, status_url: statusUrl, workflow_version: 3, replayed: false }, { status: 202 }),
    Response.json(status("reconciling"), { headers: { ETag: '"first"' } }),
    new Response(null, { status: 304 }),
    Response.json(status("expired")),
    new Response(null, { status: 204 }),
  ];
  const received = [];
  const client = new TokenCraft({ ...options, submitMaxAttempts: 2, fetch: async (url, init) => {
    assert.equal(url.origin, "https://gateway.example");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.get("Authorization"), "Bearer fixture_key");
    received.push([url.pathname, init.method, init.headers.get("Idempotency-Key"), init.headers.get("If-None-Match"), init.body]);
    return responses.shift();
  } });
  const endpoint = client.workflow(project, workflow);
  const image = { type: "workflow_output", run_id: prior, output: "master_image" };
  for (const source of [{ ...image, output: "../secret" }, { ...image, run_id: requestId }]) {
    await assert.rejects(endpoint.invoke({ image: source }, { idempotencyKey: "workflow-invalid-asset" }), TypeError);
  }
  assert.equal(received.length, 0);
  const receipt = await endpoint.invoke({ brief: "Test shot", image, premium: false }, {
    idempotencyKey: "workflow-key-a", clientRef: "studio.23", reuseRunId: prior,
  });
  assert.deepEqual(received[0], received[1]);
  assert.equal(received[0][0], `/edge${path}`);
  assert.equal(received[0][2], "workflow-key-a");
  assert.deepEqual(JSON.parse(received[0][4]), {
    inputs: { brief: "Test shot", image, premium: false }, client_ref: "studio.23", reuse_run_id: prior,
  });
  assert.deepEqual(await endpoint.wait(receipt.id, { pollIntervalMs: 1, timeoutMs: 500 }), status("expired"));
  assert.deepEqual(received.slice(2, 5).map((entry) => entry[3]), [null, '"first"', '"first"']);
  await endpoint.cancel(run);
  assert.deepEqual(received[5], [`/edge${statusUrl}/cancel`, "POST", null, null, undefined]);
});

test("published workflow uploads scope binary bodies and named output downloads check size and digest", async () => {
  const project = requestId.replace("req_", "proj_");
  const workflow = requestId.replace("req_", "wf_");
  const run = requestId.replace("req_", "wfr_");
  const path = `/v1/projects/${project}/workflow-endpoints/${workflow}`;
  const uploadId = requestId.replace("req_", "wfu_");
  const sha = createHash("sha256").update("abc").digest("hex");
  let calls = 0;
  const client = new TokenCraft({ ...options, fetch: async (url, init) => {
    assert.equal(url.origin, "https://gateway.example");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers.get("Authorization"), "Bearer fixture_key");
    calls += 1;
    if (calls === 1) {
      assert.equal(url.pathname, `/edge${path}/uploads`);
      assert.equal(init.headers.get("Content-Type"), "text/plain");
      assert.equal(init.headers.get("X-TokenCraft-Content-Sha256"), sha);
      assert.equal(Buffer.from(init.body).toString(), "abc");
      return Response.json({ upload_id: uploadId, expires_at: "2026-11-26T00:00:00Z" }, { status: 201 });
    }
    if (calls === 2) {
      assert.deepEqual(JSON.parse(init.body), { inputs: { document: { upload_id: uploadId } } });
      return Response.json({ id: run, status_url: "https://outside.example/run", workflow_version: 1, replayed: false }, { status: 202 });
    }
    assert.equal(url.pathname, `/edge${path}/runs/${run}/outputs/captions`);
    assert.equal(init.headers.get("Accept"), "application/octet-stream");
    const headers = { "Content-Type": "text/vtt", "X-TokenCraft-Content-Sha256": sha };
    if (calls === 5) headers["Content-Length"] = String(32 * 1024 * 1024 + 1);
    return new Response(calls === 4 ? "bad" : "abc", { headers });
  } });
  const endpoint = client.workflow(project, workflow);
  assert.throws(() => client.workflow(`${project}/..`, workflow), TypeError);
  await assert.rejects(endpoint.downloadOutput(run, "../secret"), TypeError);
  const bytes = new TextEncoder().encode("abc");
  const uploading = endpoint.upload("text/plain", bytes);
  bytes.fill(0);
  const document = await uploading;
  await assert.rejects(endpoint.invoke({ document }, { idempotencyKey: "workflow-fixture" }), { code: "invalid_response" });
  const valid = await endpoint.downloadOutput(run, "captions");
  assert.equal(valid.contentType, "text/vtt");
  assert.equal(Buffer.from(valid.bytes).toString(), "abc");
  await assert.rejects(endpoint.downloadOutput(run, "captions"), { code: "invalid_artifact" });
  await assert.rejects(endpoint.downloadOutput(run, "captions"), { code: "invalid_artifact" });
  assert.equal(calls, 5);
});
