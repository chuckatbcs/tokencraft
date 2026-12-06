import { expect, test, type Page } from "@playwright/test";

const scope = { account_id: "acct_studio", project_id: "proj_studio" };
const scopeQuery = new URLSearchParams(scope).toString();
const id = "req_01m881w0c8np13xfvetqsbk8m0";
const statusUrl = `/v1/requests/${id}`;
const path = `/playground?${scopeQuery}&playground_mode=retrieval`;
const receipt = { id, project_id: scope.project_id, status_url: statusUrl };
const quoteId = "sealed-retrieval-quote";
const rankingInput = { model: "fixture-reranker", workload: { kind: "inference", operation: "rerank", units: 3, results: 2 },
  operation: { kind: "rerank", output: { format: "json" } }, max_total_usd_nanos: 10_000_000 };
const scopedQuote = (input: unknown) => ({ id: quoteId, input, currency: "USD", catalog_revision: "fixture-catalog", expires_at: future(),
  selected_offer_id: "fixture-offer", candidates: [{ offer_id: "fixture-offer", provider: "self_hosted", reason: "eligible",
    estimated_usd_nanos: 3_000_000, catalog_rate_status: "verified" }],
});
const future = () => new Date(Date.now() + 120_000).toISOString();

function checkScope(url: string) {
  const params = new URL(url).searchParams;
  expect(params.get("account_id")).toBe(scope.account_id);
  expect(params.get("project_id")).toBe(scope.project_id);
  return params;
}

async function mockWorkspace(page: Page, clientRef: string | null = null, role = "developer") {
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Unavailable in this fixture" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: { user: { id: "fixture-owner", email: "owner@example.test", display_name: "Studio Operator", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: scope.account_id, business_name: "Studio", role: "owner" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: scope.project_id, name: "Studio", role, is_default: true, client_ref: clientRef },
  ] }));
  await page.route("**/v1/catalog/models/scoped?*", (route) => {
    const params = checkScope(route.request().url());
    const operation = params.get("operation");
    expect(params.get("output_modalities")).toBe(operation === "web_search" || operation === "web_fetch" ? null : operation);
    return route.fulfill({ json: { models: [
      { id: "fixture-reranker", text: false, image: false, aspect_ratios: [], capabilities: [{ kind: "rerank" }] },
      { id: "fixture-vectorizer", text: false, image: false, aspect_ratios: [], capabilities: [{ kind: "embeddings" }] },
      { id: "fixture-web", text: false, image: false, aspect_ratios: [], capabilities: [{ kind: "web_search" }] },
      { id: "fixture-fetch", text: false, image: false, aspect_ratios: [], capabilities: [{ kind: "web_fetch" }] },
      { id: "image-only", text: false, image: true, aspect_ratios: ["1:1"] },
    ] } });
  });
}

test("Web search reviews one exact connector before displaying its scoped citations", async ({ page }) => {
  const client = "search:client";
  await mockWorkspace(page, client);
  const model = "fixture-web";
  const offer = "web-offer";
  let sends = 0;
  const input = { model, workload: { kind: "inference", operation: "web_search", units: 1, results: 3 },
    operation: { kind: "web_search", output: { format: "json" } }, max_total_usd_nanos: 10_000_000 };
  const query = "How do I inspect a fixture result?";
  const expectedBody = { model, pinned_offer_id: offer, quote_id: quoteId, max_total_usd_nanos: 10_000_000,
    input: { type: "web_search", query, max_results: 3, include_domains: ["docs.example.com"] } };
  await page.route(`**/v1/catalog/models/${model}/offers?*`, (route) => {
    checkScope(route.request().url());
    return route.fulfill({ json: { model, offers: [
      { id: offer, provider: "exa", fixture: false, capabilities: [{ kind: "web_search" }] },
      { id: "irrelevant", provider: "self_hosted", fixture: false, capabilities: [{ kind: "rerank" }] },
    ] } });
  });
  await page.route("**/v1/quotes/scoped?*", (route) => {
    const params = checkScope(route.request().url());
    expect(params.get("client_ref")).toBe(client);
    expect(params.get("pinned_offer_id")).toBe(offer);
    expect(route.request().postDataJSON()).toEqual(input);
    const quoted = scopedQuote(input);
    return route.fulfill({ json: { ...quoted, selected_offer_id: offer, pinned_offer_id: offer,
      candidates: [{ ...quoted.candidates[0], offer_id: offer, provider: "exa" }] } });
  });
  await page.route("**/v1/inference?*", (route) => {
    checkScope(route.request().url());
    expect(route.request().headers()["x-tokencraft-client-ref"]).toBe(client);
    expect(route.request().postDataJSON()).toEqual(expectedBody);
    sends++;
    return route.fulfill({ status: 202, json: receipt });
  });
  const url = "https://docs.example.com/receipts";
  await mockRun(page, input, { type: "web_search", results: [
    { url, title: "Fixture receipts", highlights: ["Use the scoped receipt to inspect the retained result."] },
  ] }, client);

  await page.goto(`/playground?account_id=${scope.account_id}&project_id=${scope.project_id}&playground_mode=retrieval`);
  await page.getByRole("button", { name: "Web search", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Reviewed offer" })).toContainText(offer);
  await page.getByLabel("Query", { exact: true }).fill(query);
  await page.getByLabel("Include domains (optional)").fill("Docs.Example.com");
  await page.getByLabel("Maximum results").fill("3");
  await page.getByLabel("Maximum estimated cost (USD)").fill("0.01");
  await page.getByRole("button", { name: "Review quote" }).click();
  await expect(page.getByText("1 search request")).toBeVisible();
  expect(sends).toBe(0);
  await page.getByRole("button", { name: "Submit retrieval" }).click();
  const sources = page.getByRole("list", { name: "Search sources" });
  await expect(sources.getByRole("link", { name: "Fixture receipts" })).toHaveAttribute("href", url);
  await expect(sources.getByRole("link", { name: "Fixture receipts" })).toHaveAttribute("rel", "noopener noreferrer");
  await expect(sources.getByText(/Use the scoped receipt/)).toBeVisible();
  expect(sends).toBe(1);
});

test("Web fetch reviews an exact public page and displays retained text as plain text", async ({ page }) => {
  const client = "fetch:client";
  const model = "fixture-fetch";
  const offer = "fetch-connector";
  const url = "https://docs.example.com/receipt-guide";
  const text = "A cached paragraph.\n<img src=\"https://outside.example.org/image.png\">";
  const input = { model, workload: { kind: "inference", operation: "web_fetch", units: 1, results: 1 },
    operation: { kind: "web_fetch", output: { format: "json" } } };
  let reviewed = 0;
  await mockWorkspace(page, client);
  await page.route(`**/v1/catalog/models/${model}/offers?*`, (route) => {
    checkScope(route.request().url());
    return route.fulfill({ json: { model, offers: [
      { id: offer, provider: "exa", fixture: false, capabilities: [{ kind: "web_fetch" }] },
      { id: "web-search-offer", provider: "exa", fixture: false, capabilities: [{ kind: "web_search" }] },
    ] } });
  });
  await page.route("**/v1/quotes/scoped?*", (route) => {
    const params = checkScope(route.request().url());
    expect(params.get("pinned_offer_id")).toBe(offer);
    expect(params.get("client_ref")).toBe(client);
    expect(route.request().postDataJSON()).toEqual(input);
    reviewed++;
    const quote = scopedQuote(input);
    return route.fulfill({ json: { ...quote, selected_offer_id: offer, pinned_offer_id: offer,
      candidates: [{ ...quote.candidates[0], offer_id: offer, provider: "exa" }] } });
  });
  await page.route("**/v1/inference?*", (route) => {
    checkScope(route.request().url());
    expect(route.request().headers()["x-tokencraft-client-ref"]).toBe(client);
    expect(route.request().postDataJSON()).toEqual({ model, pinned_offer_id: offer, quote_id: quoteId,
      input: { type: "web_fetch", url } });
    return route.fulfill({ status: 202, json: receipt });
  });
  await mockRun(page, input, { type: "web_fetch", page: { source: "cached", url, title: "Receipt guide", text, truncated: true } }, client);

  await page.goto(path);
  await page.getByRole("button", { name: "Web fetch", exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Reviewed offer" })).toContainText(offer);
  await page.getByRole("textbox", { name: "Public page URL" }).fill(`${url}?token=fixture`);
  await page.getByRole("button", { name: "Review quote" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "public HTTPS URL" })).toBeVisible();
  expect(reviewed).toBe(0);
  await page.getByRole("textbox", { name: "Public page URL" }).fill(url);
  await page.getByRole("button", { name: "Review quote" }).click();
  await expect(page.getByText("1 fetch request")).toBeVisible();
  await page.getByRole("button", { name: "Submit retrieval" }).click();
  const cached = page.getByRole("region", { name: "Cached page" });
  await expect(cached.getByRole("link", { name: "Receipt guide" })).toHaveAttribute("href", url);
  await expect(cached.getByText(/A cached paragraph/)).toBeVisible();
  await expect(cached.getByText(/Cached text excerpt/)).toBeVisible();
  await expect(cached.getByRole("img")).toHaveCount(0);
});

async function mockRun(page: Page, input: unknown, output: unknown, clientRef: string | null = null, expiresAt = future()) {
  await page.route(`**${statusUrl}?*`, (route) => {
    checkScope(route.request().url());
    expect(route.request().headers()["x-tokencraft-client-ref"]).toBe(clientRef ?? undefined);
    return route.fulfill({ json: { id, project_id: scope.project_id, client_ref: clientRef, status: "succeeded", provider: "self_hosted",
      cost_state: "provider_reported", quote: scopedQuote(input), upstream: { reported_usd_nanos: "1200000" },
    } });
  });
  await page.route(`**${statusUrl}/result?*`, (route) => {
    checkScope(route.request().url());
    expect(route.request().headers()["x-tokencraft-client-ref"]).toBe(clientRef ?? undefined);
    return route.fulfill({ json: { expires_at: expiresAt, result: { inference: output } } });
  });
}

test("Retrieval stages an image and reviews its scoped ordinal before reranking", async ({ page }) => {
  const client = "retrieval:images";
  const model = "fixture-visual-reranker";
  const source = { type: "upload", id: "asset_01m881w0c8np13xfvetqsbk8m1" };
  const bytes = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aAJ0AAAAASUVORK5CYII=", "base64");
  const caption = "Photo of the garden";
  const query = "Find the garden.";
  const input = { model, workload: { kind: "inference", operation: "rerank", units: 2, results: 2 },
    operation: { kind: "rerank", output: { format: "json" }, features: ["rerank_images"],
      assets: [{ kind: "reference_image", source }] } };
  await mockWorkspace(page, client);
  await page.route("**/v1/catalog/models/scoped?*", (route) => {
    checkScope(route.request().url());
    return route.fulfill({ json: { models: [{ id: model, text: false, image: false, aspect_ratios: [],
      capabilities: [{ kind: "rerank", features: ["rerank_images"], inputs: {
        reference_image: { media_types: ["image/png"], min_count: 0, max_count: 2, max_bytes: 4096 },
      } }],
    }] } });
  });
  await page.route("**/v1/assets?*", (route) => {
    const request = route.request();
    checkScope(request.url());
    expect(request.headers()["x-tokencraft-client-ref"]).toBe(client);
    expect(request.postDataBuffer()).toEqual(bytes);
    return route.fulfill({ status: 201, json: { id: source.id, content_type: "image/png", byte_length: bytes.length,
      sha256: request.headers()["x-tokencraft-content-sha256"], expires_at: future(), image_width: 1, image_height: 1 } });
  });
  await page.route("**/v1/quotes/scoped?*", (route) => {
    expect(checkScope(route.request().url()).get("client_ref")).toBe(client);
    expect(route.request().postDataJSON()).toEqual(input);
    return route.fulfill({ json: scopedQuote(input) });
  });
  await page.route("**/v1/inference?*", (route) => {
    expect(route.request().headers()["x-tokencraft-client-ref"]).toBe(client);
    expect(route.request().postDataJSON()).toEqual({ model, quote_id: quoteId,
      input: { type: "rerank", query, documents: ["Opening hours", { image: source, text: caption }], top_n: 2 } });
    return route.fulfill({ status: 202, headers: { "TokenCraft-Request-Id": id, Location: statusUrl }, json: receipt });
  });
  await mockRun(page, input, { type: "rerank", ranking: [{ index: 1, score: 0.9 }, { index: 0, score: 0.3 }] }, client);
  await page.goto(path);
  await page.getByRole("textbox", { name: "Query", exact: true }).fill(query);
  await page.getByRole("textbox", { name: "Passages", exact: true }).fill("Opening hours");
  await page.getByLabel("Image file").setInputFiles({ name: "garden.png", mimeType: "image/png", buffer: bytes });
  await page.getByRole("button", { name: "Upload image" }).click();
  await page.getByRole("textbox", { name: "Caption for image 1" }).fill(caption);
  await page.getByRole("button", { name: "Review quote" }).click();
  await expect(page.getByText("2 documents", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Submit retrieval" }).click();
  const rows = page.getByRole("list", { name: "Provider-ranked documents" }).getByRole("listitem");
  await expect(rows.first()).toContainText("1. Image document 2");
  await expect(rows.first()).toContainText(caption);
});

test("Retrieval reviews a scoped rerank estimate and retries the same admission before showing provider order", async ({ page }) => {
  const client = "search:client";
  await mockWorkspace(page, client);
  await page.setViewportSize({ width: 360, height: 800 });
  const documents = ["The garden opens at six.", "The cafe opens at eight.", "The bookstore opens at nine."];
  const query = "When does the cafe open?";
  const writes: { key: string; body: unknown }[] = [];
  await page.route("**/v1/quotes/scoped?*", (route) => {
    expect(checkScope(route.request().url()).get("client_ref")).toBe(client);
    expect(route.request().postDataJSON()).toEqual(rankingInput);
    return route.fulfill({ json: scopedQuote(rankingInput) });
  });
  await page.route("**/v1/inference?*", (route) => {
    const request = route.request();
    checkScope(request.url());
    expect(request.headers()["x-tokencraft-client-ref"]).toBe(client);
    expect(request.headers()["x-tokencraft-app-ref"]).toBe("playground-retrieval");
    writes.push({ key: request.headers()["idempotency-key"], body: request.postDataJSON() });
    return writes.length === 1
      ? route.fulfill({ status: 429, headers: { "Retry-After": "1" }, json: { error: { code: "rate_limited", message: "Slow down retrieval admissions." } } })
      : route.fulfill({ status: 202, headers: { "TokenCraft-Request-Id": id, Location: statusUrl }, json: receipt });
  });
  await mockRun(page, rankingInput, { type: "rerank", ranking: [{ index: 1, score: 0.92 }, { index: 0, score: -0.21 }] }, client);
  await page.goto(path);
  await page.getByRole("textbox", { name: "Query", exact: true }).fill(query);
  await page.getByRole("textbox", { name: "Passages", exact: true }).fill(documents.join("\n"));
  await page.getByRole("spinbutton", { name: "Top N" }).fill("2");
  await page.getByRole("textbox", { name: "Maximum estimated cost (USD)" }).fill("0.01");
  await page.getByRole("button", { name: "Review quote" }).click();
  await expect(page.getByText("Verified catalog rate")).toBeVisible();
  await expect(page.getByText("$0.003", { exact: true })).toBeVisible();
  await page.getByText("Exact request JSON").click();
  await expect(page.getByText(/\"top_n\": 2/)).toBeVisible();
  expect(writes).toHaveLength(0);
  await page.getByRole("button", { name: "Submit retrieval" }).click();
  await expect(page.getByRole("alert")).toContainText("Slow down retrieval admissions.");
  await page.getByRole("button", { name: "Retry original retrieval" }).click();
  const rows = page.getByRole("list", { name: "Provider-ranked passages" }).getByRole("listitem");
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("1. Passage 2");
  await expect(rows.first()).toContainText(documents[1]);
  await expect(rows.last()).toContainText("-0.21");
  await expect(page.getByText("$0.0012", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open request receipt" })).toHaveAttribute("href", `/dashboard/${scope.account_id}/requests?project_id=${scope.project_id}&request_id=${id}`);
  await expect(page).toHaveURL(new RegExp(`retrieval_request=${id}$`));
  expect(writes[0].key).toBeTruthy();
  const body = { model: rankingInput.model, input: { type: "rerank", query, documents, top_n: 2 }, quote_id: quoteId, max_total_usd_nanos: 10_000_000 };
  expect(writes).toEqual([{ key: writes[0].key, body }, { key: writes[0].key, body }]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("Retrieval recovers a vector request on reload and computes similarity from retained vectors", async ({ page }) => {
  await mockWorkspace(page);
  const passages = ["café", "minute"];
  const query = "find";
  const input = { model: "fixture-vectorizer", workload: { kind: "inference", operation: "embeddings", units: 15, results: 3, dimensions: 2 },
    operation: { kind: "embeddings", output: { format: "json" } } };
  const output = { type: "embeddings", embeddings: [[1, 0], [0, 1], [1, 0]], usage: { prompt_tokens: 0, total_tokens: 0 } };
  let key = "";
  let writes = 0;
  await page.route("**/v1/quotes/scoped?*", (route) => {
    checkScope(route.request().url());
    expect(route.request().postDataJSON()).toEqual(input);
    return route.fulfill({ json: scopedQuote(input) });
  });
  await page.route("**/v1/inference?*", (route) => {
    checkScope(route.request().url());
    writes += 1;
    key = route.request().headers()["idempotency-key"];
    expect(route.request().postDataJSON()).toEqual({ model: input.model, input: { type: "embeddings", input: [query, ...passages], dimensions: 2 }, quote_id: quoteId });
    return route.fulfill({ status: 503, json: { error: { code: "busy", message: "Receipt response interrupted." } } });
  });
  await page.route("**/v1/requests/receipt?*", (route) => {
    checkScope(route.request().url());
    expect(route.request().headers()["idempotency-key"]).toBe(key);
    return route.fulfill({ json: { ...receipt, status_url: `${statusUrl}?${scopeQuery}` } });
  });
  await mockRun(page, input, output);
  await page.goto(path);
  await page.getByRole("button", { name: "Embeddings", exact: true }).click();
  await page.getByRole("textbox", { name: "Query to embed (optional)" }).fill(query);
  await page.getByRole("combobox", { name: "Passage format" }).click();
  await page.getByRole("option", { name: "JSON array of strings" }).click();
  await page.getByRole("textbox", { name: "Passages", exact: true }).fill(JSON.stringify(passages));
  await page.getByRole("spinbutton", { name: "Dimensions" }).fill("2");
  await page.getByRole("button", { name: "Review quote" }).click();
  await expect(page.getByText("15 UTF-8 bytes")).toBeVisible();
  await page.getByRole("button", { name: "Submit retrieval" }).click();
  await expect(page.getByRole("alert")).toContainText("Receipt response interrupted.");
  const stored = await page.evaluate(() => [...Object.values(sessionStorage), ...Object.values(localStorage)].join("\n"));
  expect(key).toBeTruthy();
  expect(stored).toContain(key);
  expect(stored).not.toContain(passages[0]);
  await page.reload();
  await page.getByRole("button", { name: "Recover retrieval receipt" }).click();
  await expect(page.getByText("3 vectors · 2 dimensions")).toBeVisible();
  const similarities = page.getByRole("list", { name: "Cosine similarities" }).getByRole("listitem");
  await expect(similarities).toHaveText([/Vector 3\s*1/, /Vector 2\s*0/]);
  await expect(page.getByText("Provider-reported input tokens")).toBeVisible();
  const download = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download result JSON" }).click();
  expect((await download).suggestedFilename()).toBe(`tokencraft-embeddings-${id}.json`);
  expect(writes).toBe(1);
  await expect(page.getByRole("textbox", { name: "Passages", exact: true })).toHaveValue("");
});

test("Retrieval withholds expired output and downloads on reopened receipts", async ({ page }) => {
  await mockWorkspace(page);
  await mockRun(page, rankingInput, { type: "rerank", ranking: [{ index: 1, score: 0.92 }, { index: 0, score: -0.21 }] }, null,
    new Date(Date.now() - 1_000).toISOString());
  await page.goto(`${path}&retrieval_request=${id}`);
  await expect(page.getByText("The retained retrieval result expired.")).toBeVisible();
  await expect(page.getByRole("list", { name: "Provider-ranked passages" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Download result JSON" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Open request receipt" })).toBeVisible();
});

test("Retrieval cannot start for a project client viewer", async ({ page }) => {
  await mockWorkspace(page, "view-only", "client_viewer");
  await page.goto(`${path}&retrieval_request=${id}`);
  await expect(page.getByText("Your client viewer role can inspect requests for this client.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Retrieval", exact: true })).toHaveCount(0);
});
