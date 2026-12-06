import { expect, test, type Page } from "@playwright/test";
import type { RequestHistogramDay } from "../src/surfaces/requests/requestHistogram";

const account = "acct_volume";
const project = "proj_volume";
const client = "histogram-client";
const base = `/dashboard/${account}/requests`;
const history = `${base}?project_id=${project}`;
const first = "2025-01-09";
const middle = "2025-01-10";
const end = "2025-01-12";
const next = "req_00000000000000000000000001";
const key = "svc_fixture";
const credential = "pkey_fixture";

async function session(page: Page, withKeyFilters = true) {
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Unavailable in this fixture" } } }));
  await page.route("**/openapi.json", (route) => {
    const fields = withKeyFilters ? ["api_key_ref", "credential_id", "api_key_unattributed"] : [];
    return route.fulfill({ json: { paths: {
      "/v1/requests": { get: { parameters: fields.map((name) => ({ name, in: "query" })) } },
      "/v1/usage": { get: { parameters: [] } },
    } } });
  });
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-user", email: "histogram@example.test", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: {
    accounts: [{ account_id: account, business_name: "Histogram fixture", role: "member" }],
  } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Studio", is_default: true, role: "client_viewer", client_ref: client },
  ] }));
}

function row(id: string, model: string) {
  return {
    id, model, status: "failed", provider: "self_hosted", created_at: `${first}T12:30:00Z`,
    client_ref: client, app_ref: "app-fixture", api_key_ref: key, credential_id: credential, chat_options: {},
    cost_state: "estimated", mock_result: null, mock_reported_usd_nanos: null, supplier_settlement: null,
    upstream: null, estimated_usd_nanos: 100,
  };
}

function day(day: string, counts: Partial<RequestHistogramDay> = {}): RequestHistogramDay {
  return { day, total: 0, succeeded: 0, failed: 0, canceled: 0, running: 0, queued: 0, awaiting_reconciliation: 0, ...counts };
}

function scoped(url: string) {
  const query = new URL(url).searchParams;
  expect(query.get("account_id")).toBe(account);
  expect(query.get("project_id")).toBe(project);
  return query;
}

test("full-window request volume keeps exact filters and never follows the page cursor", async ({ page }) => {
  await session(page);
  await page.setViewportSize({ width: 375, height: 859 });
  const listQueries: URLSearchParams[] = [];
  const histogramQueries: URLSearchParams[] = [];
  const originalFilters = {
    model: "observed", exact_model: "true", api_key_ref: key, credential_id: credential,
    app_ref: "app-fixture", provider: "self_hosted", diagnostic: "failed_or_warning",
  };
  function checkFilters(params: URLSearchParams) {
    for (const [field, value] of Object.entries(originalFilters)) expect(params.get(field)).toBe(value);
  }
  await page.route("**/v1/model-requests?*", (route) => {
    const query = scoped(route.request().url());
    checkFilters(query);
    listQueries.push(query);
    return route.fulfill({ json: {
      diagnostic: originalFilters.diagnostic,
      requests: [row(next, query.get("after") ? "Older displayed request" : "Newest displayed request")],
      next_after: query.has("after") || query.get("to") === middle ? null : next,
    } });
  });
  await page.route("**/v1/requests/histogram?*", (route) => {
    const query = scoped(route.request().url());
    checkFilters(query);
    expect(query.has("after")).toBe(false);
    histogramQueries.push(query);
    const buckets = [
      day(first, { total: 120, succeeded: 100, failed: 15, awaiting_reconciliation: 5 }),
      day(middle), day("2025-01-11", { total: 2, failed: 2 }),
    ];
    if (query.get("to") === middle) buckets.splice(1);
    return route.fulfill({ json: { project_id: project, client_ref: client,
      from: first, to: query.get("to"), total: buckets.reduce((sum, point) => sum + point.total, 0), buckets,
    } });
  });
  const chart = page.getByRole("region", { name: "Requests by UTC day" });
  const params = new URLSearchParams({ ...originalFilters, from: first, to: end });
  await page.goto(`${history}&${params}`);
  await expect(chart.getByText("122 requests", { exact: false })).toBeVisible();
  await expect(chart.getByRole("button", { name: `Filter to ${middle} UTC, 0 requests` })).toBeVisible();
  const readCount = histogramQueries.length;
  await page.getByRole("button", { name: "Older requests", exact: true }).click();
  await expect(page.getByRole("button", { name: /Older displayed request/ })).toBeVisible();
  await expect(chart.getByText("122 requests", { exact: false })).toBeVisible();
  expect(histogramQueries).toHaveLength(readCount);
  expect(listQueries.at(-1)?.get("after")).toBe(next);
  const bar = chart.getByRole("button", { name: `Filter to ${first} UTC, 120 requests, 20 failed or unconfirmed` });
  await bar.focus();
  await expect(chart.getByText("100 succeeded")).toBeVisible();
  await expect(chart.getByText("15 failed")).toBeVisible();
  await bar.press("ArrowRight");
  await expect(chart.getByText("No requests", { exact: true })).toBeVisible();
  await bar.click();
  await expect(page.getByRole("heading", { name: "Request history" })).toBeFocused();
  await expect(chart.getByText("120 requests", { exact: false })).toBeVisible();
  await expect.poll(() => histogramQueries.at(-1)?.get("to")).toBe(middle);
  expect(listQueries.at(-1)?.get("after")).toBeNull();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(375);
});

test("request histogram rejects mismatched scope, retries to empty, and stays off the Library", async ({ page }) => {
  await session(page);
  await page.route("**/v1/model-requests?*", (route) => route.fulfill({ json: {
    requests: route.request().url().includes("status=") ? [] : [row(next, "History stays visible")], next_after: null,
  } }));
  let reads = 0;
  let correctScope = false;
  await page.route("**/v1/requests/histogram?*", (route) => {
    const query = scoped(route.request().url());
    reads += 1;
    return route.fulfill({ json: { project_id: project, client_ref: correctScope ? client : "unrelated-client",
      from: first, to: query.get("to"), total: 0, buckets: [day(first)] } });
  });
  const chart = page.getByRole("region", { name: "Requests by UTC day" });
  await page.goto(`${history}&from=${first}&to=${middle}`);
  await expect(chart.getByRole("alert")).toHaveText("The gateway did not return a matching request histogram.");
  await expect(page.getByText("History stays visible")).toBeVisible();
  correctScope = true;
  await chart.getByRole("button", { name: "Retry volume" }).click();
  await expect(chart.getByText("No matching requests in this UTC window.")).toBeVisible();
  const readCount = reads;
  await page.getByRole("navigation", { name: "Requests navigation" }).getByRole("link", { name: "Library" }).click();
  await expect(page.getByText("No generated results to show.")).toBeVisible();
  expect(reads).toBe(readCount);
});

test("history key attribution gate also prevents histogram reads", async ({ page }) => {
  await session(page, false);
  let histogramReads = 0;
  await page.route("**/v1/requests/histogram?*", (route) => { histogramReads += 1; return route.abort(); });
  await page.goto(`${history}&credential_id=${credential}`);
  await expect(page.getByText("This gateway does not support API-key filters. Remove those filters to continue.")).toBeVisible();
  await expect(page.getByRole("region", { name: "Requests by UTC day" })).toHaveCount(0);
  expect(histogramReads).toBe(0);
});
