import { expect, test, type Page } from "@playwright/test";
import type { UsageMetrics } from "../src/surfaces/comparison/api";

const account = "acct_studio";
const project = "proj_studio";
const workspace = `/dashboard/${account}`;
const asOf = "2026-03-10T06:30:00.000Z";
const currentFrom = "2026-03-04";
const currentTo = "2026-03-11";
const priorFrom = "2026-02-25";

const totals: UsageMetrics = {
  requests: 5, succeeded: 4, canceled: 0, failed: 0, awaiting_reconciliation: 0,
  in_progress: 1, provider_requests: 4, completed_outputs: 4, estimated_usd_nanos: "0",
  in_progress_estimated_usd_nanos: "0", mock_reported_usd_nanos: "20000000",
  provider_reported_usd_nanos: null, provider_reports_missing_cost: 4,
  supplier_settled_usd_nanos: "40000000", supplier_settled_requests: 1,
  provider_input_tokens: null, provider_output_tokens: null, avg_success_latency_ms: null,
  prompt_cache: { requests: 1, cached_input_tokens: 0, cache_write_input_tokens: null },
};

async function mockUsage(page: Page, role: string, { failFirstComparison = false } = {}) {
  await page.clock.setFixedTime(new Date(asOf));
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
    { id: project, name: "Default", is_default: true, role, client_ref: null },
  ] }));

  const comparisons: URLSearchParams[] = [];
  await page.route("**/v1/usage?*", route => {
    const query = new URL(route.request().url()).searchParams;
    const previous = query.get("from") === priorFrom;
    if (previous) {
      comparisons.push(query);
      if (failFirstComparison && comparisons.length === 1) {
        return route.fulfill({ status: 503, json: { error: { code: "usage_report_timeout", message: "Previous usage timed out" } } });
      }
    }
    const values: UsageMetrics = previous ? {
      ...totals, requests: 2, succeeded: 0, failed: 2, in_progress: 0, provider_requests: 2, completed_outputs: 0,
      mock_reported_usd_nanos: "0", provider_reported_usd_nanos: "0", provider_reports_missing_cost: 0,
      supplier_settled_usd_nanos: "80000000",
    } : totals;
    return route.fulfill({ json: {
      project_id: project, window: { from: previous ? priorFrom : currentFrom, to: previous ? currentFrom : currentTo },
      group_by: query.get("group_by"), client_ref: query.get("client_ref"), app_ref: query.get("app_ref"),
      provider: query.get("provider"), model: query.get("model"), as_of: asOf, currency: "USD",
      source: previous ? "provider" : "mixed", groups: [], totals: values, next_after: null,
    } });
  });
  return comparisons;
}

test("usage compares matching filters with the preceding UTC period and preserves amount provenance", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const comparisons = await mockUsage(page, "developer", { failFirstComparison: true });
  await page.goto(`${workspace}/usage?project_id=${project}`);
  await expect(page.getByRole("heading", { name: "Provider prompt cache" })).toBeVisible();
  await expect(page.getByText("Reported for 1 of 4 provider requests.")).toBeVisible();
  await expect(page.getByText("Cached input tokens", { exact: true }).locator("..").locator("dd").first()).toHaveText("0");
  await expect(page.getByText("No write count reported")).toBeVisible();
  await page.getByText("More filters").click();
  await page.getByRole("textbox", { name: "App reference" }).fill("studio-automation");
  await page.getByRole("textbox", { name: "Provider ID" }).fill("fal");
  await page.getByRole("button", { name: "Apply filters" }).click();
  const compare = page.getByRole("button", { name: "Compare previous period" });
  await expect(compare).toBeVisible();
  expect(comparisons).toHaveLength(0);
  await compare.click();

  const panel = page.getByRole("region", { name: "Usage period comparison" });
  await expect(panel.getByRole("alert")).toContainText("Previous usage timed out");
  await panel.getByRole("button", { name: "Retry comparison" }).click();
  await expect(panel.getByText("In progress", { exact: true })).toBeVisible();
  await expect(panel.getByRole("row", { name: /Requests.*150% higher/ })).toBeVisible();
  await expect(panel.getByRole("row", { name: /Completed outputs/ })).toContainText("4 higher");
  await expect(panel.getByRole("row", { name: /Completed outputs/ })).not.toContainText("%");
  await expect(panel.getByRole("row", { name: /Provider-reported USD/ }).getByRole("cell").first()).toHaveText("Unavailable");
  await expect(panel.getByRole("row", { name: /Provider-reported USD/ }).getByRole("cell").nth(1)).toHaveText("$0.000");
  await expect(panel.getByRole("row", { name: /Fixture-reported USD/ })).toContainText("$0.020 higher");
  await expect(panel.getByRole("row", { name: /Supplier-settled USD/ })).toContainText("$0.040 lower");
  await expect(panel.getByRole("link", { name: "Previous period requests" })).toHaveAttribute("href",
    `${workspace}/requests?project_id=${project}&from=${priorFrom}&to=${currentFrom}&app_ref=studio-automation&provider=fal`);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  expect(comparisons.map(query => Object.fromEntries(query))).toEqual(Array(2).fill({
    account_id: account, project_id: project, from: priorFrom, to: currentFrom,
    group_by: "day", app_ref: "studio-automation", provider: "fal", limit: "1",
  }));

  await page.getByRole("button", { name: "Hide period comparison" }).click();
  await expect(panel).toHaveCount(0);
});

test("billing viewers can compare usage totals without links to request history", async ({ page }) => {
  await mockUsage(page, "billing_viewer");
  await page.goto(`${workspace}/usage?project_id=${project}`);
  await page.getByRole("button", { name: "Compare previous period" }).click();
  const panel = page.getByRole("region", { name: "Usage period comparison" });
  await expect(panel.getByRole("table")).toBeVisible();
  await expect(panel.getByRole("link", { name: "Previous period requests" })).toHaveCount(0);
});
