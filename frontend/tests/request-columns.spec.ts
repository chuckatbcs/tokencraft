import { expect, test } from "@playwright/test";

const account = "acct_columns";
const project = "proj_columns";
const otherProject = "proj_columns_other";
const history = `/dashboard/${account}/requests`;
const scopedUrl = `${history}?project_id=${project}&status=succeeded`;
const created = "2026-12-03T00:00:00Z";

test("History columns preserve scope, real zeros, response boundaries, and the compact layout", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 });
  let user = "column-test-first";
  let client: string | null = "batch-client";
  await page.route("**/v1/**", route => route.fulfill({ status: 404, json: { error: { message: "Unavailable in this fixture" } } }));
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: user, email: "columns@example.test", email_verified: true }, session_id: `${user}-session`, sso_providers: [],
  } }));
  await page.route("**/v1/accounts", route => route.fulfill({ json: {
    accounts: [{ account_id: account, business_name: "Columns fixture", role: "member" }],
  } }));
  await page.route("**/v1/projects?*", route => route.fulfill({ json: [
    { id: project, name: "Default", is_default: true, role: client ? "client_viewer" : "admin", client_ref: client },
    { id: otherProject, name: "Other project", is_default: false, role: "admin", client_ref: null },
  ] }));
  const listQueries: URLSearchParams[] = [];
  await page.route("**/v1/model-requests?*", route => {
    const params = new URL(route.request().url()).searchParams;
    listQueries.push(params);
    const base = { created_at: created, status: "succeeded", provider: "fal", cost_state: "estimated", upstream: null };
    return route.fulfill({ json: { requests: [
      { ...base, id: "req_measured", model: "Measured", app_ref: "nightly-run", client_ref: client,
        upstream: { input_tokens: 0, output_tokens: null, reported_usd_nanos: "0", result_observed_at: created,
          provider_charge: { provider: "fal", observed_at: created, quantity: "0", unit: "credit" } } },
      { ...base, id: "req_unknown", model: "Unknown" },
    ], next_after: null } });
  });
  await page.goto(scopedUrl);
  const columns = page.getByRole("button", { name: "Columns", exact: true });
  const inputs = page.getByRole("columnheader", { name: "Provider input tokens" });
  const table = page.getByRole("table");
  await expect(table.getByRole("columnheader", { name: "Provider", exact: true })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: "Created" })).toBeVisible();
  await expect(table.getByRole("columnheader", { name: "Cost (USD)" })).toBeVisible();
  await expect(inputs).toHaveCount(0);

  const picker = page.getByRole("group", { name: "Visible columns" });
  const count = listQueries.length;
  await columns.click();
  const inputTokens = picker.getByRole("checkbox", { name: "Provider input tokens" });
  await inputTokens.focus();
  await page.keyboard.press("Space");
  await expect(inputTokens).toBeChecked();
  for (const label of ["Provider output tokens", "Result observed", "Provider charge", "App reference"]) {
    await picker.getByRole("checkbox", { name: label }).click();
  }
  await picker.getByRole("checkbox", { name: "Provider", exact: true }).click();
  await expect(table.getByRole("columnheader", { name: "Provider", exact: true })).toHaveCount(0);
  await expect(inputs).toBeVisible();
  const measured = table.getByRole("row").filter({ hasText: "Measured" });
  const unknown = table.getByRole("row").filter({ hasText: "Unknown" });
  await expect(measured.locator('[data-column="input"]')).toHaveText("0");
  await expect(measured.locator('[data-column="output"]')).toHaveAccessibleName("Unavailable");
  await expect(measured.locator('[data-column="observed"] time')).toHaveAttribute("datetime", created);
  await expect(measured.getByText("0 ms from admission", { exact: true })).toBeVisible();
  await expect(measured.locator('[data-column="charge"]')).toHaveText("0 credits");
  await expect(measured.locator('[data-column="cost"]')).toContainText("Provider reported");
  await expect(measured.locator('[data-column="app"]')).toHaveText("nightly-run");
  await expect(unknown.locator('[data-column="input"]')).toHaveAccessibleName("Unavailable");
  await expect(unknown.locator('[data-column="observed"]')).toHaveAccessibleName("Unavailable");
  await expect(page).toHaveURL(scopedUrl);
  expect(listQueries).toHaveLength(count);
  expect(listQueries[0].get("account_id")).toBe(account);
  expect(listQueries[0].get("project_id")).toBe(project);
  expect(listQueries[0].get("status")).toBe("succeeded");
  await page.keyboard.press("Escape");
  await expect(columns).toBeFocused();
  await expect(picker).toBeHidden();

  await page.reload();
  await expect(inputs).toBeVisible();
  await page.setViewportSize({ width: 390, height: 850 });
  await expect(columns).toBeHidden();
  await expect(inputs).toBeHidden();
  await expect(measured.getByText(/fal/)).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await page.setViewportSize({ width: 1440, height: 900 });

  await page.goto(`${history}?project_id=${otherProject}`);
  await expect(table.getByRole("columnheader", { name: "Provider", exact: true })).toBeVisible();
  await expect(inputs).toHaveCount(0);
  user = "column-test-second";
  await page.goto(scopedUrl);
  await expect(table.getByRole("columnheader", { name: "Provider", exact: true })).toBeVisible();
  await expect(inputs).toHaveCount(0);
  user = "column-test-first";
  client = null;
  await page.goto(scopedUrl);
  await expect(table.getByRole("columnheader", { name: "Provider", exact: true })).toBeVisible();
  await expect(inputs).toHaveCount(0);
  client = "batch-client";
  await page.goto(scopedUrl);
  await expect(inputs).toBeVisible();
  await columns.click();
  await picker.getByRole("button", { name: "Reset columns" }).click();
  await expect(columns).toBeFocused();
  await page.reload();
  await expect(table.getByRole("columnheader", { name: "Provider", exact: true })).toBeVisible();
  await expect(inputs).toHaveCount(0);
});
