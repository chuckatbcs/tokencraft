import { expect, test, type Page } from "@playwright/test";

const account = "acct_directory";
const primary = "proj_directory";
const alternate = "proj_otherdirectory";
const zero = "offer-eu-zero";
const model = "fixture/image";
const catalog = "directory-fixture";
const directoryPath = `/dashboard/${account}/providers/data-handling`;
const offers = [
  { offer_id: zero, model, provider: "self_hosted", adapter: "connector_queue", service_tier: "default",
    consumer_funding_required: false, data_policy: "meets_requirements",
    data_handling: { processing_regions: ["eu-west"], retention_seconds: 0, training_use: "not_allowed" } },
  { offer_id: "offer-eu-unknown", model, provider: "self_hosted", adapter: "mock", service_tier: "default",
    consumer_funding_required: false, data_policy: "training_unmet" },
  { offer_id: "offer-global", model: "fixture/world", provider: "openrouter", adapter: "openai_compatible_chat",
    service_tier: "priority", consumer_funding_required: true, data_policy: "training_unmet",
    data_handling: { processing_regions: ["eu-west", "us-east"], retention_seconds: 86400, training_use: "allowed" } },
];

async function mock(page: Page, options: { role?: string; mismatch?: boolean; refreshed?: boolean; purpose?: boolean; regional?: boolean; assurance?: boolean } = {}) {
  const reads = { directory: [] as string[], models: [] as string[] };
  await page.route("**/v1/**", route => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Fixture route unavailable." } } }));
  await page.route("**/v1/api_status", route => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", route => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: "fixture-operator", email: "directory@example.test", display_name: "Studio", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", route => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role: "owner" }] } }));
  await page.route("**/v1/projects?*", route => route.fulfill({ json: [
    { id: primary, name: "Studio", role: options.role ?? "admin", is_default: true, client_ref: null },
    { id: alternate, name: "Other project", role: "admin", is_default: false, client_ref: null },
  ] }));
  await page.route("**/v1/catalog/providers/scoped?*", route => {
    const query = new URL(route.request().url()).searchParams;
    const project = query.get("project_id")!;
    expect(query.get("account_id")).toBe(account);
    reads.directory.push(project);
    return route.fulfill({ json: {
      account_id: account, project_id: options.mismatch ? "proj_wrong" : project, client_ref: null, catalog_revision: catalog,
      cell_processing_regions: options.regional ? ["eu-west", "eu-north"] : undefined,
      data_requirements: {
        allowed_regions: options.regional ? ["eu-west"] : undefined,
        require_no_training: true, require_abuse_prevention_only: options.purpose,
        require_current_assurance: options.assurance,
      },
      offers: project === primary ? (options.assurance ? [
        { ...offers[0], assurance_status: "current", data_handling: { ...offers[0].data_handling,
          assurance: { reviewed_on: "2026-12-01", expires_on: "2027-01-01", reviewed_fields: ["retention", "training"],
            evidence_url: "https://provider.example.test/review/privacy" } } },
        { ...offers[1], assurance_status: "missing" },
        { ...offers[2], assurance_status: "expired", data_policy: "assurance_unmet", data_handling: { ...offers[2].data_handling,
          assurance: { reviewed_on: "2026-01-01", expires_on: "2026-02-01", reviewed_fields: ["retention"],
            evidence_url: "https://provider.example.test/review/old" } } },
      ] : options.regional ? [offers[0]] : options.purpose ? [
        ...offers,
        { ...offers[0], offer_id: "offer-safety", retention_tier: "abuse_prevention_only",
          data_handling: { retention_seconds: 300, retention_purpose: "abuse_prevention_only", training_use: "not_allowed" } },
        { ...offers[2], offer_id: "offer-general", retention_tier: "general_purpose", data_policy: "retention_purpose_unmet",
          data_handling: { retention_seconds: 300, retention_purpose: "general_purpose", training_use: "not_allowed" } },
      ] : offers) : [],
    } });
  });
  await page.route("**/v1/catalog/models/*/offers?*", route => {
    const url = new URL(route.request().url());
    expect(decodeURIComponent(url.pathname.split("/").at(-2)!)).toBe(model);
    expect(url.searchParams.get("account_id")).toBe(account);
    expect(url.searchParams.get("project_id")).toBe(primary);
    reads.models.push(url.searchParams.get("project_id")!);
    return route.fulfill({ json: {
      model, catalog_revision: options.refreshed ? "new-fixture" : catalog,
      offers: [{ id: zero, provider: "self_hosted", fixture: false, consumer_funding_required: false,
        pricing: { kind: "image", usd_nanos_per_image: 12_500_000 }, capabilities: [],
        data_handling: { processing_regions: ["eu-west"], retention_seconds: 0, training_use: "not_allowed" },
      }],
    } });
  });
  return reads;
}

test("scoped provider handling shows declared, mixed and unknown evidence with exact offer drillthrough", async ({ page }) => {
  const reads = await mock(page);
  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto(`${directoryPath}?project_id=${primary}`);
  await expect(page.getByText("3 of 3 offers · 2 of 2 providers")).toBeVisible();
  await expect(page.getByText("Training policy · Declared exclusion required")).toBeVisible();
  await expect(page.getByText("Varies · 1 unknown", { exact: true })).toHaveCount(4);
  await expect(page.getByText("Training permitted by declaration", { exact: true })).toBeVisible();
  await expect(page.getByText("Up to 1 day", { exact: true })).toBeVisible();
  expect(reads.models).toEqual([]);

  await page.getByRole("combobox", { name: "Training use", exact: true }).click();
  await page.getByRole("option", { name: "Training use unknown", exact: true }).click();
  await expect(page.getByText("1 of 3 offers · 1 of 2 providers")).toBeVisible();
  await expect(page.getByText("No-training requirement unmet", { exact: true })).toBeVisible();
  await page.getByRole("combobox", { name: "Training use", exact: true }).click();
  await page.getByRole("option", { name: "Any declaration", exact: true }).click();
  await page.getByRole("combobox", { name: "Retention", exact: true }).click();
  await page.getByRole("option", { name: "Retention unknown", exact: true }).click();
  await expect(page.getByText("1 of 3 offers · 1 of 2 providers")).toBeVisible();
  await expect(page.getByRole("link", { name: "Inspect offer offer-eu-unknown" })).toBeVisible();
  await page.getByRole("combobox", { name: "Retention", exact: true }).click();
  await page.getByRole("option", { name: "Zero retention declared", exact: true }).click();
  await page.getByRole("link", { name: `Inspect offer ${zero}` }).click();
  const detail = page.getByRole("region", { name: "Selected offer" });
  await expect(detail.getByText("Self-hosted · fixture/image")).toBeVisible();
  await expect(detail.getByText("Maximum retention · 0 s")).toBeVisible();
  await expect(detail.getByText("Training use · Excluded from training by declaration")).toBeVisible();
  await expect(detail.getByText("Meets data policy")).toBeVisible();
  expect([...new Set(reads.models)]).toEqual([primary]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await expect(page).toHaveURL(new RegExp(`project_id=${primary}&offer=${zero}$`));
});

test("an exact offer is matched only against the current project and catalog", async ({ page }) => {
  const reads = await mock(page, { refreshed: true });
  await page.goto(`${directoryPath}?project_id=${primary}&offer=${zero}`);
  await expect(page.getByRole("alert")).toContainText("Catalog changed.");
  await page.goto(`${directoryPath}?project_id=${alternate}&offer=${zero}`);
  await expect(page.getByText("This offer is unavailable in the active project.")).toBeVisible();
  await expect(page.getByRole("region", { name: "Selected offer" })).toHaveCount(0);
  await expect(page.getByText("No configured offers are visible in this project.")).toBeVisible();
  expect([...new Set(reads.models)]).toEqual([primary]);
  expect([...new Set(reads.directory)]).toEqual([primary, alternate]);
});

test("retention purpose distinguishes offers with the same duration and training declaration", async ({ page }) => {
  const reads = await mock(page, { purpose: true });
  await page.goto(`${directoryPath}?project_id=${primary}`);
  await expect(page.getByText("Retention purpose policy · Zero or abuse prevention only")).toBeVisible();
  const purpose = page.getByRole("combobox", { name: "Retention purpose", exact: true });
  await purpose.click();
  await page.getByRole("option", { name: "Abuse prevention only", exact: true }).click();
  await expect(page.getByText("1 of 5 offers · 1 of 2 providers")).toBeVisible();
  await expect(page.getByRole("link", { name: "Inspect offer offer-safety" })).toBeVisible();
  await expect(page.getByText("Meets data policy", { exact: true })).toBeVisible();
  await purpose.click();
  await page.getByRole("option", { name: "General-purpose retention", exact: true }).click();
  await expect(page.getByRole("link", { name: "Inspect offer offer-general" })).toBeVisible();
  await expect(page.getByText("Retention-purpose requirement unmet", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Inspect offer offer-safety" })).toHaveCount(0);
  expect(reads.models).toEqual([]);
  expect([...new Set(reads.directory)]).toEqual([primary]);
});

test("regional snapshots show the cell boundary separately from the effective project regions", async ({ page }) => {
  const reads = await mock(page, { regional: true });
  await page.goto(`${directoryPath}?project_id=${primary}`);
  await expect(page.getByText("Cell boundary · eu-west, eu-north", { exact: true })).toBeVisible();
  await expect(page.getByText("Policy regions · eu-west", { exact: true })).toBeVisible();
  await expect(page.getByText("1 of 1 offers · 1 of 1 providers")).toBeVisible();
  await expect(page.getByRole("link", { name: "Inspect offer offer-global" })).toHaveCount(0);
  expect([...new Set(reads.directory)]).toEqual([primary]);
});

test("assurance filters and dates use scoped exact-offer review evidence", async ({ page }) => {
  await mock(page, { assurance: true });
  await page.goto(`${directoryPath}?project_id=${primary}`);
  await expect(page.getByText("Assurance policy · Current review required")).toBeVisible();
  const filter = page.getByRole("combobox", { name: "Assurance status", exact: true });
  await filter.click();
  await page.getByRole("option", { name: "Review expired", exact: true }).click();
  await expect(page.getByText("Current assurance requirement unmet", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: `Inspect offer ${zero}` })).toHaveCount(0);
  await filter.click();
  await page.getByRole("option", { name: "Current review", exact: true }).click();
  await page.getByRole("link", { name: `Inspect offer ${zero}` }).click();
  const selected = page.getByRole("region", { name: "Selected offer" });
  await expect(selected.getByText("Current review", { exact: true })).toBeVisible();
  await expect(selected.getByText("Retention · Training use", { exact: true })).toBeVisible();
  await expect(selected.locator('time[datetime="2027-01-01"]')).toBeVisible();
  const citation = selected.getByRole("link", { name: "Open review evidence" });
  await expect(citation).toHaveAttribute("href", "https://provider.example.test/review/privacy");
  await expect(citation).toHaveAttribute("rel", "noopener noreferrer");
  await page.goto(`${directoryPath}?project_id=${alternate}&offer=${zero}`);
  await expect(page.getByText("This offer is unavailable in the active project.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Open review evidence" })).toHaveCount(0);
});

test("restricted roles issue no directory request and cross-project snapshots are rejected", async ({ page }) => {
  const reads = await mock(page, { role: "client_viewer" });
  await page.goto(`${directoryPath}?project_id=${primary}`);
  await expect(page.getByText("Provider data handling requires permission to submit requests in this project.")).toBeVisible();
  expect(reads.directory).toEqual([]);
  const mismatched = await mock(page, { mismatch: true });
  await page.goto(`${directoryPath}?project_id=${primary}&offer=${zero}`);
  await expect(page.getByRole("alert")).toContainText("different scope");
  await expect(page.getByRole("link", { name: `Inspect offer ${zero}` })).toHaveCount(0);
  expect([...new Set(mismatched.directory)]).toEqual([primary]);
  expect(mismatched.models).toEqual([]);
});
