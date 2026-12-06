import { expect, test } from "@playwright/test";

test("Routing preview compares offers by ID, including providers serving several offers", async ({ page }) => {
  await page.route("**/v1/**", route => route.fulfill({ status: 404, json: { error: { message: "Unavailable in this fixture" } } }));
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: "fixture-user", email: "routing@example.test", email_verified: true }, session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", route => route.fulfill({ json: { accounts: [
    { account_id: "acct_routing", business_name: "Routing fixture", role: "member" },
  ] } }));
  await page.route("**/v1/projects?*", route => route.fulfill({ json: [
    { id: "proj_routing", name: "Default", is_default: true, role: "admin", client_ref: null },
  ] }));
  await page.route("**/v1/model-requests?*", route => route.fulfill({ json: { requests: [], next_after: null } }));
  const created = "2026-12-05T00:00:00Z";
  await page.route("**/v1/model-requests/req_routing?*", route => route.fulfill({ json: {
    id: "req_routing", status: "succeeded", provider: "self_hosted", model: "fixture-chat", created_at: created,
    cost_state: "estimated", estimated_usd_nanos: 30_000_000, upstream: null,
  } }));
  await page.route("**/v1/requests/req_routing/trace?*", route => route.fulfill({ json: {
    revision: "fixture", observed_at: created, analysis_available: false,
    provider_path: { admitted_offer_id: "offer-original", attempts: [
      { offer_id: "offer-original", catalog_model: "fixture-chat", provider: "self_hosted", adapter: "native", state: "succeeded", step_id: "routing" },
      { offer_id: "offer-unresolved", requested_model: "upstream-name", provider: "self_hosted", adapter: "native", state: "failed", step_id: "outcome" },
      { offer_id: "offer-mock", catalog_model: "fixture-chat", provider: "fixture", adapter: "mock", state: "succeeded", step_id: "provider" },
    ] },
    evidence: { request_id: "req_routing", status: "succeeded", delivery_status: null, coverage: [],
      routing_decision: { duration_us: 1250, source: "gateway_admission_monotonic" }, steps: [
      { id: "routing", name: "Route selection", status: "Selected", tone: "ok", kind: "point", started_at: created,
        ended_at: null, parent_id: null, component: "gateway", attributes: [], logs: [] },
    ] },
  } }));

  const candidate = (id: string, price: number, rank: number, reason = "eligible") => ({
    offer_id: id, provider: "self_hosted", reason, estimated_usd_nanos: price, preference_rank: rank, applied_aspect_ratio: null,
  });
  const measured = (offer: ReturnType<typeof candidate>, score_bps: number) => ({
    ...offer, performance: { samples: 20, succeeded: 20, unconfirmed: 0, median_ms: null, balanced: { score_bps } },
  });
  const quote = {
    id: "fixture-quote", profile: "chat", catalog_revision: "fixture-revision", currency: "USD",
    input: { model: "fixture-chat", workload: { kind: "text", max_input_tokens: 100, max_output_tokens: 40 } },
  };
  const stable = candidate("offer-stable", 25_000_000, 1);
  const recorded = { ...quote, selected_offer_id: "offer-original", candidates: [
    candidate("offer-original", 30_000_000, 1), candidate("offer-alternate", 40_000_000, 2), candidate("offer-legacy", 50_000_000, 3), stable,
  ] };
  const current = { ...quote, selected_offer_id: "offer-alternate",
    performance_window: { window_days: 7, minimum_samples: 20, maximum_samples: 100, applied: true }, candidates: [
    measured(candidate("offer-alternate", 20_000_000, 1), 3200), measured(stable, 4600),
    candidate("offer-original", 35_000_000, 2, "above_cost_cap"),
  ] };
  let quoteAvailable = true;
  await page.route("**/v1/requests/req_routing/route-preview?*", route => route.fulfill({ json: {
    observed_at: created, recorded, current: quoteAvailable ? current : null,
    unavailable_reason: quoteAvailable ? undefined : "pinned_offer_unavailable",
  } }));

  await page.goto("/dashboard/acct_routing/requests?project_id=proj_routing&request_id=req_routing");
  const routingTiming = page.getByRole("group", { name: "Recorded lifecycle timings" })
    .getByRole("button", { name: /1\.25 ms.*Inspect routing decision/ });
  await expect(routingTiming).toBeVisible();
  await routingTiming.click();
  const endpoint = page.getByRole("region", { name: "Execution path" }).getByRole("link", { name: "Endpoint history" });
  await expect(endpoint).toHaveAttribute("href", "/dashboard/acct_routing/usage/performance?project_id=proj_routing&model=fixture-chat&offer=offer-original");
  await page.getByRole("button", { name: "Preview routing" }).click();
  const changes = page.getByRole("region", { name: "Offer changes" });
  await expect(changes.getByRole("listitem").filter({ hasText: "offer-original" })).toContainText("Over budget");
  await expect(changes.getByRole("listitem").filter({ hasText: "offer-alternate" })).toContainText("$0.020");
  await changes.getByText("1 other changed offer").click();
  await expect(changes.getByRole("listitem").filter({ hasText: "offer-legacy" })).toContainText("Absent from current quote");
  await page.getByText("Current eligible offers and exclusions", { exact: true }).click();
  await expect(page.getByText(/Ranked by balanced score over the last 7 days/)).toBeVisible();
  await expect(page.getByText(/Balanced score 3[,\s]?200 \/ 10[,\s]?000/)).toBeVisible();

  quoteAvailable = false;
  await page.getByRole("button", { name: "Refresh preview" }).click();
  await expect(page.getByText("Current quote unavailable", { exact: true })).toBeVisible();
  await expect(changes).toHaveCount(0);
});
