import { expect, test, type Page } from "@playwright/test";
import type { SavedReport, SaveReport } from "../src/surfaces/dashboard/usage/analyticsReports";

const account = "acct_studio";
const project = "proj_studio";
const asOf = "2026-03-10T06:30:00.000Z";
const path = `/dashboard/${account}/usage?project_id=${project}`;
const totals = {
  requests: 2, succeeded: 2, canceled: 0, failed: 0, awaiting_reconciliation: 0, in_progress: 0,
  provider_requests: 2, completed_outputs: 2, estimated_usd_nanos: "120", in_progress_estimated_usd_nanos: "0",
  mock_reported_usd_nanos: "0", provider_reported_usd_nanos: "110", provider_reports_missing_cost: 0,
  provider_input_tokens: 400, provider_output_tokens: 50, avg_success_latency_ms: 200,
  prompt_cache: { requests: 2, cached_input_tokens: 125, cache_write_input_tokens: null },
};

async function workspace(page: Page, role = "developer") {
  await page.clock.setFixedTime(new Date(asOf));
  await page.route("**/v1/**", route => route.fulfill({ status: 404, json: { error: { code: "not_found" } } }));
  await page.route("**/v1/api_status", route => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", route => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: "fixture-user", email: "studio@example.test", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", route => route.fulfill({ json: { accounts: [
    { account_id: account, business_name: "Studio", role: "member" },
  ] } }));
  await page.route("**/v1/projects?*", route => route.fulfill({ json: [
    { id: project, name: "Default", is_default: true, role, client_ref: null },
  ] }));
  const calls: URLSearchParams[] = [];
  await page.route("**/v1/usage?*", route => {
    const params = new URL(route.request().url()).searchParams;
    calls.push(params);
    return route.fulfill({ json: {
      project_id: project, window: { from: params.get("from"), to: params.get("to") }, as_of: asOf, currency: "USD", source: "provider",
      group_by: params.get("group_by"), secondary_group_by: params.get("secondary_group_by"), client_ref: params.get("client_ref"),
      app_ref: params.get("app_ref"), provider: params.get("provider"), model: params.get("model"),
      groups: [], totals, next_after: null,
    } });
  });
  return calls;
}

function expectScope(url: string) {
  const params = new URL(url).searchParams;
  expect(params.get("account_id")).toBe(account);
  expect(params.get("project_id")).toBe(project);
}

test("Usage saves and reopens a shared rolling report, preserving a failed write intent", async ({ page }) => {
  const reads = await workspace(page);
  await page.setViewportSize({ width: 390, height: 844 });
  let saved: SavedReport | null = null;
  const writes: { id: string; body: SaveReport }[] = [];
  await page.route("**/v1/analytics/reports?*", route => {
    expectScope(route.request().url());
    return route.fulfill({ json: { reports: saved ? [saved] : [], next_after: null } });
  });
  await page.route("**/v1/analytics/reports/report_*?*", route => {
    const request = route.request();
    expectScope(request.url());
    const id = new URL(request.url()).pathname.split("/").at(-1)!;
    if (request.method() === "PUT") {
      const body = request.postDataJSON() as SaveReport;
      writes.push({ body, id });
      if (writes.length === 1) return route.fulfill({ status: 503, json: { error: { message: "The report save was interrupted." } } });
      const { expected_revision, ...report } = body;
      saved = { ...report, id, project_id: project, revision: expected_revision + 1, can_edit: true, updated_at: asOf };
      return route.fulfill({ status: expected_revision === 0 ? 201 : 200, json: saved });
    }
    if (request.method() === "DELETE") {
      expect(request.postDataJSON()).toEqual({ expected_revision: 2 });
      saved = null;
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ json: saved });
  });

  await page.goto(path);
  await page.getByText("More filters").click();
  await page.getByRole("textbox", { name: "App reference" }).fill("studio-app");
  await page.getByRole("button", { name: "Apply filters" }).click();
  await page.getByRole("combobox", { name: "Then by" }).click();
  await page.getByRole("option", { name: "Selected provider", exact: true }).click();
  await page.getByRole("combobox", { name: "Chart metric" }).click();
  await page.getByRole("option", { name: "Cached input tokens", exact: true }).click();
  await page.getByRole("button", { name: "Compare previous period" }).click();
  await page.getByRole("button", { name: "Saved reports", exact: true }).click();
  await page.getByRole("textbox", { name: "Report name" }).fill("Cache review");
  await page.getByRole("combobox", { name: "Report visibility" }).click();
  await page.getByRole("option", { name: "Project readers" }).click();
  await page.getByRole("combobox", { name: "Report date behavior" }).click();
  await page.getByRole("option", { name: "Roll with today in UTC" }).click();
  await page.getByRole("button", { name: "Save current report" }).click();
  await expect(page.getByRole("alert")).toContainText("The report save was interrupted.");
  await page.getByRole("button", { name: "Retry original change" }).click();
  await expect(page.getByText("Report saved.", { exact: true })).toBeVisible();
  expect(writes[0].id).toMatch(/^report_[0-7][0-9a-hjkmnp-tv-z]{25}$/);
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[0].body).toEqual({
    label: "Cache review", visibility: "project", expected_revision: 0, spec: {
      window: { type: "rolling", days: 7 }, filters: { app_ref: "studio-app" },
      group_by: "model", secondary_group_by: "provider",
      chart: { metric: "cached_input_tokens", interval: "auto", compare_previous: true },
    },
  });

  await page.clock.setFixedTime(new Date("2026-03-13T12:00:00Z"));
  await page.reload();
  await expect(page.getByText("Cache review · Revision 1")).toBeVisible();
  await expect(page.getByRole("button", { name: "Hide period comparison" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Copy report link" })).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Chart metric" })).toContainText("Cached input tokens");
  await expect.poll(() => reads.some((params) => params.get("from") === "2026-03-07" && params.get("to") === "2026-03-14" &&
    params.get("app_ref") === "studio-app" && params.get("secondary_group_by") === "provider")).toBe(true);
  expect(new URL(page.url()).searchParams.get("saved_report")).toBe(writes[0].id);
  expect(new URL(page.url()).searchParams.has("app_ref")).toBe(false);

  await page.getByRole("textbox", { name: "Report name" }).fill("Updated review");
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Updated review · Revision 2")).toBeVisible();
  expect(writes.at(-1)?.body.expected_revision).toBe(1);
  await page.getByRole("button", { name: "Remove report" }).click();
  await page.getByRole("button", { name: "Confirm removal" }).click();
  await expect(page.getByText("No saved reports in this project.")).toBeVisible();
  await expect(page.getByText("Report removed.")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("a project-shared report opens for a billing viewer with copy controls and no request links", async ({ page }) => {
  await workspace(page, "billing_viewer");
  const id = "report_" + "a".repeat(32);
  const shared: SavedReport = {
    id, project_id: project, label: "Shared costs", revision: 4, visibility: "project", can_edit: false, updated_at: asOf,
    spec: { window: { type: "fixed", from: "2026-03-01", to: "2026-03-08" }, filters: {}, group_by: "model",
      chart: { metric: "provider", interval: "week", compare_previous: false } },
  };
  await page.route("**/v1/analytics/reports?*", route => route.fulfill({ json: { reports: [shared], next_after: null } }));
  await page.route(`**/v1/analytics/reports/${id}?*`, route => route.fulfill({ json: shared }));
  await page.goto(`${path}&saved_report=${id}`);
  await expect(page.getByText("Shared costs · Revision 4")).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Chart interval" })).toContainText("Weekly");
  await expect(page.getByRole("button", { name: "Save a copy" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Remove report" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Matching requests" })).toHaveCount(0);
});
