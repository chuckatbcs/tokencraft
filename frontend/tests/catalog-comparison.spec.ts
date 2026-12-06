import { expect, test, type Page } from "@playwright/test";

const account = "acct_studio";
const project = "proj_studio";
const alpha = "openai_gpt_5";
const beta = "anthropic_claude_haiku_4_5";
const scope = `account_id=${account}&project_id=${project}`;

async function mockCatalogSession(page: Page, role: "admin" | "client_viewer") {
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Unavailable in this fixture" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-user", email: "studio@example.test", display_name: "Studio Operator", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role: "owner" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [{ id: project, name: "Studio", role, is_default: true, client_ref: null }] }));
}

test("Project catalog price sorting and pagination use server evidence for the selected scope", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await mockCatalogSession(page, "admin");
  const requests: URLSearchParams[] = [];
  const now = new Date().toISOString();
  const future = new Date(Date.now() + 600_000).toISOString();
  const base = { text: true, image: false, aspect_ratios: [] };
  const inexpensive = { ...base, id: alpha, resolved_model: "alpha_release", chat_price: {
    offer_id: "alpha-reviewed", provider: "self_hosted", service_tier: "default",
    usd_nanos_per_1000_input_tokens: 0, usd_nanos_per_1000_output_tokens: 1,
  } };
  const expensive = { ...base, id: beta, chat_price: {
    offer_id: "beta-reviewed", provider: "openrouter", service_tier: "priority",
    usd_nanos_per_1000_input_tokens: 1_000_000, usd_nanos_per_1000_output_tokens: 3_000_000,
    rate_evidence: { source_url: "https://prices.example.test/reviewed", observed_at: now, valid_until: future },
  } };
  const unknown = Array.from({ length: 19 }, (_, index) => ({ ...base, id: `unknown-${index.toString().padStart(2, "0")}` }));
  await page.route("**/v1/catalog/models/scoped?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    requests.push(params);
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    expect(params.get("operation")).toBe("chat");
    expect(params.get("output_modalities")).toBe("text");
    expect(params.get("limit")).toBe("20");
    const sorted = params.get("sort") === "pricing-high-to-low" ? [expensive, inexpensive] : [inexpensive, expensive];
    const filtered = params.get("q") || params.get("provider") ? [expensive] : [...sorted, ...unknown];
    const offset = Number(params.get("offset"));
    return route.fulfill({ json: { revision: "fixture-rates", total_count: filtered.length, price_sort_at: now,
      models: filtered.slice(offset, offset + 20) } });
  });
  await page.goto(`/compare?${scope}&view=project&catalog=prices`);
  const ranked = page.getByRole("list", { name: "Ranked model prices" });
  await expect(ranked.getByRole("heading").first()).toHaveText(alpha);
  await expect(ranked.getByRole("listitem").first()).toContainText("$0.0000005");
  await expect(ranked.getByRole("listitem").first()).toContainText("alpha-reviewed");
  await expect(ranked.getByRole("listitem").nth(1)).toContainText("Verified feed");
  await expect(ranked.getByRole("listitem").last()).toContainText("No current matching offer rate");
  await page.getByRole("combobox", { name: "Price order" }).click();
  await page.getByRole("option", { name: "Highest price first" }).click();
  await expect(ranked.getByRole("heading").first()).toHaveText(beta);
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(ranked.getByRole("heading")).toHaveText(["unknown-18"]);
  expect(requests.at(-1)?.get("offset")).toBe("20");
  await page.getByRole("searchbox", { name: "Model ID" }).fill("anthropic");
  await page.getByRole("textbox", { name: "Provider ID" }).fill("openrouter");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(ranked.getByRole("heading")).toHaveText([beta]);
  const filtered = requests.at(-1);
  expect([filtered?.get("offset"), filtered?.get("q"), filtered?.get("provider"), filtered?.get("sort")])
    .toEqual(["0", "anthropic", "openrouter", "pricing-high-to-low"]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("Project prices requests an exact processing region and declared retention on the same offer", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await mockCatalogSession(page, "admin");
  const requests: URLSearchParams[] = [];
  const base = { id: alpha, text: true, image: false, aspect_ratios: [] };
  const cheap = { offer_id: "alpha-unknown-handling", provider: "self_hosted", service_tier: "default",
    usd_nanos_per_1000_input_tokens: 1, usd_nanos_per_1000_output_tokens: 2 };
  const declared = { ...cheap, offer_id: "alpha-region-reviewed",
    usd_nanos_per_1000_input_tokens: 1_000_000, usd_nanos_per_1000_output_tokens: 2_000_000,
    data_handling: { processing_regions: ["eu-west-1"], retention_seconds: 0 } };
  await page.route("**/v1/catalog/models/scoped?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    requests.push(params);
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    const privacy = params.get("zdr");
    const models = privacy === "false" ? [] : [{ ...base, chat_price: privacy === "true" ? declared : cheap }];
    return route.fulfill({ json: { revision: "privacy-rates", total_count: models.length,
      price_sort_at: "2026-12-06T16:00:00Z", models } });
  });
  await page.goto(`/compare?${scope}&view=project&catalog=prices`);
  await expect(page.getByText("alpha-unknown-handling", { exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "Processing region" }).fill("eu-west-1");
  await page.getByRole("combobox", { name: "Upstream retention" }).click();
  await page.getByRole("option", { name: "Declared zero retention", exact: true }).click();
  await page.getByRole("button", { name: "Apply filters" }).click();
  const ranked = page.getByRole("list", { name: "Ranked model prices" });
  await expect(ranked).toContainText("eu-west-1 · Zero retention declared");
  await expect(ranked).toContainText("alpha-region-reviewed");
  await expect(ranked).toContainText("$1.5");
  await expect(ranked.getByText("All project offers", { exact: true })).toBeVisible();
  await expect(ranked.getByRole("link", { name: "Inspect offer data handling" })).toHaveAttribute("href", /offer=alpha-region-reviewed$/);
  expect(requests.at(-1)?.get("region")).toBe("eu-west-1");
  expect(requests.at(-1)?.get("zdr")).toBe("true");
  expect(requests.at(-1)?.get("offset")).toBe("0");
  await page.getByRole("combobox", { name: "Upstream retention" }).click();
  await page.getByRole("option", { name: "Declared retention above zero", exact: true }).click();
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page.getByText("No models match these filters.")).toBeVisible();
  expect(requests.at(-1)?.get("zdr")).toBe("false");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("Project prices filters by scoped reviewed model authors and family across pages", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await mockCatalogSession(page, "admin");
  const requests: URLSearchParams[] = [];
  const metadata = { author: "studio-labs", family: "studio-chat" };
  const row = { id: alpha, resolved_model: "alpha_release", model_metadata: metadata, text: true, image: false, aspect_ratios: [] };
  await page.route("**/v1/catalog/models/scoped?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    requests.push(params);
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    expect(params.get("provider")).toBe("self_hosted");
    expect(params.get("region")).toBe("eu-west");
    expect(params.get("zdr")).toBe("true");
    return route.fulfill({ json: { revision: "taxonomy", price_sort_at: "2026-12-06T16:00:00Z",
      total_count: params.has("model_authors") ? 1 : 21, models: [row] } });
  });
  await page.goto(`/compare?${scope}&view=project&catalog=prices&price_provider=self_hosted&price_region=eu-west&price_zdr=true&price_offset=20`);
  const ranked = page.getByRole("list", { name: "Ranked model prices" });
  await expect(ranked.getByRole("heading")).toHaveText([alpha]);
  await expect(ranked.getByRole("button", { name: "Author studio-labs" })).toBeVisible();
  expect(requests.at(-1)?.get("offset")).toBe("20");

  const authors = page.getByRole("textbox", { name: "Model authors", exact: true });
  await authors.fill("Studio Labs");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page.getByRole("alert")).toContainText("lowercase letters");
  expect(requests.at(-1)?.has("model_authors")).toBe(false);

  await authors.fill("studio-labs, another-lab");
  await page.getByRole("textbox", { name: "Model family", exact: true }).fill("studio-chat");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect.poll(() => requests.at(-1)?.get("model_authors")).toBe("studio-labs,another-lab");
  expect(requests.at(-1)?.get("arch")).toBe("studio-chat");
  expect(requests.at(-1)?.get("offset")).toBe("0");
  await ranked.getByRole("button", { name: "Author studio-labs" }).click();
  await expect(authors).toHaveValue("studio-labs");
  await expect.poll(() => requests.at(-1)?.get("model_authors")).toBe("studio-labs");
  await expect(page).toHaveURL(/price_authors=studio-labs&price_family=studio-chat/);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("Catalog Compare quotes an identical scoped workload per model and gates observed evidence", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await mockCatalogSession(page, "admin");
  const capability = { kind: "chat", features: ["text_output"], output: { formats: ["json"] } };
  const expiry = new Date(Date.now() + 180_000).toISOString();
  const past = new Date(Date.now() - 60_000).toISOString();
  const observed = new Date(Date.now() - 120_000).toISOString();
  const quotes: { model: string; workload: unknown; service_tier?: string }[] = [];
  const resolvedAlpha = "release_alpha_2026_12";

  function checkScope(url: URL) {
    expect(url.searchParams.get("account_id")).toBe(account);
    expect(url.searchParams.get("project_id")).toBe(project);
  }

  await page.route("**/v1/catalog/models/scoped?*", (route) => {
    checkScope(new URL(route.request().url()));
    return route.fulfill({ json: { revision: "catalog-1", models: [alpha, beta, "text-third"].map((id) => ({
      id, text: true, image: false, aspect_ratios: [],
    })) } });
  });
  await page.route("**/v1/catalog/benchmarks/scoped?*", (route) => {
    const url = new URL(route.request().url());
    checkScope(url);
    const selected = (url.searchParams.get("models") ?? "").split(",");
    expect(selected.toSorted()).toEqual([alpha, beta].toSorted());
    return route.fulfill({ json: { version: 1, models: selected.map((id) => ({
      requested_model: id, resolved_model: id === alpha ? resolvedAlpha : id,
    })), series: [
      { id: "fixture-evidence-one", source: "Synthetic evaluation publisher", task: "Structured extraction",
        metric: "Accuracy", unit: "percent", direction: "higher_is_better", as_of: "2026-09-18",
        minimum: 0, maximum: 100, citation_url: "https://evidence.example.test/extraction",
        scores: [{ model: resolvedAlpha, value: 81.25 }, { model: beta, value: 56 }] },
      { id: "fixture-evidence-two", source: "Synthetic separate publisher", task: "Response length",
        metric: "Average length", unit: "count", direction: "lower_is_better", as_of: "2026-09-19",
        minimum: 0, maximum: 200, scores: [{ model: beta, value: 31 }] },
      { id: "fixture-coding", source: "Synthetic coding publisher", task: "Coding cases",
        metric: "Pass rate", unit: "percent", direction: "higher_is_better", as_of: "2026-09-19",
        minimum: 0, maximum: 100, citation_url: "https://evidence.example.test/coding", coding_quality: true,
        scores: [{ model: resolvedAlpha, value: 79 }, { model: beta, value: 92 }] },
    ] } });
  });
  await page.route(/\/v1\/catalog\/models\/[^/]+\/offers\?/, (route) => {
    const url = new URL(route.request().url());
    checkScope(url);
    const model = url.pathname.split("/").at(-2);
    function offer(id: string, provider: string, validUntil: string, fixture = false, service_tier = "default") {
      return { id, provider, fixture, consumer_funding_required: false, capabilities: [capability],
        service_tier,
        pricing: { kind: "text", usd_nanos_per_1000_input_tokens: 2_000_000, usd_nanos_per_1000_output_tokens: 3_000_000 },
        rate_observed_at: id === "beta-live" ? undefined : observed, rate_valid_until: validUntil,
        ...(id === "alpha-live" && { chat_limits: { context_length: 8192, max_completion_tokens: 1024 } }),
        data_handling: { processing_regions: ["us-east"], retention_seconds: 0 },
      };
    }
    return route.fulfill({ json: { model, resolved_model: model === alpha ? resolvedAlpha : undefined,
      catalog_revision: "catalog-1", offers: model === alpha
        ? [offer("alpha-live", "self_hosted", expiry), offer("alpha-expired", "openrouter", past), offer("alpha-fixture", "mock", expiry, true),
          offer("alpha-priority", "self_hosted", expiry, false, "priority")]
        : [offer("beta-live", "openrouter", expiry), offer("beta-priority", "openrouter", expiry, false, "priority")] } });
  });
  await page.route("**/v1/quotes/scoped?*", (route) => {
    checkScope(new URL(route.request().url()));
    const input = route.request().postDataJSON();
    quotes.push({ model: input.model, workload: input.workload, ...(input.service_tier ? { service_tier: input.service_tier } : {}) });
    const completed = { samples: 25, succeeded: 23, unconfirmed: 1, median_ms: 1900, latency_basis: "provider_send_to_completion",
      chat: { completion: { samples: 23, p90_ms: 4100 }, first_output: { samples: 12, p90_ms: null },
        throughput: { samples: 22, p10_tokens_per_second: 70, p50_tokens_per_second: 100 } },
    };
    function candidate(offer_id: string, provider: string, extra = {}) {
      return { offer_id, provider, applied_aspect_ratio: null, reason: "eligible", estimated_usd_nanos: 5_000_000,
        catalog_rate_status: "verified", rate_evidence: { valid_until: expiry }, ...extra };
    }
    const alphaQuote = input.model === alpha;
    const selectedOffer = `${alphaQuote ? "alpha" : "beta"}-${input.service_tier === "priority" ? "priority" : "live"}`;
    const candidates = input.service_tier === "priority"
      ? [candidate(selectedOffer, alphaQuote ? "self_hosted" : "openrouter", { service_tier: "priority" })]
      : alphaQuote ? [candidate("alpha-live", "self_hosted", { performance: completed }),
      candidate("alpha-expired", "openrouter", { reason: "price_stale", rate_evidence: { valid_until: past } }),
      candidate("alpha-fixture", "mock", { performance: { samples: 100, succeeded: 99, median_ms: 10 } })]
      : [candidate("beta-live", "openrouter", { performance: { samples: 6, succeeded: 5, unconfirmed: 0, median_ms: null } })];
    return route.fulfill({ json: { input, resolved_model: alphaQuote ? resolvedAlpha : undefined,
      expires_at: expiry, currency: "USD", catalog_revision: "catalog-1", candidates, selected_offer_id: selectedOffer,
      performance_window: { window_days: 7, minimum_samples: 20, maximum_samples: 100, applied: false },
    } });
  });

  await page.goto(`/compare?${scope}&models=${beta},${alpha}&example=incident-summary`);
  await expect(page.getByRole("heading", { name: "Shared input" })).toBeVisible();
  await expect(page.getByText("Published list pricing")).toHaveCount(2);
  expect(quotes).toHaveLength(0);
  await page.getByRole("button", { name: "Project offers", exact: true }).click();
  const alphaCard = page.getByRole("article", { name: `Offers for ${alpha}` });
  const betaCard = page.getByRole("article", { name: `Offers for ${beta}` });
  await expect(alphaCard.getByText(resolvedAlpha, { exact: true })).toBeVisible();
  await expect(alphaCard.getByText("23 of 25 completed")).toBeVisible();
  await expect(alphaCard.getByText("4.1 s · 23 samples")).toBeVisible();
  await expect(alphaCard.getByText("Price expired", { exact: true })).toBeVisible();
  await expect(alphaCard.getByText("Fixture estimate", { exact: true })).toBeVisible();
  await expect(alphaCard.getByText("99 of 100 completed")).toHaveCount(0);
  await expect(betaCard.getByText("6 of 20 minimum outcome samples")).toBeVisible();
  const benchmarks = page.getByRole("region", { name: "Benchmarks" });
  await expect(benchmarks.getByRole("heading", { name: "Structured extraction" })).toBeVisible();
  await expect(benchmarks.getByText("Accuracy · Percent · Higher is better")).toBeVisible();
  await expect(benchmarks.getByText("Average length · Count · Lower is better")).toBeVisible();
  await expect(benchmarks.getByText("fixture-coding", { exact: true })).toBeVisible();
  await expect(benchmarks.getByText(`Resolves to ${resolvedAlpha}`).first()).toBeVisible();
  await expect(benchmarks.getByText("81.25%", { exact: true })).toBeVisible();
  await expect(benchmarks.getByText("No score")).toHaveCount(1);
  await expect(benchmarks.locator("time").first()).toHaveAttribute("datetime", "2026-09-18");
  await expect(benchmarks.getByRole("link", { name: "Synthetic evaluation publisher" }))
    .toHaveAttribute("rel", "noopener noreferrer");
  const alphaOffer = alphaCard.getByRole("listitem").filter({ hasText: "alpha-live" });
  await alphaOffer.getByText("Configured rate and capabilities").click();
  await expect(alphaOffer.getByText("$0.002 input / $0.003 output per 1K tokens")).toBeVisible();
  await expect(alphaOffer.getByText("Maximum retention · 0 s")).toBeVisible();
  await expect(alphaOffer.getByText("Context window · 8,192 tokens")).toBeVisible();
  await expect(alphaOffer.getByText("Completion limit · 1,024 tokens")).toBeVisible();
  await expect(alphaOffer.getByText("Verified catalog rate")).toBeVisible();
  const betaOffer = betaCard.getByRole("listitem").filter({ hasText: "beta-live" });
  await betaOffer.getByText("Configured rate and capabilities").click();
  await expect(betaOffer.getByText("Rate observed")).toHaveCount(0);
  await expect(betaOffer.getByText("Context window ·", { exact: false })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Compare these models in Playground" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);

  await page.getByRole("spinbutton", { name: "Max input tokens" }).fill("2400");
  await page.getByRole("button", { name: "Refresh estimates" }).click();
  await expect.poll(() => quotes.length).toBe(4);
  const updatedWorkload = [beta, alpha].map((model) => ({
    model, workload: { kind: "text", max_input_tokens: 2400, max_output_tokens: 500 },
  }));
  expect(quotes.slice(-2).sort((a, b) => a.model.localeCompare(b.model))).toEqual(updatedWorkload);
  await page.getByRole("button", { name: "Refresh estimates" }).click();
  await expect.poll(() => quotes.length).toBe(6);
  expect(quotes.slice(-2).sort((a, b) => a.model.localeCompare(b.model))).toEqual(updatedWorkload);
  await page.getByRole("combobox", { name: "Service tier" }).click();
  await page.getByRole("option", { name: "Priority", exact: true }).click();
  await page.getByRole("button", { name: "Refresh estimates" }).click();
  await expect.poll(() => quotes.length).toBe(8);
  expect(quotes.slice(-2).sort((a, b) => a.model.localeCompare(b.model))).toEqual(updatedWorkload.map((input) => ({ ...input, service_tier: "priority" })));
  await expect(alphaCard.getByRole("listitem").filter({ hasText: "alpha-priority" }).getByText("Selected for workload")).toBeVisible();
  await page.getByRole("link", { name: "Compare these models in Playground" }).click();
  await expect(page.getByRole("heading", { name: "Compare chat models" })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Model 1", exact: true })).toContainText(beta);
  await expect(page.getByRole("combobox", { name: "Model 2", exact: true })).toContainText(alpha);
  await expect(page.getByRole("combobox", { name: "Service tier" })).toContainText("Priority");
});

test("Catalog Compare preserves recorded examples without asking the gateway for scoped evidence as a viewer", async ({ page }) => {
  await mockCatalogSession(page, "client_viewer");
  let evidenceReads = 0;
  await page.route(/\/v1\/(?:quotes\/scoped|catalog\/(?:models|benchmarks)\/scoped)\?/, (route) => {
    evidenceReads++;
    return route.fulfill({ status: 403 });
  });
  await page.route("**/v1/catalog/benchmarks?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("models")).toBe(`${alpha},${beta}`);
    expect(params.has("account_id")).toBe(false);
    expect(params.has("project_id")).toBe(false);
    return route.fulfill({ json: { version: 1, models: [], series: [] } });
  });
  await page.goto(`/compare?${scope}&models=${alpha},${beta}&example=incident-summary&view=project`);
  await expect(page.getByText("Your project role does not include quote access.")).toBeVisible();
  await page.getByRole("button", { name: "Recorded examples", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Shared input" })).toBeVisible();
  await expect(page.getByText("No reviewed benchmark scores are published for these models.")).toBeVisible();
  const url = new URL(page.url());
  expect(url.searchParams.get("models")).toBe(`${alpha},${beta}`);
  expect(url.searchParams.get("example")).toBe("incident-summary");
  expect(evidenceReads).toBe(0);
});
