import { expect, test } from "@playwright/test";

test("History saves browser-local filters and restores them only in the same scope", async ({ page }) => {
  const workspace = "/dashboard/acct_views/requests";
  let user = "viewer-fixture";
  let client: string | null = "team-fixture";
  await page.route("**/v1/**", route => route.fulfill({ status: 404, json: { error: { message: "Unavailable in this fixture" } } }));
  await page.route("**/v1/api_status", route => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: user, email: "views@example.test", email_verified: true }, session_id: `${user}-session`, sso_providers: [],
  } }));
  await page.route("**/v1/accounts", route => route.fulfill({ json: {
    accounts: [{ account_id: "acct_views", business_name: "Views fixture", role: "member" }],
  } }));
  await page.route("**/v1/projects?*", route => route.fulfill({ json: [
    { id: "proj_views", name: "Default", is_default: true, role: client ? "client_viewer" : "admin", client_ref: client },
    { id: "proj_other", name: "Other project", is_default: false, role: "admin", client_ref: null },
  ] }));
  await page.route("**/v1/model-requests?*", route => {
    const params = new URL(route.request().url()).searchParams;
    return route.fulfill({ json: { requests: [], next_after: null, diagnostic: params.get("diagnostic") ?? undefined } });
  });

  const openSaved = () => page.getByRole("button", { name: "Saved views" }).click();
  const applyView = page.getByRole("button", { name: "Apply view Routing warnings" });
  const projectHistory = `${workspace}?project_id=proj_views`;
  await page.goto(`${projectHistory}&diagnostic=warnings&from=2026-12-01&to=2026-12-02`);
  await openSaved();
  await expect(page.getByText("Saved in this browser for your current project.")).toBeVisible();
  await page.getByRole("textbox", { name: "View name" }).fill("Routing warnings");
  await page.getByRole("button", { name: "Save current filters" }).click();
  await expect(applyView).toBeVisible();
  await page.getByRole("textbox", { name: "View name" }).fill("routing warnings");
  await page.getByRole("button", { name: "Save current filters" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "A saved view already uses that name." })).toBeVisible();

  await page.goto(projectHistory);
  await openSaved();
  const filtered = page.waitForRequest((request) => {
    const url = new URL(request.url());
    return url.pathname === "/v1/model-requests" && url.searchParams.get("diagnostic") === "warnings";
  });
  await applyView.click();
  expect(new URL((await filtered).url()).searchParams.get("project_id")).toBe("proj_views");
  const selected = new URL(page.url()).searchParams;
  expect([selected.get("diagnostic"), selected.get("from"), selected.get("to")]).toEqual(["warnings", "2026-12-01", "2026-12-02"]);
  await expect(page.getByRole("button", { name: "Saved views" })).toBeFocused();

  await page.goto(`${workspace}?project_id=proj_other`);
  await openSaved();
  await expect(page.getByText("No saved views yet.")).toBeVisible();

  client = null;
  await page.goto(projectHistory);
  await openSaved();
  await expect(page.getByText("No saved views yet.")).toBeVisible();

  client = "team-fixture";
  user = "another-fixture";
  await page.goto(projectHistory);
  await openSaved();
  await expect(page.getByText("No saved views yet.")).toBeVisible();

  user = "viewer-fixture";
  await page.goto(projectHistory);
  await openSaved();
  await expect(applyView).toBeVisible();
  await page.getByRole("button", { name: "Delete view Routing warnings" }).click();
  await expect(page.getByText("Removed Routing warnings.")).toBeVisible();
  await page.reload();
  await openSaved();
  await expect(page.getByText("No saved views yet.")).toBeVisible();
});
