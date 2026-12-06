import { expect, test, type Page } from "@playwright/test";

const account = "acct_studio";
const project = "proj_studio";
const first = "req_01m881w0c8np13xfvetqsbk8m0";
const second = "req_01m881w0c8np13xfvetqsbk8m1";
const path = `/dashboard/${account}/requests/upstream?project_id=${project}`;
const now = "2026-12-08T10:00:00Z";

async function workspace(page: Page, role = "admin", client: string | null = null) {
  await page.clock.setFixedTime(new Date(now));
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Unavailable in this fixture" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: { user: { id: "fixture-user", email: "owner@example.test", display_name: "Studio Operator", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role: "owner" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Studio", role, is_default: true, client_ref: client },
  ] }));
}

const fixture = {
  id: first, project_id: project, model: "fixture-chat", provider: "openrouter", status: "succeeded", created_at: now,
  api_key_ref: "svc_fixture", credential_id: "pkey_fixture", client_ref: "studio:external", request_elapsed_ms: 1500,
  reported_provider: "fixture-upstream", evidence: [
    { kind: "route_retry", provider: "self_hosted", offer_id: "first-fixture", outcome: "rejected_before_acceptance", recorded_at: now },
    { kind: "compute_transport", outcome: "connection_failed", http_status: null, recorded_at: now, transport_observation_ms: 12 },
    { kind: "current_submission", authorized_at: now, acknowledged_at: null, first_saved_output_at: now,
      result_observed_at: null, provider_response_observed: true, authorization_to_acknowledgement_ms: null,
      authorization_to_first_saved_output_ms: 90, authorization_to_result_observation_ms: null },
  ],
};

test("Upstream Requests shows recorded provider evidence and paginates the exact scoped filter", async ({ page }) => {
  await workspace(page);
  await page.setViewportSize({ width: 360, height: 800 });
  const reads: URLSearchParams[] = [];
  await page.route("**/v1/upstream-requests?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    expect(params.get("from")).toBe("2026-12-02");
    expect(params.get("to")).toBe("2026-12-09");
    reads.push(params);
    const after = params.get("after");
    return route.fulfill({ json: after ? { requests: [{ ...fixture, id: second, model: "fixture-chat-later-page" }], next_after: null }
      : { requests: [fixture], next_after: first } });
  });
  await page.goto(path);
  await expect(page.getByRole("link", { name: "Upstream Requests", exact: true })).toHaveAttribute("aria-current", "page");
  await page.getByText(first, { exact: true }).click();
  await expect(page.getByText("Offer fallback after pre-acceptance rejection")).toBeVisible();
  await expect(page.getByText("Compute transport · Connection failed")).toBeVisible();
  await expect(page.getByText("Target record to transport observation")).toBeVisible();
  await expect(page.getByText("90 ms", { exact: true })).toBeVisible();
  await expect(page.getByText("1.5 s", { exact: true })).toBeVisible();
  await expect(page.getByText("Provider acknowledged", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Open request receipt" })).toHaveAttribute("href", `/dashboard/${account}/requests?project_id=${project}&request_id=${first}`);
  await page.getByRole("textbox", { name: "Gateway provider" }).fill("openrouter");
  await page.getByRole("textbox", { name: "Credential ID" }).fill(fixture.credential_id);
  await page.getByRole("button", { name: "Apply upstream filters" }).click();
  await expect(page).toHaveURL(/provider=openrouter/);
  await page.getByRole("button", { name: "Next", exact: true }).click();
  await expect(page.getByText(second, { exact: true })).toBeVisible();
  const last = reads.at(-1)!;
  expect(last.get("provider")).toBe("openrouter");
  expect(last.get("credential_id")).toBe(fixture.credential_id);
  expect(last.get("after")).toBe(first);
  await page.getByRole("button", { name: "Previous", exact: true }).click();
  await expect(page.getByText(first, { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("Upstream Requests never displays a response that leaves the bound client scope", async ({ page }) => {
  await workspace(page, "client_viewer", "studio:bound");
  await page.route("**/v1/upstream-requests?*", (route) => {
    expect(new URL(route.request().url()).searchParams.get("client_ref")).toBe("studio:bound");
    return route.fulfill({ json: { requests: [fixture], next_after: null } });
  });
  await page.goto(`${path}&client_ref=studio:unrelated`);
  await expect(page.getByText("Client scope · studio:bound")).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("The gateway did not return a matching upstream request page.");
  await expect(page.getByText(first, { exact: true })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Client reference" })).toHaveCount(0);
});

test("Billing viewers do not load upstream evidence", async ({ page }) => {
  await workspace(page, "billing_viewer");
  let reads = 0;
  await page.route("**/v1/upstream-requests?*", (route) => {
    reads++;
    return route.fulfill({ json: { requests: [], next_after: null } });
  });
  await page.goto(path);
  await expect(page.getByText("Your billing viewer role can read project usage.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Upstream Requests", exact: true })).toHaveCount(0);
  expect(reads).toBe(0);
});
