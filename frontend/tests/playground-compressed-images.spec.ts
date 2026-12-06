import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";

test("Playground quotes and delivers compressed WebP with the exact selected settings", async ({ page }) => {
  const account = "acct_raster";
  const project = "proj_raster";
  const model = "fixture-raster";
  const id = "req_01m881w0c8np13xfvetqsbk8m0";
  const webp = await readFile(new URL("../../scripts/fixtures/image_outputs/translucent.webp", import.meta.url));
  const sha256 = createHash("sha256").update(webp).digest("hex");
  const deadline = "2099-01-01T00:00:00Z";
  const capability = { kind: "text_to_image", max_output_count: 1, features: ["image_previews"],
    output: { formats: ["png", "jpeg", "webp"], compression_formats: ["jpeg", "webp"], backgrounds: ["opaque", "transparent"] } };
  const output = { format: "webp", background: "transparent", output_compression: 0 };
  const trace = {
    id, model, status: "succeeded", client_ref: null, provider: "openai", created_at: "2026-11-01T12:00:00Z",
    cost_state: "estimated", chat_options: {}, routing: null, estimated_usd_nanos: 25,
    mock_reported_usd_nanos: null, mock_result: null, supplier_settlement: null,
    applied_output: output, upstream: { adapter: "connector_queue", result_expires_at: deadline },
  };
  const quotes: Array<{ operation?: { output?: Record<string, unknown>; features?: string[] } }> = [];
  let submitted: Record<string, unknown> | undefined;

  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-user", email: "test@example.test", email_verified: true }, session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Fixture", role: "owner" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [{ id: project, name: "Fixture", is_default: true, role: "developer", client_ref: null }] }));
  await page.route("**/v1/catalog/models/scoped?*", (route) => route.fulfill({ json: {
    revision: "fixture", models: [{ id: model, text: false, image: true, aspect_ratios: ["1:1"], capabilities: [capability] }],
  } }));
  await page.route("**/v1/catalog/models/*/offers?*", (route) => route.fulfill({ json: { model, offers: [] } }));
  await page.route("**/v1/catalog/quotes/scoped?*", (route) => {
    const input = route.request().postDataJSON();
    quotes.push(input);
    return route.fulfill({ json: {
      id: "quo_raster_fixture", input, catalog_revision: "fixture", currency: "USD", prompt_mode: "image",
      candidates: [{ selected: true, live: true, reason: "eligible", estimated_usd_nanos: 25, applied_aspect_ratio: "1:1",
        applied_output: input.operation?.output, capability }],
    } });
  });
  await page.route("**/v1/model-requests", (route) => {
    submitted = route.request().postDataJSON();
    return route.fulfill({ status: 202, headers: { "TokenCraft-Request-Id": id }, json: { id } });
  });
  await page.route(`**/v1/model-requests/${id}?*`, (route) => route.fulfill({ json: trace }));
  await page.route(`**/v1/model-requests/${id}/result?*`, (route) => route.fulfill({ json: {
    expires_at: deadline, result: { images: [{
      url: `/v1/model-requests/${id}/artifacts/0`, width: 1024, height: 1024, content_type: "image/webp",
      artifact: { slot: 0, sha256, byte_length: webp.byteLength },
    }] },
  } }));
  await page.route(`**/v1/model-requests/${id}/artifacts/0?*`, (route) => route.fulfill({
    body: webp, contentType: "image/webp",
    headers: { "Access-Control-Expose-Headers": "X-TokenCraft-Content-Sha256", "X-TokenCraft-Content-Sha256": sha256 },
  }));

  await page.goto(`/playground?account_id=${account}&project_id=${project}&model=${model}`);
  await page.getByRole("textbox", { name: "Image prompt" }).fill("A synthetic translucent feature.");
  await expect(page.getByRole("checkbox", { name: "Show live previews" })).toBeVisible();
  const format = page.getByRole("combobox", { name: "Output format" });
  await format.click();
  await page.getByRole("option", { name: "JPEG", exact: true }).click();
  await page.getByRole("combobox", { name: "Background" }).click();
  await expect(page.getByRole("option", { name: "Transparent" })).toHaveCount(0);
  await page.getByRole("option", { name: "Opaque" }).click();
  await format.click();
  await page.getByRole("option", { name: "WebP", exact: true }).click();
  await page.getByRole("combobox", { name: "Background" }).click();
  await page.getByRole("option", { name: "Transparent" }).click();
  await expect(page.getByRole("checkbox", { name: "Show live previews" })).toHaveCount(0);

  const compression = page.getByRole("spinbutton", { name: "Output compression" });
  await compression.fill("101");
  await expect(page.getByRole("alert")).toContainText("from 0 to 100");
  await expect(page.getByRole("button", { name: "Run model" })).toBeDisabled();
  await compression.fill("0");
  await expect.poll(() => quotes.at(-1)?.operation).toEqual({ kind: "text_to_image", output });
  await page.getByRole("button", { name: "Run model" }).click();
  await expect.poll(() => submitted).toMatchObject({ input: { model, operation: { kind: "text_to_image", output } } });
  const button = page.getByRole("button", { name: "Download image 1" });
  await expect(button).toBeVisible();
  const waiting = page.waitForEvent("download");
  await button.click();
  const download = await waiting;
  expect(download.suggestedFilename()).toBe("tokencraft-image.webp");
  const bytes = [];
  for await (const chunk of await download.createReadStream()) bytes.push(chunk);
  expect(Buffer.concat(bytes)).toEqual(webp);
});
