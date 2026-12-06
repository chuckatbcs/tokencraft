import { createHash } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const scope = { account_id: "acct_audio", project_id: "proj_audio" };
const scopeQuery = new URLSearchParams(scope).toString();
const id = "req_01m881w0c8np13xfvetqsbk8m0";
const asset = "asset_01m881w0c8np13xfvetqsbk8m0";
const requestPath = `/v1/requests/${id}`;
const playground = `/playground?${scopeQuery}&playground_mode=audio`;
const quoteId = "scoped-audio-quote";
const future = () => new Date(Date.now() + 120_000).toISOString();
const quote = (input: unknown) => ({ id: quoteId, input, currency: "USD", expires_at: future(),
  selected_offer_id: "fixture-audio-offer", candidates: [{ offer_id: "fixture-audio-offer", provider: "self_hosted", reason: "eligible",
    estimated_usd_nanos: 3_000_000 }],
});

function checkScope(url: string) {
  const query = new URL(url).searchParams;
  expect(query.get("account_id")).toBe(scope.account_id);
  expect(query.get("project_id")).toBe(scope.project_id);
  return query;
}

async function mockWorkspace(page: Page, client: string | null = null, role = "developer") {
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Fixture resource unavailable" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: { user: {
    id: "audio-operator", email: "audio@example.test", display_name: "Audio Operator", email_verified: true,
  }, session_id: "fixture-session", sso_providers: [] } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: scope.account_id, business_name: "Audio", role: "owner" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: scope.project_id, name: "Audio studio", role, is_default: true, client_ref: client },
  ] }));
  await page.route("**/v1/catalog/models/scoped?*", (route) => route.fulfill({ json: { models: [] } }));
  await page.route("**/v1/audio/speech/models?*", (route) => {
    expect(checkScope(route.request().url()).get("client_ref")).toBe(client);
    return route.fulfill({ json: { object: "list", data: [{ id: "fixture-speaker", operation: "speech_synthesis", offers: [
      { id: "fixture-audio-offer", provider: "self_hosted", response_formats: ["wav"], voices: ["narrator", "studio"] },
    ] }] } });
  });
}

async function mockSuccess(page: Page, input: unknown, result: unknown, client: string | null) {
  await page.route(`**${requestPath}?*`, (route) => {
    checkScope(route.request().url());
    expect(route.request().headers()["x-tokencraft-client-ref"]).toBe(client ?? undefined);
    return route.fulfill({ json: { id, project_id: scope.project_id, client_ref: client, app_ref: "playground-audio",
      status: "succeeded", quote: quote(input), upstream: { result_expires_at: future() },
    } });
  });
  await page.route(`**${requestPath}/result?*`, (route) => {
    checkScope(route.request().url());
    return route.fulfill({ json: { expires_at: future(), result } });
  });
}

test("speech reviews the selected voice and recovers its original receipt before exposing verified WAV", async ({ page }) => {
  const client = "audio:client";
  const speech = "A café at dawn.";
  const input = { model: "fixture-speaker", max_total_usd_nanos: 10_000_000,
    workload: { kind: "inference", operation: "speech_synthesis", units: 15 },
    operation: { kind: "speech_synthesis", output: { format: "wav" }, speech_voice: "studio" },
  };
  const wav = Buffer.from("synthetic waveform");
  const hash = createHash("sha256").update(wav).digest("hex");
  await mockWorkspace(page, client);
  await mockSuccess(page, input, { audio: { channels: 1, duration_ms: 750, sample_rate_hz: 16000,
    artifact: { slot: 0, byte_length: wav.length, sha256: hash },
  } }, client);
  let writes = 0;
  let key = "";
  await page.route("**/v1/quotes/scoped?*", (route) => {
    expect(checkScope(route.request().url()).get("client_ref")).toBe(client);
    expect(route.request().postDataJSON()).toEqual(input);
    return route.fulfill({ json: quote(input) });
  });
  await page.route("**/v1/inference?*", (route) => {
    const request = route.request();
    checkScope(request.url());
    expect(request.headers()["x-tokencraft-client-ref"]).toBe(client);
    expect(request.headers()["x-tokencraft-app-ref"]).toBe("playground-audio");
    key = request.headers()["idempotency-key"];
    writes++;
    expect(request.postDataJSON()).toEqual({ model: input.model, quote_id: quoteId,
      max_total_usd_nanos: input.max_total_usd_nanos, input: { type: "speech_synthesis", text: speech, voice: "studio" },
    });
    return route.fulfill({ status: 503, json: { error: { code: "busy", message: "Receipt delivery interrupted." } } });
  });
  await page.route("**/v1/requests/receipt?*", (route) => {
    checkScope(route.request().url());
    expect(route.request().headers()["idempotency-key"]).toBe(key);
    return route.fulfill({ json: { id, project_id: scope.project_id, status_url: `${requestPath}?${scopeQuery}` } });
  });
  await page.route(`**${requestPath}/artifacts/0?*`, (route) => {
    checkScope(route.request().url());
    return route.fulfill({ contentType: "audio/wav", headers: { "X-TokenCraft-Content-Sha256": hash }, body: wav });
  });

  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(playground);
  await page.getByRole("textbox", { name: "Text to speak" }).fill(speech);
  await page.getByRole("combobox", { name: "Voice", exact: true }).click();
  await page.getByRole("option", { name: "studio", exact: true }).click();
  await page.getByRole("textbox", { name: "Maximum estimated cost (USD)" }).fill("0.01");
  await page.getByRole("button", { name: "Review audio quote" }).click();
  await expect(page.getByText("$0.003", { exact: true })).toBeVisible();
  expect(writes).toBe(0);
  await page.getByRole("button", { name: "Submit audio job" }).click();
  await expect(page.getByRole("alert")).toContainText("Receipt delivery interrupted.");
  const staged = await page.evaluate(() => Object.values(sessionStorage).join("\n"));
  expect(key).toBeTruthy();
  expect(staged).toContain(key);
  expect(staged).not.toContain(speech);
  await page.reload();
  await page.getByRole("button", { name: "Recover audio receipt" }).click();
  await expect(page.getByText("Speech synthesis · Succeeded")).toBeVisible();
  await expect(page).toHaveURL(new RegExp(`audio_request=${id}$`));
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download audio" }).click();
  expect((await download).suggestedFilename()).toBe("tokencraft-audio.wav");
  expect(writes).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("transcription reviews an exact scoped recording and displays segment and word timestamps", async ({ page }) => {
  await mockWorkspace(page);
  const bytes = Buffer.from("synthetic audio");
  const hash = createHash("sha256").update(bytes).digest("hex");
  const audio = { type: "upload", id: asset };
  const stamps = ["segment", "word"];
  const input = { model: "fixture-transcriber", max_total_usd_nanos: 50_000_000,
    workload: { kind: "inference", operation: "transcription", units: bytes.length, timestamp_granularities: stamps },
    operation: { kind: "transcription", output: { format: "json" }, assets: [{ kind: "reference_audio", source: audio }] },
  };
  const transcript = "The audio is ready.";
  await mockSuccess(page, input, { inference: { type: "transcription", text: transcript, language: "en", duration: 1,
    segments: [{ start: 0.125, end: 1, text: transcript }], words: [{ start: 0.25, end: 0.75, word: "audio" }],
  } }, null);
  await page.route("**/v1/audio/transcriptions/models?*", (route) => {
    checkScope(route.request().url());
    return route.fulfill({ json: { object: "list", data: [{ id: input.model, operation: "transcription", offers: [
      { id: "fixture-audio-offer", provider: "self_hosted", response_formats: ["json", "verbose_json"], input_audio: {
        media_types: ["audio/wav"], max_bytes: 4096,
      }, timestamp_granularities: stamps, language_hints: ["en"] },
    ] }] } });
  });
  await page.route("**/v1/assets?*", (route) => {
    const request = route.request();
    checkScope(request.url());
    expect(request.headers()["content-type"]).toBe("audio/wav");
    expect(request.headers()["x-tokencraft-content-sha256"]).toBe(hash);
    expect(request.postDataBuffer()).toEqual(bytes);
    return route.fulfill({ status: 201, json: { id: asset, content_type: "audio/wav", byte_length: bytes.length, sha256: hash, expires_at: future() } });
  });
  await page.route("**/v1/quotes/scoped?*", (route) => {
    checkScope(route.request().url());
    expect(route.request().postDataJSON()).toEqual(input);
    return route.fulfill({ json: quote(input) });
  });
  await page.route("**/v1/inference?*", (route) => {
    const request = route.request();
    checkScope(request.url());
    expect(request.postDataJSON()).toEqual({ model: input.model, quote_id: quoteId, max_total_usd_nanos: input.max_total_usd_nanos,
      input: { type: "transcription", audio, byte_length: bytes.length, timestamp_granularities: stamps, language: "en" },
    });
    return route.fulfill({ status: 202, headers: { Location: requestPath, "TokenCraft-Request-Id": id },
      json: { id, project_id: scope.project_id, status_url: requestPath },
    });
  });

  await page.goto(playground);
  await page.getByRole("button", { name: "Transcribe recording" }).click();
  await page.getByLabel("Recording").setInputFiles({ name: "fixture.wav", mimeType: "audio/x-wav", buffer: bytes });
  await page.getByRole("checkbox", { name: "Word timestamps" }).check();
  await page.getByRole("checkbox", { name: "Segment timestamps" }).check();
  await page.getByPlaceholder("e.g. en").fill("en");
  await page.getByRole("textbox", { name: "Maximum estimated cost (USD)" }).fill("0.05");
  await page.getByRole("button", { name: "Review audio quote" }).click();
  await expect(page.getByText(`${bytes.length} audio bytes`)).toBeVisible();
  await page.getByRole("button", { name: "Submit audio job" }).click();
  await expect(page.getByLabel("Transcript text")).toHaveText(transcript);
  const result = page.getByRole("region", { name: "Provider result" });
  await result.getByText("Segment timestamps", { exact: false }).click();
  await expect(result.getByText("0:00.125 – 0:01.000")).toBeVisible();
  await result.getByText("Word timestamps", { exact: false }).click();
  await expect(result.getByText("0:00.250 – 0:00.750")).toBeVisible();
});

test("client viewers cannot open or query the Audio Playground", async ({ page }) => {
  await mockWorkspace(page, "audio:viewer", "client_viewer");
  let reads = 0;
  await page.route("**/v1/audio/**", (route) => {
    reads++;
    return route.fulfill({ status: 403 });
  });
  await page.goto(playground);
  await expect(page.getByText("Your client viewer role can inspect requests for this client.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Audio Playground" })).toHaveCount(0);
  expect(reads).toBe(0);
});
