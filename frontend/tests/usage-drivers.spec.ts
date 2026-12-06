import { expect, test, type Page } from "@playwright/test";
import type { UsageMetrics } from "../src/surfaces/comparison/api";

const account = "acct_drivers";
const project = "proj_drivers";
const workspace = `/dashboard/${account}`;
const asOf = "2026-03-10T06:30:00.000Z";
const from = "2026-03-04";
const to = "2026-03-11";
const priorFrom = "2026-02-25";

function metric(requests: number, estimates: string, reported: string | null): UsageMetrics {
  return {
    requests, estimated_usd_nanos: estimates, provider_reported_usd_nanos: reported,
    provider_requests: requests, succeeded: requests, completed_outputs: requests, canceled: 0, failed: 0,
    awaiting_reconciliation: 0, in_progress: 0, in_progress_estimated_usd_nanos: "0", mock_reported_usd_nanos: "0",
    provider_reports_missing_cost: reported === null ? requests : 0, provider_input_tokens: null,
    provider_output_tokens: null, avg_success_latency_ms: null,
  };
}

const current = [
  { key: null, ...metric(1, "0", null) },
  { key: "recraft-batch", ...metric(7, "9007199254740996", "300000000") },
  { key: "studio", ...metric(3, "1200000000", null) },
];
const previous = [
  { key: "legacy", ...metric(4, "500000000", "100000000") },
  { key: "recraft-batch", ...metric(2, "9007199254740995", null) },
  { key: "studio", ...metric(3, "1000000000", "250000000") },
];

async function mockUsage(page: Page, { billing = false, incomplete = false }: { billing?: boolean; incomplete?: boolean } = {}) {
  await page.clock.setFixedTime(new Date(asOf));
  await page.route("**/v1/**", route => route.fulfill({ status: 404, json: { error: { code: "not_found" } } }));
  await page.route("**/v1/api_status", route => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", route => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: "fixture-user", email: "studio@example.test", email_verified: true }, session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", route => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role: "owner" }] } }));
  await page.route("**/v1/projects?*", route => route.fulfill({ json: [
    { id: project, name: "Default", is_default: true, role: billing ? "billing_viewer" : "developer", client_ref: billing ? "studio-client" : null },
  ] }));

  const reads: Record<string, string>[] = [];
  let recover = false;
  await page.route("**/v1/usage?*", route => {
    const query = new URL(route.request().url()).searchParams;
    const group = query.get("group_by");
    const isDrivers = query.get("limit") === "92";
    const isPrior = query.get("from") === priorFrom;
    const rows = group === "app" ? isPrior ? previous : current : [
      { key: group === "day" ? (isPrior ? priorFrom : from) : "recraft/recraft-v3",
        ...metric(isPrior ? 9 : 11, isPrior ? "9007200754740995" : "9007200454740996", isPrior ? "350000000" : "300000000") },
    ];
    const totals = metric(isPrior ? 9 : 11, isPrior ? "9007200754740995" : "9007200454740996", isPrior ? "350000000" : "300000000");
    const after = query.get("after");
    const badPage = incomplete && !recover && isDrivers && !isPrior;
    const groups = badPage ? [] : group === "app" ? after ? rows.slice(1) : rows.slice(0, 1) : rows;
    if (isDrivers) reads.push(Object.fromEntries(query));
    return route.fulfill({ json: {
      project_id: project, window: { from: query.get("from"), to: query.get("to") },
      group_by: group, client_ref: query.get("client_ref") ?? (billing ? "studio-client" : null),
      app_ref: query.get("app_ref"), provider: query.get("provider"), model: query.get("model"),
      api_key_ref: query.get("api_key_ref"), credential_id: query.get("credential_id"), as_of: asOf, currency: "USD", source: "provider",
      groups, totals, next_after: !badPage && group === "app" && !after ? (isPrior ? "legacy" : "!") : null,
    } });
  });
  return { reads, recover: () => { recover = true; } };
}

test("change drivers rank complete scoped windows and link exact receipt cohorts", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const { reads } = await mockUsage(page);
  await page.goto(`${workspace}/usage?project_id=${project}`);
  await page.getByText("More filters").click();
  await page.getByRole("textbox", { name: "Provider ID" }).fill("fal");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page.getByRole("button", { name: "Compare previous period" }).click();
  const drivers = page.getByRole("region", { name: "Usage change drivers" });
  expect(reads).toHaveLength(0);
  await drivers.getByRole("button", { name: "Investigate change drivers" }).click();
  await drivers.getByRole("combobox", { name: "Driver dimension" }).click();
  await page.getByRole("option", { name: "App reference" }).click();

  const increases = drivers.getByRole("list", { name: "Largest increases" });
  const decreases = drivers.getByRole("list", { name: "Largest decreases" });
  const recraft = increases.getByRole("listitem").filter({ hasText: "recraft-batch" });
  await expect(increases.getByRole("listitem").first()).toContainText("recraft-batch");
  await expect(recraft).toContainText("+5");
  const unattributed = increases.getByRole("listitem").filter({ hasText: "Unattributed" });
  await expect(unattributed).toContainText("New");
  await expect(unattributed.getByRole("link")).toHaveAttribute("href", `${workspace}/requests?project_id=${project}&from=${from}&to=${to}&provider=fal&app_unattributed=true`);
  const legacy = decreases.getByRole("listitem").filter({ hasText: "legacy" });
  await expect(legacy).toContainText("Dropped");
  await expect(legacy).toContainText("−4");
  await expect(legacy.getByRole("link")).toHaveAttribute("href", `${workspace}/requests?project_id=${project}&from=${priorFrom}&to=${from}&provider=fal&app_ref=legacy`);
  await expect(recraft.getByRole("link", { name: "Selected period requests for recraft-batch" })).toHaveAttribute("href", `${workspace}/requests?project_id=${project}&from=${from}&to=${to}&provider=fal&app_ref=recraft-batch`);
  await expect(recraft.getByRole("link", { name: "Previous period requests for recraft-batch" })).toHaveAttribute("href", `${workspace}/requests?project_id=${project}&from=${priorFrom}&to=${from}&provider=fal&app_ref=recraft-batch`);
  await expect(drivers.getByText(/incomplete UTC day/)).toBeVisible();
  expect(reads.filter((query) => query.group_by === "app")).toEqual([
    { account_id: account, project_id: project, from, to, provider: "fal", group_by: "app", limit: "92" },
    { account_id: account, project_id: project, from, to, provider: "fal", group_by: "app", after: "!", limit: "92" },
    { account_id: account, project_id: project, from: priorFrom, to: from, provider: "fal", group_by: "app", limit: "92" },
    { account_id: account, project_id: project, from: priorFrom, to: from, provider: "fal", group_by: "app", after: "legacy", limit: "92" },
  ]);
  const readCount = reads.length;

  await drivers.getByRole("combobox", { name: "Change metric" }).click();
  await page.getByRole("option", { name: "Quoted estimates (USD)" }).click();
  await expect(recraft).toContainText("+$0.000000001");
  await expect(increases.getByRole("listitem").first()).toContainText("studio");
  await expect(drivers.getByRole("list", { name: "New and dropped groups with no ranked change" })).toContainText("Unattributed");

  await drivers.getByRole("combobox", { name: "Change metric" }).click();
  await page.getByRole("option", { name: "Provider-reported USD" }).click();
  await expect(recraft).toContainText("+$0.300");
  await expect(recraft).toContainText("Previous Unreported");
  await expect(drivers.getByText(/Later reports can change either period/)).toBeVisible();
  expect(reads).toHaveLength(readCount);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("drivers suppress partial ranks and recover without enabling receipt links for a bound billing viewer", async ({ page }) => {
  const { reads, recover } = await mockUsage(page, { billing: true, incomplete: true });
  await page.goto(`${workspace}/usage?project_id=${project}`);
  await page.getByRole("button", { name: "Compare previous period" }).click();
  const drivers = page.getByRole("region", { name: "Usage change drivers" });
  await drivers.getByRole("button", { name: "Investigate change drivers" }).click();
  await expect(drivers.getByRole("alert")).toContainText("Usage groups did not match the period totals.");
  await expect(drivers.getByRole("list")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Usage period comparison" }).getByRole("table")).toBeVisible();
  expect(reads).toHaveLength(1);
  expect(reads[0].client_ref).toBe("studio-client");

  recover();
  await drivers.getByRole("button", { name: "Retry change drivers" }).click();
  await expect(drivers.getByRole("list", { name: "Largest increases" })).toContainText("+2");
  await expect(drivers.getByRole("link")).toHaveCount(0);
  expect(reads.every((query) => query.client_ref === "studio-client" && query.project_id === project)).toBe(true);
  await drivers.getByRole("combobox", { name: "Driver dimension" }).click();
  await expect(page.getByRole("option", { name: "Client reference" })).toHaveCount(0);
});
