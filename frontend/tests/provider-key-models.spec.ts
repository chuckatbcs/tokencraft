import { expect, test } from "@playwright/test";

const account = "acct_providermodels";
const project = "proj_providermodels";
const rotationKey = "fixture-provider-rotation-credential";
const created_at = "2026-12-01T12:00:00Z";
type Version = { version: number; status: string; created_at: string; allowed_models: string[] | null };

test("provider key versions preserve, restrict, or explicitly clear scoped model access", async ({ page }) => {
  const org: Version = { version: 3, status: "active", created_at, allowed_models: ["fixture-a"] };
  const projectVersions: Version[] = [{ version: 1, status: "active", created_at, allowed_models: ["fixture-a"] }];
  const writes: Record<string, unknown>[] = [];
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/features", (route) => route.fulfill({ json: { byok: true, workflows: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-operator", email: "provider@example.test", display_name: "Operator", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [
    { account_id: account, business_name: "Studio", role: "owner" },
  ] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Studio", role: "admin", is_default: true, client_ref: null },
  ] }));
  await page.route(`**/v1/projects/${project}/providers?*`, (route) => route.fulfill({ json: {
    base_revision: "fixture", active_revision: "fixture", catalog_revision: "fixture", offers: [],
    policy_revision: 0, discovery: false, provider_key_management: true, credential_bindings: ["example"],
  } }));
  await page.route("**/v1/provider-credentials/example?*", async (route) => {
    const request = route.request();
    const params = new URL(request.url()).searchParams;
    expect(params.get("account_id")).toBe(account);
    const scoped = params.get("project_id") === project;
    if (request.method() === "PUT") {
      expect(scoped).toBe(true);
      const body = request.postDataJSON();
      writes.push(body);
      const prior = projectVersions[0];
      expect(body.expected_version).toBe(prior.version);
      prior.status = "retiring";
      projectVersions.unshift({ version: prior.version + 1, status: "active", created_at,
        allowed_models: Object.hasOwn(body, "allowed_models") ? body.allowed_models : prior.allowed_models });
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ json: { enabled: true, available_models: ["fixture-a", "fixture-b"],
      versions: scoped ? projectVersions : [org], organization_default: scoped ? org : null } });
  });

  await page.goto(`/dashboard/${account}/projects/providers?project_id=${project}`);
  await page.getByText("Project provider credentials", { exact: true }).click();
  const mode = page.getByRole("combobox", { name: "Model access on save" });
  await expect(page.getByText("Current allowlist · fixture-a")).toBeVisible();
  await mode.click();
  await page.getByRole("option", { name: "Allow selected models", exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "fixture-a", exact: true })).toBeChecked();
  await page.getByRole("checkbox", { name: "fixture-b", exact: true }).check();
  await page.getByRole("checkbox", { name: "fixture-a", exact: true }).uncheck();

  async function rotate() {
    const input = page.getByLabel("Provider API key", { exact: true });
    await input.fill(rotationKey);
    await page.getByRole("button", { name: "Rotate key", exact: true }).click();
    await expect(input).toHaveValue("");
    await expect(page.getByText("Key rotated.", { exact: true })).toBeVisible();
  }

  await rotate();
  await expect(page.getByText("Allowed models · fixture-b", { exact: true })).toBeVisible();
  expect(writes[0]).toEqual({ expected_version: 1, key: rotationKey, allowed_models: ["fixture-b"] });
  await mode.click();
  await page.getByRole("option", { name: "Allow all binding models", exact: true }).click();
  await rotate();
  await expect(page.getByText("All binding models", { exact: true })).toBeVisible();
  expect(writes[1]).toEqual({ expected_version: 2, key: rotationKey, allowed_models: null });
  await mode.click();
  await page.getByRole("option", { name: "Preserve current access", exact: true }).click();
  await rotate();
  expect(writes[2]).toEqual({ expected_version: 3, key: rotationKey });

  await page.getByRole("radio", { name: "Organization default", exact: true }).check();
  await expect(page.getByRole("heading", { name: "Organization key · example" })).toBeVisible();
  await expect(page.getByText("Current allowlist · fixture-a")).toBeVisible();
  expect(writes).toHaveLength(3);
});
