import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

test("Playground quotes exact GIF settings and plays only after an explicit click", async ({ page }) => {
  const account = "acct_animation";
  const project = "proj_animation";
  const model = "fixture-gif";
  const id = "req_01m881w0c8np13xfvetqsbk8m0";
  const gif = await readFile(new URL("../../scripts/fixtures/image_outputs/animated.gif", import.meta.url));
  const sha256 = createHash("sha256").update(gif).digest("hex");
  const deadline = "2099-01-01T00:00:00Z";
  const dimensions = { width: 1024, height: 1024 };
  const animation = { frame_count: 3, frame_duration_ms: 120 };
  const capability = { kind: "text_to_image", max_output_count: 1, output: {
    formats: ["gif"], dimensions: [dimensions], animation: { max_frame_count: 9, max_frame_duration_ms: 1000 },
  } };
  const png = { kind: "text_to_image", max_output_count: 1, features: ["image_previews"], output: { formats: ["png"] } };
  const output = { format: "gif", dimensions, animation };
  let quoted: unknown;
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
    revision: "fixture", models: [{ id: model, text: false, image: true, aspect_ratios: ["1:1"], capabilities: [png, capability] }],
  } }));
  await page.route("**/v1/catalog/models/*/offers?*", (route) => route.fulfill({ json: { model, offers: [] } }));
  await page.route("**/v1/catalog/quotes/scoped?*", (route) => {
    const input = route.request().postDataJSON();
    quoted = input.operation?.output;
    return route.fulfill({ json: {
      id: "quo_animation_fixture", input, catalog_revision: "fixture", currency: "USD", prompt_mode: "image",
      candidates: [{ selected: true, live: true, reason: "eligible", estimated_usd_nanos: 92, applied_aspect_ratio: "1:1",
        applied_output: input.operation?.output, capability }],
    } });
  });
  await page.route("**/v1/model-requests", (route) => {
    submitted = route.request().postDataJSON();
    return route.fulfill({ status: 202, headers: { "TokenCraft-Request-Id": id }, json: { id } });
  });
  await page.route(`**/v1/model-requests/${id}?*`, (route) => route.fulfill({ json: {
    id, model, status: "succeeded", client_ref: null, provider: "openai", created_at: "2026-11-01T12:00:00Z",
    cost_state: "estimated", chat_options: {}, routing: null, estimated_usd_nanos: 92, mock_reported_usd_nanos: null,
    applied_output: output, upstream: { adapter: "connector_queue", result_expires_at: deadline },
  } }));
  await page.route(`**/v1/model-requests/${id}/result?*`, (route) => route.fulfill({ json: {
    expires_at: deadline, result: { images: [{ url: `/v1/model-requests/${id}/artifacts/0`, ...dimensions,
      content_type: "image/gif", animation, artifact: { slot: 0, sha256, byte_length: gif.byteLength } }] },
  } }));
  await page.route(`**/v1/model-requests/${id}/artifacts/0?*`, (route) => route.fulfill({
    body: gif, contentType: "image/gif",
    headers: { "Access-Control-Expose-Headers": "X-TokenCraft-Content-Sha256", "X-TokenCraft-Content-Sha256": sha256 },
  }));

  await page.goto(`/playground?account_id=${account}&project_id=${project}&model=${model}`);
  await page.getByRole("textbox", { name: "Image prompt" }).fill("Move three synthetic shapes across the frame.");
  await expect(page.getByRole("checkbox", { name: "Show live previews" })).toBeVisible();
  await page.getByRole("combobox", { name: "Output format" }).click();
  await page.getByRole("option", { name: "GIF (animated)" }).click();
  await expect(page.getByRole("checkbox", { name: "Show live previews" })).toHaveCount(0);
  await expect(page.getByRole("spinbutton", { name: "Output compression" })).toHaveCount(0);
  await page.getByRole("spinbutton", { name: "Frames", exact: true }).fill("3");
  const delay = page.getByRole("spinbutton", { name: "Frame delay (ms)" });
  await delay.fill("119");
  await expect(page.getByText("Choose an available frame count and delay in whole 10 ms steps.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Run model" })).toBeDisabled();
  await delay.fill("120");
  await expect.poll(() => quoted).toEqual(output);
  await page.getByRole("button", { name: "Run model" }).click();
  await expect.poll(() => submitted).toMatchObject({ input: { model, operation: { output } } });

  const play = page.getByRole("button", { name: "Play animation" });
  const preview = page.getByRole("img", { name: "Generated image 1" });
  await expect(play).toBeVisible();
  await expect(preview).toHaveCount(0);
  await expect(page.getByText(/3 frames · 120 ms per frame/).last()).toBeVisible();
  await play.click();
  await expect(preview).toBeVisible();
  await page.getByRole("button", { name: "Stop animation" }).click();
  await expect(preview).toHaveCount(0);
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download GIF 1" }).click();
  const file = await download;
  expect(file.suggestedFilename()).toBe("tokencraft-image.gif");
  expect(await readFile(await file.path())).toEqual(gif);
});
