import { expect, test, type Page } from "@playwright/test";

const account = "acct_inferenceapps";
const project = "proj_inferenceapps";
const clientId = "svc_01m881w0c8np13xfvetqsbk8m0";
const callback = "http://127.0.0.1:48123/callback";
const authorize = "/inference/oauth/authorize?" + new URLSearchParams({
  response_type: "code", client_id: clientId, redirect_uri: callback,
  state: "synthetic-app-state-01", code_challenge: "I".repeat(43), code_challenge_method: "S256",
});
const settings = `/dashboard/${account}/projects/inference-apps?project_id=${project}`;

async function session(page: Page, role = "owner") {
  await page.route("**/v1/**", route => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Unavailable" } } }));
  await page.route("**/v1/api_status", route => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: "fixture-admin", email: "owner@example.test", email_verified: true, display_name: "Studio" },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", route => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role }] } }));
  await page.route("**/v1/projects?*", route => route.fulfill({ json: [
    { id: project, name: "Studio", is_default: true, role: role === "owner" ? "admin" : "developer", client_ref: null },
  ] }));
}

test("admins register and revoke an exact scoped inference app", async ({ page }) => {
  await session(page);
  let registered: Record<string, unknown> | undefined;
  let revoked = false;
  const route = `**/v1/projects/${project}/inference-apps`;
  await page.route(route + "?*", request => {
    expect(new URL(request.request().url()).searchParams.get("account_id")).toBe(account);
    if (request.request().method() === "POST") {
      expect(request.request().postDataJSON()).toEqual({
        name: "Local Studio", redirect_uri: callback, client_ref: "studio:render", key_ttl_hours: 3,
        scopes: ["requests:submit", "requests:read"],
      });
      registered = { ...request.request().postDataJSON(), client_id: clientId, revoked_at: null };
      return request.fulfill({ status: 201, json: registered });
    }
    return request.fulfill({ json: { apps: registered ? [registered] : [], next_after: null } });
  });
  await page.route(route + `/${clientId}?*`, request => {
    expect(request.request().method()).toBe("DELETE");
    expect(new URL(request.request().url()).searchParams.get("account_id")).toBe(account);
    revoked = true;
    registered = { ...registered, revoked_at: "2026-12-06T12:00:00Z" };
    return request.fulfill({ status: 204 });
  });
  await page.goto(settings);
  await expect(page.getByText("No inference apps registered.")).toBeVisible();
  await page.getByRole("textbox", { name: "App name" }).fill("Local Studio");
  await page.getByRole("textbox", { name: "Exact callback URL" }).fill(callback);
  await page.getByRole("textbox", { name: "Client reference" }).fill("studio:render");
  await page.getByRole("spinbutton", { name: "Key lifetime (hours)" }).fill("3");
  await page.getByRole("checkbox", { name: "Read requests and outputs" }).check();
  await page.getByRole("button", { name: "Register inference app" }).click();
  await expect(page.getByText(`Inference app registered. Client ID ${clientId}`)).toBeVisible();
  await expect(page.getByText(callback, { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Revoke app", exact: true }).click();
  expect(revoked).toBe(false);
  await page.getByRole("button", { name: "Confirm revocation", exact: true }).click();
  await expect(page.getByText("Revoked", { exact: true })).toBeVisible();
  expect(revoked).toBe(true);
});

test("project developers cannot request the inference app registry from Settings", async ({ page }) => {
  await session(page, "member");
  let reads = 0;
  await page.route("**/v1/projects/*/inference-apps?*", (route) => {
    reads++;
    return route.fulfill({ status: 403 });
  });
  await page.goto(settings);
  await expect(page.getByText("Organization owners and admins can manage project settings.")).toBeVisible();
  expect(reads).toBe(0);
});

test("the signed-in continuation links only to TokenCraft's inference consent page", async ({ page }) => {
  await session(page);
  const continuation = (next: string) => "/connect/inference?" + new URLSearchParams({ continue: next });
  await page.goto(continuation(authorize));
  await expect(page.getByRole("link", { name: "Review access" })).toHaveAttribute("href",
    /\/inference\/oauth\/authorize\?response_type=code&client_id=svc_/);
  for (const invalid of ["//app.example/authorize", "/mcp/oauth/authorize?client_id=x", authorize + "#extra"]) {
    await page.goto(continuation(invalid));
    await expect(page.getByText("This inference authorization link is invalid.")).toBeVisible();
    await expect(page.getByRole("link", { name: "Review access" })).toHaveCount(0);
  }
});
