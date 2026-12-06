import { expect, test, type Page } from "@playwright/test";
import type { ManagementKey, ManagementKeyInput } from "../src/surfaces/projects/managementKeysApi";

const account = "acct_keystudio";
const project = "proj_keystudio";
const sibling = "proj_keysibling";
const id = "mkey_" + "a".repeat(26);
const token = "tc_mgmt_" + "a1".repeat(32);
const prefix = token.slice(0, "tc_mgmt_".length + 8);
const timestamp = "2026-12-01T00:00:00Z";
const expires = "2026-12-31T00:00:00Z";
const url = (projectId: string) => `/dashboard/${account}/projects/management-keys?project_id=${projectId}`;
const collection = (projectId: string) => `**/v1/projects/${projectId}/management-keys?*`;

async function session(page: Page, admin = true) {
  await page.clock.setFixedTime(new Date(timestamp));
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-user", email: "owner@example.test", display_name: "Studio operator", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: {
    accounts: [{ account_id: account, business_name: "Key Studio", role: admin ? "admin" : "member" }],
  } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Studio", is_default: true, role: admin ? "admin" : "developer", client_ref: null },
    { id: sibling, name: "Archive", is_default: false, role: admin ? "admin" : "developer", client_ref: null },
  ] }));
}

function metadata(input: ManagementKeyInput, revoked_at: string | null = null): ManagementKey {
  return {
    id, name: input.name, access: input.access, client_ref: input.client_ref ?? null,
    purpose: input.purpose ?? "inference_credentials",
    allowed_scopes: input.allowed_scopes, key_prefix: prefix, created_at: timestamp, expires_at: expires, revoked_at,
  };
}

test("issues exact scoped management permissions and revokes with a confirmation", async ({ page }) => {
  await session(page);
  await page.setViewportSize({ width: 390, height: 844 });
  let key: ManagementKey | undefined;
  let revokeCount = 0;
  await page.route(collection(project), (route) => {
    const request = route.request();
    expect(new URL(request.url()).searchParams.get("account_id")).toBe(account);
    if (request.method() === "GET") return route.fulfill({ json: { keys: key ? [key] : [], next_before: null } });
    const body = request.postDataJSON();
    expect(body).toEqual({
      name: "Deploy automation", client_ref: "studio:delivery", expires_in_days: 30, access: "read_write",
      allowed_scopes: ["requests:submit", "usage:read"],
    });
    expect(request.headers()["idempotency-key"]).toMatch(/^[a-f0-9-]{36}$/);
    key = metadata(body);
    return route.fulfill({ status: 201, json: { ...key, token } });
  });
  await page.route(`**/v1/projects/${project}/management-keys/${id}?*`, (route) => {
    expect(route.request().method()).toBe("DELETE");
    expect(new URL(route.request().url()).searchParams.get("account_id")).toBe(account);
    revokeCount++;
    key = { ...key!, revoked_at: timestamp };
    return route.fulfill({ status: 204 });
  });

  await page.goto(url(project));
  await expect(page.getByRole("link", { name: "Management keys", exact: true })).toHaveAttribute("aria-current", "page");
  await page.getByRole("button", { name: "New management key" }).click();
  await page.getByRole("textbox", { name: "Key name" }).fill("Deploy automation");
  await page.getByRole("textbox", { name: "Client reference (optional)" }).fill("studio:delivery");
  await page.getByRole("combobox", { name: "Management access" }).click();
  await page.getByRole("option", { name: "Read and write" }).click();
  await page.getByRole("checkbox", { name: "Submit requests" }).check();
  await page.getByRole("checkbox", { name: "Read usage" }).check();
  await expect(page.getByRole("checkbox", { name: "Export project data" })).toHaveCount(0);
  await page.getByRole("button", { name: "Issue management key" }).click();
  await expect(page.getByRole("textbox", { name: "Deploy automation management token" })).toHaveValue(token);
  expect(await page.evaluate(() => JSON.stringify([sessionStorage, localStorage]))).not.toContain(token);
  await page.getByRole("button", { name: "Dismiss token" }).click();
  await expect(page.getByRole("textbox", { name: "Deploy automation management token" })).toHaveCount(0);

  const inventory = page.getByRole("list", { name: "Project management keys" });
  await expect(inventory).toContainText("Read and write · Client studio:delivery");
  await expect(inventory).toContainText(`${prefix}…`);
  await inventory.getByRole("button", { name: "Revoke Deploy automation" }).click();
  expect(revokeCount).toBe(0);
  await inventory.getByRole("button", { name: "Keep key" }).click();
  await inventory.getByRole("button", { name: "Revoke Deploy automation" }).click();
  await inventory.getByRole("button", { name: "Confirm revocation" }).click();
  await expect(inventory.getByText("Revoked", { exact: true })).toBeVisible();
  expect(revokeCount).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("recovers interrupted issuance in its original project without revealing an old token", async ({ page }) => {
  await session(page);
  const writes: Array<{ key: string; input: ManagementKeyInput }> = [];
  let issued: ManagementKey | undefined;
  await page.route(collection(project), (route) => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: { keys: issued ? [issued] : [], next_before: null } });
    const input = request.postDataJSON() as ManagementKeyInput;
    writes.push({ key: request.headers()["idempotency-key"], input });
    expect(input).toEqual({ name: "Audit reader", access: "read_only", allowed_scopes: [], expires_in_days: 30 });
    if (writes.length === 1) {
      issued = metadata(input);
      return route.fulfill({ status: 503, json: { error: { message: "Response interrupted" } } });
    }
    return route.fulfill({ json: issued });
  });
  let siblingWrites = 0;
  await page.route(collection(sibling), (route) => {
    if (route.request().method() !== "GET") siblingWrites++;
    return route.fulfill({ json: { keys: [], next_before: null } });
  });

  await page.goto(url(project));
  await page.getByRole("button", { name: "New management key" }).click();
  await page.getByRole("textbox", { name: "Key name" }).fill("Audit reader");
  await page.getByRole("button", { name: "Issue management key" }).click();
  await expect(page.getByRole("alert")).toContainText("Issuance is unconfirmed.");
  await expect(page.getByRole("button", { name: "Retry original issuance" })).toBeVisible();
  await page.goto(url(sibling));
  await expect(page.getByText("No management keys issued for this project.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry original issuance" })).toHaveCount(0);
  expect(siblingWrites).toBe(0);
  await page.goto(url(project));
  await page.getByRole("button", { name: "Retry original issuance" }).click();
  await expect(page.getByText("Issuance confirmed for Audit reader.")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Audit reader management token" })).toHaveCount(0);
  expect(writes).toHaveLength(2);
  expect(writes[1]).toEqual(writes[0]);
  expect(await page.evaluate(() => Object.keys(sessionStorage).filter((key) => key.includes("management-key-issuance")))).toEqual([]);
});

test("issues a project-wide preset key without inference delegation", async ({ page }) => {
  await session(page);
  let saved: ManagementKey | undefined;
  await page.route(collection(project), (route) => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: { keys: saved ? [saved] : [], next_before: null } });
    const body = request.postDataJSON();
    expect(body).toEqual({ name: "Preset publisher", purpose: "chat_presets", access: "read_write",
      allowed_scopes: [], expires_in_days: 30 });
    saved = metadata(body);
    return route.fulfill({ status: 201, json: { ...saved, token } });
  });
  await page.goto(url(project));
  await page.getByRole("button", { name: "New management key" }).click();
  await page.getByRole("textbox", { name: "Key name" }).fill("Preset publisher");
  await page.getByRole("textbox", { name: "Client reference (optional)" }).fill("former:scope");
  await page.getByRole("combobox", { name: "Management access" }).click();
  await page.getByRole("option", { name: "Read and write" }).click();
  await page.getByRole("checkbox", { name: "Submit requests" }).check();
  await page.getByRole("combobox", { name: "Key purpose" }).click();
  await page.getByRole("option", { name: "Chat presets", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Client reference (optional)" })).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name: "Submit requests" })).toHaveCount(0);
  await page.getByRole("button", { name: "Issue management key" }).click();
  await expect(page.getByRole("textbox", { name: "Preset publisher management token" })).toHaveValue(token);
  await page.getByRole("button", { name: "Dismiss token" }).click();
  await expect(page.getByRole("list", { name: "Project management keys" }))
    .toContainText("Chat presets · Read and write · Project-wide");
});

test("project developers cannot open the management key inventory", async ({ page }) => {
  await session(page, false);
  let reads = 0;
  await page.route(collection(project), (route) => {
    reads++;
    return route.fulfill({ status: 403, json: { error: { code: "forbidden" } } });
  });
  await page.goto(url(project));
  await expect(page.getByText("Organization owners and admins can manage project settings.")).toBeVisible();
  await expect(page.getByRole("button", { name: "New management key" })).toHaveCount(0);
  expect(reads).toBe(0);
});
