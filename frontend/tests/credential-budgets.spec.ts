import { expect, test, type Page } from "@playwright/test";

const account = "acct_credentialbudget";
const project = "proj_credentialbudget";
const principal = "svc_01m881w0c8np13xfvetqsbk8m0";
const first = "pkey_01m881w0c8np13xfvetqsbk8m1";
const sibling = "pkey_01m881w0c8np13xfvetqsbk8m2";
const replacement = "pkey_01m881w0c8np13xfvetqsbk8m3";
const mockSecret = "tc_project_synthetic-credential-budget-fixture";
const path = `/dashboard/${account}/projects/keys?project_id=${project}`;
const api = `**/v1/projects/${project}`;
const expires = "2099-01-01T00:00:00Z";

async function dashboard(page: Page) {
  await page.route("**/v1/**", route => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Unavailable in fixture." } } }));
  await page.route("**/v1/api_status", route => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: "fixture-owner", email: "owner@example.test", display_name: "Studio", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", route => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role: "owner" }] } }));
  await page.route("**/v1/projects?*", route => route.fulfill({ json: [{
    id: project, name: "Studio", role: "admin", is_default: true, client_ref: null,
  }] }));
  await page.route(api + "/credentials?*", route => route.fulfill({ json: {
    attached_principal_id: principal,
    principals: [{ id: principal, name: "Image worker", scopes: ["requests:submit", "requests:read", "usage:read"], client_ref: null, revoked_at: null }],
    keys: [
      { id: first, principal_id: principal, key_prefix: "tc_project_abab1234", revoked_at: null, expires_at: expires },
      { id: sibling, principal_id: principal, key_prefix: "tc_project_cece6789", revoked_at: null, expires_at: expires },
    ],
  } }));
}

test("Projects edits one token budget and copies that policy only for an explicit rotation", async ({ page }) => {
  await dashboard(page);
  const reads: string[] = [];
  let saved = false;
  let source: string | undefined;
  await page.route(api + "/keys/*/budget?*", route => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get("account_id")).toBe(account);
    const target = url.pathname.split("/").at(-2)!;
    reads.push(target);
    expect(target).toBe(first);
    if (route.request().method() === "PUT") {
      expect(route.request().postDataJSON()).toEqual({ expected_revision: 3, limit_usd_nanos: 12_000_000_000, period: "lifetime" });
      saved = true;
    }
    return route.fulfill({ json: {
      credential_id: first, revision: saved ? 4 : 3, limit_usd_nanos: saved ? 12_000_000_000 : 6_000_000_000,
      period: saved ? "lifetime" : "daily", reserved_usd_nanos: "2000000000",
      remaining_usd_nanos: saved ? "10000000000" : "4000000000", resets_at: saved ? null : expires,
    } });
  });
  await page.route(api + `/service-principals/${principal}/keys?*`, route => {
    source = route.request().postDataJSON().source_key_id;
    return route.fulfill({ status: 201, json: { id: replacement, token: mockSecret, expires_at: expires } });
  });
  await page.goto(path);
  await page.getByText("Token history and revocation", { exact: true }).click();
  await expect(page.getByRole("link", { name: "Credential usage API" })).toHaveAttribute("href", "/docs/api/get/v1/key");
  const token = page.getByRole("listitem").filter({ hasText: "tc_project_abab1234" }).last();
  expect(reads).toEqual([]);
  await token.getByText("Token spending limit", { exact: true }).click();
  await expect(token.getByText(/\$4\.000 remaining/)).toBeVisible();
  await token.getByRole("textbox", { name: "Budget (USD)", exact: true }).fill("12");
  await token.getByRole("combobox", { name: "Reset schedule", exact: true }).click();
  await page.getByRole("option", { name: "Lifetime", exact: true }).click();
  await token.getByRole("button", { name: "Save token budget" }).click();
  await expect(token.getByText("Spending limit saved.")).toBeVisible();
  await expect(token.getByText(/\$10\.000 remaining.*Lifetime total/)).toBeVisible();
  expect([...new Set(reads)]).toEqual([first]);
  await token.getByRole("button", { name: "Rotate token" }).click();
  await expect(page.getByText("Replacement token issued.")).toBeVisible();
  expect(source).toBe(first);
  expect(new URL(page.url()).search).toBe(`?project_id=${project}`);
});

test("Projects can set a UTC token cap in the original issuance request", async ({ page }) => {
  await dashboard(page);
  let body: Record<string, unknown> | undefined;
  await page.route(api + "/service-principals?*", route => {
    expect(route.request().method()).toBe("POST");
    body = route.request().postDataJSON();
    return route.fulfill({ status: 201, json: { id: replacement, token: mockSecret, expires_at: expires } });
  });
  await page.goto(path);
  await page.getByRole("button", { name: "Create key", exact: true }).click();
  await page.getByRole("textbox", { name: "Key name" }).fill("Budgeted worker");
  await page.getByRole("textbox", { name: "Token budget (USD)" }).fill("20");
  await page.getByRole("combobox", { name: "Reset schedule", exact: true }).click();
  await page.getByRole("option", { name: "Weekly", exact: true }).click();
  await page.getByRole("button", { name: "Issue key" }).click();
  await expect(page.getByText("Budgeted worker is attached to this project.", { exact: true })).toBeVisible();
  expect(body).toMatchObject({ name: "Budgeted worker", budget: { limit_usd_nanos: 20_000_000_000, period: "weekly" } });
});
