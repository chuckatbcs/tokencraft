import { expect, test, type Page } from "@playwright/test";
import type { RoutingPolicy } from "../src/lib/routing-policy";

const account = "acct_chatrouting";
const project = "proj_chatrouting";

async function workspace(page: Page) {
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Unavailable in this fixture" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-user", email: "project-routing@example.test", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: {
    accounts: [{ account_id: account, business_name: "Routing fixture", role: "owner" }],
  } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Studio", is_default: true, role: "admin", client_ref: null },
  ] }));
  await page.route("**/v1/catalog/offers", (route) => route.fulfill({ json: {
    offers: [{ id: "fixture-chat", model: "fixture-chat", provider: "self_hosted",
      pricing: { kind: "text", usd_nanos_per_1000_input_tokens: 100, usd_nanos_per_1000_output_tokens: 100 } }],
  } }));
  await page.route("**/v1/catalog/models/scoped?*", (route) => route.fulfill({ json: { models: [] } }));
}

test("project admins can set, require, and clear a compatible chat sort through policy revisions", async ({ page }) => {
  await workspace(page);
  await page.setViewportSize({ width: 390, height: 860 });
  const baseline: RoutingPolicy = {
    defaults: { max_relative_error_bps: null, max_total_usd_nanos: null },
    limits: { max_relative_error_bps: null, max_total_usd_nanos: null },
    offer_overrides: {}, allowed_providers: ["self_hosted"], route_ranking: "recent_reliability",
  };
  let revision = 5;
  let policy = baseline;
  const writes: Array<{ expected_revision: number; policy: RoutingPolicy }> = [];
  await page.route("**/v1/routing-policy?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("account_id")).toBe(account);
    expect(query.get("project_id")).toBe(project);
    if (route.request().method() === "PUT") {
      const request = route.request().postDataJSON() as (typeof writes)[number];
      expect(request.expected_revision).toBe(revision);
      expect(request.policy.allowed_providers).toEqual(["self_hosted"]);
      expect(request.policy.route_ranking).toBe("recent_reliability");
      writes.push(request);
      revision += 1;
      policy = request.policy;
    }
    return route.fulfill({ json: { revision, policy } });
  });

  await page.goto(`/dashboard/${account}/projects/routing?project_id=${project}`);
  await page.getByText("Routing policy", { exact: true }).click();
  await page.getByText("Provider routing", { exact: true }).click();
  const select = page.getByRole("combobox", { name: "Chat provider sort" });
  const requireSort = page.getByRole("checkbox", { name: "Require this sort" });
  await expect(select).toContainText("Use existing routing policy");
  await expect(requireSort).toBeDisabled();
  await select.click();
  await page.getByRole("option", { name: "Balanced price and performance" }).click();
  await expect.poll(() => writes.at(-1)?.policy.chat_provider_routing).toEqual({ sort: "balanced", enforce: false });
  await expect(page.getByText("Saved revision 6.", { exact: true })).toBeVisible();

  await requireSort.check();
  await expect.poll(() => writes.at(-1)?.policy.chat_provider_routing).toEqual({ sort: "balanced", enforce: true });
  await expect(page.getByText("Saved revision 7.", { exact: true })).toBeVisible();
  await page.reload();
  await page.getByText("Routing policy", { exact: true }).click();
  await page.getByText("Provider routing", { exact: true }).click();
  await expect(select).toContainText("Balanced price and performance");
  await expect(requireSort).toBeChecked();

  await select.click();
  await page.getByRole("option", { name: "Use existing routing policy" }).click();
  await expect(page.getByText("Saved revision 8.", { exact: true })).toBeVisible();
  expect(writes.at(-1)?.policy.chat_provider_routing).toBeUndefined();
  await expect(requireSort).toBeDisabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("project admins enforce declared no-training independently of retention", async ({ page }) => {
  await workspace(page);
  let revision = 5;
  let policy: RoutingPolicy = {
    defaults: { max_relative_error_bps: null, max_total_usd_nanos: null },
    limits: { max_relative_error_bps: null, max_total_usd_nanos: null },
    offer_overrides: {}, data_requirements: { max_retention_seconds: 60 },
  };
  const writes: RoutingPolicy[] = [];
  await page.route("**/v1/routing-policy?*", (route) => {
    if (route.request().method() === "PUT") {
      const request = route.request().postDataJSON() as { expected_revision: number; policy: RoutingPolicy };
      expect(request.expected_revision).toBe(revision);
      writes.push(request.policy);
      policy = request.policy;
      revision++;
    }
    return route.fulfill({ json: { revision, policy } });
  });
  await page.goto(`/dashboard/${account}/projects/routing?project_id=${project}`);
  await page.getByText("Routing policy", { exact: true }).click();
  await page.getByText("Provider data handling", { exact: true }).click();
  const noTraining = page.getByRole("checkbox", { name: "Require declared exclusion from training" });
  await noTraining.check();
  await expect(page.getByText("Saved revision 6.", { exact: true })).toBeVisible();
  expect(writes.at(-1)?.data_requirements).toEqual({ max_retention_seconds: 60, require_no_training: true });
  await noTraining.uncheck();
  await expect(page.getByText("Saved revision 7.", { exact: true })).toBeVisible();
  expect(writes.at(-1)?.data_requirements).toEqual({ max_retention_seconds: 60, require_no_training: false });
});

test("project admins apply outbound rules explicitly and preserve other settings", async ({ page }) => {
  await workspace(page);
  await page.setViewportSize({ width: 390, height: 860 });
  let revision = 4;
  let policy: RoutingPolicy = {
    defaults: { max_relative_error_bps: null, max_total_usd_nanos: null },
    limits: { max_relative_error_bps: null, max_total_usd_nanos: null },
    offer_overrides: {}, allowed_providers: ["self_hosted"],
  };
  let putCount = 0;
  let contentPreview: unknown;
  await page.route("**/v1/routing-policy?*", (route) => {
    if (route.request().method() === "PUT") {
      const body = route.request().postDataJSON() as { expected_revision: number; policy: RoutingPolicy };
      expect(body.expected_revision).toBe(revision);
      expect(body.policy.allowed_providers).toEqual(["self_hosted"]);
      policy = body.policy;
      revision += 1;
      putCount += 1;
    }
    return route.fulfill({ json: { revision, policy } });
  });
  await page.route("**/v1/routing-policy/chat-content/preview?*", (route) => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get("project_id")).toBe(project);
    contentPreview = route.request().postDataJSON();
    return route.fulfill({ json: { outcome: "redacted", text: "Contact ***." } });
  });

  await page.goto(`/dashboard/${account}/projects/routing?project_id=${project}`);
  await page.getByText("Routing policy", { exact: true }).click();
  await page.getByText("Outbound chat content", { exact: true }).click();
  await expect(page.getByText("No chat content rules configured.")).toBeVisible();
  const email = page.getByLabel("Email addresses", { exact: true });
  const cards = page.getByLabel("Payment card numbers", { exact: true });
  await email.getByRole("button", { name: "Redact" }).click();
  await cards.getByRole("button", { name: "Block" }).click();
  await page.getByRole("button", { name: "Add rule" }).click();
  const rule = page.getByRole("group", { name: "Rule 1", exact: true });
  await rule.getByRole("textbox", { name: "Rule ID" }).fill("Invalid rule");
  await rule.getByRole("textbox", { name: "Regular expression" }).fill("INTERNAL-[0-9]{6}");
  await page.getByRole("button", { name: "Apply rules" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Use a unique ID" })).toBeVisible();
  expect(putCount).toBe(0);
  await rule.getByRole("textbox", { name: "Rule ID" }).fill("internal-label");
  await page.getByRole("textbox", { name: "Sample user text" }).fill("Contact test@example.test.");
  await page.getByRole("button", { name: "Test sample" }).click();
  await expect(page.getByText("Contact ***.", { exact: true })).toBeVisible();
  expect(contentPreview).toEqual({
    text: "Contact test@example.test.",
    chat_content_rules: [{ id: "internal-label", pattern: "INTERNAL-[0-9]{6}" }],
    chat_sensitive_info: { email: "redact", payment_card: "block" },
  });
  expect(putCount).toBe(0);
  await page.getByRole("button", { name: "Apply rules" }).click();
  await expect(page.getByText("Saved revision 5.", { exact: true })).toBeVisible();
  expect(policy.chat_content_rules).toEqual([{ id: "internal-label", pattern: "INTERNAL-[0-9]{6}" }]);
  expect(policy.chat_sensitive_info).toEqual({ email: "redact", payment_card: "block" });

  await page.getByText("Provider routing", { exact: true }).click();
  await page.getByRole("combobox", { name: "Chat provider sort" }).click();
  await page.getByRole("option", { name: "Lowest estimated cost" }).click();
  await expect(page.getByText("Saved revision 6.", { exact: true })).toBeVisible();
  expect(policy.chat_content_rules).toEqual([{ id: "internal-label", pattern: "INTERNAL-[0-9]{6}" }]);
  expect(policy.chat_sensitive_info).toEqual({ email: "redact", payment_card: "block" });

  await page.reload();
  await page.getByText("Routing policy", { exact: true }).click();
  await page.getByText("Outbound chat content", { exact: true }).click();
  await expect(rule.getByRole("textbox", { name: "Rule ID" })).toHaveValue("internal-label");
  await expect(email.getByRole("button", { name: "Redact" })).toHaveAttribute("aria-pressed", "true");
  await email.getByRole("button", { name: "Off", exact: true }).click();
  await page.getByRole("button", { name: "Remove rule 1" }).click();
  await page.getByRole("button", { name: "Apply rules" }).click();
  await expect(page.getByText("Saved revision 7.", { exact: true })).toBeVisible();
  expect(policy.chat_content_rules).toEqual([]);
  expect(policy.chat_sensitive_info).toEqual({ payment_card: "block" });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("organization outbound rules save and preview without a project override", async ({ page }) => {
  await workspace(page);
  const bounds = { max_relative_error_bps: null, max_total_usd_nanos: null };
  const baseline = { defaults: bounds, limits: bounds, offer_overrides: {} };
  const rule = { id: "workspace-reference", pattern: "WORKSPACE-[0-9]{3}", action: "redact" };
  let saved: unknown;
  let previewed: unknown;
  await page.route("**/v1/routing-policy?*", (route) => {
    const url = new URL(route.request().url());
    const organization = !url.searchParams.has("project_id");
    if (route.request().method() === "PUT") {
      expect(organization).toBe(true);
      saved = route.request().postDataJSON();
    }
    return route.fulfill({ json: { revision: saved && organization ? 3 : 2,
      policy: saved && organization ? { ...baseline, chat_content_rules: [rule] } : baseline } });
  });
  await page.route("**/v1/routing-policy/chat-content/preview?*", (route) => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get("account_id")).toBe(account);
    expect(url.searchParams.has("project_id")).toBe(false);
    previewed = route.request().postDataJSON();
    return route.fulfill({ json: { outcome: "redacted", text: "Reference *** is ready." } });
  });

  await page.goto(`/dashboard/${account}/projects/routing?project_id=${project}`);
  await page.getByText("Routing policy", { exact: true }).click();
  await page.getByRole("combobox", { name: "Routing policy scope" }).click();
  await page.getByRole("option", { name: "Organization", exact: true }).click();
  await page.getByText("Outbound chat content", { exact: true }).click();
  await expect(page.getByText("Every project inherits", { exact: false })).toBeVisible();
  await page.getByRole("button", { name: "Add rule" }).click();
  const editor = page.getByRole("group", { name: "Rule 1", exact: true });
  await editor.getByRole("textbox", { name: "Rule ID" }).fill(rule.id);
  await editor.getByRole("textbox", { name: "Regular expression" }).fill(rule.pattern);
  await editor.getByRole("button", { name: "Redact", exact: true }).click();
  await page.getByRole("textbox", { name: "Sample user text" }).fill("Reference WORKSPACE-182 is ready.");
  await page.getByRole("button", { name: "Test sample" }).click();
  await expect(page.getByText("Reference *** is ready.", { exact: true })).toBeVisible();
  expect(previewed).toMatchObject({ chat_content_rules: [rule] });
  expect(saved).toBeUndefined();
  await page.getByRole("button", { name: "Apply rules" }).click();
  await expect(page.getByText("Saved revision 3.", { exact: true })).toBeVisible();
  expect(saved).toMatchObject({ expected_revision: 2, policy: { chat_content_rules: [rule] } });
});

test("policy impact compares an independent draft and links scoped receipts without saving", async ({ page }) => {
  await workspace(page);
  await page.setViewportSize({ width: 390, height: 860 });
  const receipt = "req_00000000000000000000000001";
  const now = "2026-12-06T13:00:00Z";
  const writes: unknown[] = [];
  const comparisons: Array<{ expected_revision: number; policy: RoutingPolicy; window_days: number }> = [];
  await page.route("**/v1/routing-policy?*", (route) => {
    if (route.request().method() === "PUT") writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { revision: 2, policy: {
      defaults: { max_relative_error_bps: null, max_total_usd_nanos: null },
      limits: { max_relative_error_bps: null, max_total_usd_nanos: null }, offer_overrides: {},
      allowed_providers: ["self_hosted", "openrouter"], excluded_connections: ["masked-provider"],
    } } });
  });
  let mismatch = false;
  await page.route("**/v1/routing-policy/impact?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("account_id")).toBe(account);
    expect(query.get("project_id")).toBe(project);
    expect(route.request().method()).toBe("POST");
    comparisons.push(route.request().postDataJSON());
    return route.fulfill({ json: {
      account_id: account, project_id: mismatch ? "proj_elsewhere" : project,
      organization_revision: 0, project_revision: 2, catalog_revision: "fixture",
      from: "2026-11-06T13:00:00Z", to: now, sample_limit: 8,
      summary: { sampled: 1, comparable: 1, changed_routes: 1, changed_models: 0, changed_outputs: 0, newly_rejected: 0,
        current: { selected: 1, rejected: 0, unknown: 0 }, draft: { selected: 1, rejected: 0, unknown: 0 } },
      paired_estimates: { pairs: 1, current_usd_nanos: "12", draft_usd_nanos: "19", delta_usd_nanos: "7" },
      requests: [{
        request_id: receipt, admitted_at: now, admitted_model: "fixture-chat",
        current: { state: "selected", model: "fixture-chat", offer_id: "earlier", provider: "self_hosted", estimated_usd_nanos: "12" },
        draft: { state: "selected", model: "fixture-chat", offer_id: "later", provider: "openrouter", estimated_usd_nanos: "19" },
        route_changed: true, model_changed: false, output_changed: false,
      }],
    } });
  });

  await page.goto(`/dashboard/${account}/projects/routing?project_id=${project}`);
  await page.getByText("Routing policy", { exact: true }).click();
  await page.getByText("Policy impact report", { exact: true }).click();
  expect(comparisons).toHaveLength(0);
  await page.getByRole("combobox", { name: "Recent request window" }).click();
  await page.getByRole("option", { name: "Last 30 days" }).click();
  await page.getByRole("checkbox", { name: "Self-hosted", exact: true }).uncheck();
  await page.getByRole("button", { name: "Compare policy impact" }).click();
  const report = page.getByRole("region", { name: "Project policy impact results" });
  await expect(report.getByText("Impact on 1 recent request")).toBeVisible();
  await expect(report.getByText("1 changed routes", { exact: false })).toBeVisible();
  await expect(report.getByText("+$0.000000007", { exact: false })).toBeVisible();
  await expect(report.getByRole("link", { name: "Open receipt" })).toHaveAttribute("href",
    `/dashboard/${account}/requests?project_id=${project}&request_id=${receipt}`);
  expect(comparisons[0].expected_revision).toBe(2);
  expect(comparisons[0].window_days).toBe(30);
  expect(comparisons[0].policy.allowed_providers).toEqual(["openrouter"]);
  expect(comparisons[0].policy).not.toHaveProperty("excluded_connections");
  expect(writes).toHaveLength(0);

  mismatch = true;
  await page.getByRole("button", { name: "Compare policy impact" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "The gateway did not return a matching policy impact report." })).toBeVisible();
  await expect(report).toHaveCount(0);
  expect(writes).toHaveLength(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});
