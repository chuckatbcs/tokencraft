import { expect, test, type Page } from "@playwright/test";
import { readFile } from "node:fs/promises";
import type { EndpointDescriptor, PerformanceBucket, PerformanceRange } from "../src/surfaces/dashboard/performance/providerPerformance";

const account = "acct_performance";
const project = "proj_performance";
const client = "perf:viewer";
const model = "observed-model";
const nextModel = "second-model";
const usage = `/dashboard/${account}/usage?project_id=${project}`;
const path = `/dashboard/${account}/usage/performance?project_id=${project}&model=${model}`;
const now = new Date("2026-12-10T14:30:00Z");
const send = "provider_send_to_completion";
const queue = "provider_acceptance_to_completion";
const endpoint = (offer_id: string, provider: string, latency_basis: EndpointDescriptor["latency_basis"], modelId = model): EndpointDescriptor => ({
  model: modelId, offer_id, provider, service_tier: "default", latency_basis,
});
const alpha = endpoint("alpha-route", "alpha", send);
const beta = endpoint("beta-route", "beta", send);
const queued = endpoint("queue-route", "queue", queue);
const inactive = endpoint("second-route", "second", send, nextModel);

async function workspace(page: Page, role: "admin" | "client_viewer" | "billing_viewer") {
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Missing fixture route" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-user", email: "performance@example.test", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: {
    accounts: [{ account_id: account, business_name: "Provider fixture", role: role === "admin" ? "owner" : "member" }],
  } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [{
    id: project, name: "Default", is_default: true, role, client_ref: role === "client_viewer" ? client : null,
  }] }));
}

function fixtureReport(offer: EndpointDescriptor, range: PerformanceRange) {
  const hours = range === "24h";
  const step = hours ? 3_600_000 : 86_400_000;
  const length = hours ? 24 : range === "7d" ? 7 : 30;
  const start = now.valueOf() - now.valueOf() % step - (length - 1) * step;
  const buckets: PerformanceBucket[] = [];
  for (let i = 0; i < length; i += 1) {
    const sampled = i === length - 1 || i === length - 3;
    const fast = offer === beta;
    const capped = sampled && offer === alpha;
    const samples = sampled ? capped ? 500 : 32 : 0;
    const completions = sampled ? capped ? 480 : 30 : 0;
    const latency = sampled ? fast ? 2200 : 4600 : null;
    const timedChat = sampled && offer.latency_basis === send;
    const b: PerformanceBucket = {
      start: new Date(start + i * step).toISOString(),
      end: i === length - 1 ? now.toISOString() : new Date(start + (i + 1) * step).toISOString(),
      samples, succeeded: completions, failed: sampled ? 1 : 0,
      unconfirmed: samples - completions - (sampled ? 1 : 0), truncated: capped,
      completion: { samples: completions, p50_ms: latency === null ? null : latency / 2, p90_ms: latency },
      first_output: timedChat ? { samples: 18, p50_ms: 400, p90_ms: null } : { samples: 0, p50_ms: null, p90_ms: null },
      throughput: timedChat ? { samples: 24, p10_tokens_per_second: 17.25, p50_tokens_per_second: 25.4 }
        : { samples: 0, p10_tokens_per_second: null, p50_tokens_per_second: null },
    };
    if (timedChat) b.tool_quality = fast
      ? { samples: 4, valid: 4, malformed_arguments: 0, unknown_tool: 0, contract_violation: 0, truncated: false }
      : { samples: 500, valid: 425, malformed_arguments: 40, unknown_tool: 20, contract_violation: 15, valid_bps: 8500, truncated: true };
    buckets.push(b);
  }
  return { ...offer, range, interval: hours ? "hour" : "day", sample_limit_per_bucket: 500, minimum_tail_samples: 20,
    from: buckets[0].start, to: now.toISOString(), observed_at: now.toISOString(), buckets };
}

test("compares client-scoped endpoints by clock, exposes evidence gaps, and re-queries the selected time window", async ({ page }) => {
  await workspace(page, "client_viewer");
  await page.setViewportSize({ width: 390, height: 860 });
  const reads: string[] = [];
  await page.route("**/v1/catalog/performance/endpoints?*", (route) => {
    expect(Object.fromEntries(new URL(route.request().url()).searchParams)).toEqual({
      project_id: project, account_id: account, client_ref: client,
    });
    return route.fulfill({ json: { endpoints: [alpha, beta, queued, inactive] } });
  });
  await page.route("**/v1/catalog/models/*/offers/*/performance?*", (route) => {
    const { pathname, searchParams } = new URL(route.request().url());
    const offer = [alpha, beta, queued, inactive].find((value) => pathname ===
      `/v1/catalog/models/${value.model}/offers/${value.offer_id}/performance`);
    expect(offer).toBeTruthy();
    expect(searchParams.get("account_id")).toBe(account);
    expect(searchParams.get("project_id")).toBe(project);
    expect(searchParams.get("client_ref")).toBe(client);
    const range = searchParams.get("range") as PerformanceRange;
    reads.push(`${offer!.offer_id}/${range}`);
    return route.fulfill({ json: fixtureReport(offer!, range) });
  });

  await page.goto(`${path}&offer=retired-route`);
  await expect(page.getByText("The linked endpoint retired-route is unavailable in this project.")).toBeVisible();
  await expect(page.getByText("0 of 4 selected")).toBeVisible();
  expect(reads).toHaveLength(0);
  await page.goto(path);
  await expect(page.getByRole("heading", { name: "Provider performance", exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Usage", exact: true })).toHaveAttribute("href", usage);
  const table = page.getByRole("region", { name: "Sortable provider endpoint comparison" });
  await expect(table.getByRole("rowheader")).toHaveCount(2);
  await expect(table.getByRole("rowheader").first()).toContainText("alpha-route");
  await expect(table.getByText("480/500 succeeded")).toBeVisible();
  await expect(table.getByText("Sampling cap reached")).toBeVisible();
  await expect(table.getByText("18/20 for percentile").first()).toBeVisible();
  await expect(table.getByText("25.4 tokens/s").first()).toBeVisible();
  await expect(page.getByText("In progress", { exact: true })).toBeVisible();

  await table.getByRole("button", { name: "p90 completion", exact: true }).click();
  await expect(table.getByRole("rowheader").first()).toContainText("beta-route");
  const chart = page.getByLabel("Provider performance chart");
  await expect(chart.getByRole("button")).toHaveCount(7);
  await chart.getByRole("button", { name: "Dec 9 UTC, alpha-route: no measurement, beta-route: no measurement" }).click();
  await expect(table.getByText("0 sampled").first()).toBeVisible();
  await expect(page.getByText("In progress", { exact: true })).toHaveCount(0);
  await chart.getByRole("button", { pressed: true }).press("ArrowLeft");
  await expect(table.getByText("480/500 succeeded")).toBeVisible();
  await page.getByRole("combobox", { name: "Trend metric" }).click();
  await page.getByRole("option", { name: "Tool-call validity" }).click();
  await expect(chart.getByRole("button", { pressed: true })).toHaveAccessibleName(/alpha-route: 85% from a capped sample, beta-route: no measurement/);
  await expect(table.getByText("425/500 valid")).toBeVisible();
  await expect(table.getByText("20 unknown tool")).toBeVisible();
  await expect(table.getByText("4/4 valid")).toBeVisible();
  await expect(table.getByText("20 samples for rate")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  await page.getByRole("combobox", { name: "Latency clock" }).click();
  await page.getByRole("option", { name: "Acceptance to completion" }).click();
  await expect(table.getByRole("rowheader")).toHaveCount(1);
  await expect(table.getByRole("rowheader").first()).toContainText("queue-route");
  await expect(table.getByText("tokens/s")).toHaveCount(0);
  await expect(page.getByRole("link", { name: /receipt/i })).toHaveCount(0);

  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download performance CSV" }).click()]);
  expect(download.suggestedFilename()).toBe("tokencraft-provider-performance-7d.csv");
  const [header, ...records] = (await readFile(await download.path(), "utf8")).trimEnd().split("\r\n");
  expect(header).toContain("latency_basis");
  expect(records).toHaveLength(21);
  expect(records.filter((line) => line.includes(`"${queue}"`))).toHaveLength(7);
  expect(records.filter((line) => line.includes(`"${send}"`))).toHaveLength(14);
  expect(records.every((line) => line.startsWith(`"${account}","${project}","${client}",`))).toBe(true);
  expect(header).toContain("tool_quality_malformed_arguments");
  expect(records.some((line) => line.endsWith(",500,425,40,20,15,8500,true"))).toBe(true);
  expect(records.some((line) => line.endsWith(",0,,,0,,,0,,,,,,,,,"))).toBe(true);

  await page.getByRole("combobox", { name: "Observation window" }).click();
  await page.getByRole("option", { name: "24 hours" }).click();
  await expect(chart.getByRole("button")).toHaveCount(24);
  await expect.poll(() => reads.filter((key) => key.endsWith("/24h")).sort()).toEqual(["alpha-route/24h", "beta-route/24h", "queue-route/24h"]);
  await page.getByRole("combobox", { name: "Performance model" }).click();
  await page.getByRole("option", { name: nextModel }).click();
  await expect(table.getByRole("rowheader")).toContainText("second-route");
  await expect(page).toHaveURL(new RegExp(`model=${nextModel}.*range=24h`));
});

test("eventual observation errors stay per endpoint and billing viewer makes no history reads", async ({ page }) => {
  await workspace(page, "admin");
  let inventoryReads = 0;
  await page.route("**/v1/catalog/performance/endpoints?*", (route) => {
    inventoryReads += 1;
    return route.fulfill({ json: { endpoints: [alpha, beta] } });
  });
  let broken = true;
  await page.route("**/v1/catalog/models/*/offers/*/performance?*", (route) => {
    const id = new URL(route.request().url()).pathname.split("/").at(-2);
    if (id === beta.offer_id && broken) return route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Provider binding changed" } } });
    return route.fulfill({ json: fixtureReport(id === alpha.offer_id ? alpha : beta, "7d") });
  });
  await page.goto(path);
  await expect(page.getByRole("alert")).toHaveText("Provider binding changed");
  await expect(page.getByRole("rowheader")).toHaveCount(1);
  const initialReads = inventoryReads;
  broken = false;
  await page.getByRole("button", { name: "Refresh observations" }).click();
  await expect(page.getByRole("rowheader")).toHaveCount(2);
  expect(inventoryReads).toBe(initialReads + 1);
  const updatedReads = inventoryReads;

  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [{
    id: project, name: "Default", is_default: true, role: "billing_viewer", client_ref: null,
  }] }));
  await page.reload();
  await expect(page.getByText("Provider performance requires project request access.", { exact: false })).toBeVisible();
  expect(inventoryReads).toBe(updatedReads);
});
