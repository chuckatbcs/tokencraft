import { expect, test } from "@playwright/test";

test("Video Playground quotes zero on reviewed presets and displays the provider's seed", async ({ page }) => {
  const account = "acct_videoseed";
  const project = "proj_videoseed";
  const model = "fixture-video-seed";
  const id = "req_01m881w0c8np13xfvetqsbk8m0";
  const deadline = "2099-01-01T00:00:00Z";
  const profile = { durations_seconds: [5], aspect_ratios: ["16:9"], resolution: "720p" };
  const other = { ...profile, resolution: "1080p" };
  const capability = { kind: "text_to_video", output: { formats: ["mp4"], seed: true } };
  let quoted: { workload?: { resolution?: string }; operation?: { output?: { seed?: number } } } | undefined;
  let submitted: unknown;

  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-user", email: "test@example.test", email_verified: true }, session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Fixture", role: "owner" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [{ id: project, name: "Fixture", is_default: true, role: "developer", client_ref: null }] }));
  await page.route("**/v1/catalog/models/scoped?*", (route) => route.fulfill({ json: {
    revision: "fixture", models: [{ id: model, text: false, image: false, aspect_ratios: [], video: [profile, other],
      capabilities: [capability], operation_profiles: { text_to_video: [{ capability, workload: { kind: "video", ...profile } }] } }],
  } }));
  await page.route("**/v1/catalog/models/*/offers?*", (route) => route.fulfill({ json: { model, offers: [] } }));
  await page.route("**/v1/catalog/quotes/scoped?*", (route) => {
    const input = route.request().postDataJSON();
    quoted = input;
    return route.fulfill({ json: {
      id: "quo_video_seed_fixture", input, catalog_revision: "fixture", currency: "USD", prompt_mode: "video",
      candidates: [{ selected: true, live: true, reason: "eligible", estimated_usd_nanos: 500, applied_aspect_ratio: "16:9",
        applied_output: input.operation?.output, capability }],
    } });
  });
  await page.route("**/v1/model-requests", (route) => {
    submitted = route.request().postDataJSON();
    return route.fulfill({ status: 202, headers: { "TokenCraft-Request-Id": id }, json: { id } });
  });
  await page.route(`**/v1/model-requests/${id}?*`, (route) => route.fulfill({ json: {
    id, model, status: "succeeded", client_ref: null, provider: "fal", created_at: "2026-11-01T12:00:00Z",
    cost_state: "estimated", chat_options: {}, routing: null, estimated_usd_nanos: 500,
    applied_output: { format: "mp4", seed: 0 }, upstream: { adapter: "connector_queue", result_expires_at: deadline },
  } }));
  await page.route(`**/v1/model-requests/${id}/result?*`, (route) => route.fulfill({ json: {
    expires_at: deadline, result: { video: { url: `/v1/model-requests/${id}/artifacts/0`, width: 1280, height: 720,
      duration_ms: 5000, content_type: "video/mp4", provider_reported_seed: 0,
      artifact: { slot: 0, sha256: "1".repeat(64), byte_length: 128 } } },
  } }));

  await page.goto(`/playground?account_id=${account}&project_id=${project}&model=${model}`);
  await page.getByRole("textbox", { name: "Video prompt" }).fill("Move a synthetic object across the screen.");
  const seed = page.getByRole("spinbutton", { name: "Seed" });
  await expect(seed).toBeVisible();
  await seed.fill("4294967296");
  await expect(page.getByText(/Enter a whole seed/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Run model" })).toBeDisabled();
  await seed.fill("0");
  await expect.poll(() => quoted?.operation?.output?.seed).toBe(0);
  const preset = page.getByRole("combobox", { name: "Video preset" });
  await preset.click();
  await page.getByRole("option", { name: "5s · 1080p · 16:9" }).click();
  await expect(seed).toHaveCount(0);
  await expect.poll(() => quoted?.workload?.resolution).toBe("1080p");
  expect(quoted?.operation?.output?.seed).toBeUndefined();
  await preset.click();
  await page.getByRole("option", { name: "5s · 720p · 16:9" }).click();
  await expect.poll(() => quoted?.operation?.output?.seed).toBe(0);
  await page.getByRole("button", { name: "Run model" }).click();
  await expect.poll(() => submitted).toMatchObject({ input: { model, operation: { output: { format: "mp4", seed: 0 } } } });
  await expect(page.getByText("Provider-reported seed 0")).toBeVisible();
});
