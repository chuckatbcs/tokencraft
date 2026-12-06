import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import type { ExtractionInput } from "../src/surfaces/playground/extractionsApi";

const account = "acct_studio";
const project = "proj_studio";
const client = "studio:documents";
const id = "req_01m881w0c8np13xfvetqsbk8m0";
const pdf = "asset_01m881w0c8np13xfvetqsbk8m1";
const scope = `account_id=${account}&project_id=${project}`;
const path = `/playground?${scope}&playground_mode=extraction`;
const receipt = { id, project_id: project, status_url: `/v1/requests/${id}?${scope}`,
  extraction_url: `/v1/extractions/${id}?${scope}&client_ref=${client}` };
const model = "fixture-extractor";
const textModel = "fixture-text-extractor";
const source = "🧾 Synthetic invoice for café. Zero units, no settlement, and absent invoice date.";

function checkScope(url: string) {
  const params = new URL(url).searchParams;
  expect(params.get("account_id")).toBe(account);
  expect(params.get("project_id")).toBe(project);
  return params;
}

async function workspace(page: Page, role = "developer") {
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Unavailable in this fixture" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: { user: { id: "fixture-user", email: "owner@example.test", display_name: "Studio Operator", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role: "owner" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [{ id: project, name: "Studio", role, is_default: true, client_ref: client }] }));
  await page.route("**/v1/catalog/models/scoped?*", (route) => {
    const params = checkScope(route.request().url());
    if (params.has("operation")) expect(params.get("features")).toBe("structured_output");
    return route.fulfill({ json: { models: [
      { id: model, text: true, image: false, aspect_ratios: [], capabilities: [{ kind: "chat", features: ["structured_output", "text_output"], output: { formats: ["json"] },
        inputs: { document: { media_types: ["application/pdf"], min_count: 0, max_count: 2, max_bytes: 12_000 } },
      }] },
      { id: textModel, text: true, image: false, aspect_ratios: [], capabilities: [
        { kind: "chat", features: ["structured_output", "text_output"], output: { formats: ["json"] } },
      ] },
      { id: "fixture-plain-text", text: true, image: false, aspect_ratios: [], capabilities: [{ kind: "chat", features: ["text_output"], output: {} }] },
      { id: "zero-rated", text: true, image: false, aspect_ratios: [], capabilities: [{ kind: "chat", features: ["structured_output", "text_output"], output: {} }] },
    ] } });
  });
}

async function addField(page: Page, index: number, name: string, type: string, itemType?: string) {
  if (index > 1) await page.getByRole("button", { name: "Add field" }).click();
  await page.getByRole("textbox", { name: `Field ${index} name` }).fill(name);
  await chooseFieldType(page, `Field ${index} type`, type);
  if (itemType) {
    await chooseFieldType(page, `Field ${index} list item type`, itemType);
  }
}

async function chooseFieldType(page: Page, label: string, option: string) {
  const trigger = page.getByRole("combobox", { name: label, exact: true });
  await trigger.click();
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(trigger).toHaveAttribute("aria-controls", /.+/);
  const listId = await trigger.getAttribute("aria-controls");
  // A prior field's list can still be closing when the next field opens.
  await page.locator(`[id=${JSON.stringify(listId)}]`).getByRole("option", { name: option, exact: true }).click();
}

test("Extraction reviews typed fields, preserves the throttled key, and exports exact retained JSON", async ({ page }) => {
  await workspace(page);
  await page.setViewportSize({ width: 360, height: 840 });
  const writes: { key: string; body: ExtractionInput }[] = [];
  const fields = { units: { type: "integer" }, settled: { type: "boolean" }, date: { type: "date" }, items: { type: "list", items: "text" },
    conversion: { type: "number" } };
  const excerpt = "Zero units";
  const start = Array.from(source.slice(0, source.indexOf(excerpt))).length;
  const end = start + excerpt.length;
  const document = JSON.stringify({ id, project_id: project, status_url: receipt.status_url, status: "succeeded", model, provider: "self_hosted",
    fields, values: { units: 0, settled: false, date: null, items: [], conversion: "EXACT_NUMBER" },
    source_evidence: { units: { start, end, excerpt }, settled: null, date: null, items: [], conversion: null },
    cost_state: "provider_reported", estimated_usd_nanos: "10000000", provider_reported_usd_nanos: "1200000",
  }).replace('"EXACT_NUMBER"', "1.0000000000000001");
  await page.route("**/v1/extractions?*", (route) => {
    const request = route.request();
    checkScope(request.url());
    writes.push({ key: request.headers()["idempotency-key"], body: request.postDataJSON() });
    return writes.length === 1
      ? route.fulfill({ status: 429, headers: { "Retry-After": "1" }, json: { error: { code: "rate_limited", message: "Extraction admission is throttled." } } })
      : route.fulfill({ status: 202, headers: { Location: receipt.extraction_url, "TokenCraft-Request-Id": id }, json: receipt });
  });
  await page.route(`**/v1/extractions/${id}?*`, (route) => {
    expect(checkScope(route.request().url()).get("client_ref")).toBe(client);
    return route.fulfill({ body: document, contentType: "application/json" });
  });

  await page.goto(path);
  await page.getByRole("textbox", { name: "Source text" }).fill(source);
  await page.getByRole("checkbox", { name: "Include verified source excerpts" }).check();
  await expect(page.getByRole("combobox", { name: "Extraction model" }).locator('option[value="zero-rated"]')).toHaveCount(0);
  await addField(page, 1, "units", "Integer");
  await page.getByRole("textbox", { name: "Field 1 instructions" }).fill("Count the invoice’s listed units.");
  await addField(page, 2, "settled", "Boolean");
  await addField(page, 3, "date", "Date");
  await addField(page, 4, "items", "List", "Text");
  await addField(page, 5, "conversion", "Number");
  await page.getByRole("textbox", { name: "Maximum estimated cost (USD)" }).fill("0.01");
  await page.getByRole("button", { name: "Review extraction" }).click();
  const reviewed = page.getByRole("textbox", { name: "Reviewed extraction JSON" });
  await expect(reviewed).toBeVisible();
  const body = JSON.parse(await reviewed.inputValue());
  expect(body).toEqual({ model, input: source, source_evidence: true, fields: { ...fields, units: { type: "integer", instructions: "Count the invoice’s listed units." } },
    client_ref: client, max_output_tokens: 512, max_total_usd_nanos: 10_000_000, app_ref: "playground-extractions",
  });
  expect(writes).toHaveLength(0);
  await page.getByRole("button", { name: "Submit extraction" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Extraction admission is throttled." })).toBeVisible();
  await page.getByRole("button", { name: "Retry original extraction" }).click();
  await expect(page.getByText("No value established")).toBeVisible();
  await expect(page.getByText("Empty list")).toBeVisible();
  await expect(page.getByText("false", { exact: true })).toBeVisible();
  await expect(page.getByText("0", { exact: true })).toBeVisible();
  await expect(page.getByText(excerpt, { exact: true })).toBeVisible();
  await expect(page.getByText(`Unicode offsets [${start}, ${end})`, { exact: true })).toBeVisible();
  await expect(page.getByText("$0.0012", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open request receipt" })).toHaveAttribute("href", `/dashboard/${account}/requests?project_id=${project}&request_id=${id}`);
  expect(writes[0].key).toBeTruthy();
  expect(writes).toEqual([{ key: writes[0].key, body }, { key: writes[0].key, body }]);
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download result JSON" }).click()]);
  expect(download.suggestedFilename()).toBe(`tokencraft-extraction-${id}.json`);
  expect(await readFile(await download.path(), "utf8")).toBe(document);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("Extraction uploads a scoped PDF and recovers the interrupted receipt without storing document content", async ({ page }) => {
  await workspace(page);
  const bytes = Buffer.from("%PDF-1.4\nsynthetic fixture\n%%EOF", "utf8");
  let uploads = 0;
  let writes = 0;
  let key = "";
  let expired = false;
  await page.route("**/v1/assets?*", (route) => {
    const request = route.request();
    checkScope(request.url());
    expect(request.headers()["x-tokencraft-client-ref"]).toBe(client);
    expect(request.headers()["content-type"]).toBe("application/pdf");
    expect(request.postDataBuffer()).toEqual(bytes);
    uploads++;
    return route.fulfill({ status: 201, json: { id: pdf, content_type: "application/pdf", byte_length: bytes.length,
      sha256: request.headers()["x-tokencraft-content-sha256"], expires_at: new Date(Date.now() + 120_000).toISOString(),
    } });
  });
  await page.route("**/v1/extractions?*", (route) => {
    checkScope(route.request().url());
    key = route.request().headers()["idempotency-key"];
    writes++;
    expect(route.request().postDataJSON()).toEqual({ model, fields: { invoice_date: { type: "date" } },
      assets: [{ kind: "document", source: { type: "upload", id: pdf } }], max_output_tokens: 512, max_total_usd_nanos: 10_000_000,
      client_ref: client, app_ref: "playground-extractions",
    });
    return route.fulfill({ status: 503, json: { error: { code: "busy", message: "Extraction receipt interrupted." } } });
  });
  await page.route("**/v1/requests/receipt?*", (route) => {
    expect(route.request().headers()["idempotency-key"]).toBe(key);
    checkScope(route.request().url());
    return route.fulfill({ json: receipt });
  });
  await page.route(`**/v1/extractions/${id}?*`, (route) => expired
    ? route.fulfill({ status: 410, json: { error: { code: "extraction_result_unavailable", message: "Expired." } } })
    : route.fulfill({ json: { ...receipt, model, status: "succeeded", provider: "self_hosted", cost_state: "estimated",
      fields: { invoice_date: { type: "date" } }, values: { invoice_date: "2026-12-01" },
    } }));
  await page.goto(path);
  await page.getByLabel("Image or PDF").setInputFiles({ name: "synthetic-studio-invoice.pdf", mimeType: "application/pdf", buffer: bytes });
  expect(uploads).toBe(0);
  await page.getByRole("button", { name: "Upload attachment" }).click();
  await expect(page.getByText("Uploaded to this project.")).toBeVisible();
  await expect(page.getByRole("combobox", { name: "PDF handling for synthetic-studio-invoice.pdf" })).toHaveText("Provider PDF");
  await addField(page, 1, "invoice_date", "Date");
  await page.getByRole("textbox", { name: "Maximum estimated cost (USD)" }).fill("0.01");
  await page.getByRole("button", { name: "Review extraction" }).click();
  await page.getByRole("button", { name: "Submit extraction" }).click();
  await expect(page.getByText("Extraction receipt interrupted.")).toBeVisible();
  const stored = await page.evaluate(() => [...Object.values(sessionStorage), ...Object.values(localStorage)].join("\n"));
  expect(stored).toContain(key);
  expect(stored).not.toContain(pdf);
  expect(stored).not.toContain("synthetic-studio-invoice.pdf");
  await page.reload();
  await page.getByRole("button", { name: "Recover extraction receipt" }).click();
  await expect(page.getByText("2026-12-01", { exact: true })).toBeVisible();
  expect(writes).toBe(1);
  expect(uploads).toBe(1);
  expired = true;
  await page.getByRole("button", { name: "Download result JSON" }).click();
  await expect(page.getByText("This extraction result is no longer retained.")).toBeVisible();
  await expect(page.getByText("2026-12-01", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Download result JSON" })).toHaveCount(0);
});

test("Extraction can choose local PDF text, OCR or provider handling without uploading again", async ({ page }) => {
  await workspace(page);
  const bytes = Buffer.from("%PDF-1.4\nsynthetic private document\n%%EOF");
  const filename = "private-text-source.pdf";
  const label = `PDF handling for ${filename}`;
  let uploads = 0;
  const writes: { key: string; body: ExtractionInput }[] = [];
  await page.route("**/v1/assets?*", (route) => {
    const request = route.request();
    checkScope(request.url());
    expect(request.headers()["x-tokencraft-client-ref"]).toBe(client);
    expect(request.postDataBuffer()).toEqual(bytes);
    uploads++;
    return route.fulfill({ status: 201, json: { id: pdf, content_type: "application/pdf", byte_length: bytes.length,
      sha256: request.headers()["x-tokencraft-content-sha256"], expires_at: new Date(Date.now() + 120_000).toISOString(),
    } });
  });
  await page.route("**/v1/extractions?*", (route) => {
    const request = route.request();
    checkScope(request.url());
    writes.push({ key: request.headers()["idempotency-key"], body: request.postDataJSON() });
    return writes.length === 1
      ? route.fulfill({ status: 503, json: { error: { code: "pdf_text_disabled", message: "Local PDF text extraction is disabled." } } })
      : route.fulfill({ status: 202, headers: { Location: receipt.extraction_url, "TokenCraft-Request-Id": id }, json: receipt });
  });
  await page.route(`**/v1/extractions/${id}?*`, (route) =>
    route.fulfill({ json: { ...receipt, model, status: "running", provider: "self_hosted", cost_state: "estimated",
      fields: { title: { type: "text" } } } }));

  await page.goto(path);
  await chooseFieldType(page, "Extraction model", textModel);
  const handling = page.getByRole("combobox", { name: label });
  await expect(handling).toHaveCount(0);
  await page.getByLabel("Image or PDF").setInputFiles({ name: filename, mimeType: "application/pdf", buffer: bytes });
  await page.getByRole("button", { name: "Upload attachment" }).click();
  await expect(handling).toHaveText("Choose how to read this PDF");
  await addField(page, 1, "title", "Text");
  await page.getByRole("textbox", { name: "Maximum estimated cost (USD)" }).fill("0.01");
  await page.getByRole("button", { name: "Review extraction" }).click();
  await expect(page.getByText("Choose how to read each PDF before reviewing.")).toBeVisible();
  await chooseFieldType(page, label, "Local PDF text");
  await page.getByRole("button", { name: "Review extraction" }).click();
  const review = page.getByRole("textbox", { name: "Reviewed extraction JSON" });
  const local = JSON.parse(await review.inputValue()) as ExtractionInput;
  expect(local).toEqual({ model: textModel, fields: { title: { type: "text" } },
    assets: [{ kind: "document", source: { type: "pdf_text", id: pdf } }],
    max_output_tokens: 512, max_total_usd_nanos: 10_000_000, client_ref: client, app_ref: "playground-extractions",
  });
  await page.getByRole("button", { name: "Submit extraction" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Local PDF text extraction is disabled." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry original extraction" })).toHaveCount(0);
  await chooseFieldType(page, label, "Local OCR (scanned PDF)");
  await page.getByRole("button", { name: "Review extraction" }).click();
  const ocr = JSON.parse(await review.inputValue()) as ExtractionInput;
  expect(ocr).toEqual({ ...local, assets: [{ kind: "document", source: { type: "pdf_ocr", id: pdf } }] });
  await page.getByRole("button", { name: "Back to input" }).click();
  await chooseFieldType(page, "Extraction model", model);
  await chooseFieldType(page, label, "Provider PDF");
  await page.getByRole("button", { name: "Review extraction" }).click();
  const binary = JSON.parse(await review.inputValue()) as ExtractionInput;
  expect(binary).toEqual({ ...local, model, assets: [{ kind: "document", source: { type: "upload", id: pdf } }] });
  await page.getByRole("button", { name: "Submit extraction" }).click();
  await expect(page.getByRole("link", { name: "Open request receipt" })).toBeVisible();
  expect(uploads).toBe(1);
  expect(writes.map(({ body }) => body)).toEqual([local, binary]);
  expect(writes[0].key).not.toBe(writes[1].key);
});

test("Extraction is unavailable to a scoped client viewer", async ({ page }) => {
  await workspace(page, "client_viewer");
  await page.goto(`${path}&extraction_request=${id}`);
  await expect(page.getByText("Your client viewer role can inspect requests for this client.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Extraction", exact: true })).toHaveCount(0);
});
