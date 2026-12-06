import { createHash } from "node:crypto";
import { expect, test } from "@playwright/test";

test("Playground requests editable SVG and downloads verified bytes on demand", async ({ page }) => {
  const account = "acct_vector";
  const project = "proj_vector";
  const model = "fixture-vector";
  const id = "req_01m881w0c8np13xfvetqsbk8m0";
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path d="M1 1L10 10"/></svg>');
  const sha256 = createHash("sha256").update(svg).digest("hex");
  const deadline = "2099-01-01T00:00:00Z";
  const capability = { kind: "text_to_image", max_output_count: 1, output: { formats: ["svg"] } };
  const trace = {
    id, model, status: "succeeded", client_ref: null, provider: "fal", created_at: "2026-11-01T12:00:00Z",
    cost_state: "estimated", chat_options: {}, routing: null, estimated_usd_nanos: 25,
    mock_reported_usd_nanos: null, mock_result: null, supplier_settlement: null,
    applied_output: { format: "svg" }, upstream: { adapter: "connector_queue", result_expires_at: deadline },
  };
  let reviewed: Record<string, unknown> | undefined;
  let submitted: Record<string, unknown> | undefined;
  let downloads = 0;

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
    reviewed = route.request().postDataJSON();
    return route.fulfill({ json: {
      id: "quo_svg_fixture", input: reviewed, catalog_revision: "fixture", currency: "USD", prompt_mode: "image",
      candidates: [{ selected: true, live: true, reason: "eligible", estimated_usd_nanos: 25, applied_aspect_ratio: "1:1",
        applied_output: { format: "svg" }, capability }],
    } });
  });
  await page.route("**/v1/model-requests", (route) => {
    submitted = route.request().postDataJSON();
    return route.fulfill({ status: 202, headers: { "TokenCraft-Request-Id": id }, json: { id } });
  });
  await page.route(`**/v1/model-requests/${id}?*`, (route) => route.fulfill({ json: trace }));
  await page.route(`**/v1/model-requests/${id}/result?*`, (route) => route.fulfill({ json: {
    expires_at: deadline, result: { images: [{
      url: `/v1/model-requests/${id}/artifacts/0`, width: 20, height: 20, content_type: "image/svg+xml",
      artifact: { slot: 0, sha256, byte_length: svg.byteLength },
    }] },
  } }));
  await page.route(`**/v1/model-requests/${id}/artifacts/0?*`, (route) => {
    downloads += 1;
    const scope = new URL(route.request().url()).searchParams;
    expect(scope.get("account_id")).toBe(account);
    expect(scope.get("project_id")).toBe(project);
    return route.fulfill({ body: svg, contentType: "image/svg+xml", headers: {
      "Access-Control-Expose-Headers": "X-TokenCraft-Content-Sha256",
      "X-TokenCraft-Content-Sha256": sha256,
    } });
  });

  await page.goto(`/playground?account_id=${account}&project_id=${project}&model=${model}`);
  await page.getByRole("textbox", { name: "Image prompt" }).fill("An editable synthetic logo.");
  await expect(page.getByRole("combobox", { name: "Output format" })).toContainText("SVG (editable)");
  await expect(page.getByRole("checkbox", { name: "Show live previews" })).toHaveCount(0);
  const operation = { kind: "text_to_image", output: { format: "svg" } };
  await expect.poll(() => reviewed).toMatchObject({ operation, workload: { kind: "image", count: 1 } });
  await page.getByRole("button", { name: "Run model" }).click();
  await expect.poll(() => submitted).toMatchObject({ input: { model, operation } });
  const button = page.getByRole("button", { name: "Download SVG 1" });
  await expect(button).toBeVisible();
  await expect(page.getByRole("img", { name: "Generated image 1" })).toHaveCount(0);
  expect(downloads).toBe(0);
  const waiting = page.waitForEvent("download");
  await button.click();
  const download = await waiting;
  expect(download.suggestedFilename()).toBe("tokencraft-image.svg");
  const bytes = [];
  for await (const chunk of await download.createReadStream()) bytes.push(chunk);
  expect(Buffer.concat(bytes)).toEqual(svg);
  expect(downloads).toBe(1);
});
