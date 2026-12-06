import { expect, test, type Page } from "@playwright/test";

const account = "acct_tools";
const project = "proj_tools";
const client = "studio:fixture";
const url = `/playground?account_id=${account}&project_id=${project}`;

async function mockWorkspace(page: Page, role: string) {
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: {} }));
  await page.route("**/v1/readyz", (route) => route.fulfill({ json: { status: "ready" } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-user", email: "tools@example.test", email_verified: true }, session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: {
    accounts: [{ account_id: account, business_name: "Studio", role: "member" }],
  } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Studio", role, is_default: true, client_ref: client },
  ] }));
}

test("checks a synthetic tool suite and displays exact case and call results", async ({ page }) => {
  await mockWorkspace(page, "developer");
  await page.setViewportSize({ width: 390, height: 844 });
  let calls = 0;
  await page.route("**/v1/chat/tool-checks?*", (route) => {
    calls++;
    const request = route.request();
    const scope = new URL(request.url()).searchParams;
    expect(scope.get("account_id")).toBe(account);
    expect(scope.get("project_id")).toBe(project);
    expect(request.headers()["x-tokencraft-client-ref"]).toBe(client);
    expect(request.headers()["idempotency-key"]).toBeUndefined();
    const suite = request.postDataJSON();
    expect(suite.cases.map((row: { expected_tools: string[] }) => row.expected_tools)).toEqual([
      ["find_booking"], [], ["find_booking"],
    ]);
    return route.fulfill({ json: { cases: [
      { status: "passed", issues: [] },
      { status: "passed", issues: [] },
      { status: "failed", issues: [{ code: "schema_mismatch", call_index: 0 }] },
    ] } });
  });
  for (const path of ["**/v1/chat/completions*", "**/v1/chat/batches*", "**/v1/requests*"]) {
    await page.route(path, (route) => {
      expect(route.request().method()).not.toBe("POST");
      return route.fulfill({ status: 404, json: {} });
    });
  }
  await page.goto(url);
  await page.getByRole("button", { name: "Tool checks" }).click();
  await expect(page.getByRole("heading", { name: "Tool contract checks" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Run checks" })).toBeDisabled();
  const editor = page.getByRole("textbox", { name: "Tool suite JSON" });
  await editor.fill("{}");
  await page.getByRole("button", { name: "Run checks" }).click();
  await expect(page.getByRole("alert")).toContainText("one through sixteen cases");
  expect(calls).toBe(0);
  await page.getByRole("button", { name: "Load sample suite" }).click();
  await page.getByRole("button", { name: "Run checks" }).click();
  await expect(page.getByText("2 of 3 cases passed")).toBeVisible();
  await expect(page.getByText("Call 1 · The argument object violates the declared schema.")).toBeVisible();
  expect(calls).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
  await editor.fill("{}");
  await expect(page.getByText("2 of 3 cases passed")).toHaveCount(0);
});

test("keeps tool checks unavailable to a read-only project session", async ({ page }) => {
  await mockWorkspace(page, "client_viewer");
  await page.goto(url + "&playground_mode=tool-checks");
  await expect(page.getByText("Your client viewer role can inspect requests for this client.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Tool checks" })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Tool suite JSON" })).toHaveCount(0);
});
