import { expect, test } from "@playwright/test";

const account = "acct_offerholds";
const project = "proj_offerholds";
const offer = "recraft-studio-offer";
type Hold = { offer_id: string; project_id: string; resume_at: string };

test("dispatch policy holds an exact offer and shows scoped authorizations during an incident", async ({ page }) => {
  let revision = 4;
  let holds: Hold[] = [];
  let writes = 0;
  await page.setViewportSize({ width: 390, height: 850 });
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { message: "Fixture route unavailable." } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-owner", email: "studio@example.test", display_name: "Studio", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role: "owner" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Design team", role: "admin", is_default: true, client_ref: null },
    { id: "proj_othertest", name: "Other team", role: "admin", is_default: false, client_ref: null },
  ] }));
  const pricing = { kind: "image", usd_nanos_per_image: 50, aspect_ratios: ["1:1"] };
  await page.route("**/v1/providers?*", (route) => route.fulfill({ json: {
    base_revision: "fixture", active_revision: "fixture", catalog_revision: "fixture", policy_revision: 1,
    discovery: false, provider_key_management: false, offers: [
      { id: offer, model: "recraft-studio", provider: "fal", adapter: "connector_queue", binding: "fixture",
        allowed_by_policy: true, available_in_project: true, excluded_in_project: false,
        selected_projects: [project], connection_id: "fixture", pricing, reviewed_pricing: pricing },
    ],
  } }));
  await page.route("**/v1/operations/dispatch?*", (route) => route.fulfill({ json: { revision, pause_all: false, paused_providers: [] } }));
  await page.route("**/v1/operations/offer-holds?*", (route) => {
    expect(new URL(route.request().url()).searchParams.get("account_id")).toBe(account);
    if (route.request().method() === "GET") return route.fulfill({ json: { revision, holds } });
    writes++;
    const input = route.request().postDataJSON();
    if (input.expected_revision !== revision) return route.fulfill({ status: 409, json: { error: { message: "Dispatch controls changed. Reload and try again." } } });
    holds = input.holds;
    return route.fulfill({ json: { revision: ++revision, holds } });
  });
  const impactQueries: URLSearchParams[] = [];
  const incidentRequest = "req_" + "a".repeat(26);
  const impactCursor = "2026-12-06T13:30:00.000000Z~" + "b".repeat(32);
  const authorization = {
    id: "b".repeat(32), request_id: incidentRequest, project_id: project, client_ref: "studio-client",
    provider: "fal", offer_id: offer, model: "recraft-studio", authorized_at: "2026-12-06T13:30:00Z",
  };
  await page.route("**/v1/operations/provider-impact?*", (route) => {
    expect(route.request().method()).toBe("GET");
    const query = new URL(route.request().url()).searchParams;
    impactQueries.push(query);
    const before = query.get("before");
    return route.fulfill({ json: {
      coverage_started_at: "2026-12-06T13:00:00Z",
      authorizations: before ? [{ ...authorization, id: "c".repeat(32), offer_id: "reviewed-backup" }] : [authorization],
      next_before: before ? null : impactCursor,
    } });
  });

  await page.goto(`/dashboard/${account}/providers`);
  await page.getByText("Dispatch policy", { exact: true }).click();
  await page.getByRole("button", { name: "Offer holds", exact: true }).click();
  await page.getByRole("combobox", { name: "Offer", exact: true }).click();
  await page.getByRole("option", { name: /recraft-studio-offer/ }).click();
  await page.getByRole("combobox", { name: "Scope", exact: true }).click();
  await page.getByRole("option", { name: "Other team" }).click();
  await expect(page.getByRole("button", { name: "Save offer hold" })).toBeDisabled();
  await page.getByRole("combobox", { name: "Scope", exact: true }).click();
  await page.getByRole("option", { name: "Design team" }).click();
  await page.getByRole("combobox", { name: "Resume after" }).click();
  await page.getByRole("option", { name: "15 minutes" }).click();
  await page.getByRole("button", { name: "Save offer hold" }).click();
  await expect(page.getByText("Offer hold saved.", { exact: true })).toBeVisible();
  expect(holds).toHaveLength(1);
  expect(holds[0]).toMatchObject({ project_id: project, offer_id: offer });
  expect(Date.parse(holds[0].resume_at) - Date.now()).toBeGreaterThan(14 * 60_000);
  const list = page.getByRole("list", { name: "Active offer holds" });
  await expect(list.getByText(/Design team/)).toBeVisible();
  await expect(list.locator("time")).toHaveAttribute("datetime", holds[0].resume_at);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);

  revision++;
  await list.getByRole("button", { name: `End hold for ${offer}` }).click();
  await expect(page.getByText("Dispatch controls changed. Reload and try again.")).toBeVisible();
  await page.getByRole("button", { name: "Reload offer holds" }).click();
  await list.getByRole("button", { name: `End hold for ${offer}` }).click();
  await expect(page.getByText("Offer hold ended.", { exact: true })).toBeVisible();
  expect(holds).toEqual([]);
  expect(writes).toBe(3);

  await page.getByRole("button", { name: "Provider impact", exact: true }).click();
  await page.getByLabel("Provider ID", { exact: true }).fill("fal");
  await page.getByLabel("From UTC", { exact: true }).fill("2026-12-06T12:00");
  await page.getByLabel("To UTC", { exact: true }).fill("2026-12-06T14:00");
  await page.getByRole("combobox", { name: "Project", exact: true }).click();
  await page.getByRole("option", { name: "Design team", exact: true }).click();
  await page.getByRole("button", { name: "Find authorizations" }).click();
  await expect(page.getByText(/Dispatch evidence begins/)).toBeVisible();
  const table = page.getByRole("table", { name: "Provider dispatch authorizations" });
  await expect(table.getByText(offer, { exact: true })).toBeVisible();
  expect(Object.fromEntries(impactQueries[0])).toEqual({
    account_id: account, project_id: project, provider: "fal",
    from: "2026-12-06T12:00:00.000Z", to: "2026-12-06T14:00:00.000Z",
  });
  const receipt = await table.getByRole("link", { name: /View receipt/ }).getAttribute("href");
  expect(Object.fromEntries(new URLSearchParams(receipt?.split("?")[1]))).toEqual({
    project_id: project, request_id: incidentRequest, client_ref: "studio-client",
  });
  await page.getByRole("button", { name: "Load more" }).click();
  await expect(table.getByText("reviewed-backup", { exact: true })).toBeVisible();
  await expect(table.getByText(offer, { exact: true })).toBeVisible();
  expect(impactQueries[1].get("before")).toBe(impactCursor);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});
