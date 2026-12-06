import { expect, test, type Page } from "@playwright/test";
import type { ScopeBudgetLimits } from "../src/lib/routing-policy";
import type { UsageMetrics } from "../src/surfaces/comparison/api";

const account = "acct_studio";
const project = "proj_studio";
const now = "2026-12-10T12:00:00Z";
const reset = "2027-01-01T00:00:00Z";
const path = `/dashboard/${account}/usage?project_id=${project}`;
const totals: UsageMetrics = {
  requests: 0, succeeded: 0, canceled: 0, failed: 0, awaiting_reconciliation: 0, in_progress: 0,
  provider_requests: 0, completed_outputs: 0, estimated_usd_nanos: "0", in_progress_estimated_usd_nanos: "0",
  mock_reported_usd_nanos: "0", provider_reported_usd_nanos: "0", provider_reports_missing_cost: 0,
  provider_input_tokens: null, provider_output_tokens: null, avg_success_latency_ms: null,
};

function snapshot(limit: number | null, reserved: string, resets_at = reset) {
  return { limit_usd_nanos: limit, reserved_usd_nanos: reserved, resets_at };
}

function policy(limit: number, reserved: string, resets_at = reset) {
  return { revision: 1, policy: { monthly_estimated_budget_usd_nanos: limit }, monthly_budget: snapshot(limit, reserved, resets_at) };
}

async function mockUsage(page: Page, organizationRole = "owner", projectRole = "admin", boundClient: string | null = null) {
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Unavailable in this fixture" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: { user: { id: "fixture-user", email: "owner@example.test", display_name: "Studio Operator", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role: organizationRole }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Studio", role: projectRole, is_default: true, client_ref: boundClient },
  ] }));
  await page.route("**/v1/usage?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    return route.fulfill({ json: { project_id: project, window: { from: params.get("from"), to: params.get("to") }, as_of: now,
      source: "provider", currency: "USD", group_by: params.get("group_by"), client_ref: boundClient ?? params.get("client_ref"),
      model: params.get("model"), app_ref: params.get("app_ref"), provider: params.get("provider"), groups: [], totals, next_after: null,
    } });
  });
}

test("Budget Watch uses exact thresholds and headroom with separate project and organization scopes", async ({ page }) => {
  await page.clock.setFixedTime(new Date(now));
  await page.setViewportSize({ width: 360, height: 800 });
  await mockUsage(page);
  const reads: URLSearchParams[] = [];
  const limit = 10_000_000_000;
  let projectReservation = "7999999999";
  await page.route("**/v1/routing-policy?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    reads.push(params);
    expect(route.request().method()).toBe("GET");
    expect(params.get("account_id")).toBe(account);
    return route.fulfill({ json: params.has("project_id") ? policy(limit, projectReservation) : policy(limit, "8000000000") });
  });
  await page.goto(path);
  const watch = page.getByRole("region", { name: "Budget Watch" });
  const projectTile = watch.getByRole("region", { name: "Project budget" });
  const orgTile = watch.getByRole("region", { name: "Organization budget" });
  await expect(projectTile.getByText("Below 80%", { exact: true })).toBeVisible();
  await expect(projectTile.getByText("$0.000000001 until the 80% threshold.")).toBeVisible();
  await expect(projectTile.getByText("$2.000000001", { exact: true })).toBeVisible();
  await expect(orgTile.getByText("Approaching cap", { exact: true })).toBeVisible();
  await expect(orgTile.getByRole("meter")).toHaveAttribute("aria-valuenow", "80");
  await expect(orgTile.locator("time")).toHaveAttribute("datetime", reset);
  await expect(watch.getByRole("link", { name: "Project and client budget settings" })).toHaveAttribute("href", `/dashboard/${account}/projects/routing?project_id=${project}`);
  const originalCount = reads.length;
  await page.getByRole("button", { name: "30 days", exact: true }).click();
  expect(reads).toHaveLength(originalCount);
  projectReservation = "10000000000";
  await watch.getByRole("button", { name: "Refresh budgets" }).click();
  await expect(projectTile.getByText("Cap reached", { exact: true })).toBeVisible();
  await expect(orgTile.getByText("Approaching cap", { exact: true })).toBeVisible();
  await expect(projectTile.getByText("$0.000", { exact: true })).toBeVisible();
  expect(reads.slice(originalCount).map((params) => params.toString()).sort()).toEqual([
    `account_id=${account}`, `account_id=${account}&project_id=${project}`,
  ]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("Budget Watch reads the applied client only and keeps missing and denied caps distinct", async ({ page }) => {
  await page.clock.setFixedTime(new Date(now));
  await mockUsage(page);
  await page.route("**/v1/routing-policy?*", (route) => new URL(route.request().url()).searchParams.has("project_id")
    ? route.fulfill({ json: { revision: 0, policy: {} } })
    : route.fulfill({ status: 403, json: { error: { code: "forbidden", message: "Organization policy access changed." } } }));
  const clientReads: string[] = [];
  await page.route("**/v1/projects/*/client-budgets/*?*", (route) => {
    const url = new URL(route.request().url());
    const client = decodeURIComponent(url.pathname.split("/").at(-1)!);
    clientReads.push(client);
    expect(url.pathname).toContain(`/projects/${project}/`);
    expect(url.searchParams.get("account_id")).toBe(account);
    return route.fulfill({ json: { client_ref: client, revision: client === "studio:primary" ? 1 : 0,
      ...snapshot(client === "studio:primary" ? 0 : null, client === "studio:primary" ? "0" : "6000000000"),
    } });
  });
  await page.goto(path);
  const watch = page.getByRole("region", { name: "Budget Watch" });
  const clientTile = watch.getByRole("region", { name: /^Client budget/ });
  await expect(watch.getByRole("region", { name: "Project budget" }).getByText("No monthly cap")).toBeVisible();
  await expect(watch.getByRole("region", { name: "Organization budget" }).getByText("Budget unavailable")).toBeVisible();
  expect(clientReads).toHaveLength(0);
  await page.getByText("More filters").click();
  await page.getByRole("textbox", { name: "Client reference" }).fill("studio:primary");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(clientTile.getByText("Cap reached", { exact: true })).toBeVisible();
  await expect(clientTile.getByRole("meter")).toHaveAttribute("aria-valuetext", "Zero cap");
  await page.getByRole("textbox", { name: "Client reference" }).fill("studio:secondary");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(clientTile.getByText("No monthly cap")).toBeVisible();
  await expect(clientTile.getByText("$6.000", { exact: true })).toBeVisible();
  await expect(clientTile.getByText("Cap reached")).toHaveCount(0);
  await page.getByRole("button", { name: "Remove Client · studio:secondary filter" }).click();
  await expect(clientTile).toHaveCount(0);
  expect([...new Set(clientReads)]).toEqual(["studio:primary", "studio:secondary"]);
});

test("client caps save together and Budget Watch refreshes the daily window at midnight UTC", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-12-10T23:59:30Z") });
  await mockUsage(page);
  const reference = "calendar:studio";
  let revision = 2;
  let rolled = false;
  let saves = 0;
  await page.route("**/v1/routing-policy?*", (route) => route.fulfill({ json: { revision: 0, policy: {} } }));
  await page.route("**/v1/projects/*/client-budgets?*", (route) => route.fulfill({ json: {
    budgets: [{ client_ref: reference, revision, limit_usd_nanos: null, daily_limit_usd_nanos: 1_000_000_000 }],
    next_after: null,
  } }));
  await page.route("**/v1/projects/*/client-budgets/*?*", (route) => {
    const url = new URL(route.request().url());
    expect(decodeURIComponent(url.pathname)).toBe(`/v1/projects/${project}/client-budgets/${reference}`);
    expect(url.searchParams.get("account_id")).toBe(account);
    if (route.request().method() === "PUT") {
      expect(route.request().postDataJSON()).toEqual({
        expected_revision: 2, limit_usd_nanos: null, daily_limit_usd_nanos: 1_000_000_000,
        weekly_limit_usd_nanos: null, lifetime_limit_usd_nanos: 3_000_000_000,
      });
      saves++;
      revision++;
    }
    const daily = snapshot(1_000_000_000, rolled ? "0" : "1000000000",
      rolled ? "2026-12-12T00:00:00Z" : "2026-12-11T00:00:00Z");
    return route.fulfill({ json: {
      ...snapshot(null, "1000000000"), client_ref: reference, revision,
      daily_limit_usd_nanos: 1_000_000_000, weekly_limit_usd_nanos: null, lifetime_limit_usd_nanos: revision === 3 ? 3_000_000_000 : null,
      periods: [{ period: "daily", ...daily }, ...(revision === 3
        ? [{ period: "lifetime", limit_usd_nanos: 3_000_000_000, reserved_usd_nanos: "1000000000", resets_at: null }] : [])],
    } });
  });
  await page.goto(`/dashboard/${account}/projects/routing?project_id=${project}`);
  await page.getByText("Per-client spending", { exact: true }).click();
  await page.getByRole("button", { name: /calendar:studio.*Daily/ }).click();
  await page.getByRole("textbox", { name: "Lifetime budget (USD)" }).fill("3");
  await page.getByRole("button", { name: "Save client budget", exact: true }).click();
  await expect(page.getByText("Client budgets saved.", { exact: true })).toBeVisible();
  expect(saves).toBe(1);

  await page.goto(path);
  await page.getByText("More filters").click();
  await page.getByRole("textbox", { name: "Client reference" }).fill(reference);
  await page.getByRole("button", { name: "Apply filters" }).click();
  const daily = page.getByRole("meter", { name: "Daily client budget reservation pressure" });
  const lifetime = page.getByRole("meter", { name: "Lifetime client budget reservation pressure" });
  await expect(daily).toHaveAttribute("aria-valuenow", "100");
  await expect(lifetime).toHaveAttribute("aria-valuenow", "33.3");
  rolled = true;
  await page.clock.fastForward(35_000);
  await expect(daily).toHaveAttribute("aria-valuenow", "0");
  await expect(lifetime).toHaveAttribute("aria-valuenow", "33.3");
});

test("Budget Watch replaces reservations at the UTC reset", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-12-31T23:59:30Z") });
  await mockUsage(page);
  let projectReads = 0;
  let afterReset = false;
  await page.route("**/v1/routing-policy?*", (route) => {
    if (!new URL(route.request().url()).searchParams.has("project_id")) return route.fulfill({ json: { revision: 0, policy: {} } });
    projectReads += 1;
    return route.fulfill({ json: afterReset ? policy(1_000_000_000, "0", "2027-02-01T00:00:00Z") : policy(1_000_000_000, "1000000000") });
  });
  await page.goto(path);
  const projectTile = page.getByRole("region", { name: "Project budget" });
  await expect(projectTile.getByText("Cap reached", { exact: true })).toBeVisible();
  const originalCount = projectReads;
  afterReset = true;
  await page.clock.fastForward(31_000);
  await expect(projectTile.getByText("Below 80%", { exact: true })).toBeVisible();
  await expect(projectTile.locator("time")).toHaveAttribute("datetime", "2027-02-01T00:00:00Z");
  expect(projectReads).toBe(originalCount + 1);
});

test("scope caps save independently and reopen with the current UTC reservation windows", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-12-10T23:59:30Z") });
  await mockUsage(page);
  let revision = 1;
  let limits: ScopeBudgetLimits | undefined;
  let afterReset = false;
  const edits: ScopeBudgetLimits[] = [];
  const projectSettings = `/dashboard/${account}/projects/routing?project_id=${project}`;
  const bounds = { max_relative_error_bps: null, max_total_usd_nanos: null };
  const basePolicy = { defaults: bounds, limits: bounds, offer_overrides: {} };
  await page.route("**/v1/routing-policy?*", (route) => {
    if (!new URL(route.request().url()).searchParams.has("project_id")) {
      return route.fulfill({ json: { revision: 1, policy: { periodic_estimated_budgets_usd_nanos: { weekly: 5_000_000_000 } },
        budget_windows: [{ period: "weekly", ...snapshot(5_000_000_000, "1000000000", "2026-12-14T00:00:00Z") }],
      } });
    }
    if (route.request().method() === "PUT") {
      const { expected_revision, policy } = route.request().postDataJSON();
      expect(expected_revision).toBe(revision);
      expect(policy.monthly_estimated_budget_usd_nanos).toBe(2_000_000_000);
      const next: ScopeBudgetLimits = policy.periodic_estimated_budgets_usd_nanos;
      expect(next).toBeDefined();
      edits.push(next);
      limits = Object.keys(next).length ? next : undefined;
      revision++;
    }
    const budget_windows = [
      ...(limits?.daily !== undefined ? [{ period: "daily", ...snapshot(limits.daily, afterReset ? "0" : "1000000000",
        afterReset ? "2026-12-12T00:00:00Z" : "2026-12-11T00:00:00Z") }] : []),
      ...(limits?.lifetime !== undefined ? [{ period: "lifetime", limit_usd_nanos: limits.lifetime,
        reserved_usd_nanos: "1000000000", resets_at: null }] : []),
    ];
    return route.fulfill({ json: {
      ...policy(2_000_000_000, "1000000000"), revision, budget_windows,
      policy: { ...basePolicy, monthly_estimated_budget_usd_nanos: 2_000_000_000, periodic_estimated_budgets_usd_nanos: limits },
    } });
  });
  await page.goto(projectSettings);
  await page.getByText("Routing policy", { exact: true }).click();
  await page.getByText("Spending limits", { exact: true }).click();
  const dailyInput = page.getByRole("textbox", { name: "Daily budget (USD)", exact: true });
  const lifetimeInput = page.getByRole("textbox", { name: "Lifetime budget (USD)", exact: true });
  await dailyInput.fill("1");
  await lifetimeInput.fill("3");
  await expect(page.getByText("Saved revision 2.")).toBeVisible();
  expect(edits).toEqual([{ daily: 1_000_000_000, lifetime: 3_000_000_000 }]);
  await dailyInput.fill("");
  await lifetimeInput.fill("");
  await expect(page.getByText("Saved revision 3.")).toBeVisible();
  expect(edits.at(-1)).toEqual({});
  await dailyInput.fill("1");
  await lifetimeInput.fill("3");
  await expect(page.getByText("Saved revision 4.")).toBeVisible();

  await page.goto(path);
  const daily = page.getByRole("meter", { name: "Daily project budget reservation pressure" });
  const lifetime = page.getByRole("meter", { name: "Lifetime project budget reservation pressure" });
  const weekly = page.getByRole("meter", { name: "Weekly organization budget reservation pressure" });
  await expect(daily).toHaveAttribute("aria-valuenow", "100");
  await expect(lifetime).toHaveAttribute("aria-valuenow", "33.3");
  await expect(weekly).toHaveAttribute("aria-valuenow", "20");
  afterReset = true;
  await page.clock.fastForward(35_000);
  await expect(daily).toHaveAttribute("aria-valuenow", "0");
  await expect(lifetime).toHaveAttribute("aria-valuenow", "33.3");
});

test("Usage viewers do not request organization or project budget settings", async ({ page }) => {
  await page.clock.setFixedTime(new Date(now));
  await mockUsage(page, "member", "billing_viewer");
  let clientReads = 0;
  await page.route("**/v1/routing-policy?*", (route) => {
    clientReads += 1;
    return route.fulfill({ json: policy(1, "1") });
  });
  await page.goto(path);
  await expect(page.getByRole("heading", { name: "Usage", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Budget Watch" })).toHaveCount(0);
  expect(clientReads).toBe(0);
});

test("Budget Watch lazily reads scoped alerts and pages through immutable evidence", async ({ page }) => {
  await page.clock.setFixedTime(new Date(now));
  await mockUsage(page);
  await page.route("**/v1/routing-policy?*", (route) => route.fulfill({ json: { revision: 0, policy: {} } }));
  const cursors: (string | null)[] = [];
  let fail = true;
  await page.route("**/v1/usage/budget-alerts?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    const cursor = params.get("before");
    cursors.push(cursor);
    if (fail) return route.fulfill({ status: 403, json: { error: { message: "Budget history unavailable." } } });
    return route.fulfill({ json: { account_id: account, project_id: project, next_before: cursor ? null : "older", alerts: [{
      id: cursor ? "client-alert" : "organization-alert", project_id: cursor ? project : null,
      scope: cursor ? "client" : "organization", subject_ref: cursor ? "studio-primary" : null, period: "monthly",
      resets_at: reset, threshold_percent: cursor ? 80 : 100, limit_usd_nanos: 10_000_000_000,
      reserved_usd_nanos: cursor ? "8000000000" : "10000000000", recorded_at: now,
    }] } });
  });
  await page.goto(path);
  const watch = page.getByRole("region", { name: "Budget Watch" });
  const summary = watch.getByText("Budget alert history", { exact: true });
  await expect(summary).toBeVisible();
  expect(cursors).toEqual([]);
  await summary.click();
  const feed = watch.getByRole("region", { name: "Recorded budget thresholds" });
  await expect(feed.getByRole("alert")).toHaveText("Budget history unavailable.");
  fail = false;
  await feed.getByRole("button", { name: "Retry alerts" }).click();
  await expect(feed.getByText("100% reached", { exact: true })).toBeVisible();
  await feed.getByRole("button", { name: "Older alerts" }).click();
  await expect(feed.getByText("Client · studio-primary", { exact: true })).toBeVisible();
  await expect(feed.getByText("$8.000 reserved of $10.000", { exact: false })).toBeVisible();
  await feed.getByRole("button", { name: "Newest alerts" }).click();
  await expect(feed.getByText("100% reached", { exact: true })).toBeVisible();
  expect([...new Set(cursors)]).toEqual([null, "older"]);
});
