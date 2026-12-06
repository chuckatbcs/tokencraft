import { expect, test, type Page } from "@playwright/test";

const account = "acct_inventory";
const project = "proj_inventory";
const accountKey = "key_" + "a".repeat(26);
const inferenceKey = "pkey_" + "b".repeat(26);
const managementKey = "mkey_" + "c".repeat(26);
const created = "2026-12-01T00:00:00Z";
const expires = "2026-12-30T00:00:00Z";
const root = `/dashboard/${account}`;
const endpoint = `**/v1/organizations/${account}/credential-inventory*`;

const common = {
  status: "active", principal_id: null, label: "Organization key fixture", key_prefix: "tc_example", created_at: created,
  project_id: null, project_name: null, client_ref: null, management_purpose: null, management_access: null,
  expires_at: null, revoked_at: null, principal_revoked_at: null, activity_source: "account_key_stamp", last_activity_at: null,
  budget: { revision: 0, period: "monthly", limit_usd_nanos: null },
};
const organizationRow = { ...common, id: accountKey, kind: "account" };
const projectRow = {
  ...common, id: inferenceKey, kind: "project", label: "Production worker", project_id: project, project_name: "Production",
  client_ref: "retail", expires_at: expires, last_activity_at: created, activity_source: "gateway_admission",
  budget: { revision: 2, period: "weekly", limit_usd_nanos: 0 },
};
const managementRow = {
  ...common, id: managementKey, kind: "management", label: "Release automation", project_id: project, project_name: "Production",
  expires_at: expires, activity_source: "unavailable", budget: null, management_access: "read_write", management_purpose: "chat_presets",
};

async function session(page: Page, role = "owner") {
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-user", email: "owner@example.test", display_name: "Studio operator", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: {
    accounts: [{ account_id: account, business_name: "Inventory Studio", role }],
  } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Production", is_default: true, role: role === "owner" ? "admin" : "developer", client_ref: null },
  ] }));
  await page.route(`**/v1/accounts/${account}/api_keys`, (route) => route.fulfill({ json: { api_keys: [] } }));
}

test("reviews exact evidence, filters on the server and drills into the right receipt scope", async ({ page }) => {
  await session(page);
  const cursor = "2026-12-01T00:00:00.000000Z~" + inferenceKey;
  const seen: URLSearchParams[] = [];
  await page.route(endpoint, (route) => {
    expect(route.request().method()).toBe("GET");
    const query = new URL(route.request().url()).searchParams;
    seen.push(query);
    const kind = query.get("kind");
    const before = query.get("before");
    return route.fulfill({ json: {
      credentials: before ? [organizationRow] : kind === "project" ? [projectRow] : [projectRow, managementRow],
      next_before: before || kind ? null : cursor,
    } });
  });
  await page.goto(`${root}/keys`);
  await page.getByRole("link", { name: "Credential inventory", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Credential inventory" })).toBeVisible();
  const projectEvidence = page.getByRole("row", { name: /Production worker/ });
  await expect(projectEvidence).toContainText("$0 weekly");
  await expect(projectEvidence).toContainText("Revision 2");
  await expect(projectEvidence).toContainText("Exact-key gateway admission");
  const history = await projectEvidence.getByRole("link", { name: /View exact-key requests/ }).getAttribute("href");
  expect(history?.split("?")[0]).toMatch(/\/requests$/);
  expect(Object.fromEntries(new URLSearchParams(history?.split("?")[1]))).toEqual({ project_id: project, credential_id: inferenceKey });
  const managedEvidence = page.getByRole("row", { name: /Release automation/ });
  await expect(managedEvidence).toContainText("Activity unavailable");
  await expect(managedEvidence).toContainText("Not applicable");
  await expect(managedEvidence).toContainText("Chat presets");
  await expect(managedEvidence.getByRole("link", { name: /View exact-key requests/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByRole("row", { name: /Organization key fixture/ })).toContainText("No observation recorded");
  expect(seen.at(-1)?.get("before")).toBe(cursor);
  await page.getByRole("combobox", { name: "Key type", exact: true }).click();
  await page.getByRole("option", { name: "Project inference key", exact: true }).click();
  await expect(projectEvidence).toBeVisible();
  expect(seen.at(-1)?.get("before")).toBeNull();
  expect(seen.at(-1)?.get("kind")).toBe("project");
  await page.getByRole("combobox", { name: "Filter by project", exact: true }).click();
  await page.getByRole("option", { name: "Production", exact: true }).click();
  await expect(projectEvidence).toBeVisible();
  await expect.poll(() => seen.at(-1)?.get("project_id")).toBe(project);
});

test("project members cannot load organization credential inventory", async ({ page }) => {
  await session(page, "member");
  let requests = 0;
  await page.route(endpoint, (route) => { requests++; return route.fulfill({ status: 403 }); });
  await page.route(`**/v1/organizations/${account}/key-lifetime*`, (route) => { requests++; return route.fulfill({ status: 403 }); });
  await page.goto(`${root}/keys/inventory`);
  await expect(page.getByText("A direct organization owner or administrator session is required.")).toBeVisible();
  expect(requests).toBe(0);
});

test("reviews and applies an organization-wide key lifetime with a revision fence", async ({ page }) => {
  await session(page);
  let revision = 0;
  let maximum: number | null = null;
  const saves: Array<{ expected_revision: number; maximum_days: number | null }> = [];
  const reviews: Array<string | null> = [];
  await page.route(`**/v1/organizations/${account}/key-lifetime*`, async route => {
    const request = route.request();
    const previewDays = new URL(request.url()).searchParams.get("preview_days");
    if (request.method() === "PUT") {
      const body = request.postDataJSON();
      saves.push(body);
      expect(body.expected_revision).toBe(revision);
      maximum = body.maximum_days;
      revision += 1;
    }
    return route.fulfill({ json: {
      account_id: account, revision, maximum_days: maximum,
      ...(previewDays && { preview: { maximum_days: Number(previewDays), as_of: created,
        account_keys: 1, project_keys: 2, management_keys: 3 } }),
    } });
  });
  await page.route(endpoint, route => {
    const review = new URL(route.request().url()).searchParams.get("review");
    reviews.push(review);
    return route.fulfill({ json: {
      credentials: review === "lifetime_blocked" && maximum === null ? []
        : [{ ...organizationRow, lifetime_policy_blocked: maximum !== null }], next_before: null,
    } });
  });
  await page.goto(`${root}/keys/inventory`);
  const editor = page.getByRole("region", { name: "Organization key lifetime" });
  await expect(editor.getByText("No organization maximum configured.")).toBeVisible();
  await editor.getByLabel("Maximum lifetime (days)").fill("7");
  await editor.getByRole("button", { name: "Preview impact" }).click();
  const preview = editor.getByRole("region", { name: "Lifetime impact preview" });
  await expect(preview.getByText("Management keys", { exact: true }).locator("..")).toContainText("3");
  await expect(preview.getByText("Project inference keys", { exact: true }).locator("..")).toContainText("2");
  expect(saves).toEqual([]);
  await preview.getByRole("button", { name: "Apply 7-day maximum" }).click();
  await expect(editor.getByText("Maximum key lifetime set to 7 days.")).toBeVisible();
  const row = page.getByRole("row", { name: /Organization key fixture/ });
  await expect(row.getByText("Blocked by lifetime policy")).toBeVisible();
  await expect(row.getByRole("link", { name: "Open key settings for Organization key fixture" })).toHaveAttribute("href", `${root}/keys?credential_id=${accountKey}`);
  await page.getByRole("button", { name: "Blocked by lifetime policy" }).click();
  await expect.poll(() => reviews.at(-1)).toBe("lifetime_blocked");
  await editor.getByRole("button", { name: "Remove lifetime limit" }).click();
  await expect(editor.getByText("Organization lifetime limit removed.")).toBeVisible();
  await expect(row).toHaveCount(0);
  expect(saves).toEqual([{ expected_revision: 0, maximum_days: 7 }, { expected_revision: 1, maximum_days: null }]);
});

test("reviews organization network changes and clears enforcement from a blocked source", async ({ page }) => {
  await session(page);
  let revision = 0;
  let networks: string[] = [];
  let reads = 0;
  const saves: Array<{ expected_revision: number; networks: string[] }> = [];
  await page.route(endpoint, route => route.fulfill({ json: { credentials: [], next_before: null } }));
  await page.route(`**/v1/organizations/${account}/key-networks`, route => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as typeof saves[number];
      saves.push(body);
      expect(body.expected_revision).toBe(revision);
      networks = body.networks;
      revision += 1;
    } else {
      reads += 1;
    }
    return route.fulfill({ json: { account_id: account, revision, networks, source_ip: "198.51.100.12",
      source_allowed: networks.length === 0 } });
  });
  await page.goto(`${root}/keys/inventory`);
  const editor = page.getByRole("region", { name: "API key network allowlist" });
  await expect(editor.getByRole("button", { name: "Edit network policy" })).toBeVisible();
  expect(reads).toBe(0);
  await editor.getByRole("button", { name: "Edit network policy" }).click();
  await expect(editor.getByText("Disabled", { exact: true })).toBeVisible();
  await editor.getByLabel("Approved networks").fill("192.0.2.0/24\n2001:db8::/32");
  await editor.getByRole("button", { name: "Review network change" }).click();
  await expect(editor.getByText(/outside the approved networks/)).toBeVisible();
  expect(saves).toEqual([]);
  await editor.getByRole("button", { name: "Confirm network change" }).click();
  await expect(editor.getByText(/Keys blocked/)).toBeVisible();
  await editor.getByLabel("Approved networks").fill("");
  await editor.getByRole("button", { name: "Review network change" }).click();
  await editor.getByRole("button", { name: "Confirm network change" }).click();
  await expect(editor.getByText("Network allowlist disabled.")).toBeVisible();
  expect(saves).toEqual([
    { expected_revision: 0, networks: ["192.0.2.0/24", "2001:db8::/32"] },
    { expected_revision: 1, networks: [] },
  ]);
});

test("opens private exact-key alerts from inventory and verifies the returned credential scope", async ({ page }) => {
  await session(page);
  await page.route(endpoint, route => route.fulfill({ json: { credentials: [projectRow, managementRow], next_before: null } }));
  const queries: URLSearchParams[] = [];
  let mismatched = true;
  await page.route("**/v1/usage/budget-alerts?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    queries.push(query);
    return route.fulfill({ json: {
      account_id: account, project_id: project, credential_id: inferenceKey, next_before: null, alerts: [{
        id: "budget-alert-fixture", project_id: project, scope: "credential", subject_ref: mismatched ? accountKey : inferenceKey,
        budget_revision: 3, credential_client_ref: "retail", period: "weekly", resets_at: expires, threshold_percent: 80,
        limit_usd_nanos: 1_000_000_000, reserved_usd_nanos: "800000000", recorded_at: created,
      }],
    } });
  });
  await page.goto(`${root}/keys/inventory`);
  const projectKey = page.getByRole("row", { name: /Production worker/ });
  await expect(projectKey).toBeVisible();
  expect(queries).toHaveLength(0);
  await expect(page.getByRole("row", { name: /Release automation/ }).getByRole("link", { name: /Open budget alerts/ })).toHaveCount(0);
  await projectKey.getByRole("link", { name: "Open budget alerts for Production worker" }).click();
  await expect(page).toHaveURL(new RegExp(`credential_id=${inferenceKey}.*#credential-budget-alerts$`));
  const history = page.getByRole("region", { name: "Recorded budget thresholds" });
  await expect(history.getByRole("alert")).toBeVisible();
  await expect(history.getByText("80% reached")).toHaveCount(0);
  mismatched = false;
  await history.getByRole("button", { name: "Retry alerts" }).click();
  await expect(history.getByText("80% reached")).toBeVisible();
  await expect(history.getByText("Cap revision 3 · Client retail")).toBeVisible();
  await expect(history.getByText("$0.800 reserved of $1.000", { exact: false })).toBeVisible();
  expect(queries.map(query => Object.fromEntries(query))).toEqual(Array(2).fill({
    account_id: account, project_id: project, credential_id: inferenceKey,
  }));
});

test("safety review filters exact evidence and opens the selected key actions", async ({ page }) => {
  await session(page);
  const observed = "2026-12-06T15:00:00Z";
  const principal = "svc_" + "d".repeat(26);
  const otherKey = "pkey_" + "e".repeat(26);
  const activity = { ...projectRow, principal_id: principal, activity_recency: "older_observation", last_activity_at: "2026-07-03T12:00:00Z" };
  const management = { ...managementRow, activity_source: "management_operation_stamp",
    activity_recency: "observed_recently", last_activity_at: observed };
  const seen: URLSearchParams[] = [];
  const budgetPaths: string[] = [];
  let writes = 0;
  await page.route(endpoint, route => {
    const query = new URL(route.request().url()).searchParams;
    seen.push(query);
    const review = query.get("review");
    return route.fulfill({ json: {
      credentials: review === "older_observation" ? [activity] : review === "no_activity_evidence" ? [organizationRow]
        : review === "expiring" ? [management] : [activity, management, organizationRow],
      next_before: null, as_of: observed, inactive_before: "2026-09-07T15:00:00Z", expiry_review_through: expires,
    } });
  });
  await page.route(`**/v1/projects/${project}/credentials?*`, route => route.fulfill({ json: {
    attached_principal_id: null,
    principals: [{ id: principal, name: "Production worker", client_ref: "retail", scopes: ["requests:read"], revoked_at: null }],
    keys: [
      { id: inferenceKey, principal_id: principal, key_prefix: "tc_exact_project", expires_at: "2099-12-30T00:00:00Z", revoked_at: null },
      { id: otherKey, principal_id: principal, key_prefix: "tc_other_project", expires_at: "2099-12-30T00:00:00Z", revoked_at: null },
    ],
  } }));
  await page.route(/\/v1\/(?:accounts\/[^/]+\/api_keys|projects\/[^/]+\/keys)\/[^/]+\/budget/, route => {
    if (route.request().method() !== "GET") writes++;
    budgetPaths.push(new URL(route.request().url()).pathname);
    return route.fulfill({ json: {
      revision: 2, period: "weekly", limit_usd_nanos: 0, reserved_usd_nanos: "0", resets_at: expires,
    } });
  });
  await page.route(`**/v1/accounts/${account}/api_keys`, route => route.fulfill({ json: { api_keys: [
    { id: accountKey, title: "Organization key fixture", key_prefix: "tc_exact_account", created_by_user_id: "fixture-user", created_at: created, last_used_at: null },
    { id: "key_" + "f".repeat(26), title: "Unrelated organization key", key_prefix: "tc_other_account", created_by_user_id: "fixture-user", created_at: created, last_used_at: null },
  ] } }));
  await page.route(`**/v1/projects/${project}/management-keys?*`, route => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("account_id")).toBe(account);
    expect(query.get("credential_id")).toBe(managementKey);
    if (route.request().method() !== "GET") writes++;
    return route.fulfill({ json: { keys: [{
      id: managementKey, name: "Release automation", key_prefix: "tc_mgmt_cafefeed", created_at: created,
      expires_at: "2099-12-30T00:00:00Z", revoked_at: null, purpose: "chat_presets",
      access: "read_write", allowed_scopes: [], client_ref: null,
    }], next_before: null } });
  });
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto(`${root}/keys/inventory`);
  const safety = page.getByRole("group", { name: "Credential safety review" });
  const worker = page.getByRole("row", { name: /Production worker/ });
  const automation = page.getByRole("row", { name: /Release automation/ });
  await expect(worker).toContainText("Before cutoff");
  await expect(automation).toContainText("Successful management operation");
  await safety.getByRole("button", { name: "Older activity observed" }).click();
  await expect(automation).toHaveCount(0);
  const windows = page.getByRole("form", { name: "Credential review windows" });
  await windows.getByRole("spinbutton", { name: "Inactivity window (days)" }).fill("60");
  await windows.getByRole("spinbutton", { name: "Expiry window (days)" }).fill("21");
  await windows.getByRole("button", { name: "Apply review windows" }).click();
  await expect.poll(() => seen.at(-1)?.get("inactivity_days")).toBe("60");
  expect(seen.at(-1)?.get("review")).toBe("older_observation");
  expect(seen.at(-1)?.get("expiry_days")).toBe("21");
  expect(seen.at(-1)?.get("before")).toBeNull();
  await safety.getByRole("button", { name: "No activity evidence" }).click();
  await expect(page.getByRole("row", { name: /Organization key fixture/ })).toContainText("No observation recorded");
  expect(seen.at(-1)?.get("review")).toBe("no_activity_evidence");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);

  await page.getByRole("link", { name: "Open key settings for Organization key fixture" }).click();
  await expect(page.getByRole("heading", { name: "Exact-key spending limit" })).toBeVisible();
  await expect(page.getByText("Unrelated organization key", { exact: true })).toHaveCount(0);
  await expect.poll(() => budgetPaths).toContain(`/v1/accounts/${account}/api_keys/${accountKey}/budget`);

  await page.goto(`${root}/keys/inventory`);
  await worker.getByRole("link", { name: "Open key settings for Production worker" }).click();
  await expect(page.getByText("Exact project token", { exact: true })).toBeVisible();
  await expect(page.getByText(/tc_exact_project/)).toBeVisible();
  await expect(page.getByText(/tc_other_project/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Rotate token", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Revoke all tokens", exact: true })).toHaveCount(0);
  await expect.poll(() => budgetPaths).toContain(`/v1/projects/${project}/keys/${inferenceKey}/budget`);

  await page.goto(`${root}/keys/inventory`);
  await automation.getByRole("link", { name: "Open key settings for Release automation" }).click();
  await expect(page.getByRole("button", { name: "Revoke Release automation" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Confirm revocation" })).toHaveCount(0);
  await expect(page).toHaveURL(new RegExp(`credential_id=${managementKey}`));
  expect(writes).toBe(0);
});
