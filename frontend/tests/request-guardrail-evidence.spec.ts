import { expect, test, type Page } from "@playwright/test";

const account = "acct_routing";
const project = "proj_routing";
const request = "req_01m881w0c8np13xfvetqsbk8m0";
const principal = "svc_01m881w0c8np13xfvetqsbk8m0";
const created = "2026-12-05T00:00:00Z";
const requestPath = `/dashboard/${account}/requests?project_id=${project}&request_id=${request}`;
const policy = { organization_revision: 2, project_revision: 3, cost_cap: null, aspect_ratio_tolerance: null };

async function mockGuardrailRequest(page: Page, options: { owner: boolean; applied: boolean; blocked: boolean; dropped?: number; cacheCost?: boolean }) {
  await page.route("**/v1/**", route => route.fulfill({ status: 404, json: { error: { message: "Unavailable in this fixture" } } }));
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: "fixture-user", email: "routing@example.test", email_verified: true }, session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", route => route.fulfill({ json: { accounts: [
    { account_id: account, business_name: "Routing fixture", role: options.owner ? "owner" : "member" },
  ] } }));
  await page.route("**/v1/projects?*", route => route.fulfill({ json: [
    { id: project, name: "Guardrail project", is_default: true, role: "admin", client_ref: null },
  ] }));
  await page.route("**/v1/model-requests?*", route => route.fulfill({ json: { requests: [], next_after: null } }));
  const status = options.blocked ? "failed" : "succeeded";
  await page.route(`**/v1/model-requests/${request}?*`, route => route.fulfill({ json: {
    id: request, status, provider: "self_hosted", model: "fixture-chat", created_at: created,
    cost_state: "estimated", estimated_usd_nanos: 100, api_key_ref: principal,
    routing: { ...policy, ...(options.applied ? { principal_guardrail: true } : {}) },
    ...(options.dropped === undefined ? {} : { context_compression: {
      messages_dropped: options.dropped, original_input_token_bound: 700, sent_input_token_bound: options.dropped ? 350 : 700,
    } }),
    chat_options: {}, upstream: options.blocked ? {
      result_expires_at: null, reported_usd_nanos: null, input_tokens: null, output_tokens: null,
      error_code: "provider_blocked_by_principal_guardrail",
    } : options.cacheCost ? {
      adapter: "openai_compatible_chat", input_tokens: 20, output_tokens: 2, reported_usd_nanos: "123",
      cached_input_tokens: 1, cache_write_input_tokens: 8, prompt_cache_cost: {
        read_savings_usd_nanos: "8", write_premium_usd_nanos: "40", net_savings_usd_nanos: "-32",
      },
    } : null,
  } }));
  await page.route(`**/v1/requests/${request}/trace?*`, route => route.fulfill({ json: {
    revision: "fixture", observed_at: created, analysis_available: false,
    evidence: { request_id: request, status, delivery_status: null, coverage: [], steps: [
      { id: "quote", name: "Route selection", status: "Selected", tone: "ok", kind: "point", started_at: created,
        ended_at: null, parent_id: null, component: "gateway", attributes: [], logs: [] },
    ] },
  } }));

  const quote = {
    id: "fixture-quote", profile: "chat", catalog_revision: "fixture-catalog", currency: "USD",
    input: { model: "fixture-chat", workload: { kind: "text", max_input_tokens: 32, max_output_tokens: 16 } },
    selected_offer_id: "fixture-offer",
    candidates: [{ offer_id: "fixture-offer", provider: "self_hosted", estimated_usd_nanos: 100, reason: "eligible" }],
  };
  await page.route(`**/v1/requests/${request}/route-preview?*`, route => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get("account_id")).toBe(account);
    expect(url.searchParams.get("project_id")).toBe(project);
    return route.fulfill({ json: {
      observed_at: created,
      recorded: { ...quote, routing: { ...policy, ...(options.applied ? { principal_guardrail: true } : {}) } },
      current: { ...quote, routing: { ...policy, project_revision: 4, ...(!options.applied ? { principal_guardrail: true } : {}) } },
    } });
  });
}

test("dispatch guardrail explains a block and links authorized administrators to scoped settings", async ({ page }) => {
  await mockGuardrailRequest(page, { owner: true, applied: false, blocked: true });
  await page.goto(requestPath);
  const evidence = page.getByRole("region", { name: "Service principal routing guardrail" });
  await expect(evidence.getByText("Route blocked by the guardrail at dispatch.")).toBeVisible();
  await expect(evidence.getByText(/Applied at admission/)).toHaveCount(0);
  await expect(evidence.getByRole("link", { name: "Project API keys" }))
    .toHaveAttribute("href", `/dashboard/${account}/projects/keys?project_id=${project}`);

  await page.getByRole("button", { name: "Preview routing" }).click();
  const preview = page.getByRole("region", { name: "Routing preview" });
  const recorded = preview.getByRole("region", { name: "At admission" });
  const current = preview.getByRole("region", { name: "Current quote" });
  await expect(recorded.getByText("No evidence recorded", { exact: true })).toBeVisible();
  await expect(current.getByText("Applied", { exact: true })).toBeVisible();
  await expect(evidence.getByText(/Applied at admission/)).toHaveCount(0);
});

test("admission and dispatch evidence remains readable without organization settings access", async ({ page }) => {
  await mockGuardrailRequest(page, { owner: false, applied: true, blocked: true });
  await page.goto(requestPath);
  const evidence = page.getByRole("region", { name: "Service principal routing guardrail" });
  await expect(evidence.getByText("Applied at admission alongside organization and project policy.")).toBeVisible();
  await expect(evidence.getByText("Route blocked by the guardrail at dispatch.")).toBeVisible();
  await expect(evidence.getByText(/Ask an organization owner or admin/)).toBeVisible();
  await expect(evidence.getByRole("link")).toHaveCount(0);
});

test("request details distinguish context trimming from an unchanged opt-in", async ({ page }) => {
  await mockGuardrailRequest(page, { owner: false, applied: false, blocked: false, dropped: 2, cacheCost: true });
  await page.goto(requestPath);
  const evidence = page.getByRole("region", { name: "Chat context compression" });
  await expect(evidence.getByText(/2 messages were dropped before dispatch/)).toBeVisible();
  await expect(evidence.getByText(/from 700 to 350 tokens/)).toBeVisible();
  await expect(page.getByText("Estimated net cache savings").locator("..")).toContainText("-$0.000000032");
  await expect(page.getByText("Estimated cache-write premium").locator("..")).toContainText("$0.00000004");
  await mockGuardrailRequest(page, { owner: false, applied: false, blocked: false, dropped: 0 });
  await page.reload();
  await expect(evidence.getByText(/retained every message/)).toBeVisible();
  await expect(page.getByText("Estimated net cache savings")).toHaveCount(0);
});
