import { expect, test } from "@playwright/test";
import type { ChatPreset } from "../src/surfaces/projects/chatPresets";

const account = "acct_presets";
const project = "proj_presets";

test("routed revisions preserve model order and open an exact compatible export", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const original: ChatPreset = { slug: "triage", revision: 1, created_at: "2026-06-01T00:00:00Z", config: { model: "fixture-primary" } };
  let current = original;
  const writes: unknown[] = [];
  let admissions = 0;
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-user", email: "studio@example.test", email_verified: true }, session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role: "owner" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Presets", is_default: true, role: "admin", client_ref: null },
  ] }));
  await page.route(/\/v1\/projects\/[^/]+\/presets(?:[/?]|$)/, (route) => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get("account_id")).toBe(account);
    if (url.pathname.endsWith("/versions/2")) return route.fulfill({ json: current });
    if (url.pathname.endsWith("/versions")) return route.fulfill({ json: { versions: [current, original], next_before: null } });
    if (route.request().method() === "PUT") {
      const change = route.request().postDataJSON();
      writes.push(change);
      current = { ...original, revision: 2, config: change.config };
      return route.fulfill({ json: current });
    }
    return route.fulfill({ json: { presets: [current], next_after: null } });
  });
  await page.route("**/v1/catalog/models/scoped?*", (route) => route.fulfill({ json: {
    models: [{ id: "fixture-second", text: true, aspect_ratios: [], image: false }], providers: ["self_hosted"],
  } }));
  await page.route("**/v1/model-requests", (route) => {
    if (route.request().method() === "POST") admissions += 1;
    return route.fulfill({ status: 409 });
  });
  await page.goto(`/dashboard/${account}/projects/presets?project_id=${project}`);
  await page.getByRole("button", { name: /triage.*Revision 1/ }).click();
  const editor = page.getByRole("region", { name: "Preset editor" });
  await editor.getByRole("textbox", { name: /Fallback model aliases/ }).fill("fixture-second, fixture-third");
  await editor.getByText("Provider routing", { exact: true }).click();
  await editor.getByRole("textbox", { name: "Only these providers" }).fill("self_hosted");
  await editor.getByRole("textbox", { name: "Exclude providers" }).fill("self_hosted");
  await editor.getByRole("button", { name: "Save new revision" }).click();
  await expect(editor.getByRole("alert")).toContainText("allowed and excluded lists disjoint");
  expect(writes).toHaveLength(0);
  await editor.getByRole("textbox", { name: "Exclude providers" }).fill("excluded-provider");
  await editor.getByRole("combobox", { name: "Provider sort" }).click();
  await page.getByRole("option", { name: "Balanced price and performance" }).click();
  const precision = editor.getByRole("textbox", { name: /Allowed quantizations/ });
  await precision.fill("fp8, nonsense");
  await editor.getByRole("button", { name: "Save new revision" }).click();
  await expect(editor.getByRole("alert")).toContainText("supported list");
  expect(writes).toHaveLength(0);
  await precision.fill("BF16, fp8");
  const promptCeiling = editor.getByRole("textbox", { name: "Prompt rate ceiling" });
  const completionCeiling = editor.getByRole("textbox", { name: "Completion rate ceiling" });
  await promptCeiling.fill("0.0000001");
  await editor.getByRole("button", { name: "Save new revision" }).click();
  await expect(editor.getByRole("alert")).toContainText("six decimal places");
  expect(writes).toHaveLength(0);
  await promptCeiling.fill("0");
  await completionCeiling.fill("2.000001");
  await editor.getByRole("button", { name: "Save new revision" }).click();
  await expect(editor.getByRole("textbox", { name: "Revision 2 alias" })).toHaveValue("@preset/triage@2");
  expect(writes).toEqual([{ expected_revision: 1, config: {
    model: "fixture-primary", fallback_models: ["fixture-second", "fixture-third"],
    provider: { only: ["self_hosted"], ignore: ["excluded-provider"], sort: "balanced", quantizations: ["bf16", "fp8"],
      max_price: { prompt: "0", completion: "2.000001" } },
  } }]);
  await editor.getByText("Revision history", { exact: true }).click();
  await editor.getByRole("button", { name: "Use revision 1 as draft" }).click();
  await expect(editor.getByRole("textbox", { name: /Fallback model aliases/ })).toHaveValue("");
  await expect(promptCeiling).toHaveValue("");
  await expect(completionCeiling).toHaveValue("");
  await editor.getByRole("link", { name: "Open in Request Builder" }).click();
  await expect(page.getByText(/fixture-primary → fixture-second → fixture-third/)).toBeVisible();
  const builder = page.getByRole("region", { name: "Developer request builder" });
  await expect(builder.getByRole("combobox", { name: "Model 1" })).toContainText("@preset/triage@2");
  await builder.getByRole("textbox", { name: "Shared user prompt" }).fill("Classify this synthetic item.");
  await builder.getByRole("button", { name: "Build requests" }).click();
  await expect(builder.getByText(/"model": "@preset\/triage@2"/)).toBeVisible();
  await expect(builder.getByText(/Pinned presets can be exported as individual chat requests/)).toBeVisible();
  expect(admissions).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("reviews a restore and recovers the original publication after an interrupted response", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const source: ChatPreset = { slug: "triage", revision: 1, created_at: "2026-06-01T00:00:00Z", config: {
    model: "fixture-primary", fallback_models: ["fixture-backup"], temperature: 0,
    provider: { max_price: { prompt: "0" } }, system_message: "Synthetic original instructions.",
  } };
  const replaced = { ...source, revision: 2, config: { model: "fixture-replacement" } };
  const restored = { ...source, revision: 3 };
  const newer = { ...source, revision: 4, config: { model: "fixture-newer" } };
  let current = replaced;
  let submissions = 0;
  const reviewed: unknown[] = [];
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-user", email: "studio@example.test", email_verified: true }, session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role: "owner" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Presets", is_default: true, role: "admin", client_ref: null },
  ] }));
  await page.route(/\/v1\/projects\/[^/]+\/presets(?:[/?]|$)/, (route) => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get("account_id")).toBe(account);
    expect(url.pathname).toContain(`/projects/${project}/`);
    if (url.pathname.endsWith("/versions/1/restore")) {
      expect(route.request().method()).toBe("POST");
      reviewed.push(route.request().postDataJSON());
      if (reviewed.length === 1) {
        current = newer;
        return route.abort("failed");
      }
      return route.fulfill({ json: { preset: restored, restored_from_revision: 1, current_revision: current.revision } });
    }
    if (url.pathname.endsWith("/versions")) return route.fulfill({ json: {
      versions: current.revision === 2 ? [replaced, source] : [newer, restored, replaced, source], next_before: null,
    } });
    if (url.pathname.endsWith("/triage")) return route.fulfill({ json: current });
    return route.fulfill({ json: { presets: [current], next_after: null } });
  });
  await page.route("**/v1/chat/completions", (route) => { submissions += 1; return route.fulfill({ status: 409 }); });
  await page.goto(`/dashboard/${account}/projects/presets?project_id=${project}`);
  await page.getByRole("button", { name: /triage.*Revision 2/ }).click();
  const editor = page.getByRole("region", { name: "Preset editor" });
  await editor.getByText("Revision history", { exact: true }).click();
  await editor.getByRole("button", { name: "Review restore of revision 1" }).click();
  const review = editor.getByRole("region", { name: "Review preset restore" });
  await expect(review.getByRole("heading")).toBeFocused();
  await expect(review).toContainText("fixture-primary → fixture-backup");
  await review.getByText("Configuration to publish", { exact: true }).click();
  await expect(review.getByText(/Synthetic original instructions/)).toBeVisible();
  expect(reviewed).toEqual([]);
  await review.getByRole("button", { name: "Restore as revision 3" }).click();
  await expect(editor.getByRole("alert")).toContainText("The restore could not be confirmed");
  await review.getByRole("button", { name: "Retry restore" }).click();
  await expect(editor.getByRole("status")).toContainText("Restored revision 1 as revision 3. Revision 4 is now current.");
  await expect(editor.getByRole("textbox", { name: "Revision 4 alias" })).toHaveValue("@preset/triage@4");
  await expect(editor.getByRole("textbox", { name: "Model alias", exact: true })).toHaveValue("fixture-newer");
  await expect(review).toHaveCount(0);
  expect(reviewed).toEqual([{ expected_revision: 2 }, { expected_revision: 2 }]);
  expect(submissions).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});
