import { expect, test } from "@playwright/test";

test("request metadata is revealed explicitly, displayed as text and cleared at expiry", async ({ page }) => {
  const account = "acct_metadata";
  const project = "proj_metadata";
  const id = "req_01m881w0c8np13xfvetqsbk8m0";
  const client = "metadata:scope";
  const now = "2026-12-06T15:00:00Z";
  const deadline = "2026-12-06T15:05:00Z";
  const label = "<img src=https://fixture.invalid/label>";
  const trace = {
    id, project_id: project, status: "succeeded", model: "synthetic-chat", provider: "self_hosted",
    client_ref: client, created_at: now, cost_state: "estimated", chat_options: {},
    estimated_usd_nanos: 21, supplier_settlement: null, mock_reported_usd_nanos: null, mock_result: null,
    upstream: { adapter: "openai_compatible_chat", input_tokens: 12, output_tokens: 3 },
  };
  await page.clock.install({ time: new Date(now) });
  await page.route("**/v1/**", (route) => route.fulfill({
    status: 404, json: { error: { code: "not_found", message: "Unavailable in this fixture" } },
  }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-user", email: "metadata@example.test", email_verified: true }, session_id: "fixture-session",
    sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: {
    accounts: [{ account_id: account, business_name: "Metadata fixture", role: "member" }],
  } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Metadata project", is_default: true, role: "client_viewer", client_ref: client },
  ] }));
  await page.route("**/v1/model-requests?*", (route) => route.fulfill({ json: { requests: [trace], next_after: null } }));
  await page.route(`**/v1/model-requests/${id}?*`, (route) => route.fulfill({ json: trace }));
  await page.route(`**/v1/requests/${id}/trace?*`, (route) => route.fulfill({ json: {
    revision: "fixture", observed_at: now, analysis_available: false,
    evidence: { request_id: id, status: trace.status, steps: [], coverage: [] },
  } }));
  let reads = 0;
  await page.route(`**/v1/requests/${id}/metadata?*`, (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    expect(route.request().headers()["x-tokencraft-client-ref"]).toBe(client);
    reads++;
    return route.fulfill({ json: { metadata: { episode: label }, expires_at: deadline } });
  });

  await page.goto(`/dashboard/${account}/requests?project_id=${project}&request_id=${id}`);
  const panel = page.getByRole("region", { name: "Request metadata", exact: true });
  const reveal = panel.getByRole("button", { name: "Show request metadata" });
  await expect(reveal).toBeVisible();
  expect(reads).toBe(0);
  await expect(page.getByText(label, { exact: true })).toHaveCount(0);

  await reveal.click();
  await expect(panel.getByText(label, { exact: true })).toBeVisible();
  expect(reads).toBe(1);
  await expect(panel.getByRole("img")).toHaveCount(0);
  await panel.getByRole("button", { name: "Hide request metadata" }).click();
  await expect(panel.getByText(label, { exact: true })).toHaveCount(0);
  await reveal.click();
  await expect(panel.getByText(label, { exact: true })).toBeVisible();
  expect(reads).toBe(2);

  await page.clock.fastForward(6 * 60 * 1000);
  await expect(panel.getByText("No retained request metadata.")).toBeVisible();
  await expect(panel.getByText(label, { exact: true })).toHaveCount(0);
});
