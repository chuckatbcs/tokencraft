import { expect, test, type Page } from "@playwright/test";
import type { UsageMetrics } from "../src/surfaces/comparison/api";

const account = "acct_studio";
const project = "proj_studio";
const client = "studio:rankings";
const path = `/dashboard/${account}/usage/rankings?project_id=${project}`;
const date = "2026-12-10T13:00:00Z";
const mode = { schema: "studio-image", text: "studio-chat", novel: "uncatalogued-old-model" };

function metrics(requests: number, extra: Partial<UsageMetrics> = {}): UsageMetrics {
  return { requests, succeeded: requests, canceled: 0, failed: 0, awaiting_reconciliation: 0, in_progress: 0,
    provider_requests: requests, completed_outputs: requests, estimated_usd_nanos: "50", in_progress_estimated_usd_nanos: "0",
    mock_reported_usd_nanos: "0", provider_reported_usd_nanos: null, provider_reports_missing_cost: 0,
    provider_input_tokens: null, provider_output_tokens: null, avg_success_latency_ms: requests ? 1000 : null, ...extra,
  };
}

async function workspace(page: Page, role = "developer") {
  await page.clock.setFixedTime(new Date(date));
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Unavailable in this fixture" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: { user: { id: "fixture-user", email: "owner@example.test", display_name: "Studio Operator", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role: "member" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [{ id: project, name: "Studio", role, is_default: true, client_ref: client }] }));
  await page.route("**/v1/catalog/models/scoped?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    expect(params.get("output_modalities")).toBe("all");
    return route.fulfill({ json: { models: [{ id: mode.schema, image: true, text: false, aspect_ratios: ["1:1"] },
      { id: mode.text, image: false, text: true, aspect_ratios: [] }],
    } });
  });
}

function report(params: URLSearchParams, groups: unknown[], totals: UsageMetrics, next_after: string | null = null) {
  return { project_id: project, window: { from: params.get("from"), to: params.get("to") }, as_of: date, source: "provider", currency: "USD",
    group_by: params.get("group_by"), ...(params.get("secondary_group_by") && { secondary_group_by: params.get("secondary_group_by") }),
    client_ref: client, provider: null, model: params.get("model"), groups, totals, next_after };
}

test("Project rankings follow all Usage pages, filter modality, and show exact cost and daily receipt drillthrough", async ({ page }) => {
  await workspace(page);
  await page.setViewportSize({ width: 360, height: 850 });
  const reads: URLSearchParams[] = [];
  const a = { key: mode.text, ...metrics(7, { provider_reported_usd_nanos: "9007199254740994", provider_input_tokens: 14, provider_output_tokens: 3 }) };
  const image = { key: mode.schema, ...metrics(2, { provider_reported_usd_nanos: "9007199254740995", avg_success_latency_ms: 500 }) };
  const older = { key: mode.novel, ...metrics(4, { provider_reports_missing_cost: 2 }) };
  const totals = metrics(13, { provider_reported_usd_nanos: "18014398509481989", provider_input_tokens: 14, provider_output_tokens: 3 });
  await page.route("**/v1/usage?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    reads.push(params);
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    expect(params.get("client_ref")).toBe(client);
    expect(params.get("limit")).toBe("92");
    const model = params.get("model");
    if (!model) {
      return route.fulfill({ json: params.get("after") ? report(params, [image, older], totals) : report(params, [a], totals, mode.text) });
    }
    expect(params.get("group_by")).toBe("day");
    expect(params.get("secondary_group_by")).toBe("model");
    const groups = [{ key: "2026-12-10", secondary_key: model, ...metrics(2, { provider_reported_usd_nanos: "9007199254740995" }) },
      { key: "2026-12-10", secondary_key: "alias-model", ...metrics(1, { provider_reported_usd_nanos: "888" }) }];
    return route.fulfill({ json: report(params, groups, metrics(3, { provider_reported_usd_nanos: "9007199254741883" })) });
  });
  await page.goto(path);
  const ranked = page.getByRole("list", { name: "Ranked project models" });
  await expect(ranked.getByRole("listitem")).toHaveCount(3);
  await expect(ranked.getByRole("listitem").first()).toContainText(mode.text);
  const modelReads = reads.filter((params) => params.get("group_by") === "model");
  expect(modelReads.some((params) => params.get("after") === mode.text)).toBe(true);
  expect(modelReads[0].get("from")).toBe("2026-12-04");
  await page.getByRole("combobox", { name: "Rank by" }).click();
  await page.getByRole("option", { name: "Provider-reported USD" }).click();
  await expect(ranked.getByRole("listitem").first()).toContainText(mode.schema);
  await expect(ranked.getByText("$9,007,199.254740995", { exact: true })).toBeVisible();
  await expect(ranked.getByRole("listitem").last()).toContainText("No recorded evidence");
  await page.getByRole("button", { name: `Show trend for ${mode.schema}` }).click();
  await expect(page.getByRole("button", { name: "2026-12-10: $9,007,199.254740995", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "View requests for this day" })).toHaveAttribute("href",
    `/dashboard/${account}/requests?project_id=${project}&from=2026-12-10&to=2026-12-11&client_ref=studio%3Arankings&model=${mode.schema}&exact_model=true`);
  await page.getByRole("combobox", { name: "Catalog modality" }).click();
  await page.getByRole("option", { name: "Text", exact: true }).click();
  await expect(ranked.getByRole("listitem")).toHaveCount(1);
  await expect(ranked.getByRole("link", { name: `View requests for ${mode.text}` })).toHaveAttribute("href",
    `/dashboard/${account}/requests?project_id=${project}&from=2026-12-04&to=2026-12-11&client_ref=studio%3Arankings&model=${mode.text}&exact_model=true`);
  await page.getByRole("button", { name: "30 days", exact: true }).click();
  await expect.poll(() => reads.filter((params) => params.get("group_by") === "model").at(-1)?.get("from")).toBe("2026-11-11");
  await expect(ranked.getByRole("listitem")).toHaveCount(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("Project rankings withhold usage when an incomplete page disagrees with the scope", async ({ page }) => {
  await workspace(page);
  await page.route("**/v1/usage?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    const page = report(params, [{ key: mode.text, ...metrics(1) }], metrics(2), params.has("after") ? null : "next");
    return route.fulfill({ json: params.has("after") ? { ...page, client_ref: "studio:sibling" } : page });
  });
  await page.goto(path);
  await expect(page.getByRole("alert")).toContainText("different usage scope or report window");
  await expect(page.getByRole("list", { name: "Ranked project models" })).toHaveCount(0);
});

test("Billing viewers can read rankings and trends without request drillthrough", async ({ page }) => {
  await workspace(page, "billing_viewer");
  await page.route("**/v1/usage?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    const group = params.has("secondary_group_by") ? { key: "2026-12-10", secondary_key: mode.text } : { key: mode.text };
    return route.fulfill({ json: report(params, [{ ...group, ...metrics(1) }], metrics(1)) });
  });
  await page.goto(path);
  await expect(page.getByRole("list", { name: "Ranked project models" })).toContainText(mode.text);
  await expect(page.getByRole("button", { name: "2026-12-10: 1", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: /View requests for/ })).toHaveCount(0);
});

test("Public rankings remain labeled examples without Usage reads", async ({ page }) => {
  await workspace(page);
  let reads = 0;
  await page.route("**/v1/usage?*", (route) => { reads++; return route.abort(); });
  await page.goto("/rankings");
  await expect(page.getByText(/Example data for exploring model rankings/)).toBeVisible();
  await expect(page.getByRole("link", { name: "Project rankings" })).toHaveAttribute("href", "/dashboard/usage/rankings");
  expect(reads).toBe(0);
});
