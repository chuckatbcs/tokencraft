import { createHash } from "node:crypto";
import { expect, test, type Locator, type Page } from "@playwright/test";

const account = "acct_imagecompare";
const project = "proj_imagecompare";
const other = "proj_otherimage";
const client = "studio:comparison";
const path = `/playground?account_id=${account}&project_id=${project}&playground_mode=image-compare`;
const models = ["fixture-image-a", "fixture-image-b", "fixture-image-c"];
const receipts = ["req_01m881w0c8np13xfvetqsbk8m0", "req_01m881w0c8np13xfvetqsbk8m1", "req_01m881w0c8np13xfvetqsbk8m2"];
const quoteIds = ["a", "b", "c"].map((letter) => `quo_s1_${letter.repeat(95)}`);
const prompt = "Private studio comparison prompt with an explicit crop.";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZ1sAAAAASUVORK5CYII=", "base64");
const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20"><path d="M1 1L10 10"/></svg>');
const offerFor = (model: string) => `${model}-reviewed`;

async function workspace(page: Page, role = "developer") {
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Not available in this fixture" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: { user: { id: "fixture-user", email: "owner@example.test",
    display_name: "Studio Operator", email_verified: true }, session_id: "fixture-session", sso_providers: [] } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role: "owner" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Image studio", role, is_default: true, client_ref: client },
    { id: other, name: "Other studio", role, is_default: false, client_ref: "another:client" },
  ] }));
  await page.route("**/v1/catalog/models/scoped?*", (route) => route.fulfill({ json: { models: [] } }));
}

async function fixture(page: Page, format: "png" | "svg" = "png", modelIds = models, ambiguous = true) {
  const capability = { kind: "text_to_image", max_output_count: 1, output: { formats: [format] } };
  const quotes: { index: number; input: unknown }[] = [];
  const sends: { index: number; key: string; input: unknown }[] = [];
  const lookups: string[] = [];
  const admitted = new Set<number>();
  const deadlines = () => new Date(Date.now() + 120_000).toISOString();
  let expiration = Date.now() + 90_000;
  let external = 0;
  const contentType = format === "svg" ? "image/svg+xml" : "image/png";
  const bytes = format === "svg" ? svg : png;
  const checksum = createHash("sha256").update(bytes).digest("hex");
  await page.route("https://untrusted.example.test/**", (route) => { external++; return route.abort(); });
  await page.route("**/v1/images/models?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("account_id")).toBe(account);
    return route.fulfill({ json: { models: params.get("project_id") === project ? modelIds.map((id) =>
      ({ id, image: true, capabilities: [capability] })) : [] } });
  });
  await page.route("**/v1/images/models/*/endpoints?*", (route) => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get("project_id")).toBe(project);
    const model = url.pathname.split("/")[4];
    return route.fulfill({ json: { model, offers: [
      { id: offerFor(model), provider: "fal", fixture: false, consumer_funding_required: false,
        pricing: { kind: "image", aspect_ratios: ["1:1", "4:3"] }, capabilities: [capability] },
      { id: `${model}-unapproved`, provider: "fal", fixture: true,
        pricing: { kind: "image", aspect_ratios: ["1:1"] }, capabilities: [capability] },
    ] } });
  });
  await page.route("**/v1/quotes/scoped?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    const input = route.request().postDataJSON();
    const index = modelIds.indexOf(input.model);
    const offer = offerFor(input.model);
    expect(params.get("pinned_offer_id")).toBe(offer);
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    expect(params.get("client_ref")).toBe(client);
    expect(input.operation).toEqual({ kind: "text_to_image", output: { format } });
    expect(input.workload).toEqual({ kind: "image", count: 1, aspect_ratio: "1:1", max_relative_error_bps: 0 });
    quotes.push({ index, input });
    return route.fulfill({ json: { id: quoteIds[index], expires_at: new Date(expiration).toISOString(),
      currency: "USD", input, pinned_offer_id: offer, selected_offer_id: offer, candidates: [candidate(index)] } });
  });
  function candidate(index: number) {
    return { offer_id: offerFor(modelIds[index]), provider: "fal", reason: "eligible", applied_aspect_ratio: "1:1",
      applied_output: { format }, estimated_usd_nanos: [45_000_001, 31_000_002, 18_000_003][index] };
  }
  function receipt(index: number) {
    const start = Date.now() - 10_000;
    return { id: receipts[index], project_id: project, client_ref: client, status: "succeeded", provider: "fal",
      quote: { input: quotes.find((quote) => quote.index === index)?.input, selected_offer_id: offerFor(modelIds[index]), candidates: [candidate(index)] },
      events: [{ kind: "accepted", at: new Date(start).toISOString() }, { kind: "provider_completed", at: new Date(start + 1000 + index * 500).toISOString() }],
      upstream: { result_expires_at: deadlines(), reported_usd_nanos: index === 0 ? "42000000" : undefined },
    };
  }
  await page.route(url => url.pathname === "/v1/requests", (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { requests: [...admitted].map(receipt), next_after: null } });
    const input = route.request().postDataJSON();
    const index = modelIds.indexOf(input.input.model);
    const key = route.request().headers()["idempotency-key"];
    expect(input).toEqual({ account_id: account, project_id: project, client_ref: client, app_ref: "playground-image-comparison", quote_id: quoteIds[index],
      pinned_offer_id: offerFor(modelIds[index]), input: quotes.find((slot) => slot.index === index)?.input, image_prompt: prompt });
    const first = !sends.some((send) => send.index === index);
    sends.push({ index, key, input });
    if (ambiguous && first && index !== 0) {
      if (index === 2) admitted.add(index);
      return route.fulfill({ status: 503, json: { error: { code: "unavailable", message: "The acknowledgement was interrupted." } } });
    }
    admitted.add(index);
    return route.fulfill({ status: 202, headers: { "TokenCraft-Request-Id": receipts[index] }, json: { id: receipts[index] } });
  });
  await page.route("**/v1/requests/receipt?*", (route) => {
    const key = route.request().headers()["idempotency-key"];
    lookups.push(key);
    const found = sends.find((send) => send.key === key);
    expect(new URL(route.request().url()).searchParams.get("project_id")).toBe(project);
    if (found && admitted.has(found.index)) return route.fulfill({ json: { id: receipts[found.index] } });
    return route.fulfill({ status: 404, headers: { "Access-Control-Expose-Headers": "TokenCraft-Receipt-Checked-At",
      "TokenCraft-Receipt-Checked-At": new Date().toISOString() }, json: {} });
  });
  for (const [index, id] of receipts.entries()) {
    await page.route(`**/v1/requests/${id}?*`, (route) => {
      const params = new URL(route.request().url()).searchParams;
      expect(params.get("project_id")).toBe(project);
      expect(params.get("account_id")).toBe(account);
      return route.fulfill({ json: receipt(index) });
    });
    await page.route(`**/v1/requests/${id}/result?*`, (route) => route.fulfill({ json: {
      request_id: id, expires_at: deadlines(), result: { images: [{ url: "https://untrusted.example.test/image",
        content_type: contentType, width: 1, height: 1, artifact: { slot: 0, byte_length: bytes.length, sha256: checksum } }] },
    } }));
    await page.route(`**/v1/requests/${id}/artifacts/0?*`, (route) => route.fulfill({ body: bytes, contentType,
      headers: { "Access-Control-Expose-Headers": "X-TokenCraft-Content-Sha256", "X-TokenCraft-Content-Sha256": checksum } }));
  }
  return { quotes, sends, lookups, externals: () => external, expiresAt: (value: number) => { expiration = value; } };
}

async function openListbox(trigger: Locator) {
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  // A closing Select can retain its options while another Select opens.
  await expect(trigger).toHaveAttribute("aria-controls", /\S+/);
  const id = await trigger.getAttribute("aria-controls");
  const page = trigger.page();
  const listbox = page.getByRole("listbox").and(page.locator(`[id="${id}"]`));
  await expect(listbox).toBeVisible();
  return listbox;
}

async function selectOffer(page: Page, index: number, model: string) {
  const modelControl = page.getByRole("combobox", { name: `Image model ${index}` });
  const modelChoices = await openListbox(modelControl);
  await modelChoices.getByRole("option", { name: model.startsWith("recraft") ? /recraft/i : model, exact: true }).click();
  const offerControl = page.getByRole("combobox", { name: `Reviewed offer ${index}` });
  await expect(offerControl).toBeEnabled();
  const offerChoices = await openListbox(offerControl);
  const option = offerChoices.getByRole("option", { name: new RegExp(offerFor(model)) });
  await expect(option).toBeVisible();
  await expect(offerChoices.getByRole("option", { name: /unapproved/ })).toHaveCount(0);
  await option.click();
  await expect(offerControl).toContainText(offerFor(model));
}

test("image comparison reviews exact estimates and recovers each slot without resending confirmed requests", async ({ page }) => {
  await workspace(page);
  const mock = await fixture(page);
  await page.goto(path);
  await page.getByRole("textbox", { name: "Shared image prompt" }).fill(prompt);
  await page.getByRole("button", { name: "Add third image" }).click();
  for (const [index, model] of models.entries()) await selectOffer(page, index + 1, model);
  await page.getByRole("button", { name: "Review estimates" }).click();
  await expect(page.getByText(/Total estimate.*\$0.094000006/)).toBeVisible();
  expect(mock.quotes).toHaveLength(3);
  expect(mock.sends).toHaveLength(0);
  await page.getByRole("button", { name: "Generate 3 images" }).click();
  const first = page.getByRole("article", { name: `Image result for ${models[0]}` });
  const second = page.getByRole("article", { name: `Image result for ${models[1]}` });
  const third = page.getByRole("article", { name: `Image result for ${models[2]}` });
  await expect(first.getByText("Provider reported", { exact: true })).toBeVisible();
  await expect(first.getByText("$0.042", { exact: true })).toBeVisible();
  await expect(first.getByAltText("Generated image 1")).toBeVisible();
  await expect(second.getByRole("button", { name: "Recover receipt" })).toBeEnabled();
  await expect(third.getByText("The acknowledgement was interrupted.")).toBeVisible();
  const saved = await page.evaluate(() => Object.values(sessionStorage).join("\n"));
  expect(saved).not.toContain(prompt);
  for (const quoteId of quoteIds) expect(saved).not.toContain(quoteId);
  expect(saved).toContain(receipts[0]);
  await second.getByRole("button", { name: "Recover receipt" }).click();
  await second.getByRole("button", { name: "Retry same request" }).click();
  await expect(second.getByAltText("Generated image 1")).toBeVisible();
  const secondSends = mock.sends.filter((slot) => slot.index === 1);
  expect(secondSends).toHaveLength(2);
  expect(secondSends[0]).toEqual(secondSends[1]);
  await page.reload();
  await third.getByRole("button", { name: "Recover receipt" }).click();
  await expect(third.getByAltText("Generated image 1")).toBeVisible();
  await expect(third.getByRole("link", { name: "Open request receipt" })).toHaveAttribute("href", new RegExp(receipts[2]));
  expect(mock.lookups).toEqual([secondSends[0].key, mock.sends.find((slot) => slot.index === 2)?.key]);
  expect(mock.sends.map(({ index }) => index).sort()).toEqual([0, 1, 1, 2]);
  expect(mock.externals()).toBe(0);
  await page.getByRole("button", { name: "Open in Media comparison" }).click();
  await expect(page).toHaveURL(new RegExp(`requests/media\\?project_id=${project}`));
  await expect(page.getByRole("article", { name: `Media run ${models[2]}` })).toBeVisible();
});

test("image comparison offers common Recraft SVG with download-only results", async ({ page }) => {
  await workspace(page);
  const vectorModels = ["recraft-v41-vector", "fixture-vector"];
  const mock = await fixture(page, "svg", vectorModels, false);
  await page.goto(path);
  await page.getByRole("textbox", { name: "Shared image prompt" }).fill(prompt);
  for (const [index, model] of vectorModels.entries()) await selectOffer(page, index + 1, model);
  await expect(page.getByRole("combobox", { name: "Shared image format" })).toHaveText("SVG (editable)");
  await page.getByRole("button", { name: "Review estimates" }).click();
  await page.getByRole("button", { name: "Generate 2 images" }).click();
  await expect(page.getByRole("button", { name: "Download SVG 1" })).toHaveCount(2);
  const downloaded = page.waitForEvent("download");
  await page.getByRole("article", { name: `Image result for ${vectorModels[0]}` }).getByRole("button", { name: "Download SVG 1" }).click();
  expect((await downloaded).suggestedFilename()).toBe("tokencraft-image.svg");
  await expect(page.getByAltText("Generated image 1")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Open in Media comparison" })).toHaveCount(0);
  expect(mock.externals()).toBe(0);
  const projectChoices = await openListbox(page.getByRole("combobox", { name: "Project", exact: true }));
  await projectChoices.getByRole("option", { name: /Other studio/ }).click();
  await expect(page.getByText("This project needs two eligible image models to compare.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Open request receipt" })).toHaveCount(0);
});

test("an expired image estimate requires fresh review before generation", async ({ page }) => {
  await page.clock.install();
  await workspace(page);
  const comparisonModels = models.slice(0, 2);
  const mock = await fixture(page, "png", comparisonModels, false);
  mock.expiresAt(Date.now() + 60_000);
  await page.goto(path);
  await page.getByRole("textbox", { name: "Shared image prompt" }).fill(prompt);
  for (const [index, model] of comparisonModels.entries()) await selectOffer(page, index + 1, model);
  await page.getByRole("button", { name: "Review estimates" }).click();
  const generate = page.getByRole("button", { name: "Generate 2 images" });
  await expect(generate).toBeEnabled();
  await page.clock.fastForward(120_000);
  await expect(page.getByRole("status").filter({ hasText: "At least one estimate expired" })).toBeVisible();
  await expect(generate).toBeDisabled();
  expect(mock.sends).toHaveLength(0);
});
