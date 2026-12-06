import { expect, test, type Page } from "@playwright/test";

const account = "acct_sessions";
const project = "proj_sessions";
const client = "conversation-fixture";
const workspace = `/dashboard/${account}/requests`;
const path = `${workspace}/sessions?project_id=${project}`;
const group = `ses_${"a".repeat(64)}`;
const latest = "req_01m95y2310rd2r03apt1bw9gzw";
const earlier = "req_01m95y22xaw6a3jysb1nc5rg2f";
const intake = "2026-12-06T15:00:00Z";

async function projectSession(page: Page, role: string) {
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-user", email: "sessions@example.test", email_verified: true },
    session_id: "browser-fixture", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: {
    accounts: [{ account_id: account, business_name: "Sessions fixture", role: "member" }],
  } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Default", is_default: true, role, client_ref: client },
  ] }));
}

test("Requests Sessions shows scoped receipts, exact totals, and the same window across pages", async ({ page }) => {
  await projectSession(page, "client_viewer");
  const summary = { id: group, first_request_at: intake, last_request_at: intake, requests: 2,
    statuses: { queued: 0, running: 0, succeeded: 2, failed: 0, canceled: 0, awaiting_reconciliation: 0 } };
  const tokens = { reported_requests: 2, input: 18, output: 6, reasoning: null, cached_input: 0, cache_write_input: null };
  let window: { from: string; to: string } | undefined;
  const scope = (requestUrl: string) => {
    const query = new URL(requestUrl).searchParams;
    expect(query.get("account_id")).toBe(account);
    expect(query.get("project_id")).toBe(project);
    expect(query.get("client_ref")).toBe(client);
    const from = query.get("from");
    const to = query.get("to");
    expect(Date.parse(to!) - Date.parse(from!)).toBe(3_600_000);
    return { query, window: { from: from!, to: to! } };
  };
  await page.route("**/v1/requests/sessions?*", (route) => {
    window = scope(route.request().url()).window;
    return route.fulfill({ json: { window, requests: 2, total_sessions: 1, sessions: [summary], next_after: null } });
  });
  await page.route(`**/v1/requests/sessions/${group}?*`, (route) => {
    const checked = scope(route.request().url());
    expect(checked.window).toEqual(window);
    const cursor = checked.query.get("after");
    expect([null, latest]).toContain(cursor);
    const receipt = { id: cursor ? earlier : latest, created_at: intake, status: "succeeded", model: cursor ? "Fixture model A" : "Fixture model B",
      provider: "self_hosted", reported_provider: cursor ? null : "Fixture downstream", estimated_usd_nanos: "200000000",
      provider_reported_usd_nanos: cursor ? null : "0", tokens };
    return route.fulfill({ json: { window, session: summary, estimated_usd_nanos: "400000000", provider_reported_usd_nanos: "0",
      provider_reported_requests: 1, tokens, providers: [{ provider: "self_hosted", requests: 2, succeeded: 2, upstream_observed: 2 }],
      requests: [receipt], next_after: cursor ? null : latest } });
  });
  await page.goto(path);
  await expect(page.getByRole("navigation", { name: "Requests navigation" }).getByRole("link", { name: "Sessions" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByText("1 session · 2 receipts")).toBeVisible();
  await page.getByRole("button", { name: /Session aaaaaaaaaaaa/ }).click();
  await expect(page.getByText("1 of 2 receipts reported cost")).toBeVisible();
  await expect(page.getByText("$0.400", { exact: true })).toBeVisible();
  await expect(page.getByText("$0.000", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Recorded tokens" }).getByText("0", { exact: true })).toBeVisible();
  await expect(page.getByText("2 routed · 2 responses observed")).toBeVisible();
  await expect(page.getByRole("link", { name: `View request ${latest}` })).toHaveAttribute("href", `${workspace}?project_id=${project}&request_id=${latest}`);
  await page.getByRole("navigation", { name: "Receipt pages" }).getByRole("button", { name: "Older" }).click();
  await expect(page.getByText("Fixture model A")).toBeVisible();
  await expect(page.getByText("1 of 2 receipts reported cost")).toBeVisible();
});

test("Billing viewers cannot read request sessions on a direct visit", async ({ page }) => {
  await projectSession(page, "billing_viewer");
  let reads = 0;
  await page.route("**/v1/requests/sessions?*", (route) => {
    reads += 1;
    return route.fulfill({ status: 403, json: {} });
  });
  await page.goto(path);
  await expect(page.getByText("Your billing viewer role can read usage for this project.")).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Requests navigation" }).getByRole("link", { name: "Sessions" })).toHaveCount(0);
  expect(reads).toBe(0);
});
