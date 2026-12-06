import { readFile } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import type { UsageMetrics } from "../src/surfaces/comparison/api";

const account = "acct_studio";
const project = "proj_studio";
const asOf = "2026-03-10T06:30:00.000Z";
const exact = "9007199254740995";
const csv = `row_type,estimated_usd_nanos\r\ntotal,${exact}\r\ngroup,${exact}\r\n`;
const totals: UsageMetrics = {
  requests: 2, succeeded: 1, canceled: 0, failed: 0, awaiting_reconciliation: 0, in_progress: 1,
  provider_requests: 2, completed_outputs: 1, estimated_usd_nanos: exact,
  in_progress_estimated_usd_nanos: "0", mock_reported_usd_nanos: "0", provider_reported_usd_nanos: exact,
  provider_reports_missing_cost: 1, provider_input_tokens: null, provider_output_tokens: null, avg_success_latency_ms: null,
};

test("paired Usage pages keep both dimensions in history links and export the entire active filter", async ({ page }) => {
  await page.clock.setFixedTime(new Date(asOf));
  await page.setViewportSize({ width: 390, height: 844 });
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
    { id: project, name: "Default", is_default: true, role: "developer", client_ref: null },
  ] }));

  const pairs: URLSearchParams[] = [];
  await page.route("**/v1/usage?*", route => {
    const params = new URL(route.request().url()).searchParams;
    const second = params.get("secondary_group_by");
    if (second) pairs.push(params);
    const after = params.get("after");
    const groups = second === "provider" ? [{ ...totals, key: "runtime_image", secondary_key: after ? "self_hosted" : "fal" }] : [];
    return route.fulfill({ json: {
      project_id: project, window: { from: params.get("from"), to: params.get("to") }, as_of: asOf, currency: "USD", source: "provider",
      group_by: params.get("group_by"), ...(second ? { secondary_group_by: second } : {}), client_ref: params.get("client_ref"),
      app_ref: params.get("app_ref"), provider: params.get("provider"), model: params.get("model"),
      groups, totals, next_after: second === "provider" && !after ? "g2~paired-cursor" : null,
    } });
  });
  const exports: URLSearchParams[] = [];
  await page.route("**/v1/usage.csv?*", route => {
    exports.push(new URL(route.request().url()).searchParams);
    if (exports.length === 1) return route.fulfill({ status: 400, json: { error: { code: "bad_request", message: "Narrow filters to export usage" } } });
    return route.fulfill({ contentType: "text/csv; charset=utf-8", body: csv });
  });

  await page.goto(`/dashboard/${account}/usage?project_id=${project}`);
  await page.getByText("More filters").click();
  await page.getByRole("textbox", { name: "App reference" }).fill("studio-app");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page.getByRole("combobox", { name: "Then by" }).click();
  await page.getByRole("option", { name: "Selected provider", exact: true }).click();

  const table = page.getByRole("region", { name: "Usage by model and selected provider" });
  await expect(table.getByRole("columnheader", { name: "Selected provider", exact: true })).toBeVisible();
  await expect(table.getByRole("link", { name: /View requests for .*fal/ })).toHaveAttribute("href",
    `/dashboard/${account}/requests?project_id=${project}&from=2026-03-04&to=2026-03-11&app_ref=studio-app&model=runtime_image&exact_model=true&provider=fal`);
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(table.getByRole("link", { name: /Self-hosted/ })).toBeVisible();
  expect(pairs.at(-1)?.get("after")).toBe("g2~paired-cursor");
  const button = page.getByRole("button", { name: "Download CSV" });
  await button.click();
  await expect(page.getByRole("alert")).toContainText("Narrow filters to export usage");
  const [download] = await Promise.all([page.waitForEvent("download"), button.click()]);
  expect(download.suggestedFilename()).toBe("tokencraft-usage-2026-03-04-model-provider.csv");
  expect(await readFile(await download.path(), "utf8")).toBe(csv);
  expect(exports.map(query => Object.fromEntries(query))).toEqual(Array(2).fill({
    account_id: account, project_id: project, from: "2026-03-04", to: "2026-03-11",
    group_by: "model", secondary_group_by: "provider", app_ref: "studio-app",
  }));
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("billing viewers can read scoped exact cache counts and distinguish zero from absent coverage", async ({ page }) => {
  await page.clock.setFixedTime(new Date(asOf));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route("**/v1/**", route => route.fulfill({ status: 404, json: { error: { code: "not_found" } } }));
  await page.route("**/v1/api_status", route => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", route => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: "fixture-billing", email: "billing@example.test", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", route => route.fulfill({ json: {
    accounts: [{ account_id: account, business_name: "Studio", role: "member" }],
  } }));
  await page.route("**/v1/projects?*", route => route.fulfill({ json: [
    { id: project, name: "Default", is_default: true, role: "billing_viewer", client_ref: null },
  ] }));
  await page.route("**/v1/usage?*", route => {
    const params = new URL(route.request().url()).searchParams;
    return route.fulfill({ json: {
      project_id: project, window: { from: params.get("from"), to: params.get("to") }, as_of: asOf, currency: "USD", source: "provider",
      group_by: params.get("group_by"), client_ref: params.get("client_ref"), app_ref: params.get("app_ref"),
      provider: null, model: null, groups: [], totals: { ...totals, prompt_cache: { requests: 1, cached_input_tokens: 48, cache_write_input_tokens: null } }, next_after: null,
    } });
  });
  const reads: Record<string, string>[] = [];
  await page.route("**/v1/usage/response-cache?*", route => {
    const params = new URL(route.request().url()).searchParams;
    const from = params.get("from")!;
    reads.push(Object.fromEntries(params));
    const hasCoverage = !from.startsWith("2000-");
    return route.fulfill({ json: { project_id: project, as_of: asOf, window: { from, to: params.get("to") },
      coverage: hasCoverage ? { from: "2026-03-09T00:00:00Z", to: asOf } : null,
      totals: hasCoverage ? (params.has("app_ref") ? { hits: 0, coalesced: 0 } : { hits: 8, coalesced: 2 }) : null,
    } });
  });
  await page.goto(`/dashboard/${account}/usage?project_id=${project}`);
  const card = page.getByRole("region", { name: "Exact response cache" });
  await expect(card.getByText("8", { exact: true })).toBeVisible();
  await expect(card.getByText("2", { exact: true })).toBeVisible();
  await expect(card.getByText(/Evidence from/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Provider prompt cache" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Matching requests" })).toHaveCount(0);
  expect(reads[0]).toEqual({ account_id: account, project_id: project, from: "2026-03-04", to: "2026-03-11" });
  await page.getByText("More filters").click();
  await page.getByRole("textbox", { name: "App reference" }).fill("studio-app");
  await page.getByRole("textbox", { name: "Client reference" }).fill("studio-client");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(card.getByText("0", { exact: true })).toHaveCount(2);
  expect(reads.at(-1)).toMatchObject({ account_id: account, project_id: project, app_ref: "studio-app", client_ref: "studio-client" });

  await page.getByRole("button", { name: "Custom" }).click();
  await page.getByLabel("Start date (UTC)").fill("2000-01-01");
  await page.getByLabel("Through date (UTC)").fill("2000-01-02");
  await page.getByRole("button", { name: "Apply dates" }).click();
  await expect(card.getByText("No response cache coverage for this date range.")).toBeVisible();
  await expect(card.getByText("0", { exact: true })).toHaveCount(0);
  await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBe(390);
});
