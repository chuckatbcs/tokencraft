import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";

test("Playground requests live frames and replaces them with the final result", async ({ page }) => {
  const account = "acct_imagepreviews";
  const project = "proj_imagepreviews";
  const model = "fixture-image";
  const id = "req_01m881w0c8np13xfvetqsbk8m0";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jR2UAAAAASUVORK5CYII=", "base64");
  const sha256 = createHash("sha256").update(png).digest("hex");
  const deadline = "2099-01-01T00:00:00Z";
  const usage = { input_tokens: 12, output_tokens: 45, total_tokens: 57,
    input_tokens_details: { image_tokens: 0, text_tokens: 12 } };
  const capability = { kind: "text_to_image", features: ["image_previews"], max_output_count: 1, output: { formats: ["png"] } };
  const trace = {
    id, model, status: "running", client_ref: "studio", provider: "openai", created_at: "2026-11-01T12:00:00Z",
    cost_state: "estimated", chat_options: {}, routing: null, estimated_usd_nanos: 25, image_previews: true,
    mock_reported_usd_nanos: null, mock_result: null, supplier_settlement: null,
    content_removed_at: undefined as string | undefined,
    upstream: { adapter: "connector_queue", result_expires_at: deadline, image_usage: undefined as typeof usage | undefined },
  };
  const cursors: string[] = [];
  let review: Record<string, unknown> | undefined;
  let sent: Record<string, unknown> | undefined;
  let newest = 1;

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
    review = route.request().postDataJSON();
    return route.fulfill({ json: {
      id: "quo_image_preview_fixture", input: review, catalog_revision: "fixture", currency: "USD", prompt_mode: "image",
      candidates: [{ selected: true, live: true, reason: "eligible", estimated_usd_nanos: 25, applied_aspect_ratio: "1:1", capability }],
    } });
  });
  await page.route("**/v1/model-requests", (route) => {
    sent = route.request().postDataJSON();
    return route.fulfill({ status: 202, headers: { "TokenCraft-Request-Id": id }, json: { id } });
  });
  await page.route(`**/v1/model-requests/${id}?*`, (route) => route.fulfill({ json: trace }));
  await page.route(`**/v1/images/${id}/preview?*`, (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    expect(params.get("client_ref")).toBe("studio");
    const after = params.get("after")!;
    cursors.push(after);
    return Number(after) >= newest
      ? route.fulfill({ status: 204, headers: { "Retry-After": "1" } })
      : route.fulfill({ body: png, contentType: "image/png", headers: {
        "Access-Control-Expose-Headers": "X-TokenCraft-Content-Sha256, X-TokenCraft-Preview-Sequence",
        "X-TokenCraft-Content-Sha256": sha256,
        "X-TokenCraft-Preview-Sequence": String(newest),
      } });
  });
  await page.route(`**/v1/model-requests/${id}/result?*`, (route) => route.fulfill({ json: {
    expires_at: deadline, result: { images: [{
      url: `/v1/model-requests/${id}/artifacts/0`, width: 1, height: 1, content_type: "image/png",
      artifact: { slot: 0, sha256, byte_length: png.byteLength },
    }] },
  } }));

  await page.goto(`/playground?account_id=${account}&project_id=${project}&model=${model}`);
  await page.getByRole("textbox", { name: "Image prompt" }).fill("Synthetic image prompt.");
  await page.getByRole("checkbox", { name: "Show live previews" }).check();
  await expect.poll(() => review).toMatchObject({ operation: { kind: "text_to_image", features: ["image_previews"] } });
  await page.getByRole("button", { name: "Run model" }).click();
  await expect.poll(() => sent).toMatchObject({ input: { model, operation: { kind: "text_to_image", features: ["image_previews"] } } });
  await expect.poll(() => cursors.length).toBeGreaterThan(0);
  await expect(page.getByText("Live preview 1")).toBeVisible();
  await expect(page.getByRole("img", { name: "Partial image from the provider" })).toHaveAttribute("src", /^blob:/);
  await expect.poll(() => cursors.includes("1")).toBe(true);
  newest = 2;
  await expect(page.getByText("Live preview 2")).toBeVisible();
  expect(cursors[0]).toBe("0");

  trace.status = "succeeded";
  trace.upstream.image_usage = usage;
  await expect(page.getByRole("img", { name: "Partial image from the provider" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Download image 1" })).toBeVisible();
  const tokens = page.getByRole("region", { name: "Provider-reported image token usage" });
  await expect(tokens).toContainText("57");
  await expect(tokens).toContainText("0 image input tokens");
  trace.content_removed_at = "2026-11-02T12:00:00Z";
  await page.reload();
  await expect(page.getByText("Stored output was removed")).toBeVisible();
  await expect(tokens).toContainText("12 text input tokens");
});
