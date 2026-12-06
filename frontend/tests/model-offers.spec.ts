import { expect, test } from "@playwright/test";

for (const [model, virtual] of [["studio_flux_image", false], ["auto-code", true]] as const) {
  test(`Playground opens provider offers on demand for ${model}`, async ({ page }) => {
    const account = "acct_studio";
    const project = "proj_studio";
    const offerId = virtual ? "fixture-code-route" : "fixture-image-route";
    await page.setViewportSize({ width: 360, height: 800 });
    await page.route("**/v1/**", route => route.fulfill({ status: 404, json: { error: { code: "not_found" } } }));
    await page.route("**/v1/api_status", route => route.fulfill({ json: { ok: true } }));
    await page.route("**/v1/commerce", route => route.fulfill({ json: { managed_credits: false, checkout: false } }));
    await page.route("**/v1/auth/me", route => route.fulfill({ json: {
      user: { id: "fixture-user", email: "studio@example.test", email_verified: true },
      session_id: "fixture-session", sso_providers: [],
    } }));
    await page.route("**/v1/accounts", route => route.fulfill({ json: {
      accounts: [{ account_id: account, business_name: "Studio", role: "owner" }],
    } }));
    await page.route("**/v1/projects?*", route => route.fulfill({ json: [
      { id: project, name: "Default", is_default: true, role: "developer", client_ref: null },
    ] }));
    await page.route("**/v1/catalog/models/scoped?*", route => route.fulfill({ json: {
      revision: "fixture", models: [{ id: model, image: !virtual, text: virtual, aspect_ratios: virtual ? [] : ["1:1"] }], providers: ["self_hosted"],
    } }));
    let reads = 0;
    let unavailable = true;
    await page.route(`**/v1/catalog/models/${model}/offers?*`, route => {
      const { searchParams } = new URL(route.request().url());
      expect(Object.fromEntries(searchParams)).toEqual({ project_id: project, account_id: account });
      reads += 1;
      if (unavailable) return route.fulfill({ status: 503, json: { error: { message: "Offer read temporarily unavailable" } } });
      return route.fulfill({ json: { model, offers: [{
        id: offerId, provider: "self_hosted", fixture: !virtual, consumer_funding_required: false,
        ...(virtual ? {
          model: "fixture-code-model", coding_priority: 5,
          pricing: { kind: "text", usd_nanos_per_1000_input_tokens: 1_000_000, usd_nanos_per_1000_output_tokens: 2_000_000 },
          capabilities: [{ kind: "chat", features: ["text_output"], output: {} }],
        } : {
          pricing: { kind: "image", usd_nanos_per_image: 20_000_000, aspect_ratios: ["1:1"] },
          capabilities: [{ kind: "text_to_image", output: { formats: ["png"] } }],
        }),
        data_handling: { processing_regions: ["us-east"], retention_seconds: 0 },
      }] } });
    });

    await page.goto(`/playground?account_id=${account}&project_id=${project}&model=${model}`);
    const disclosure = page.getByText("Provider offers", { exact: true });
    await expect(disclosure).toBeVisible();
    expect(reads).toBe(0);
    await disclosure.click();
    await expect(page.getByText("Offer read temporarily unavailable")).toBeVisible();
    unavailable = false;
    await page.getByRole("button", { name: "Retry offers" }).click();
    if (virtual) {
      await expect(page.getByText("Auto Code priority 5")).toBeVisible();
      await expect(page.getByText("fixture-code-model", { exact: true })).toBeVisible();
      await expect(page.getByRole("link", { name: "Project endpoint history" })).toHaveAttribute("href",
        `/dashboard/${account}/usage/performance?project_id=${project}&model=fixture-code-model&offer=${offerId}`);
    } else {
      await expect(page.getByText("$0.020 per image")).toBeVisible();
    }
    await expect(page.getByText("Maximum retention · 0 s")).toBeVisible();
    await expect(page.getByRole("link", { name: "Inspect data handling" })).toHaveAttribute("href",
      `/dashboard/${account}/providers/data-handling?project_id=${project}&offer=${offerId}`);
    await expect(page.getByText(offerId)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
    await disclosure.click();
    await expect(page.getByText(offerId)).toHaveCount(0);
  });
}
