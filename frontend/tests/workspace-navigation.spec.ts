import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const account = "acct_studio";
const secondAccount = "acct_research";
const project = "proj_studio";
const secondProject = "proj_video";
const workspace = "/dashboard/" + account;

async function mockWorkspace(page: Page, email_verified = true) {
  await page.route("**/v1/**", route => route.fulfill({
    status: 404, json: { error: { code: "not_found", message: "Unavailable in this fixture" } },
  }));
  await page.route("**/v1/api_status", route => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/features", route => route.fulfill({ json: { byok: true, workflows: true } }));
  await page.route("**/v1/commerce", route => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: "fixture-user", email: "studio@example.test", display_name: "Studio Operator", email_verified },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", route => route.fulfill({ json: { accounts: [
    { account_id: account, business_name: "Studio", role: "owner" },
    { account_id: secondAccount, business_name: "Research organization with a long name", role: "member" },
  ] } }));
  await page.route("**/v1/projects?*", route => {
    const scope = new URL(route.request().url()).searchParams;
    return route.fulfill({ json: scope.get("account_id") === account ? [
      { id: project, name: "Default", is_default: true, role: "admin", client_ref: null },
      { id: secondProject, name: "Video production with a long project name", is_default: false, role: "admin", client_ref: null },
    ] : [{ id: "proj_research", name: "Default", is_default: true, role: "developer", client_ref: null }] });
  });
  await page.route("**/v1/model-requests?*", route => route.fulfill({ json: { requests: [], next_after: null } }));
  await page.route("**/v1/projects/*/credentials?*", route => route.fulfill({ json: { principals: [], keys: [] } }));
}

test("signing out other devices works while the list is unavailable", async ({ page }) => {
  await mockWorkspace(page);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let revoked = false;
  await page.route("**/v1/auth/sessions**", async route => {
    if (route.request().method() === "DELETE") {
      revoked = true;
      return route.fulfill({ json: { ok: true } });
    }
    if (!revoked) await pending;
    return route.fulfill({ json: { sessions: [] } });
  });
  try {
    await page.goto("/dashboard/user/settings?view=security");
    const panel = page.locator("#settings-security");
    await expect(panel.getByText("Loading sessions…")).toBeVisible();
    await panel.getByRole("button", { name: "Sign out other sessions" }).click();
    await expect(panel.getByText("All other sessions were signed out.")).toBeVisible();
  } finally {
    release();
  }
});

test("a pending sessions refresh cannot overwrite a later sign-out error", async ({ page }) => {
  await mockWorkspace(page);
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let changes = 0;
  await page.route("**/v1/auth/sessions**", async route => {
    if (route.request().method() === "DELETE") {
      if (++changes === 1) return route.fulfill({ json: { ok: true } });
      return route.fulfill({ status: 503, json: {
        error: { code: "unavailable", message: "Sign-out temporarily unavailable" },
      } });
    }
    if (changes) await pending;
    return route.fulfill({ json: { sessions: [] } });
  });
  const panel = page.locator("#settings-security");
  const signOut = panel.getByRole("button", { name: "Sign out other sessions" });
  try {
    await page.goto("/dashboard/user/settings?view=security");
    await expect(panel.getByText("No live sessions found.")).toBeVisible();
    await signOut.click();
    await expect(panel.getByText("Loading sessions…")).toBeVisible();
    await signOut.click();
    await expect(panel.getByText("Sign-out temporarily unavailable")).toBeVisible();
  } finally {
    release();
  }
  await expect(panel.getByText("No live sessions found.")).toBeVisible();
  await expect(panel.getByText("Sign-out temporarily unavailable")).toBeVisible();
  await expect(panel.getByText("All other sessions were signed out.")).toHaveCount(0);
});

test("device settings preserve the current device and surface failed refreshes", async ({ page }) => {
  await mockWorkspace(page);
  const current = { id: "current", this_device: true, created_at: "2026-01-01T00:00:00Z", user_agent: "iPhone" };
  const other = { ...current, id: "second", this_device: false, user_agent: "Android" };
  const changes: string[] = [];
  let unavailable = false;
  await page.route("**/v1/auth/sessions**", route => {
    const req = route.request();
    if (req.method() === "DELETE") {
      const url = new URL(req.url());
      changes.push(url.pathname + url.search);
      unavailable = changes.length === 2;
      return route.fulfill({ json: { ok: true } });
    }
    if (unavailable) return route.fulfill({ status: 503, json: {
      error: { code: "unavailable", message: "Device list temporarily unavailable" },
    } });
    return route.fulfill({ json: { sessions: changes.length ? [current] : [current, other] } });
  });
  await page.goto("/dashboard/user/settings?view=security");
  const panel = page.locator("#settings-security");
  await expect(panel.getByText("this device", { exact: true })).toBeVisible();
  const terminate = panel.getByRole("button", { name: "Terminate", exact: true });
  await expect(terminate).toHaveCount(1);
  await terminate.click();
  await expect(terminate).toHaveCount(0);
  await expect(panel.getByText("iPhone", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "Sign out other sessions" }).click();
  await expect(panel.getByRole("button", { name: "Reload sessions" })).toBeVisible();
  await expect(panel.getByText("All other sessions were signed out.")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "Sign out other sessions" })).toBeEnabled();
  await expect(panel.getByText("No live sessions found.")).toHaveCount(0);
  unavailable = false;
  await panel.getByRole("button", { name: "Reload sessions" }).click();
  await expect(panel.getByText("iPhone", { exact: true })).toBeVisible();
  expect(changes).toEqual(["/v1/auth/sessions/second", "/v1/auth/sessions?others=true"]);
});

test("personal language follows Craft ID and a failed save preserves the current language", async ({ page }) => {
  await mockWorkspace(page);
  let preferred_locale: string | null = "es";
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: "fixture-user", email: "studio@example.test", display_name: "Studio Operator", email_verified: true },
    session_id: "fixture-session", sso_providers: [], shared_language: true, preferred_locale,
  } }));
  await page.route("**/v1/auth/craft/language", route => {
    const change = route.request().postDataJSON();
    if (change.preferred_locale === null) return route.fulfill({ status: 503, json: {} });
    preferred_locale = change.preferred_locale;
    return route.fulfill({ status: 204 });
  });
  await page.goto("/dashboard/user/settings");
  await page.getByRole("combobox", { name: "Idioma" }).click();
  await page.getByRole("option", { name: "Português (Brasil)", exact: true }).click();
  await expect(page.getByText("Idioma salvo.")).toBeVisible();
  expect(preferred_locale).toBe("pt-BR");
  await page.getByRole("combobox", { name: "Idioma" }).click();
  await page.getByRole("option", { name: "English" }).click();
  await expect(page.getByText("Language saved.")).toBeVisible();
  expect(preferred_locale).toBe("en");
  await page.reload();
  await page.getByRole("combobox", { name: "Language" }).click();
  await page.getByRole("option", { name: "Use device language" }).click();
  await expect(page.getByText("Could not save language. Try again.")).toBeVisible();
  await expect(page.getByRole("combobox", { name: "Language" })).toHaveText("English");
});

test("project sections keep scope and an in-progress key form when switching sections", async ({ page }) => {
  await mockWorkspace(page);
  const link = workspace + "/projects?project_id=" + secondProject;
  await page.goto(link + "#project-controls");
  const sections = page.getByRole("navigation", { name: "Project settings" });
  await expect(sections.getByRole("link", { name: "Routing and access" })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: "Routing and access" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Project API keys" })).toHaveCount(0);

  const keys = sections.getByRole("link", { name: "API keys", exact: true });
  await keys.click();
  await expect(page).toHaveURL(workspace + "/projects/keys?project_id=" + secondProject);
  await page.getByRole("button", { name: "Create key", exact: true }).click();
  await page.getByRole("textbox", { name: "Key name" }).fill("Video worker");
  await sections.getByRole("link", { name: "Provider access" }).click();
  await expect(page.getByRole("heading", { name: "Provider exclusions" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Key name" })).toHaveCount(0);
  await page.goBack();
  await expect(page.getByRole("textbox", { name: "Key name" })).toHaveValue("Video worker");
  await expect(page.getByRole("combobox", { name: "Project", exact: true })).toContainText("Video production");
});

test("Storage Craft picker returns to the same project and input client", async ({ page }) => {
  await mockWorkspace(page);
  await page.route("**/v1/features", route => route.fulfill({ json: { byok: true, workflows: true, storage_craft_import: true } }));
  await page.route("**/v1/assets?*", route => route.fulfill({ json: {
    client_ref: route.request().headers()["x-tokencraft-client-ref"] ?? null, items: [], next_before: null,
  } }));
  const library = `${workspace}/requests/library?project_id=${project}&library_view=inputs`;
  const picker = "https://storage.example.test/connect?app=tokencraft&intent=pick&state=fixture";
  await page.route("**/v1/assets/import/storage-craft?*", route => {
    const request = route.request();
    const url = new URL(request.url());
    expect(request.method()).toBe("POST");
    expect(url.searchParams.get("account_id")).toBe(account);
    expect(url.searchParams.get("project_id")).toBe(project);
    expect(request.headers()["x-tokencraft-client-ref"]).toBe("studio-client");
    return route.fulfill({ json: { authorization_url: picker } });
  });
  await page.route(picker, route => route.fulfill({ status: 303, headers: {
    Location: `http://127.0.0.1:4193${library}&storage_import=complete`,
  } }));
  await page.goto(library);
  await page.getByLabel("Client reference").fill("studio-client");
  await page.getByRole("button", { name: "Apply client" }).click();
  await page.getByRole("button", { name: "Import from Storage Craft" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Storage Craft files imported." })).toBeVisible();
  await expect(page.getByLabel("Client reference")).toHaveValue("studio-client");
  await expect(page).toHaveURL(library);
});

test("chat presets save immutable revisions and open a pinned revision in Playground", async ({ page }) => {
  await mockWorkspace(page);
  const initial = { slug: "review-bot", revision: 1, created_at: "2026-01-01T12:00:00Z",
    config: { model: "fixture-chat", system_message: "Review clearly.", temperature: 0.2 } };
  let current = initial;
  const writes: unknown[] = [];
  await page.route(/\/v1\/projects\/[^/]+\/presets(?:[/?]|$)/, (route) => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get("account_id")).toBe(account);
    if (url.pathname.endsWith("/versions")) return route.fulfill({ json: { versions: [current, initial], next_before: null } });
    if (url.pathname.includes("/versions/2")) return route.fulfill({ json: current });
    if (route.request().method() === "PUT") {
      const change = route.request().postDataJSON();
      writes.push(change);
      current = { ...initial, revision: 2, config: change.config };
      return route.fulfill({ json: current });
    }
    return route.fulfill({ json: { presets: [current], next_after: null } });
  });
  await page.route("**/v1/catalog/models/scoped?*", (route) => route.fulfill({ json: {
    models: [{ id: "fixture-chat", text: true, aspect_ratios: [], image: false }],
  } }));
  await page.route("**/v1/catalog/quotes/scoped?*", (route) => route.fulfill({ json: {
    id: "quote-fixture", input: route.request().postDataJSON(), prompt_mode: "chat",
    candidates: [{ selected: true, live: true, estimated_usd_nanos: 20_000 }],
  } }));
  const submitted: Record<string, unknown>[] = [];
  await page.route("**/v1/model-requests", (route) => {
    submitted.push(route.request().postDataJSON());
    return route.fulfill({ status: 202, json: { id: "req_01m881w0c8np13xfvetqsbk8m0" } });
  });

  await page.goto(`${workspace}/projects/presets?project_id=${project}`);
  await page.getByRole("button", { name: /review-bot.*Revision 1/ }).click();
  await expect(page.getByRole("textbox", { name: "Revision 1 alias" })).toHaveValue("@preset/review-bot@1");
  await page.getByRole("textbox", { name: /System message/ }).fill("Keep findings concise.");
  await page.getByRole("button", { name: "Save new revision" }).click();
  await expect(page.getByRole("textbox", { name: "Revision 2 alias" })).toHaveValue("@preset/review-bot@2");
  expect(writes).toEqual([{ expected_revision: 1, config: { ...initial.config, system_message: "Keep findings concise." } }]);
  await page.getByText("Revision history", { exact: true }).click();
  await page.getByRole("button", { name: "Use revision 1 as draft" }).click();
  await expect(page.getByRole("textbox", { name: /System message/ })).toHaveValue("Review clearly.");
  await page.getByRole("link", { name: "Open in Playground" }).click();
  await expect(page).toHaveURL(/chat_preset=review-bot%402/);
  await page.getByRole("textbox", { name: "Message", exact: true }).fill("Verify this output.");
  await page.getByRole("button", { name: "Run model" }).click();
  await expect.poll(() => submitted.length).toBe(1);
  expect(submitted[0].messages).toEqual([
    { role: "system", content: "Keep findings concise." }, { role: "user", content: "Verify this output." },
  ]);
  expect(submitted[0].chat_options).toEqual({ temperature: 0.2 });
});

test("mobile navigation reaches generation jobs and returns to scoped request history", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await mockWorkspace(page);
  let jobsAvailable = false;
  await page.route("**/v1/jobs?*", route => {
    const scope = new URL(route.request().url()).searchParams;
    expect(scope.get("project_id")).toBeNull();
    if (scope.get("account_id") === secondAccount || jobsAvailable) {
      return route.fulfill({ json: { jobs: [], next_after: null } });
    }
    return route.fulfill({ status: 503, json: { error: { code: "unavailable", message: "Jobs temporarily unavailable" } } });
  });

  await page.goto(workspace + "/projects?project_id=" + secondProject);
  await expect(page.getByRole("combobox", { name: "Project", exact: true })).toContainText("Video production");
  const menu = page.getByRole("button", { name: "Workspace navigation" });
  await menu.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Workflows" })).toBeVisible();
  await expect(page.getByRole("menuitem", { name: "TokenCraft home" })).toHaveAttribute("href", "/");
  await page.getByRole("menuitem", { name: "Requests" }).click();
  await expect(page).toHaveURL(workspace + "/requests?project_id=" + secondProject);
  await expect(menu).toHaveAttribute("aria-expanded", "false");

  const tabs = page.getByRole("navigation", { name: "Requests navigation" });
  const jobs = tabs.getByRole("button", { name: "More views", exact: true });
  await jobs.press("Enter");
  await page.getByRole("menuitem", { name: "Generation jobs", exact: true }).click();
  await expect(page).toHaveURL(workspace + "/requests/generation?project_id=" + secondProject);
  const generation = tabs.getByRole("button", { name: "More views: Generation jobs" });
  await expect(generation).toHaveAttribute("aria-current", "true");
  await generation.press("Enter");
  await expect(page.getByRole("menuitem", { name: "Generation jobs", exact: true })).toHaveAttribute("aria-current", "page");
  await page.keyboard.press("Escape");
  await expect(generation).toBeFocused();
  await expect(page.getByRole("combobox", { name: "Project", exact: true })).toHaveCount(0);
  await expect(page.getByRole("alert").filter({ hasText: "Jobs temporarily unavailable" })).toBeVisible();
  jobsAvailable = true;
  await page.getByRole("button", { name: "Retry jobs" }).click();
  await expect(page.getByText("No generation jobs yet.")).toBeVisible();
  await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBe(320);

  await tabs.getByRole("link", { name: "History" }).click();
  await expect(page).toHaveURL(workspace + "/requests?project_id=" + secondProject);
  await expect(page.getByRole("combobox", { name: "Project", exact: true })).toContainText("Video production");
  await page.getByRole("combobox", { name: "Organization" }).click();
  await page.getByRole("option", { name: /Research organization/ }).click();
  await expect(page).toHaveURL("/dashboard/" + secondAccount + "/requests");
  await expect(page.getByRole("combobox", { name: "Project", exact: true })).toContainText("Default");
});

test("the desktop rail remembers its width and keeps scoped destinations accessible", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockWorkspace(page);
  await page.goto(workspace + "/requests?project_id=" + secondProject);
  const navigation = page.getByRole("navigation", { name: "Workspace navigation" });
  const width = () => navigation.evaluate(el => el.getBoundingClientRect().width);
  const collapse = page.getByRole("button", { name: "Collapse workspace navigation" });
  await expect(collapse).toBeVisible();
  await expect(navigation).toBeVisible();
  const expandedWidth = await width();
  await collapse.press("Enter");
  await expect.poll(width).toBeLessThan(expandedWidth);
  await expect(navigation.getByRole("link", { name: "Requests" })).toHaveAttribute("aria-current", "page");
  await navigation.getByRole("link", { name: "Projects", exact: true }).press("Enter");
  await expect(page).toHaveURL(workspace + "/projects?project_id=" + secondProject);
  await page.reload();
  const expand = page.getByRole("button", { name: "Expand workspace navigation" });
  await expect(expand).toBeVisible();
  await expand.press("Enter");
  await expect.poll(width).toBe(expandedWidth);
});

test("the compact billing workspace keeps checkout and charge receipt links scoped", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await mockWorkspace(page);
  await page.route("**/v1/commerce", route => route.fulfill({ json: { managed_credits: true, checkout: true } }));
  const requestId = `req_${"3".repeat(26)}`;
  await page.route("**/v1/consumer-credits?*", route => {
    expect(new URL(route.request().url()).searchParams.get("account_id")).toBe(account);
    return route.fulfill({ json: {
      available_usd_nanos: "12000000000", reserved_usd_nanos: "3000000000", admissions_paused: false,
      recent_charges: [{ request_id: requestId, project_id: secondProject, amount_usd_nanos: "2500000000", posted_at: "2026-12-01T00:00:00Z" }],
    } });
  });
  let purchased = false;
  await page.route("**/v1/billing/topups?*", route => {
    const request = route.request();
    expect(new URL(request.url()).searchParams.get("account_id")).toBe(account);
    const processor = { id: "fixture", label: "Test checkout", methods: ["Card"] };
    const topup = { id: "topup_fixture", amount_cents: 500, processor: processor.id, status: "credited", created_at: "2026-12-01T00:00:00Z" };
    if (request.method() === "POST") {
      expect(request.postDataJSON()).toEqual({ amount_cents: 500, processor: processor.id });
      expect(request.headers()["idempotency-key"]).toBeTruthy();
      purchased = true;
      return route.fulfill({ status: 201, json: topup });
    }
    return route.fulfill({ json: { amounts_cents: [500], processors: [processor], topups: purchased ? [topup] : [] } });
  });
  await page.goto(`${workspace}/billing?project_id=${project}`);
  await expect(page.getByText("$12.00", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: "$5.00", exact: true }).click();
  await expect(page.getByText("$5.00 · Credited")).toBeVisible();
  await expect(page.getByRole("link", { name: `View request ${requestId}` })).toHaveAttribute(
    "href", `${workspace}/requests?project_id=${secondProject}&request_id=${requestId}`,
  );
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});

test("Craft Wallet shows the Craft ID sign-in link with either gateway version", async ({ page }) => {
  await mockWorkspace(page);
  await page.route("**/v1/commerce", route => route.fulfill({ json: {
    managed_credits: false, checkout: false, craft_wallet: true,
  } }));
  await page.route("**/v1/billing/craft-wallet/options?*", route => route.fulfill({ json: {
    packs: [], providers: [],
  } }));
  let gatewayName = "";
  await page.route("**/v1/billing/craft-wallet?*", route => route.fulfill({
    status: 403, json: { error: { code: "forbidden", message: `Connect ${gatewayName} in settings to use Craft Wallet.` } },
  }));
  for (const name of ["ArtCraft ID", "Craft ID"]) {
    gatewayName = name;
    await page.goto(`${workspace}/billing?project_id=${project}`);
    await expect(page.getByRole("alert")).toHaveText("Connect Craft ID in settings to use Craft Wallet.");
    await expect(page.getByRole("link", { name: "Open sign-in settings" }))
      .toHaveAttribute("href", "/dashboard/user/settings?view=security");
  }
});

test("Craft Wallet keeps cents and every significant digit on a narrow billing screen", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 800 });
  await mockWorkspace(page);
  await page.route("**/v1/commerce", route => route.fulfill({ json: {
    managed_credits: true, checkout: false, craft_wallet: true,
  } }));
  await page.route("**/v1/billing/craft-wallet/options?*", route => route.fulfill({ json: {
    packs: [1000, 2500, 5000], providers: [{ id: "stripe", label: "Card" }, { id: "paypal", label: "PayPal" }],
  } }));
  await page.route("**/v1/billing/craft-wallet/history?*", route => route.fulfill({ json: { entries: [], next: null } }));
  let provider = "";
  await page.route("**/v1/billing/craft-wallet/topups?*", route => {
    provider = route.request().postDataJSON().provider;
    return route.fulfill({ json: { checkoutUrl: null } });
  });
  let balance = "";
  await page.route("**/v1/billing/craft-wallet?*", route => route.fulfill({ json: {
    currency: "USD", availableUsdUnits: balance, postedUsdUnits: balance, reservedUsdUnits: "0", underReview: false,
  } }));
  for (const [units, amount] of [
    ["10456001000000000000000000", "$10.456001"],
    ["10456000000000000000000000", "$10.456"],
    ["10400000000000000000000000", "$10.40"],
    ["1200000000000000", "$0.0000000012"],
    ["1", "$0.000000000000000000000001"],
  ]) {
    balance = units;
    await page.goto(`${workspace}/billing?project_id=${project}`);
    await expect(page.getByText(amount, { exact: true })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  }
  await expect(page.getByRole("button", { name: /^Add/ })).toHaveCount(3);
  await page.getByRole("combobox", { name: "Payment method" }).click();
  await page.getByRole("option", { name: "PayPal" }).click();
  await page.getByRole("button", { name: /^Add/ }).first().click();
  await expect.poll(() => provider).toBe("paypal");
});

test("Billing shows scoped Craft Wallet activity, localized payment and refund receipts", async ({ page }) => {
  await mockWorkspace(page);
  await page.route("**/v1/commerce", route => route.fulfill({ json: {
    managed_credits: false, checkout: false, craft_wallet: true,
  } }));
  const receipt = {
    id: "topup_00000000000000000000000001", provider: "stripe", amountCents: 1000,
    paidAt: "2026-12-12T16:00:00Z", refundedCents: 400, checkoutUrl: null,
    presentmentCurrency: "eur", presentmentAmount: "964", createdAt: "2026-12-12T15:58:00Z",
  };
  const paths: string[] = [];
  await page.route("**/v1/billing/craft-wallet**", route => {
    const url = new URL(route.request().url());
    expect(url.searchParams.get("account_id")).toBe(account);
    paths.push(url.pathname);
    if (url.pathname.endsWith("/options")) return route.fulfill({ json: { packs: [], providers: [] } });
    if (url.pathname.endsWith("/history")) return route.fulfill({ json: { entries: [
      { id: "entry_1", kind: "payment_refund", caller: "stripe", deltaUsdUnits: "-4000000000000000000000000",
        postedAt: "2026-12-13T12:00:00Z", reference: null },
    ], next: null } });
    if (url.pathname.endsWith("/topups")) return route.fulfill({ json: { topups: [receipt], next: null } });
    if (url.pathname.endsWith("/" + receipt.id)) return route.fulfill({ json: receipt });
    return route.fulfill({ json: { currency: "USD", availableUsdUnits: "5999999998800000000000000",
      postedUsdUnits: "5999999998800000000000000", reservedUsdUnits: "0", underReview: false } });
  });
  await page.goto(workspace + "/billing");
  await expect(page.getByRole("heading", { name: "Billing", exact: true })).toBeVisible();
  await expect(page.getByText("$5.9999999988", { exact: true }).first()).toBeVisible();
  await expect(page.getByText("Payment refund", { exact: true })).toBeVisible();
  await expect(page.getByText("Top-ups are unavailable.")).toBeVisible();
  await page.getByRole("button", { name: "Payments" }).click();
  await page.getByRole("button", { name: "View receipt for $10.00 top-up" }).click();
  const dialog = page.getByRole("dialog", { name: "Top-up receipt" });
  await expect(dialog.getByText("Partially refunded")).toBeVisible();
  await expect(dialog.getByText(/EUR\s+9\.64/)).toBeVisible();
  await expect(dialog.getByText("$4.00")).toBeVisible();
  await expect(dialog.getByRole("link", { name: "Resume checkout" })).toHaveCount(0);
  expect(paths).toContain("/v1/billing/craft-wallet/topups/" + receipt.id);
});

test("trace subscriptions recover a pending creation and display automatic deliveries", async ({ page }) => {
  await mockWorkspace(page);
  const subscription = { id: "whs_fixture", name: "Studio tracing", destination_id: "collector", client_ref: "rendering",
    format: "otlp", sampling_basis_points: 1259, signing_version: 1, created_at: "2026-12-06T12:00:00Z", revoked_at: null };
  const writes: { key: string | undefined; payload: unknown }[] = [];
  const fixturePath = `**/v1/projects/${project}`;
  await page.route(`${fixturePath}/webhook-destinations?*`, route => route.fulfill({ json: [] }));
  await page.route(`${fixturePath}/trace-destinations?*`, route => {
    expect(new URL(route.request().url()).searchParams.get("account_id")).toBe(account);
    return route.fulfill({ json: ["collector"] });
  });
  await page.route(`${fixturePath}/webhooks?*`, route => route.fulfill({ json: {
    items: writes.length === 2 ? [subscription] : [], next_before: null,
  } }));
  await page.route(`${fixturePath}/webhook-deliveries?*`, route => route.fulfill({ json: {
    items: writes.length === 2 ? [{ id: "whd_fixture", event_type: "request.succeeded", format: "otlp", state: "delivered",
      request_id: "req_fixture", attempt_count: 1 }] : [], next_before: null,
  } }));
  await page.route(`${fixturePath}/webhooks/creations?*`, route => {
    const request = route.request();
    expect(request.method()).toBe("POST");
    writes.push({ key: request.headers()["idempotency-key"], payload: request.postDataJSON() });
    return writes.length === 1
      ? route.fulfill({ status: 503, json: { error: { code: "unavailable", message: "Retry shortly" } } })
      : route.fulfill({ status: 201, json: { ...subscription, signing_secret: "whsec_trace_fixture" } });
  });

  await page.goto(`${workspace}/projects/routing?project_id=${project}`);
  await page.getByText("Delivery", { exact: true }).click();
  await expect(page.getByRole("combobox", { name: "Delivery format" })).toHaveText("OpenTelemetry trace");
  await expect(page.getByRole("combobox", { name: "Trace destination" })).toHaveText("collector");
  await page.getByRole("textbox", { name: "Subscription name" }).fill(subscription.name);
  await page.getByRole("textbox", { name: "Trace client reference" }).fill("rendering");
  const sampling = page.getByRole("spinbutton", { name: "Trace sampling (%)" });
  await expect(sampling).toHaveValue("100");
  await sampling.fill("100.01");
  await expect(page.getByRole("button", { name: "Create subscription" })).toBeDisabled();
  await sampling.fill("12.59");
  await page.getByRole("button", { name: "Create subscription" }).click();
  await expect(page.getByRole("button", { name: "Retry creation" })).toBeEnabled();
  await page.reload();
  const retry = page.getByRole("button", { name: "Retry creation" });
  if (!await retry.isVisible()) await page.getByText("Delivery", { exact: true }).click();
  await retry.click();
  const secret = page.getByRole("textbox", { name: "Webhook signing secret" });
  await expect(secret).toHaveValue("whsec_trace_fixture");
  expect(writes).toHaveLength(2);
  expect(writes[0].key).toBeTruthy();
  expect(writes[0].payload).toEqual({
    name: "Studio tracing", destination_id: "collector", client_ref: "rendering", format: "otlp", sampling_basis_points: 1259,
  });
  expect(writes[1]).toEqual(writes[0]);
  await page.getByRole("button", { name: "Dismiss secret" }).click();
  await expect(secret).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Webhook subscriptions" }).getByText("collector · OpenTelemetry · 12.59% sampling")).toBeVisible();
  await expect(page.getByRole("link", { name: "Try in comparison" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /OpenTelemetry trace.*Delivered · 1 attempt/ })).toBeVisible();
});

test("budget webhook activation uses a scoped client and surfaces the delivered alert", async ({ page }) => {
  await mockWorkspace(page);
  const fixture = `**/v1/projects/${project}`;
  const subscription = { id: "whs_budget", name: "Budget notifications", destination_id: "operations", client_ref: "studio",
    format: "budget", signing_version: 1, created_at: "2026-12-06T12:00:00Z", revoked_at: null };
  const writes: unknown[] = [];
  await page.route(`${fixture}/webhook-destinations?*`, route => route.fulfill({ json: ["operations"] }));
  await page.route(`${fixture}/trace-destinations?*`, route => route.fulfill({ json: [] }));
  await page.route(`${fixture}/webhooks?*`, route => route.fulfill({ json: { items: writes.length ? [subscription] : [], next_before: null } }));
  await page.route(`${fixture}/webhook-deliveries?*`, route => route.fulfill({ json: { items: writes.length ? [{
    id: "whd_budget", budget_alert_id: "88fcac40-8cbd-45c4-b976-ce768d090c3a", event_type: "budget.threshold_reached",
    format: "budget", state: "delivered", attempt_count: 1,
  }] : [], next_before: null } }));
  await page.route(`${fixture}/webhooks/creations?*`, route => {
    const request = route.request();
    expect(request.method()).toBe("POST");
    expect(new URL(request.url()).searchParams.get("account_id")).toBe(account);
    expect(request.headers()["idempotency-key"]).toBeTruthy();
    writes.push(request.postDataJSON());
    return route.fulfill({ status: 201, json: { ...subscription, signing_secret: "whsec_budget_fixture" } });
  });

  await page.goto(`${workspace}/projects/routing?project_id=${project}`);
  await page.getByText("Delivery", { exact: true }).click();
  await page.getByRole("combobox", { name: "Delivery format" }).click();
  await page.getByRole("option", { name: "Budget alert webhook" }).click();
  await page.getByRole("textbox", { name: "Subscription name" }).fill(subscription.name);
  await page.getByRole("textbox", { name: "Budget client reference" }).fill("studio");
  await expect(page.getByRole("combobox", { name: "Event source" })).toHaveCount(0);
  await page.getByRole("button", { name: "Create subscription" }).click();
  await expect(page.getByRole("textbox", { name: "Webhook signing secret" })).toHaveValue("whsec_budget_fixture");
  await page.getByRole("button", { name: "Dismiss secret" }).click();
  await expect(page.getByText("operations · Budget alerts · Client studio")).toBeVisible();
  await expect(page.getByRole("button", { name: /Budget threshold reached.*Delivered · 1 attempt/ })).toBeVisible();
  expect(writes).toEqual([{ name: subscription.name, destination_id: "operations", client_ref: "studio", format: "budget" }]);
});

test("a project catalog subscription uses an admin receipt and shows the publication sequence", async ({ page }) => {
  await mockWorkspace(page);
  const fixture = `**/v1/projects/${project}`;
  const subscription = { id: "whs_catalog", name: "Catalog notifications", destination_id: "operations", client_ref: null,
    format: "catalog", signing_version: 1, created_at: "2026-12-06T12:00:00Z", revoked_at: null };
  const writes: unknown[] = [];
  await page.route(`${fixture}/webhook-destinations?*`, route => route.fulfill({ json: ["operations"] }));
  await page.route(`${fixture}/trace-destinations?*`, route => route.fulfill({ json: [] }));
  await page.route(`${fixture}/webhooks?*`, route => route.fulfill({ json: { items: writes.length ? [subscription] : [], next_before: null } }));
  await page.route(`${fixture}/webhook-deliveries?*`, route => route.fulfill({ json: { items: writes.length ? [{
    id: "whd_catalog", catalog_sequence: 43, event_type: "catalog.release", format: "catalog", state: "delivered", attempt_count: 2,
  }] : [], next_before: null } }));
  await page.route(`${fixture}/webhooks/creations?*`, route => {
    const request = route.request();
    expect(request.method()).toBe("POST");
    expect(new URL(request.url()).searchParams.get("account_id")).toBe(account);
    expect(request.headers()["idempotency-key"]).toBeTruthy();
    writes.push(request.postDataJSON());
    return route.fulfill({ status: 201, json: { ...subscription, signing_secret: "whsec_catalog_fixture" } });
  });
  await page.goto(`${workspace}/projects/routing?project_id=${project}`);
  await page.getByText("Delivery", { exact: true }).click();
  await page.getByRole("textbox", { name: "Webhook client reference" }).fill("unrelated");
  await page.getByRole("combobox", { name: "Delivery format" }).click();
  await page.getByRole("option", { name: "Catalog release webhook" }).click();
  await expect(page.getByRole("textbox", { name: "Webhook client reference" })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Event source" })).toHaveCount(0);
  await page.getByRole("textbox", { name: "Subscription name" }).fill(subscription.name);
  await page.getByRole("button", { name: "Create subscription" }).click();
  await expect(page.getByRole("textbox", { name: "Webhook signing secret" })).toHaveValue("whsec_catalog_fixture");
  await page.getByRole("button", { name: "Dismiss secret" }).click();
  await expect(page.getByText("operations · Catalog releases", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: /Catalog release Release 43.*Delivered · 2 attempts/ })).toBeVisible();
  expect(writes).toEqual([{ name: subscription.name, destination_id: "operations", client_ref: null, format: "catalog" }]);
});

test("synthetic delivery recovers the same receipt and shows signed attempt evidence", async ({ page }) => {
  await mockWorkspace(page);
  const fixture = `**/v1/projects/${project}`;
  const at = "2026-12-06T12:00:00Z";
  const trace = { id: "whs_trace", name: "Studio collector", destination_id: "collector", format: "otlp",
    signing_version: 2, signing_rotated_at: at, client_ref: "studio", revoked_at: null };
  const disabled = { ...trace, id: "whs_disabled", name: "Disabled endpoint", destination_id: "unavailable" };
  const revoked = { ...trace, id: "whs_revoked", name: "Revoked subscription", revoked_at: at };
  const delivery = { id: "whd_testreceipt", synthetic: true, event_type: "webhook.test", format: "otlp",
    subscription_id: trace.id, state: "pending", available_at: at, next_attempt_at: at, occurred_at: at,
    attempt_count: 1, last_error: "timeout", requested_signing_version: 2, redrive_version: 0 };
  const timedOut = { number: 1, started_at: at, outcome: "timeout", http_status: null, signing_version: 2, signed_with_previous: true };
  const success = { ...timedOut, number: 2, outcome: "delivered", http_status: 204 };
  const writes: unknown[] = [];
  let reads = 0;
  await page.route(`${fixture}/webhook-destinations?*`, route => route.fulfill({ json: [] }));
  await page.route(`${fixture}/trace-destinations?*`, route => route.fulfill({ json: ["collector"] }));
  await page.route(`${fixture}/webhooks?*`, route => route.fulfill({ json: { items: [trace, disabled, revoked], next_before: null } }));
  await page.route(`${fixture}/webhook-deliveries?*`, route => route.fulfill({ json: {
    items: writes.length ? [delivery] : [], next_before: null,
  } }));
  await page.route(`${fixture}/webhook-deliveries/${delivery.id}?*`, route => {
    const completed = ++reads > 1;
    return route.fulfill({ json: { delivery: completed ? { ...delivery, state: "delivered", attempt_count: 2, last_error: null }
      : delivery, attempts: completed ? [success, timedOut] : [timedOut] } });
  });
  await page.route(`${fixture}/webhooks/${trace.id}/tests?*`, route => {
    const request = route.request();
    expect(request.method()).toBe("POST");
    expect(new URL(request.url()).searchParams.get("account_id")).toBe(account);
    expect(request.headers()["idempotency-key"]).toMatch(/^[a-f0-9-]{36}$/);
    writes.push({ key: request.headers()["idempotency-key"], body: request.postDataJSON() });
    expect(request.postDataJSON()).toEqual({ expected_signing_version: 2 });
    return writes.length === 1 ? route.abort() : route.fulfill({ status: 200, json: { delivery_id: delivery.id } });
  });

  await page.goto(`${workspace}/projects/routing?project_id=${project}`);
  await page.getByText("Delivery", { exact: true }).click();
  const subscriptions = page.getByRole("region", { name: "Webhook subscriptions" });
  const row = (name: string) => subscriptions.getByRole("listitem").filter({ hasText: name });
  await expect(row(disabled.name)).toContainText("Destination unavailable");
  await expect(row(disabled.name).getByRole("button", { name: "Send synthetic test" })).toBeDisabled();
  await expect(row("Revoked subscription · Revoked").getByRole("button", { name: "Send synthetic test" })).toHaveCount(0);
  await row(trace.name).getByRole("button", { name: "Send synthetic test" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Couldn’t confirm the test" })).toBeVisible();
  await page.reload();
  const recover = row(trace.name).getByRole("button", { name: "Recover test" });
  if (!await recover.isVisible()) await page.getByText("Delivery", { exact: true }).click();
  await recover.click();
  const deliveries = page.getByRole("region", { name: "Webhook deliveries" });
  await expect(deliveries.getByRole("button", { name: /Synthetic OpenTelemetry test.*Delivered · 2 attempts/ })).toBeVisible();
  await expect(deliveries.getByText("Synthetic payload · Requested signing version 2")).toBeVisible();
  await expect(deliveries.getByText(/Attempt 2.*HTTP 204.*Signed with version 2 and the previous version/)).toBeVisible();
  await expect(deliveries.getByText(/Attempt 1.*Receiver timed out/)).toBeVisible();
  await expect(deliveries.getByRole("button", { name: "Retry delivery" })).toHaveCount(0);
  expect(writes).toHaveLength(2);
  expect(writes[0]).toEqual(writes[1]);
});

test("routing promotion requires a fresh same-organization review and applies the exact signed revision pair", async ({ page }) => {
  await mockWorkspace(page);
  const fixture = `**/v1/projects/${project}/routing-policy/promotion`;
  const token = `rpr_${"a".repeat(54)}`;
  const writes: unknown[] = [];
  let previews = 0;
  await page.route(`${fixture}/preview?*`, route => {
    const request = route.request();
    expect(request.method()).toBe("POST");
    expect(new URL(request.url()).searchParams.get("account_id")).toBe(account);
    expect(request.postDataJSON()).toEqual({ source_project_id: secondProject });
    const targetRevision = 6 + previews++;
    const changes = writes.length === 2 ? [] : [{ field: "route_ranking", current: "price", proposed: "recent_reliability" },
      { field: "chat_provider_routing", current: null, proposed: { sort: "latency", enforce: false } }];
    return route.fulfill({ json: { source: { project_id: secondProject, name: "Video production", revision: 3 },
      target: { project_id: project, name: "Default", revision: targetRevision }, changes,
      review_token: changes.length ? token : null, expires_at: changes.length ? new Date(Date.now() + 60_000).toISOString() : null } });
  });
  await page.route(`${fixture}?*`, route => {
    expect(route.request().method()).toBe("PUT");
    expect(new URL(route.request().url()).searchParams.get("account_id")).toBe(account);
    writes.push(route.request().postDataJSON());
    if (writes.length === 1) return route.fulfill({ status: 409, json: { error: { code: "conflict", message: "The target routing policy changed. Review the promotion again." } } });
    return route.fulfill({ json: { project_id: project, revision: 8 } });
  });

  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto(`${workspace}/projects/routing?project_id=${project}`);
  await page.getByText("Promote routing preferences", { exact: true }).click();
  await expect(page.getByRole("button", { name: "Review changes" })).toBeDisabled();
  await page.getByRole("combobox", { name: "Source project" }).click();
  await expect(page.getByRole("option", { name: "Default", exact: true })).toHaveCount(0);
  await page.getByRole("option", { name: /Video production/ }).click();
  await page.getByRole("button", { name: "Review changes" }).click();
  const review = page.getByRole("region", { name: "Routing promotion review" });
  await expect(review.getByRole("heading", { name: "Video production → Default" })).toBeVisible();
  await expect(review.getByText("Source revision 3 · Target revision 6")).toBeVisible();
  await expect(review.getByRole("row", { name: /Route ranking.*Lowest estimated cost.*Recent queue reliability/ })).toBeVisible();
  await expect(review.getByRole("row", { name: /Chat provider ranking.*Inherit.*Recent first-output latency/ })).toBeVisible();
  expect(writes).toHaveLength(0);
  await review.getByRole("button", { name: "Apply to Default" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "The target routing policy changed" })).toBeVisible();
  await expect(review).toHaveCount(0);
  await page.getByRole("button", { name: "Review changes" }).click();
  await expect(review.getByText("Source revision 3 · Target revision 7")).toBeVisible();
  await review.getByRole("button", { name: "Apply to Default" }).click();
  await expect(page.getByText("Routing preferences applied. Default is now at revision 8.")).toBeVisible();
  await page.getByRole("button", { name: "Review changes" }).click();
  await expect(review.getByText("There are no routing preferences to change.")).toBeVisible();
  await expect(review.getByRole("button", { name: "Apply to Default" })).toHaveCount(0);
  expect(writes).toEqual([6, 7].map((revision) => ({ source_project_id: secondProject, expected_source_revision: 3,
    expected_target_revision: revision, review_token: token })));
  await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBe(390);
});

test("input asset library keeps and retires assets in the selected client after explicit review", async ({ page }) => {
  await mockWorkspace(page);
  await page.setViewportSize({ width: 390, height: 844 });
  const id = (suffix: string) => `asset_${"0".repeat(25)}${suffix}`;
  const deadline = "2026-12-06T13:00:00Z";
  const original = { id: id("2"), content_type: "image/png", byte_length: 2048, image_width: 120, image_height: 80,
    expires_at: deadline, retired_at: null };
  const second = { ...original, id: id("1"), content_type: "application/pdf", image_width: undefined, image_height: undefined };
  const kept = { ...original, retained_at: "2026-12-06T12:15:00Z", expires_at: "2027-01-05T12:15:00Z" };
  const retired = { ...kept, retired_at: "2026-12-06T12:30:00Z", expires_at: "2026-12-06T13:30:00Z" };
  const reads: { client: string | undefined; before: string | null; retired: string | null }[] = [];
  const mutations: string[] = [];
  await page.route("**/v1/requests?*", route => route.fulfill({ json: { requests: [], next_after: null } }));
  await page.route("**/v1/assets?*", route => {
    const request = route.request();
    const url = new URL(request.url());
    expect(url.searchParams.get("account_id")).toBe(account);
    expect(url.searchParams.get("project_id")).toBe(project);
    const client = request.headers()["x-tokencraft-client-ref"];
    if (request.method() === "POST") {
      mutations.push(`upload:${client}`);
      return route.fulfill({ status: 201, json: {
        id: id("3"), content_type: "text/plain", byte_length: request.postDataBuffer()?.byteLength,
        sha256: request.headers()["x-tokencraft-content-sha256"], expires_at: deadline,
      } });
    }
    const before = url.searchParams.get("before");
    const showRetired = url.searchParams.get("include_retired");
    reads.push({ client, before, retired: showRetired });
    const isClient = client === "studio-client";
    const wasRetired = mutations.includes("retire:studio-client");
    const wasKept = mutations.includes("retain:studio-client");
    const items = !isClient ? [] : before ? [second] : wasRetired ? showRetired ? [retired, second] : [second] : [wasKept ? kept : original];
    const retainedOnly = url.searchParams.get("retained_only") === "true";
    const visible = retainedOnly ? items.filter(item => "retained_at" in item) : items;
    return route.fulfill({ json: { client_ref: client ?? null, items: visible,
      next_before: isClient && !before && !wasRetired && !retainedOnly ? original.id : null } });
  });
  await page.route(`**/v1/assets/${original.id}/retain?*`, route => {
    const request = route.request();
    const url = new URL(request.url());
    expect(request.method()).toBe("POST");
    expect(url.searchParams.get("account_id")).toBe(account);
    expect(url.searchParams.get("project_id")).toBe(project);
    mutations.push(`retain:${request.headers()["x-tokencraft-client-ref"]}`);
    return route.fulfill({ json: { ...kept, sha256: "a".repeat(64) } });
  });
  await page.route(`**/v1/assets/${original.id}?*`, route => {
    const request = route.request();
    expect(request.method()).toBe("DELETE");
    expect(new URL(request.url()).searchParams.get("project_id")).toBe(project);
    mutations.push(`retire:${request.headers()["x-tokencraft-client-ref"]}`);
    return route.fulfill({ status: 204 });
  });

  await page.goto(`${workspace}/requests/library?project_id=${project}`);
  await expect(page.getByRole("heading", { name: "Generated results" })).toBeVisible();
  await page.getByRole("link", { name: "Input assets" }).click();
  await expect(page.getByText("No unexpired active input assets in this scope.")).toBeVisible();
  expect(reads[0].client).toBeUndefined();
  await page.getByLabel("Client reference").fill("studio-client");
  await page.getByRole("button", { name: "Apply client" }).click();
  await expect(page.getByText("image/png · 2 KiB · 120 × 80")).toBeVisible();
  await page.getByRole("button", { name: "Older" }).click();
  await expect(page.getByText(/application\/pdf/)).toBeVisible();
  expect(reads.at(-1)?.before).toBe(original.id);
  await page.getByRole("button", { name: "Newer" }).click();
  await expect(page.getByRole("button", { name: "Copy asset ID" })).toBeVisible();
  await page.getByRole("checkbox", { name: "Kept only" }).check();
  await expect(page.getByText("No kept input assets in this scope.")).toBeVisible();
  await page.getByRole("checkbox", { name: "Kept only" }).uncheck();
  await page.getByRole("button", { name: "Keep for 30 days" }).click();
  await expect(page.getByText(/New requests can use the same asset ID/)).toBeVisible();
  expect(mutations).toEqual([]);
  await page.getByRole("button", { name: "Confirm retention" }).click();
  await expect(page.getByText("Input asset kept for 30 days.")).toBeVisible();
  await page.getByRole("checkbox", { name: "Kept only" }).check();
  await expect(page.getByText(/Kept · Expires/)).toBeVisible();
  await page.getByRole("button", { name: "Retire asset" }).click();
  await expect(page.getByText(/Accepted requests keep their staged inputs/)).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(mutations).toEqual(["retain:studio-client"]);
  await page.getByRole("button", { name: "Retire asset" }).click();
  await page.getByRole("button", { name: "Confirm retirement" }).click();
  await expect(page.getByText("Input asset retired.")).toBeVisible();
  await expect(page.getByText(/Retired · Expires/)).toBeVisible();
  expect(reads.at(-1)).toEqual({ client: "studio-client", before: null, retired: "true" });
  await page.getByRole("checkbox", { name: "Kept only" }).uncheck();
  await page.getByLabel("Upload input").setInputFiles({ name: "example.txt", mimeType: "text/plain", buffer: Buffer.from("Synthetic UI input") });
  await page.getByRole("button", { name: "Upload", exact: true }).click();
  await expect(page.getByText("Input asset uploaded.")).toBeVisible();
  expect(mutations).toEqual(["retain:studio-client", "retire:studio-client", "upload:studio-client"]);
  await expect(page.evaluate(() => document.documentElement.scrollWidth)).resolves.toBe(390);
});

test("route comparison shows measured chat performance and per-metric sample coverage", async ({ page }) => {
  await mockWorkspace(page);
  await page.route("**/v1/catalog/models/scoped?*", route => route.fulfill({ json: {
    models: [{ id: "fixture-chat", text: true, aspect_ratios: [], image: false }], providers: ["self_hosted"],
  } }));
  await page.route("**/v1/catalog/quotes/scoped?*", route => {
    const input = route.request().postDataJSON();
    const scope = new URL(route.request().url()).searchParams;
    expect(scope.get("account_id")).toBe(account);
    expect(scope.get("project_id")).toBe(project);
    expect(input.workload.kind).toBe("text");
    return route.fulfill({ json: {
      id: "fixture-quote", prompt_mode: "chat", input,
      performance_window: { window_days: 7, minimum_samples: 20, maximum_samples: 100, applied: false },
      candidates: [{ selected: true, reason: "eligible", estimated_usd_nanos: 20_000,
        performance: { samples: 27, succeeded: 26, unconfirmed: 1, median_ms: 1200,
          latency_basis: "provider_send_to_completion", chat: {
            completion: { samples: 26, p90_ms: 2100 }, first_output: { samples: 12, p90_ms: null },
            throughput: { samples: 21, p10_tokens_per_second: 14, p50_tokens_per_second: 23.5 },
          },
        },
      }],
    } });
  });
  await page.goto(`/routing?account_id=${account}&project_id=${project}`);
  const metrics = page.locator('dl[aria-label="Measured chat performance"]');
  await expect(metrics).toContainText("2.1 s");
  await expect(metrics).toContainText("12 of 20 samples");
  await expect(metrics).toContainText("23.5 median · 14 p10");
});

test("chat batches recover a throttled admission and link individual outcomes", async ({ page }) => {
  await mockWorkspace(page);
  const batch = "batch_01m881w0c8np13xfvetqsbk8m0";
  const request = "req_01m881w0c8np13xfvetqsbk8m0";
  const suffix = `?account_id=${account}&project_id=${project}`;
  const base = { id: batch, status_url: `/v1/chat/batches/${batch}${suffix}`, created_at: "2026-12-06T12:00:00Z", item_count: 2 };
  const writes: { key?: string; body: unknown }[] = [];
  let canceled = false;
  function summary() {
    return { ...base, status: canceled ? "completed" : "in_progress", progress: {
      submitting: 0, running: 0, queued: canceled ? 0 : 1, succeeded: 0, failed: 1, canceled: canceled ? 1 : 0, awaiting_reconciliation: 0,
    } };
  }
  function detail() {
    return { ...summary(), items: [
      { ordinal: 0, custom_id: "review-1", status: canceled ? "canceled" : "queued", request_id: request,
        status_url: `/v1/requests/${request}${suffix}`, can_cancel: !canceled, error_code: null },
      { ordinal: 1, custom_id: "review-2", status: "failed", request_id: null, status_url: null, can_cancel: false, error_code: "batch_requires_model" },
    ] };
  }
  await page.route(/\/v1\/chat\/batches(?:[/?]|$)/, route => {
    const http = route.request();
    const url = new URL(http.url());
    expect(url.searchParams.get("account_id")).toBe(account);
    expect(url.searchParams.get("project_id")).toBe(project);
    if (url.pathname.endsWith("/cancel")) { canceled = true; return route.fulfill({ json: detail() }); }
    if (url.pathname.endsWith(batch)) return route.fulfill({ json: detail() });
    if (http.method() === "POST") {
      writes.push({ key: http.headers()["idempotency-key"], body: http.postDataJSON() });
      return writes.length === 1
        ? route.fulfill({ status: 429, json: { error: { code: "submission_rate_limit", message: "Retry shortly" } } })
        : route.fulfill({ json: detail() });
    }
    return route.fulfill({ json: { batches: writes.length ? [summary()] : [], next_cursor: null } });
  });

  await page.goto(`${workspace}/requests/batches?project_id=${project}`);
  await expect(page.getByText("No chat batches in this scope.")).toBeVisible();
  await page.getByRole("button", { name: "New batch", exact: true }).click();
  await page.getByRole("combobox", { name: "Input format" }).click();
  await page.getByRole("option", { name: "JSON Lines" }).click();
  const rows = [
    { custom_id: "review-1", body: { model: "fixture-chat", messages: [{ role: "user", content: "Summarize this." }] } },
    { custom_id: "review-2", body: { messages: [] } },
  ];
  await page.locator('input[type="file"]').setInputFiles({ name: "batch.jsonl", mimeType: "application/x-ndjson",
    buffer: Buffer.from(rows.map((row) => JSON.stringify(row)).join("\n")), });
  await page.getByRole("button", { name: "Submit batch" }).click();
  const retry = page.getByRole("button", { name: "Retry batch submission" });
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect(page).toHaveURL(new RegExp(`batch_id=${batch}`));
  expect(writes[0].key).toBeTruthy();
  expect(writes).toEqual([{ key: writes[0].key, body: { requests: rows } }, { key: writes[0].key, body: { requests: rows } }]);
  const items = page.getByRole("list", { name: "Batch requests" });
  await expect(items.getByRole("link", { name: "Open request" })).toHaveAttribute("href", `${workspace}/requests?project_id=${project}&request_id=${request}`);
  await expect(items.getByText("Admission failed · batch requires model")).toBeVisible();
  page.once("dialog", (dialog) => dialog.accept());
  await page.getByRole("button", { name: "Cancel queued requests" }).click();
  await expect(items.getByText("Canceled", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { pressed: true, name: /2 requests.*Completed/ })).toBeVisible();
});

test("completed chat batch exports ordered retained results and private diagnostics as JSONL", async ({ page }) => {
  await mockWorkspace(page);
  const batch = "batch_01m881w0c8np13xfvetqsbk8m0";
  const success = "req_01m881w0c8np13xfvetqsbk8m0";
  const expired = "req_01m881w0c8np13xfvetqsbk8m1";
  const stopped = "req_01m881w0c8np13xfvetqsbk8m2";
  const failed = "req_01m881w0c8np13xfvetqsbk8m3";
  const suffix = `?account_id=${account}&project_id=${project}`;
  const client = "studio-client";
  const desired = { id: batch, status_url: `/v1/chat/batches/${batch}${suffix}`, created_at: "2026-12-06T12:00:00Z", item_count: 5,
    status: "completed", progress: { submitting: 0, running: 0, queued: 0, succeeded: 2, failed: 2, canceled: 1, awaiting_reconciliation: 0 } };
  const items = [
    { ordinal: 4, custom_id: "ticket-failed", status: "failed", request_id: failed, error_code: "private_upstream_code" },
    { ordinal: 1, custom_id: "ticket-expired", status: "succeeded", request_id: expired, error_code: null },
    { ordinal: 0, custom_id: "ticket-output", status: "succeeded", request_id: success, error_code: null },
    { ordinal: 3, custom_id: "ticket-canceled", status: "canceled", request_id: stopped, error_code: null },
    { ordinal: 2, custom_id: "ticket-rejected", status: "failed", request_id: null, error_code: "batch_requires_model" },
  ].map((item) => ({ ...item, status_url: item.request_id ? `/v1/requests/${item.request_id}${suffix}` : null, can_cancel: false }));
  const read: string[] = [];
  let details = 0;
  let mismatched = false;
  await page.route(/\/v1\/chat\/batches(?:[/?]|$)/, route => {
    const request = route.request();
    expect(request.headers()["x-tokencraft-client-ref"]).toBe(client);
    const url = new URL(request.url());
    expect(url.search).toBe(suffix);
    if (url.pathname.endsWith(batch)) {
      details++;
      const rows = mismatched ? items.map((item) => item.request_id === success
        ? { ...item, status_url: item.status_url?.replace(project, secondProject) } : item) : items;
      return route.fulfill({ json: { ...desired, items: rows } });
    }
    return route.fulfill({ json: { batches: [desired], next_cursor: null } });
  });
  await page.route(/\/v1\/requests\/req_[a-z0-9]+\/result\?/, route => {
    const request = route.request();
    const url = new URL(request.url());
    expect(url.search).toBe(suffix);
    expect(request.headers()["x-tokencraft-client-ref"]).toBe(client);
    const ID = url.pathname.split("/").at(-2)!;
    read.push(ID);
    if (ID === success) return route.fulfill({ json: {
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      result: { text: "Two lines.\nCafé.", finish_reason: "stop", input: "private_source", logprobs: "private_extra" },
    } });
    expect(ID).toBe(expired);
    return route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Private stored error text." } } });
  });

  await page.goto(`${workspace}/requests/batches?project_id=${project}&client_ref=${client}&batch_id=${batch}`);
  const button = page.getByRole("button", { name: "Download results JSONL" });
  await expect(button).toBeEnabled();
  expect(read).toEqual([]);
  const [download] = await Promise.all([page.waitForEvent("download"), button.click()]);
  expect(download.suggestedFilename()).toBe(`tokencraft-${batch}-results.jsonl`);
  const jsonl = await readFile(await download.path(), "utf8");
  expect(jsonl.endsWith("\n")).toBe(true);
  const records = jsonl.trimEnd().split("\n").map((row) => JSON.parse(row));
  expect(records).toHaveLength(5);
  expect(records[0]).toEqual({ custom_id: "ticket-output", status: "succeeded", request_id: success,
    result: { text: "Two lines.\nCafé.", finish_reason: "stop" } });
  expect(records.slice(1).map((record) => [record.custom_id, record.request_id, record.status, record.error?.code])).toEqual([
    ["ticket-expired", expired, "succeeded", "result_unavailable"],
    ["ticket-rejected", null, "failed", "batch_requires_model"],
    ["ticket-canceled", stopped, "canceled", "request_canceled"],
    ["ticket-failed", failed, "failed", "request_failed"],
  ]);
  expect(jsonl).not.toMatch(/private_source|private_extra|Private stored error text|private_upstream_code/);
  expect(read.sort()).toEqual([success, expired]);
  expect(details).toBe(3);
  mismatched = true;
  await button.click();
  await expect(page.getByRole("alert").filter({ hasText: "This batch did not return a matching completed receipt." })).toBeVisible();
  expect(read.sort()).toEqual([success, expired]);
});

test("changing the chat batch client while gathering results cancels the download", async ({ page }) => {
  await mockWorkspace(page);
  const batch = "batch_01m881w0c8np13xfvetqsbk8m0";
  const requestId = "req_01m881w0c8np13xfvetqsbk8m0";
  const suffix = `?account_id=${account}&project_id=${project}`;
  const summary = { id: batch, status_url: `/v1/chat/batches/${batch}${suffix}`, created_at: "2026-12-06T12:00:00Z", item_count: 1,
    status: "completed", progress: { succeeded: 1, submitting: 0, running: 0, queued: 0, failed: 0, canceled: 0, awaiting_reconciliation: 0 } };
  let details = 0;
  await page.route(/\/v1\/chat\/batches(?:[/?]|$)/, route => {
    if (route.request().headers()["x-tokencraft-client-ref"] === "other-client") {
      return route.fulfill({ json: { batches: [], next_cursor: null } });
    }
    if (!new URL(route.request().url()).pathname.endsWith(batch)) {
      return route.fulfill({ json: { batches: [summary], next_cursor: null } });
    }
    details++;
    return route.fulfill({ json: { ...summary, items: [{ ordinal: 0, custom_id: "case-1", status: "succeeded",
      request_id: requestId, status_url: `/v1/requests/${requestId}${suffix}`, error_code: null, can_cancel: false }] } });
  });
  let letResultFinish!: () => void;
  const held = new Promise<void>((resolve) => { letResultFinish = resolve; });
  await page.route(`**/v1/requests/${requestId}/result?*`, async route => {
    await held;
    await route.fulfill({ json: {
      expires_at: new Date(Date.now() + 60_000).toISOString(), result: { text: "Private prior scope.", finish_reason: null },
    } }).catch(() => {});
  });
  await page.goto(`${workspace}/requests/batches?project_id=${project}&client_ref=studio-client&batch_id=${batch}`);
  const button = page.getByRole("button", { name: "Download results JSONL" });
  const read = page.waitForRequest(`**/v1/requests/${requestId}/result?*`);
  await button.click();
  await read;
  await expect(page.getByRole("button", { name: "Gathering results…" })).toBeDisabled();
  await page.getByLabel("Client reference").fill("other-client");
  await page.getByRole("button", { name: "Apply client" }).click();
  await expect(page.getByText("No chat batches in this scope.")).toBeVisible();
  const downloaded = page.waitForEvent("download", { timeout: 500 }).then(() => true, () => false);
  letResultFinish();
  await expect(button).toHaveCount(0);
  expect(await downloaded).toBe(false);
  expect(details).toBe(2);
});

test("provider chat batches review exact capped rows, recover one admission, and export ordered outcomes", async ({ page }) => {
  await mockWorkspace(page);
  await page.setViewportSize({ width: 390, height: 850 });
  const client = "studio-client";
  const id = "req_01m881w0c8np13xfvetqsbk8m0";
  const model = "fixture-native-batch";
  const expires = "2099-01-01T00:00:00Z";
  const scope = `?account_id=${account}&project_id=${project}`;
  const rows = [
    { custom_id: "one", prompt: "Synthetic batch café prompt.", max_output_tokens: 48 },
    { custom_id: "two", prompt: "Synthetic second prompt.", max_output_tokens: 23 },
  ];
  const digest = createHash("sha256");
  for (const row of rows) digest.update(Buffer.from([row.custom_id.length])).update(row.custom_id);
  const operation = { kind: "chat_batch", output: { format: "json" } };
  const workload = { kind: "inference", operation: "chat_batch", results: 2,
    units: rows.reduce((sum, row) => sum + Buffer.byteLength(row.prompt) + 8 + row.max_output_tokens, 0),
    batch_order_sha256: digest.digest("hex") };
  const cap = 20_000_000;
  const quote = { id: "quoted-batch", expires_at: expires, currency: "USD", selected_offer_id: "fixture-offer",
    input: { model, workload, max_total_usd_nanos: cap, operation }, candidates: [
      { offer_id: "fixture-offer", provider: "openai", capability: operation, reason: "eligible", estimated_usd_nanos: 22_000 },
    ] };
  const outcomes = [
    { custom_id: "one", status: "succeeded", text: "An ordered batch answer.", finish_reason: "stop" },
    { custom_id: "two", status: "failed", code: "provider_rejected" },
  ];
  const admissions: { key?: string; body: unknown }[] = [];
  let modelReads = 0;
  let statusReads = 0;
  let resultReads = 0;
  await page.route("**/v1/chat/batches?*", route => route.fulfill({ json: { batches: [], next_cursor: null } }));
  await page.route("**/v1/catalog/models/scoped?*", (route) => {
    expect(new URL(route.request().url()).search).toBe(`${scope}&operation=chat_batch`);
    modelReads++;
    return route.fulfill({ json: { models: [{ id: "fixture-ordinary-chat", capabilities: [{ kind: "chat" }] },
      { id: model, capabilities: [operation] }] } });
  });
  await page.route("**/v1/quotes/scoped?*", (route) => {
    expect(new URL(route.request().url()).search).toBe(`${scope}&client_ref=${client}`);
    expect(route.request().postDataJSON()).toEqual(quote.input);
    return route.fulfill({ json: quote });
  });
  await page.route("**/v1/inference?*", (route) => {
    const request = route.request();
    expect(new URL(request.url()).search).toBe(scope);
    expect(request.headers()["x-tokencraft-client-ref"]).toBe(client);
    expect(request.headers()["x-tokencraft-app-ref"]).toBe("console-provider-batch");
    admissions.push({ key: request.headers()["idempotency-key"], body: request.postDataJSON() });
    if (admissions.length === 1) return route.fulfill({ status: 503, headers: { "Retry-After": "1" },
      json: { error: { code: "admission_capacity", message: "Receipt interrupted." } } });
    if (admissions.length === 2) return route.fulfill({ status: 403,
      json: { error: { code: "forbidden", message: "Submission access changed." } } });
    return route.fulfill({ status: 200, headers: { Location: `/v1/requests/${id}`, "TokenCraft-Request-Id": id },
      json: { id, project_id: project, status_url: `/v1/requests/${id}` } });
  });
  await page.route(`**/v1/requests/${id}?*`, (route) => {
    expect(new URL(route.request().url()).search).toBe(scope);
    expect(route.request().headers()["x-tokencraft-client-ref"]).toBe(client);
    return route.fulfill({ json: { id, project_id: project, client_ref: client, provider: "openai", quote,
      status: statusReads++ ? "succeeded" : "queued", upstream: { result_expires_at: expires } } });
  });
  await page.route(`**/v1/requests/${id}/result?*`, (route) => {
    expect(new URL(route.request().url()).search).toBe(scope);
    expect(route.request().headers()["x-tokencraft-client-ref"]).toBe(client);
    const resultRows = resultReads++ ? outcomes : [...outcomes].reverse();
    return route.fulfill({ json: { expires_at: expires, result: { inference: { type: "chat_batch", rows: resultRows } } } });
  });

  await page.goto(`${workspace}/requests/batches?project_id=${project}&client_ref=${client}`);
  await expect(page.getByText("No chat batches in this scope.")).toBeVisible();
  expect(modelReads).toBe(0);
  await page.getByRole("button", { name: "Provider batch", exact: true }).click();
  const form = page.getByRole("form", { name: "Prepare provider batch" });
  await expect(form.getByRole("combobox", { name: "Provider batch model" })).toContainText(model);
  await form.getByRole("textbox", { name: "Maximum estimated cost (USD)" }).fill("0.02");
  await form.getByRole("button", { name: "Add row" }).click();
  for (const [index, row] of rows.entries()) {
    const fields = form.getByRole("group", { name: `Row ${index + 1}` });
    await fields.getByRole("textbox", { name: "Custom ID" }).fill(row.custom_id);
    await fields.getByRole("textbox", { name: "Prompt" }).fill(row.prompt);
    await fields.getByRole("spinbutton", { name: "Maximum output tokens" }).fill(String(row.max_output_tokens));
  }
  await form.getByRole("button", { name: "Review provider batch" }).click();
  const review = page.getByRole("region", { name: "Review provider batch" });
  await expect(review.getByText("Eligible offer")).toBeVisible();
  await review.getByText("Exact request JSON").click();
  await expect(review.getByText(/Synthetic batch café prompt/)).toBeVisible();
  expect(admissions).toHaveLength(0);
  await review.getByRole("button", { name: "Submit provider batch" }).click();
  await expect(page.getByText("Receipt interrupted.")).toBeVisible();
  const recover = page.getByRole("button", { name: "Recover provider batch", exact: true });
  await recover.click();
  await expect(page.getByText("Submission access changed.")).toBeVisible();
  await recover.click();
  await expect(page).toHaveURL(new RegExp(`provider_batch_id=${id}`));
  expect(admissions[0].key).toBeTruthy();
  expect(admissions).toEqual([admissions[0], admissions[0], admissions[0]]);
  expect(admissions[0].body).toEqual({ model, max_total_usd_nanos: cap, quote_id: quote.id, input: { type: "chat_batch", rows } });

  const panel = page.getByRole("region", { name: "Provider batch receipt" });
  await expect(panel.getByRole("alert")).toHaveText("The retained row order does not match this provider batch receipt.");
  await expect(panel.getByText(outcomes[0].text)).toHaveCount(0);
  await panel.getByRole("button", { name: "Retry results" }).click();
  const results = panel.getByRole("region", { name: "Provider batch results" });
  await expect(results.getByRole("listitem").first()).toContainText("one");
  await expect(results.getByRole("listitem").last()).toContainText("The provider rejected this row.");
  await expect(panel.getByRole("link", { name: "Open request" })).toHaveAttribute("href", new RegExp(`request_id=${id}&client_ref=${client}$`));
  const download = page.waitForEvent("download");
  await results.getByRole("button", { name: "Download provider results JSONL" }).click();
  const path = await (await download).path();
  expect((await readFile(path!, "utf8")).trim().split("\n").map((line) => JSON.parse(line))).toEqual(outcomes);
  expect(resultReads).toBe(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  await page.getByLabel("Client reference").fill("another-client");
  await page.getByRole("button", { name: "Apply client" }).click();
  await expect(panel).toHaveCount(0);
  await expect(page).not.toHaveURL(/provider_batch_id=/);
});

test("an interrupted provider batch reload uses read-only receipt recovery", async ({ page }) => {
  await mockWorkspace(page);
  const id = "req_01m881w0c8np13xfvetqsbk8m0";
  const model = "fixture-native-batch";
  const client = "recovery-client";
  const privatePrompt = "Synthetic scratch input stays in memory.";
  const expires = "2099-01-01T00:00:00Z";
  const scope = `?account_id=${account}&project_id=${project}`;
  const statuses: Record<string, unknown>[] = [];
  let key = "";
  let posts = 0;
  let lookups = 0;
  await page.route("**/v1/chat/batches?*", route => route.fulfill({ json: { batches: [], next_cursor: null } }));
  await page.route("**/v1/catalog/models/scoped?*", (route) => route.fulfill({ json: {
    models: [{ id: model, capabilities: [{ kind: "chat_batch" }] }],
  } }));
  await page.route("**/v1/quotes/scoped?*", (route) => {
    const quote = { id: "batch-quote", input: route.request().postDataJSON(), expires_at: expires, currency: "USD",
      selected_offer_id: "fixture-offer", candidates: [{ offer_id: "fixture-offer", provider: "openai", capability: { kind: "chat_batch" },
        estimated_usd_nanos: 0, reason: "eligible" }] };
    statuses.push({ id, project_id: project, client_ref: client, provider: "openai", status: "running", quote });
    return route.fulfill({ json: quote });
  });
  await page.route("**/v1/inference?*", (route) => {
    key = route.request().headers()["idempotency-key"];
    posts++;
    return route.fulfill({ status: 503, json: { error: { message: "Receipt interrupted." } } });
  });
  await page.route("**/v1/requests/receipt?*", (route) => {
    const request = route.request();
    expect(request.method()).toBe("GET");
    expect(new URL(request.url()).search).toBe(scope);
    expect(request.headers()["idempotency-key"]).toBe(key);
    lookups++;
    return route.fulfill({ json: { id, project_id: project, status_url: `/v1/requests/${id}${scope}` } });
  });
  await page.route(`**/v1/requests/${id}?*`, (route) => {
    expect(route.request().headers()["x-tokencraft-client-ref"]).toBe(client);
    return route.fulfill({ json: { ...statuses[0], ...(lookups === 1 && { client_ref: "different-client" }) } });
  });

  await page.goto(`${workspace}/requests/batches?project_id=${project}&client_ref=${client}`);
  await page.getByRole("button", { name: "Provider batch", exact: true }).click();
  const form = page.getByRole("form", { name: "Prepare provider batch" });
  await form.getByRole("textbox", { name: "Prompt" }).fill(privatePrompt);
  await form.getByRole("textbox", { name: "Maximum estimated cost (USD)" }).fill("0");
  await form.getByRole("button", { name: "Review provider batch" }).click();
  await page.getByRole("button", { name: "Submit provider batch" }).click();
  await expect(page.getByText("Receipt interrupted.")).toBeVisible();
  expect(await page.evaluate(() => JSON.stringify([location.href, { ...localStorage }, { ...sessionStorage }, history.state])))
    .not.toContain(privatePrompt);

  await page.reload();
  const lookup = page.getByRole("button", { name: "Look up provider batch receipt" });
  await lookup.click();
  await expect(page.getByText("No provider batch matches this receipt and client scope.")).toBeVisible();
  await expect(page).not.toHaveURL(/provider_batch_id=/);
  await lookup.click();
  await expect(page.getByRole("region", { name: "Provider batch receipt" })).toContainText("Running");
  expect(posts).toBe(1);
  expect(lookups).toBe(2);
});

test("a service principal shows workload credentials and recovers a stale budget edit", async ({ page }) => {
  await mockWorkspace(page);
  const principal = "svc_fixture";
  await page.route(`**/v1/projects/${project}/credentials?*`, route => route.fulfill({ json: { principals: [
    { id: principal, name: "Studio worker", client_ref: null, scopes: ["requests:submit"], revoked_at: null },
  ], keys: [{ id: "pkey_fixture", principal_id: principal, key_prefix: "tc_project_fixture",
    workload_binding: "studio-ci", expires_at: new Date(Date.now() + 600_000).toISOString(), revoked_at: null }] } }));
  let revision = 2;
  let limit: number | null = 5_000_000_000;
  let period = "monthly";
  const writes: unknown[] = [];
  await page.route(`**/v1/projects/${project}/service-principals/${principal}/budget?*`, route => {
    expect(new URL(route.request().url()).searchParams.get("account_id")).toBe(account);
    if (route.request().method() === "PUT") {
      const input = route.request().postDataJSON();
      writes.push(input);
      revision++;
      if (writes.length === 1) return route.fulfill({ status: 409, json: { error: { message: "Budget changed" } } });
      limit = input.limit_usd_nanos;
      period = input.period ?? period;
    }
    return route.fulfill({ json: { principal_id: principal, revision, limit_usd_nanos: limit,
      period, reserved_usd_nanos: "1250000000", resets_at: period === "lifetime" ? null : "2027-01-01T00:00:00Z" } });
  });

  await page.goto(`${workspace}/projects/keys?project_id=${project}`);
  await page.getByText("Spending limit", { exact: true }).click();
  const field = page.getByRole("textbox", { name: "Budget (USD)", exact: true });
  await expect(field).toHaveValue("5");
  await expect(page.getByText(/\$1\.250 reserved of \$5\.000/)).toBeVisible();
  await field.fill("0");
  await page.getByRole("button", { name: "Save key budget" }).click();
  await expect(page.getByRole("alert")).toHaveText("Budget changed");
  await page.getByRole("button", { name: "Reload budget" }).click();
  await expect(field).toHaveValue("5");
  await page.getByRole("combobox", { name: "Reset schedule" }).click();
  await page.getByRole("option", { name: "Lifetime", exact: true }).click();
  await field.fill("0");
  await page.getByRole("button", { name: "Save key budget" }).click();
  await expect(page.getByText("Spending limit saved.")).toBeVisible();
  await expect(page.getByText(/Lifetime total/)).toBeVisible();
  expect(writes).toEqual([{ expected_revision: 2, limit_usd_nanos: 0 }, { expected_revision: 3, limit_usd_nanos: 0, period: "lifetime" }]);
  await page.getByText("Token history and revocation", { exact: true }).click();
  await expect(page.getByText(/Workload studio-ci/)).toBeVisible();
});

test("a service principal can restrict routing and see the eligible offers", async ({ page }) => {
  await mockWorkspace(page);
  const principal = "svc_guardrail";
  await page.route(`**/v1/projects/${project}/credentials?*`, route => route.fulfill({ json: { principals: [
    { id: principal, name: "Studio guardrail", client_ref: null, scopes: ["requests:submit"], revoked_at: null },
  ], keys: [] } }));
  const writes: unknown[] = [];
  await page.route(`**/v1/projects/${project}/service-principals/${principal}/guardrail?*`, route => {
    expect(new URL(route.request().url()).searchParams.get("account_id")).toBe(account);
    const input = route.request().method() === "PUT" ? route.request().postDataJSON() : undefined;
    if (input) writes.push(input);
    return route.fulfill({ json: {
      principal_id: principal, revision: 4 + writes.length, guardrail: input?.guardrail ?? {},
      eligible_models: input ? [] : ["studio_text_chat"], eligible_providers: input ? [] : ["self_hosted"],
      effective_data_requirements: input?.guardrail.data_requirements ?? {},
    } });
  });
  await page.goto(`${workspace}/projects/keys?project_id=${project}`);
  await page.getByText("Routing guardrail", { exact: true }).click();
  const form = page.getByRole("form", { name: "Service principal routing guardrail" });
  await expect(page.getByText("Policy eligibility · 1 model / 1 provider")).toBeVisible();
  await form.getByRole("checkbox", { name: "Restrict providers" }).check();
  await form.getByRole("spinbutton", { name: "Maximum upstream retention (seconds)" }).fill("0");
  await expect(form.getByText("An enabled but empty allowlist blocks all offers.")).toBeVisible();
  await form.getByRole("button", { name: "Save guardrail" }).click();
  await expect(page.getByText("Guardrail saved.")).toBeVisible();
  await page.getByText("Policy eligibility · 0 models / 0 providers").click();
  await expect(page.getByText("0 seconds", { exact: true })).toBeVisible();
  expect(writes).toEqual([{ expected_revision: 4, guardrail: { allowed_providers: [],
    data_requirements: { max_retention_seconds: 0 } } }]);
});

test("named routing guardrails survive stale edits and can be reused and unassigned", async ({ page }) => {
  await mockWorkspace(page);
  const principal = "svc_research_worker";
  const retired = "svc_retired_worker";
  const name = "private-data";
  const guardrail = { allowed_providers: ["self_hosted"], data_requirements: { max_retention_seconds: 0 } };
  const definitions: Record<string, unknown> = {};
  const assignments: Record<string, string> = {};
  let revision = 2;
  const writes: unknown[] = [];
  await page.route(`**/v1/projects/${project}/credentials?*`, (route) => route.fulfill({ json: { principals: [
    { id: principal, name: "Research worker", client_ref: "lab", scopes: ["requests:submit"], revoked_at: null },
    { id: retired, name: "Retired worker", client_ref: null, scopes: [], revoked_at: "2026-11-10T12:00:00Z" },
  ], keys: [] } }));
  await page.route(`**/v1/projects/${project}/routing-guardrails?*`, (route) => {
    expect(new URL(route.request().url()).searchParams.get("account_id")).toBe(account);
    if (route.request().method() === "PUT") {
      const input = route.request().postDataJSON();
      writes.push(input);
      if (input.expected_revision !== revision) return route.fulfill({ status: 409, json: { error: { message: "Routing policy changed." } } });
      const change = input.change;
      revision++;
      if (change.action === "save") definitions[change.name] = change.guardrail;
      if (change.action === "assign") assignments[change.principal_id] = change.name;
      if (change.action === "unassign") delete assignments[change.principal_id];
      if (change.action === "delete") delete definitions[change.name];
    }
    return route.fulfill({ json: { revision, guardrails: { definitions, assignments } } });
  });
  await page.setViewportSize({ width: 390, height: 850 });
  await page.goto(`${workspace}/projects/routing?project_id=${project}`);
  await page.getByText("Named routing guardrails", { exact: true }).click();
  const rules = page.getByRole("form", { name: "Named guardrail rules" });
  await rules.getByRole("textbox", { name: "Guardrail name" }).fill(name);
  await rules.getByRole("checkbox", { name: "Restrict providers" }).check();
  await rules.getByRole("textbox", { name: "Allowed providers" }).fill("self_hosted");
  const retention = rules.getByRole("spinbutton", { name: "Maximum upstream retention (seconds)" });
  await retention.fill("0");
  await rules.getByRole("button", { name: "Save named guardrail" }).click();
  await expect(page.getByText("Routing revision 3")).toBeVisible();

  const assignment = page.getByRole("form", { name: "Guardrail assignment" });
  await assignment.getByRole("combobox", { name: "Service principal" }).click();
  await expect(page.getByRole("option", { name: "Retired worker" })).toHaveCount(0);
  await page.getByRole("option", { name: "Research worker · lab" }).click();
  await assignment.getByRole("combobox", { name: "Assign guardrail" }).click();
  await page.getByRole("option", { name }).click();
  await assignment.getByRole("button", { name: "Assign", exact: true }).click();
  const deleteButton = rules.getByRole("button", { name: "Delete guardrail" });
  await expect(deleteButton).toBeDisabled();
  const roster = page.getByRole("list", { name: "Current guardrail assignments" });
  definitions[name] = { ...guardrail, data_requirements: { max_retention_seconds: 12 } };
  assignments[retired] = name;
  revision++;
  await retention.fill("60");
  await rules.getByRole("button", { name: "Save named guardrail" }).click();
  await expect(page.getByRole("alert")).toHaveText("Routing policy changed.");
  await page.getByRole("button", { name: "Reload guardrails" }).click();
  await expect(retention).toHaveValue("12");
  await expect(roster.getByText("Revoked")).toBeVisible();
  await roster.getByRole("button", { name: "Unassign Research worker" }).click();
  await expect(roster.getByRole("button", { name: "Unassign Research worker" })).toHaveCount(0);
  await expect(deleteButton).toBeDisabled();
  await roster.getByRole("button", { name: "Unassign Retired worker" }).click();
  await expect(roster).toHaveCount(0);
  await deleteButton.click();
  await expect(page.getByText("Guardrail private-data deleted.")).toBeVisible();
  expect(writes).toEqual([
    { expected_revision: 2, change: { action: "save", name, guardrail } },
    { expected_revision: 3, change: { action: "assign", name, principal_id: principal } },
    { expected_revision: 4, change: { action: "save", name, guardrail: { ...guardrail, data_requirements: { max_retention_seconds: 60 } } } },
    { expected_revision: 5, change: { action: "unassign", principal_id: principal } },
    { expected_revision: 6, change: { action: "unassign", principal_id: retired } },
    { expected_revision: 7, change: { action: "delete", name } },
  ]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("project guardrails assign exact keys and preserve retained retired assignments", async ({ page }) => {
  await mockWorkspace(page);
  const principal = "svc_key_owner";
  const active = "pkey_project_active";
  const retired = "pkey_project_old";
  const name = "restricted-client";
  const keyAssignments: Record<string, string> = { [retired]: name };
  const writes: unknown[] = [];
  let revision = 8;
  await page.route(`**/v1/projects/${project}/credentials?*`, (route) => route.fulfill({ json: {
    principals: [{ id: principal, name: "Studio inference", revoked_at: null, client_ref: null }],
    keys: [
      { id: active, principal_id: principal, key_prefix: "tc_project_live", expires_at: "2099-01-01T00:00:00Z", revoked_at: null },
      { id: retired, principal_id: principal, key_prefix: "tc_project_retired", expires_at: "2020-01-01T00:00:00Z", revoked_at: null },
    ],
  } }));
  await page.route(`**/v1/projects/${project}/routing-guardrails?*`, (route) => {
    expect(new URL(route.request().url()).searchParams.get("account_id")).toBe(account);
    if (route.request().method() === "PUT") {
      const input = route.request().postDataJSON();
      expect(input.expected_revision).toBe(revision);
      writes.push(input);
      if (input.change.action === "assign_key") keyAssignments[input.change.key_id] = input.change.name;
      if (input.change.action === "unassign_key") delete keyAssignments[input.change.key_id];
      revision++;
    }
    return route.fulfill({ json: { revision, guardrails: {
      definitions: { [name]: { allowed_providers: ["self_hosted"] } }, assignments: {}, key_assignments: keyAssignments,
    } } });
  });

  await page.goto(`${workspace}/projects/routing?project_id=${project}`);
  await page.getByText("Named routing guardrails", { exact: true }).click();
  const form = page.getByRole("form", { name: "Guardrail assignment" });
  await form.getByRole("button", { name: "Exact API credential" }).click();
  await expect(form.getByText(/Rotating a selected key copies its assignment/)).toBeVisible();
  await form.getByRole("combobox", { name: "API credential" }).click();
  await expect(page.getByRole("option", { name: /tc_project_retired/ })).toHaveCount(0);
  await page.getByRole("option", { name: "tc_project_live… · Studio inference" }).click();
  await form.getByRole("combobox", { name: "Assign guardrail" }).click();
  await page.getByRole("option", { name, exact: true }).click();
  await form.getByRole("button", { name: "Assign", exact: true }).click();

  const list = page.getByRole("list", { name: "Current guardrail assignments" });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await expect(list.getByText("Expired", { exact: true })).toBeVisible();
  const rules = page.getByRole("form", { name: "Named guardrail rules" });
  await rules.getByRole("combobox", { name: "Named guardrail" }).click();
  await page.getByRole("option", { name, exact: true }).click();
  const remove = rules.getByRole("button", { name: "Delete guardrail" });
  await expect(remove).toBeDisabled();
  await list.getByRole("button", { name: "Unassign tc_project_live…" }).click();
  await expect(list.getByRole("listitem")).toHaveCount(1);
  await expect(remove).toBeDisabled();
  await list.getByRole("button", { name: "Unassign tc_project_retired…" }).click();
  await expect(remove).toBeEnabled();
  expect(writes).toEqual([
    { expected_revision: 8, change: { action: "assign_key", key_id: active, name } },
    { expected_revision: 9, change: { action: "unassign_key", key_id: active } },
    { expected_revision: 10, change: { action: "unassign_key", key_id: retired } },
  ]);
});

test("account menu opens verification and personal audit activity", async ({ page }) => {
  await mockWorkspace(page, false);
  await page.route("**/v1/user/audit_logs*", route => route.fulfill({ json: { items: [], next_before: null } }));
  await page.goto(workspace + "/requests");
  await page.getByRole("button", { name: "Account menu" }).click();
  await expect(page.getByRole("menuitem", { name: "Manage Craft ID" })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Verify email" }).click();
  await expect(page).toHaveURL(/\/dashboard\/user\/settings#email-verification$/);
  await expect(page.getByRole("region", { name: "Verify your email" })).toBeFocused();
  await expect(page.getByRole("button", { name: "Send verification email" })).toBeInViewport();
  await page.getByRole("link", { name: "My activity" }).click();
  await expect(page).toHaveURL(workspace + "/audit");
  await expect(page.getByRole("heading", { name: "My activity" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Audit log" })).toHaveCount(0);
});

test("organization audit lives under Manage and follows organization permissions", async ({ page }) => {
  await mockWorkspace(page);
  const accountApi = `/v1/accounts/${account}`;
  const member = "user_operator";
  const event = { actor_user_id: null, data: null, created_at: "2026-11-01T00:00:00Z" };
  await page.route(`**${accountApi}/audit_logs*`, route => {
    const before = new URL(route.request().url()).searchParams.get("before");
    return route.fulfill({ json: before === "older" ? {
      items: [{ ...event, id: "older", event: "member_invited" }], next_before: null,
    } : {
      items: [{ ...event, id: "latest", event: "api_key_created" }], next_before: "older",
    } });
  });
  await page.route(`**${accountApi}/members`, route => route.fulfill({ json: {
    members: [{ user_id: member, email: "operator@example.test", display_name: "Studio Operator", role: "owner", is_you: true, joined_at: event.created_at }],
    your_role: "owner",
  } }));
  await page.route(`**${accountApi}/members/${member}/audit_logs*`, route => route.fulfill({ json: {
    items: [{ ...event, id: "member", event: "display_name_changed", is_org_visible: true }], next_before: null,
  } }));
  const memberOrgAuditReads: string[] = [];
  page.on("request", request => {
    const pathname = new URL(request.url()).pathname;
    if (pathname.startsWith(`/v1/accounts/${secondAccount}/`) && pathname.endsWith("/audit_logs")) {
      memberOrgAuditReads.push(pathname);
    }
  });

  await page.goto(workspace + "/requests?project_id=" + secondProject);
  await expect(page.getByRole("combobox", { name: "Project", exact: true })).toContainText("Video production");
  await expect(page.getByRole("group", { name: "Monitor", exact: true }).getByRole("link", { name: "Audit log" })).toHaveCount(0);
  await page.getByRole("group", { name: "Manage", exact: true }).getByRole("link", { name: "Organization" }).click();
  const sections = page.getByRole("navigation", { name: "Organization sections" });
  const audit = sections.getByRole("link", { name: "Audit log" });
  await audit.click();
  await expect(page).toHaveURL(workspace + "/organization/audit?project_id=" + secondProject);
  await expect(audit).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: "Organization activity" })).toBeVisible();
  await expect(page.getByText("api key created")).toBeVisible();
  await page.getByRole("button", { name: "Load more" }).click();
  await expect(page.getByText("member invited")).toBeVisible();

  await page.getByRole("button", { name: "Members", exact: true }).click();
  await page.getByRole("combobox", { name: "Organization member" }).click();
  await page.getByRole("option", { name: "Studio Operator" }).click();
  await expect(page.getByText("display name changed")).toBeVisible();

  await page.getByRole("combobox", { name: "Organization", exact: true }).click();
  await page.getByRole("option", { name: /Research organization/ }).click();
  await expect(page).toHaveURL(`/dashboard/${secondAccount}/organization/audit`);
  await expect(page.getByText("Organization owners and admins can view the audit log.")).toBeVisible();
  await expect(audit).toHaveCount(0);
  await expect(page.getByText("display name changed")).toHaveCount(0);
  expect(memberOrgAuditReads).toEqual([]);
});

test("catalog keeps search and view on return from a model and labels sample sorts", async ({ page }) => {
  await page.route("**/v1/auth/me", route => route.fulfill({ status: 401, json: { error: { message: "Sign in required" } } }));
  await page.goto("/models?modality=video");
  const search = page.getByRole("searchbox", { name: "Search models" });
  await search.fill("veo");
  await page.getByRole("button", { name: "Table", exact: true }).click();
  const results = page.getByRole("region", { name: "Model catalog table" });
  await expect(results.getByRole("columnheader", { name: "Released" })).toBeVisible();
  await results.getByRole("link", { name: /Veo/i }).first().click();
  await page.goBack();
  await expect(search).toHaveValue("veo");
  await expect(results).toBeVisible();
  await page.getByRole("combobox", { name: "Sort by" }).click();
  await page.getByRole("option", { name: /Volume \(generations\)/ }).click();
  await expect(page.getByText("Sample usage data")).toBeVisible();
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(search).toBeEmpty();
  await expect(page).toHaveURL("/models?view=table&sort=generations");
});

test("workflow import errors stay in the import dialog", async ({ page }) => {
  await mockWorkspace(page);
  await page.route("**/v1/workflows/capabilities?*", route => route.fulfill({ json: {} }));
  await page.route("**/v1/projects/*/workflow-tools?*", route => route.fulfill({ json: [] }));
  await page.route("**/v1/projects/*/workflows?*", route => route.fulfill({ json: [] }));
  await page.goto(workspace + "/workflows");
  await expect(page.getByRole("button", { name: "New workflow" })).toBeEnabled();
  await page.getByRole("button", { name: "More options" }).click();
  await expect(page.getByRole("menuitem", { name: "Start with intent" })).toBeVisible();
  await page.getByRole("menuitem", { name: "Import JSON" }).click();
  const dialog = page.getByRole("dialog", { name: "Import workflow definition" });
  await dialog.getByLabel("Workflow JSON").setInputFiles({
    name: "invalid.json", mimeType: "application/json", buffer: Buffer.from("[]"),
  });
  await dialog.getByRole("button", { name: "Import draft" }).click();
  await expect(dialog.getByRole("alert")).toHaveText("The file is not a valid workflow JSON object.");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByText("The file is not a valid workflow JSON object.")).toHaveCount(0);
});

test("the workflow clock configures an IANA zone and connects a text response", async ({ page }) => {
  await mockWorkspace(page);
  const id = "wf_clock_fixture";
  const root = `/v1/projects/${project}/workflows`;
  const saved: unknown[] = [];
  await page.route("**/v1/workflows/capabilities?*", route => route.fulfill({ json: {
    primitives: [], models: [], logic_steps: true, date_time_step: true,
  } }));
  await page.route("**/v1/projects/*/workflow-tools?*", route => route.fulfill({ json: [] }));
  await page.route(url => url.pathname === root, route => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: [] });
    return route.fulfill({ status: 201, json: {
      id, title: "Untitled workflow", revision: 1, active_version: null, paused: false, draft: request.postDataJSON(),
    } });
  });
  await page.route(url => url.pathname === `${root}/${id}`, route => {
    const change = route.request().postDataJSON();
    saved.push(change);
    return route.fulfill({ json: { id, title: "Untitled workflow", revision: 2, active_version: null, paused: false, draft: change.graph } });
  });
  await page.goto(`${workspace}/workflows?project_id=${project}`);
  await page.getByRole("button", { name: "New workflow", exact: true }).click();
  await page.getByRole("button", { name: "Add component", exact: true }).click();
  await page.getByRole("searchbox", { name: "Search components, models, and tools" }).fill("timestamp");
  await page.getByRole("region", { name: "Component library" }).getByRole("button", { name: /Run date and time/ }).click();
  const inspector = page.getByRole("complementary", { name: "Step inspector" });
  await expect(inspector.getByLabel("Time zone", { exact: true })).toHaveValue("UTC");
  await inspector.getByLabel("Time zone", { exact: true }).fill("America/Chicago");
  const format = inspector.getByRole("combobox", { name: "Output format" });
  await format.click();
  await page.getByRole("option", { name: "Local date", exact: true }).click();
  await page.getByRole("button", { name: "Close component library" }).click();
  await page.getByRole("button", { name: "Wire from Run date and time output", exact: true }).click();
  await page.getByRole("button", { name: "Add response output" }).click();
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(page.getByText("Draft saved", { exact: true })).toBeVisible();
  expect(saved).toEqual([{ revision: 1, graph: {
    title: "Untitled workflow", schema: 1, inputs: {}, outputs: { clock_1: "clock_1" }, max_usd_nanos: 0,
    nodes: [{ id: "clock_1", kind: "date_time", title: "Run date and time", model: "", max_usd_nanos: 0,
      settings: { timezone: { source: "fixed", value: "America/Chicago" }, format: { source: "fixed", value: "date" } } }],
  } }]);
});

test("workflow review authoring and a scoped browser decision resume the same run", async ({ page }) => {
  await mockWorkspace(page);
  const id = "wf_review_fixture";
  const run = `wfr_${"7".repeat(26)}`;
  const root = `/v1/projects/${project}/workflows`;
  const runPath = `/v1/projects/${project}/workflow-endpoints/${id}/runs/${run}`;
  const decisionPath = `${root}/${id}/runs/${run}/reviews/approval_1`;
  let approved: boolean | undefined;
  let persisted: unknown;
  let saves = 0;
  const decisions: unknown[] = [];
  const created_at = new Date().toISOString();
  const deadline = new Date(Date.now() + 10 * 60_000).toISOString();
  await page.route("**/v1/workflows/capabilities?*", route => route.fulfill({ json: {
    primitives: [], models: [], logic_steps: true, approval_step: true,
  } }));
  await page.route("**/v1/projects/*/workflow-tools?*", route => route.fulfill({ json: [] }));
  await page.route(url => url.pathname === root, route => {
    if (route.request().method() === "GET") return route.fulfill({ json: [] });
    persisted = route.request().postDataJSON();
    return route.fulfill({ status: 201, json: {
      id, title: "Untitled workflow", revision: 1, active_version: null, paused: false, draft: persisted,
    } });
  });
  await page.route(url => url.pathname === `${root}/${id}`, route => {
    if (route.request().method() !== "GET") {
      persisted = route.request().postDataJSON().graph;
      saves++;
    }
    return route.fulfill({ json: { id, title: "Untitled workflow", revision: saves + 1,
      active_version: null, paused: false, draft: persisted } });
  });
  await page.route(url => url.pathname === `${root}/${id}/test-runs`, route => route.fulfill({ status: 202, json: {
    id: run, workflow_version: null, status_url: runPath, replayed: false,
  } }));
  const state = () => approved === undefined ? "awaiting_review" : "succeeded";
  await page.route(url => url.pathname === `${root}/${id}/runs`, route => route.fulfill({ json: [
    { id: run, status: state(), version: null, draft_revision: 2, created_at },
  ] }));
  await page.route(url => url.pathname === runPath, route => route.fulfill({ json: {
    id: run, workflow_version: null, draft_revision: 2, status: state(), created_at, error: null, steps: [],
    reviews: [{ node_id: "approval_1", requested_at: created_at, deadline,
      ...(approved !== undefined && { approved, decided_at: created_at }) }],
    execution: { title: "Review workflow", evidence_expired: false, nodes: [{ id: "approval_1", title: "Review before send",
      kind: "approval", dependencies: [], status: state(), condition_result: approved,
      request: null, provider: null, request_status: null, admitted_at: null, finished_at: null }] },
    ...(approved !== undefined && { outputs: { approval_1: { type: "boolean", value: approved } } }),
  } }));
  await page.route(url => url.pathname === decisionPath, route => {
    const request = route.request();
    expect(request.method()).toBe("POST");
    expect(new URL(request.url()).searchParams.get("account_id")).toBe(account);
    expect(request.headers().authorization).toBeUndefined();
    const decision = request.postDataJSON();
    decisions.push(decision);
    approved = decision.approved;
    return route.fulfill({ json: { node_id: "approval_1", approved, requested_at: created_at, deadline, decided_at: created_at } });
  });
  await page.goto(`${workspace}/workflows?project_id=${project}`);
  await page.getByRole("button", { name: "New workflow", exact: true }).click();
  await page.getByRole("button", { name: "Add component", exact: true }).click();
  await page.getByRole("region", { name: "Component library" }).getByRole("button", { name: /Human review/ }).click();
  await page.getByRole("complementary", { name: "Step inspector" }).getByLabel("Step name").fill("Review before send");
  await page.getByRole("button", { name: "Close component library" }).click();
  await page.getByRole("button", { name: "Wire from Review before send output", exact: true }).click();
  await page.getByRole("button", { name: "Add response output" }).click();
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(page.getByText("Draft saved", { exact: true })).toBeVisible();
  expect(persisted).toMatchObject({ nodes: [{ id: "approval_1", kind: "approval", model: "", max_usd_nanos: 0 }],
    outputs: { approval_1: "approval_1" } });
  await page.getByRole("button", { name: "Test run", exact: true }).click();
  await page.getByRole("button", { name: "Start test run", exact: true }).click();
  const review = page.getByRole("region", { name: "Human review", exact: true });
  await expect(review.getByText("Review before send", { exact: true })).toBeVisible();
  await expect(review.getByRole("button", { name: "Approve and resume", exact: true })).toBeEnabled();
  expect(decisions).toEqual([]);
  await review.getByRole("button", { name: "Decline and resume", exact: true }).click();
  await expect(review.getByText("Declined", { exact: true })).toBeVisible();
  await expect(page.getByText("False", { exact: true })).toBeVisible();
  expect(decisions).toEqual([{ approved: false }]);
  await expect(page).toHaveURL(new RegExp(`run_id=${run}`));
});

test("a workflow search pins an exact offer and renders retained source evidence", async ({ page }) => {
  await mockWorkspace(page);
  const id = "wf_search_fixture";
  const run = `wfr_${"1".repeat(26)}`;
  const receipt = `req_${"2".repeat(26)}`;
  const root = `/v1/projects/${project}/workflows`;
  const runPath = `/v1/projects/${project}/workflow-endpoints/${id}/runs/${run}`;
  const model = "public-search-fixture";
  const query = "Find a reviewed source about public archives";
  const citation = "https://www.example.org/evidence";
  const saved: unknown[] = [];
  const start: unknown[] = [];
  await page.route("**/v1/workflows/capabilities?*", route => route.fulfill({ json: {
    primitives: [{ kind: "web_search", label: "Web search", output: "text", settings: [
      { name: "query", label: "Search query", kind: "text", required: true },
      { name: "max_results", label: "Maximum search results", kind: "integer", required: false },
    ] }],
    models: [{ id: model, kind: "web_search", providers: ["exa"], aspect_ratios: [], durations: [], resolutions: [],
      accepts_first_frame: false, search_offer_ids: ["first-reviewed-offer", "second-reviewed-offer"] }],
  } }));
  await page.route("**/v1/projects/*/workflow-tools?*", route => route.fulfill({ json: [] }));
  await page.route(url => url.pathname === root, route => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: [] });
    return route.fulfill({ status: 201, json: {
      id, title: "Untitled workflow", revision: 1, active_version: null, paused: false, draft: request.postDataJSON(),
    } });
  });
  await page.route(url => url.pathname === `${root}/${id}`, route => {
    const change = route.request().postDataJSON();
    saved.push(change);
    return route.fulfill({ json: { id, title: "Untitled workflow", revision: 2, active_version: null, paused: false, draft: change.graph } });
  });
  await page.route(url => url.pathname === `${root}/${id}/test-runs`, route => {
    start.push(route.request().postDataJSON());
    return route.fulfill({ status: 202, json: { id: run, workflow_version: null, status_url: runPath, replayed: false } });
  });
  const created_at = new Date().toISOString();
  await page.route(url => url.pathname === `${root}/${id}/runs`, route => route.fulfill({ json: [
    { id: run, status: "succeeded", version: null, draft_revision: 2, created_at },
  ] }));
  await page.route(url => url.pathname === runPath, route => route.fulfill({ json: {
    id: run, workflow_version: null, draft_revision: 2, status: "succeeded", created_at, error: null,
    steps: [{ node: "web_search_1", request: receipt, status: "succeeded" }],
    outputs: { web_search_1: { type: "web_search", request_id: receipt, expires_at: new Date(Date.now() + 60_000).toISOString(),
      text: "Untrusted web search excerpts.", results: [{ url: citation, title: "Reviewed archive", highlights: ["Public archive excerpt"] }],
    } },
  } }));

  await page.goto(`${workspace}/workflows?project_id=${project}`);
  await page.getByRole("button", { name: "New workflow", exact: true }).click();
  await page.getByRole("button", { name: "Add component", exact: true }).click();
  await page.getByRole("region", { name: "Component library" }).getByRole("button", { name: /Web search/ }).click();
  const inspector = page.getByRole("complementary", { name: "Step inspector" });
  await inspector.getByRole("textbox", { name: "Search query value" }).fill(query);
  await inspector.getByRole("combobox", { name: "Reviewed search offer" }).click();
  await page.getByRole("option", { name: "second-reviewed-offer", exact: true }).click();
  await inspector.getByRole("combobox", { name: "Maximum search results" }).click();
  await page.getByRole("option", { name: "3", exact: true }).click();
  await page.getByRole("button", { name: "Close component library" }).click();
  await page.getByRole("button", { name: "Wire from Web search output", exact: true }).click();
  await page.getByRole("button", { name: "Add response output" }).click();
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(page.getByText("Draft saved", { exact: true })).toBeVisible();
  expect(saved).toEqual([{ revision: 1, graph: {
    title: "Untitled workflow", schema: 1, inputs: {}, outputs: { web_search_1: "web_search_1" }, max_usd_nanos: 10_000_000,
    nodes: [{ id: "web_search_1", kind: "web_search", title: "Web search", model, max_usd_nanos: 10_000_000,
      pinned_offer_id: "second-reviewed-offer", settings: { query: { source: "fixed", value: query }, max_results: { source: "fixed", value: 3 } },
    }],
  } }]);

  await page.getByRole("button", { name: "Test run", exact: true }).click();
  await page.getByRole("dialog", { name: "Test draft" }).getByRole("button", { name: "Start test run" }).click();
  await expect(page.getByRole("link", { name: "Reviewed archive" })).toHaveAttribute("href", citation);
  await expect(page.getByText("Public archive excerpt", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open request trace for Web search" })).toHaveAttribute("href", new RegExp(receipt));
  expect(start).toEqual([{ revision: 2, inputs: {} }]);
});

test("a workflow fetch pins a reviewed offer and saves a fixed page URL", async ({ page }) => {
  await mockWorkspace(page);
  const id = "wf_fetch_fixture";
  const run = `wfr_${"3".repeat(26)}`;
  const receipt = `req_${"4".repeat(26)}`;
  const root = `/v1/projects/${project}/workflows`;
  const runPath = `/v1/projects/${project}/workflow-endpoints/${id}/runs/${run}`;
  const model = "cached-page-fixture";
  const url = "https://www.example.org/evidence";
  const offer = "reviewed-fetch-offer";
  const saved: unknown[] = [];
  await page.route("**/v1/workflows/capabilities?*", route => route.fulfill({ json: {
    primitives: [{ kind: "web_fetch", label: "Web fetch", output: "text", settings: [
      { name: "url", label: "Page URL", kind: "text", required: true },
    ] }],
    models: [{ id: model, kind: "web_fetch", providers: ["exa"], aspect_ratios: [], durations: [], resolutions: [],
      accepts_first_frame: false, fetch_offer_ids: [offer] }],
  } }));
  await page.route("**/v1/projects/*/workflow-tools?*", route => route.fulfill({ json: [] }));
  await page.route(candidate => candidate.pathname === root, route => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: [] });
    return route.fulfill({ status: 201, json: {
      id, title: "Untitled workflow", revision: 1, active_version: null, paused: false, draft: request.postDataJSON(),
    } });
  });
  await page.route(candidate => candidate.pathname === `${root}/${id}`, route => {
    const change = route.request().postDataJSON();
    saved.push(change.graph);
    return route.fulfill({ json: { id, title: "Untitled workflow", revision: 2, active_version: null, paused: false, draft: change.graph } });
  });
  await page.route(candidate => candidate.pathname === `${root}/${id}/test-runs`, route => route.fulfill({ status: 202, json: {
    id: run, workflow_version: null, status_url: runPath, replayed: false,
  } }));
  const created_at = new Date().toISOString();
  await page.route(candidate => candidate.pathname === `${root}/${id}/runs`, route => route.fulfill({ json: [
    { id: run, status: "succeeded", version: null, draft_revision: 2, created_at },
  ] }));
  await page.route(candidate => candidate.pathname === runPath, route => route.fulfill({ json: {
    id: run, workflow_version: null, draft_revision: 2, status: "succeeded", created_at, error: null,
    steps: [{ node: "web_fetch_1", request: receipt, status: "succeeded" }],
    outputs: { web_fetch_1: { type: "web_fetch", request_id: receipt, expires_at: new Date(Date.now() + 60_000).toISOString(),
      text: "Untrusted cached page excerpt.",
      page: { source: "cached", url, title: "Source archive", text: "Cached synthetic page text.", truncated: true },
    } },
  } }));

  await page.goto(`${workspace}/workflows?project_id=${project}`);
  await page.getByRole("button", { name: "New workflow", exact: true }).click();
  await page.getByRole("button", { name: "Add component", exact: true }).click();
  await page.getByRole("region", { name: "Component library" }).getByRole("button", { name: /Web fetch/ }).click();
  const inspector = page.getByRole("complementary", { name: "Step inspector" });
  await inspector.getByRole("textbox", { name: "Page URL", exact: true }).fill(url);
  await inspector.getByRole("combobox", { name: "Reviewed fetch offer" }).click();
  await page.getByRole("option", { name: offer, exact: true }).click();
  await page.getByRole("button", { name: "Close component library" }).click();
  await expect(page.getByRole("button", { name: "Wire to Web fetch Page URL", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: "Wire from Web fetch output", exact: true }).click();
  await page.getByRole("button", { name: "Add response output" }).click();
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(page.getByText("Draft saved", { exact: true })).toBeVisible();
  expect(saved).toEqual([{
    title: "Untitled workflow", schema: 1, inputs: {}, outputs: { web_fetch_1: "web_fetch_1" }, max_usd_nanos: 10_000_000,
    nodes: [{ id: "web_fetch_1", kind: "web_fetch", title: "Web fetch", model, max_usd_nanos: 10_000_000,
      pinned_offer_id: offer, settings: { url: { source: "fixed", value: url } },
    }],
  }]);

  await page.getByRole("button", { name: "Test run", exact: true }).click();
  await page.getByRole("dialog", { name: "Test draft" }).getByRole("button", { name: "Start test run" }).click();
  await expect(page.getByRole("link", { name: "Source archive" })).toHaveAttribute("href", url);
  await expect(page.getByText("Cached synthetic page text.", { exact: true })).toBeVisible();
  await expect(page.getByText("Cached page · Text truncated", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open request trace for Web fetch" })).toHaveAttribute("href", new RegExp(receipt));
});

for (const mode of ["boolean", "choice", "score"] as const) {
test(`a workflow Decision wires a ${mode} into a Condition and keeps its receipt`, async ({ page }) => {
  await mockWorkspace(page);
  const id = "wf_decision_fixture";
  const run = `wfr_${"5".repeat(26)}`;
  const receipt = `req_${"6".repeat(26)}`;
  const root = `/v1/projects/${project}/workflows`;
  const runPath = `/v1/projects/${project}/workflow-endpoints/${id}/runs/${run}`;
  const model = "structured-decision-fixture";
  const offer = "reviewed-decision-offer";
  const question = "Does this note ask us to continue?";
  const note = "The synthetic note asks us to stop.";
  const spec = mode === "choice" ? { type: mode, options: ["continue", "review"] }
    : mode === "score" ? { type: mode, min: -3, max: 2 } : undefined;
  const result = mode === "choice" ? "review" : mode === "score" ? -2 : false;
  const operator = mode === "choice" ? "text_equals" : mode === "score" ? "integer_greater_than" : "is_true";
  const threshold = mode === "choice" ? "continue" : -1;
  const saved: unknown[] = [];
  let persisted: unknown;
  await page.route("**/v1/workflows/capabilities?*", route => route.fulfill({ json: {
    primitives: [{ kind: "decision", label: "Decision", output: "boolean", settings: [
      { name: "input", label: "Decision input", kind: "text", required: true },
      { name: "question", label: "Decision question", kind: "text", required: true },
    ] }],
    models: [{ id: model, kind: "decision", providers: ["fixture"], aspect_ratios: [], durations: [], resolutions: [],
      accepts_first_frame: false, decision_offer_ids: [offer] }],
    logic_steps: true,
  } }));
  await page.route("**/v1/projects/*/workflow-tools?*", route => route.fulfill({ json: [] }));
  await page.route(url => url.pathname === root, route => {
    const request = route.request();
    if (request.method() === "GET") return route.fulfill({ json: [] });
    persisted = request.postDataJSON();
    return route.fulfill({ status: 201, json: {
      id, title: "Untitled workflow", revision: 1, active_version: null, paused: false, draft: persisted,
    } });
  });
  await page.route(url => url.pathname === `${root}/${id}`, route => {
    if (route.request().method() !== "GET") {
      persisted = route.request().postDataJSON().graph;
      saved.push(persisted);
    }
    return route.fulfill({ json: { id, title: "Untitled workflow", revision: saved.length + 1,
      active_version: null, paused: false, draft: persisted } });
  });
  await page.route(url => url.pathname === `${root}/${id}/test-runs`, route => route.fulfill({ status: 202, json: {
    id: run, workflow_version: null, status_url: runPath, replayed: false,
  } }));
  const created_at = new Date().toISOString();
  await page.route(url => url.pathname === `${root}/${id}/runs`, route => route.fulfill({ json: [
    { id: run, status: "succeeded", version: null, draft_revision: 2, created_at },
  ] }));
  await page.route(url => url.pathname === runPath, route => route.fulfill({ json: {
    id: run, workflow_version: null, draft_revision: 2, status: "succeeded", created_at, error: null,
    steps: [{ node: "decision_1", request: receipt, status: "succeeded" }],
    outputs: {
      decision_1: { type: spec ? `decision_${mode}` : "decision", request_id: receipt, value: result,
        expires_at: new Date(Date.now() + 60_000).toISOString() },
      condition_1: { type: "boolean", value: false },
    },
  } }));

  await page.goto(`${workspace}/workflows?project_id=${project}`);
  await page.getByRole("button", { name: "New workflow", exact: true }).click();
  await page.getByRole("button", { name: "Add component", exact: true }).click();
  const library = page.getByRole("region", { name: "Component library" });
  await library.getByRole("button", { name: /^Decision / }).click();
  const inspector = page.getByRole("complementary", { name: "Step inspector" });
  await inspector.getByRole("textbox", { name: "Decision question", exact: true }).fill(question);
  await inspector.getByRole("textbox", { name: "Decision input value" }).fill(note);
  await inspector.getByRole("combobox", { name: "Reviewed decision offer" }).click();
  await page.getByRole("option", { name: offer, exact: true }).click();
  if (spec) {
    await inspector.getByRole("combobox", { name: "Answer format" }).click();
    await page.getByRole("option", { name: mode === "choice" ? "Choice" : "Score", exact: true }).click();
    if (spec.type === "choice") {
      const choices = inspector.getByRole("textbox", { name: "Choice options" });
      await choices.fill("continue\ncontinue");
      await expect(inspector.getByText("Check the number, length, and uniqueness of the choice labels.")).toBeVisible();
      await choices.fill(spec.options.join("\n"));
      await expect(choices).toHaveAttribute("aria-invalid", "false");
    } else {
      const minimum = inspector.getByRole("spinbutton", { name: "Minimum score" });
      await minimum.fill("3");
      await expect(inspector.getByText("Choose ordered whole-number bounds from −10,000 to 10,000.")).toBeVisible();
      await minimum.fill(String(spec.min));
      await expect(minimum).toHaveAttribute("aria-invalid", "false");
    }
  }
  await library.getByRole("button", { name: /^Condition / }).click();
  await page.getByRole("button", { name: "Close component library" }).click();
  await expect(page.getByRole("button", { name: /Wire to Decision · Decision question/ })).toHaveCount(0);
  if (spec) {
    await inspector.getByRole("combobox", { name: "Operator", exact: true }).click();
    await page.getByRole("option", { name: mode === "choice" ? "Text equals" : "Number is greater than", exact: true }).click();
    await inspector.getByRole("combobox", { name: "Second value source" }).click();
    await page.getByRole("option", { name: "Fixed value", exact: true }).click();
    await inspector.getByRole(mode === "choice" ? "textbox" : "spinbutton", { name: "Second value value" }).fill(String(threshold));
  }
  await page.getByRole("button", { name: "Wire from Decision output", exact: true }).click();
  await page.getByRole("button", { name: `Wire to Condition · ${spec ? "First value" : "Value"}`, exact: true }).click();
  await page.getByRole("button", { name: "Wire from Decision output", exact: true }).click();
  await page.getByRole("button", { name: "Add response output" }).click();
  await page.getByRole("button", { name: "Wire from Condition output", exact: true }).click();
  await page.getByRole("button", { name: "Add response output" }).click();
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(page.getByText("Draft saved", { exact: true })).toBeVisible();
  expect(saved).toEqual([{
    title: "Untitled workflow", schema: 1, inputs: {},
    outputs: { decision_1: "decision_1", condition_1: "condition_1" }, max_usd_nanos: 10_000_000,
    nodes: [
      { id: "decision_1", kind: "decision", title: "Decision", model, max_usd_nanos: 10_000_000, pinned_offer_id: offer,
        ...(spec && { decision_answer: spec }),
        settings: { input: { source: "fixed", value: note }, question: { source: "fixed", value: question } } },
      { id: "condition_1", kind: "condition", title: "Condition", model: "", max_usd_nanos: 0, condition: operator,
        settings: { left: { source: "step", step: "decision_1" }, ...(spec && { right: { source: "fixed", value: threshold } }) } },
    ],
  }]);
  await page.getByRole("button", { name: "Test run", exact: true }).click();
  await page.getByRole("dialog", { name: "Test draft" }).getByRole("button", { name: "Start test run" }).click();
  await expect(page.locator(".wf-run-output").filter({ hasText: "decision_1" })
    .getByText(result === false ? "False" : String(result), { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open request trace for Decision" })).toHaveAttribute("href", new RegExp(receipt));
});
}

test("a workflow Rerank persists ordered candidate bindings and displays original rank indices", async ({ page }) => {
  await mockWorkspace(page);
  const id = "wf_rerank_fixture";
  const run = `wfr_${"7".repeat(26)}`;
  const receipt = `req_${"8".repeat(26)}`;
  const root = `/v1/projects/${project}/workflows`;
  const runPath = `/v1/projects/${project}/workflow-endpoints/${id}/runs/${run}`;
  const model = "reviewed-reranker";
  const offer = "reviewed-rerank-offer";
  const saved: unknown[] = [];
  let draft: unknown;
  await page.route("**/v1/workflows/capabilities?*", route => route.fulfill({ json: {
    primitives: [{ kind: "rerank", label: "Rerank", output: "text", settings: [
      { name: "query", label: "Ranking query", kind: "text", required: true },
      ...Array.from({ length: 8 }, (_, i) => ({ name: `document_${i + 1}`, label: `Candidate ${i + 1}`, kind: "text", required: i === 0 })),
      { name: "top_n", label: "Ranked results", kind: "integer", required: false },
    ] }],
    models: [{ id: model, kind: "rerank", providers: ["fixture"], aspect_ratios: [], durations: [], resolutions: [],
      accepts_first_frame: false, rerank_offer_ids: [offer] }],
  } }));
  await page.route("**/v1/projects/*/workflow-tools?*", route => route.fulfill({ json: [] }));
  await page.route(url => url.pathname === root, route => {
    if (route.request().method() === "GET") return route.fulfill({ json: [] });
    draft = route.request().postDataJSON();
    return route.fulfill({ status: 201, json: { id, title: "Untitled workflow", revision: 1, active_version: null, paused: false, draft } });
  });
  await page.route(url => url.pathname === `${root}/${id}`, route => {
    if (route.request().method() !== "GET") {
      draft = route.request().postDataJSON().graph;
      saved.push(draft);
    }
    return route.fulfill({ json: { id, title: "Untitled workflow", revision: saved.length + 1, active_version: null, paused: false, draft } });
  });
  await page.route(url => url.pathname === `${root}/${id}/test-runs`, route => route.fulfill({ status: 202, json: {
    id: run, workflow_version: null, status_url: runPath, replayed: false,
  } }));
  const created_at = new Date().toISOString();
  await page.route(url => url.pathname === `${root}/${id}/runs`, route => route.fulfill({ json: [
    { id: run, status: "succeeded", version: null, draft_revision: 2, created_at },
  ] }));
  await page.route(url => url.pathname === runPath, route => route.fulfill({ json: {
    id: run, workflow_version: null, draft_revision: 2, status: "succeeded", created_at, error: null,
    steps: [{ node: "rerank_1", request: receipt, status: "succeeded" }],
    outputs: { rerank_1: { type: "rerank", request_id: receipt, expires_at: new Date(Date.now() + 60_000).toISOString(),
      ranking: [{ index: 1, score: 0.84 }] } },
  } }));

  await page.goto(`${workspace}/workflows?project_id=${project}`);
  await page.getByRole("button", { name: "New workflow", exact: true }).click();
  await page.getByRole("button", { name: "Add component", exact: true }).click();
  await page.getByRole("region", { name: "Component library" }).getByRole("button", { name: /^Rerank / }).click();
  await page.getByRole("button", { name: "Close component library" }).click();
  const inspector = page.getByRole("complementary", { name: "Step inspector" });
  await inspector.getByRole("combobox", { name: "Reviewed rerank offer" }).click();
  await page.getByRole("option", { name: offer, exact: true }).click();
  await inspector.getByRole("combobox", { name: "Candidate count" }).click();
  await page.getByRole("option", { name: "2", exact: true }).click();
  await expect(page.getByRole("listbox")).toHaveCount(0);
  const rankedResults = inspector.getByRole("combobox", { name: "Ranked results" });
  await rankedResults.press("Space");
  await expect(page.getByRole("option", { name: "2", exact: true })).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(page.getByRole("option", { name: "1", exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(rankedResults).toHaveText("1");
  await inspector.getByRole("textbox", { name: "Ranking query value" }).fill("Which candidate covers wind?");
  await inspector.getByRole("textbox", { name: "Candidate 1 value" }).fill("Rain falls on the archive.");
  await inspector.getByRole("textbox", { name: "Candidate 2 value" }).fill("The wind blew through the valley.");
  await page.getByRole("button", { name: "Wire from Rerank output", exact: true }).click();
  await page.getByRole("button", { name: "Add response output" }).click();
  await page.getByRole("button", { name: "Save draft", exact: true }).click();
  await expect(page.getByText("Draft saved", { exact: true })).toBeVisible();
  expect(saved).toEqual([{
    title: "Untitled workflow", schema: 1, inputs: {}, outputs: { rerank_1: "rerank_1" }, max_usd_nanos: 10_000_000,
    nodes: [{ id: "rerank_1", kind: "rerank", title: "Rerank", model, max_usd_nanos: 10_000_000,
      pinned_offer_id: offer, settings: { query: { source: "fixed", value: "Which candidate covers wind?" },
        document_1: { source: "fixed", value: "Rain falls on the archive." },
        document_2: { source: "fixed", value: "The wind blew through the valley." },
        top_n: { source: "fixed", value: 1 } },
    }],
  }]);
  await page.getByRole("button", { name: "Test run", exact: true }).click();
  await page.getByRole("dialog", { name: "Test draft" }).getByRole("button", { name: "Start test run" }).click();
  await expect(page.getByRole("list", { name: "Ranked candidates" })).toHaveText("Candidate 2 · Score 0.84");
  await expect(page.getByRole("link", { name: "Open request trace for Rerank" })).toHaveAttribute("href", new RegExp(receipt));
});

test("shared profile uses the existing me response and sends edits to Craft ID", async ({ page }) => {
  await mockWorkspace(page);
  const issuer = "https://auth.craft.ing/realms/artcraft";
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: "fixture-user", email: "studio@example.test", display_name: "River", email_verified: true },
    session_id: "fixture-session", sso_providers: [], shared_language: true,
    account_manager_url: issuer + "/account/credentials",
    craft_profile: { handle: "river", display_name: "River", picture: null },
  } }));
  await page.goto("/dashboard/user/settings");
  await expect(page.getByText("River @river")).toBeVisible();
  await expect(page.getByRole("link", { name: "Account Manager" })).toHaveAttribute("href", issuer + "/account/credentials");
  for (const path of ["/dashboard/user/settings", "/"]) {
    await page.goto(path);
    const banner = page.getByRole("banner");
    const brand = path === "/" ? banner : page.getByRole("complementary");
    const home = brand.getByRole("link", { name: "TokenCraft home" });
    await expect(home).toHaveAttribute("href", "/");
    await expect(home).toHaveText("TokenCraft");
    await expect(banner.getByRole("link", { name: "Crafting Hub" })).toHaveCount(0);
    if (path === "/") {
      await expect(banner.getByRole("navigation", { name: "Main navigation" }).getByRole("link", { name: "Dashboard" })).toHaveAttribute("href", "/dashboard");
    } else {
      await expect(brand.getByRole("navigation", { name: "Workspace navigation" })).toBeVisible();
      await expect(banner.getByRole("button", { name: "Collapse workspace navigation" })).toBeVisible();
    }
    const menu = banner.getByRole("button", { name: "Account menu" });
    await expect(menu.getByText("River", { exact: true })).toBeVisible();
    await page.setViewportSize({ width: 375, height: 800 });
    await expect(menu.getByText("River", { exact: true })).toBeHidden();
    await expect(menu.getByText("R", { exact: true })).toBeVisible();
    await menu.click();
    await expect(page.getByText("@river", { exact: true })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Sign out of TokenCraft" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Devices & activity" })).toHaveAttribute("href", issuer + "/account/credentials#sessions");
    await expect(page.getByRole("menuitem", { name: "Manage Craft ID" })).toHaveAttribute("href", issuer + "/account/credentials");
    await page.setViewportSize({ width: 1440, height: 900 });
  }
});

test.describe("TokenCraft public navigation", () => {
  test.use({ hasTouch: true });

  test("keeps the original tabs and shared identity on one row with a long display name", async ({ page }) => {
    await mockWorkspace(page);
    const issuer = "https://auth.craft.ing/realms/artcraft";
    const picture = issuer + "/picture/" + "p".repeat(43);
    await page.route(picture, route => route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"/>' }));
    await page.route("**/v1/auth/me", route => route.fulfill({ json: {
      user: { id: "fixture-user", email: "studio@example.test", display_name: "A long Craft ID display name", email_verified: true },
      session_id: "fixture-session", sso_providers: [], account_manager_url: issuer + "/account/credentials",
      craft_profile: { handle: "river", display_name: "A long Craft ID display name", picture },
    } }));
    // Exercise the shared public header without resizing the landing page's WebGL scene.
    await page.goto("/docs");
    const banner = page.getByRole("banner");
    const account = banner.getByRole("button", { name: "Account menu" });
    await expect(account.locator("img")).toHaveAttribute("src", picture);
    await expect(account.locator("img")).toHaveAttribute("referrerpolicy", "no-referrer");
    await page.evaluate(() => document.fonts.ready);
    for (const width of [320, 375, 767, 768, 1024, 1440]) {
      await page.setViewportSize({ width, height: 800 });
      await expect(banner.getByRole("button", { name: "Main navigation" })).toBeVisible({ visible: width < 768 });
      const tabs = banner.getByRole("navigation", { name: "Main navigation" });
      await expect(tabs).toBeVisible({ visible: width >= 768 });
      if (width >= 768) {
        const visibleTabs = await tabs.getByRole("link").evaluateAll(links => links.filter(link => {
          const rect = link.getBoundingClientRect();
          return rect.width > 0 && rect.height > 0 && rect.left >= 0 && rect.right <= window.innerWidth
            && rect.top >= 0 && rect.bottom <= window.innerHeight;
        }).map(link => link.textContent));
        expect(visibleTabs).toEqual(["Models", "Playground", "Compare", "Docs", "Dashboard"]);
      }
      await expect(account).toBeInViewport({ ratio: 1 });
      expect(await banner.evaluate(el => el.scrollWidth <= el.clientWidth && el.offsetHeight === 49)).toBe(true);
    }
    await account.press("Enter");
    await expect(page.getByRole("menuitem", { name: "Sign out of TokenCraft" })).toBeVisible();
    await expect(page.getByRole("menuitem", { name: "Devices & activity" })).toHaveAttribute("href", issuer + "/account/credentials#sessions");
    await expect(page.getByRole("menuitem", { name: "Manage Craft ID" })).toHaveAttribute("href", issuer + "/account/credentials");
  });

  test("keeps sign-in and product navigation on one row on narrow phones", async ({ page }) => {
    await page.route("**/v1/auth/me", route => route.fulfill({ status: 401, json: {} }));
    await page.goto("/");
    const banner = page.getByRole("banner");
    await expect(banner.getByRole("link", { name: "Sign in", exact: true })).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    for (const width of [320, 360, 390]) {
      await page.setViewportSize({ width, height: 800 });
      expect(await banner.evaluate(el => el.scrollWidth <= el.clientWidth && el.offsetHeight === 49)).toBe(true);
    }
    await banner.getByRole("button", { name: "Main navigation" }).click();
    await expect(page.getByRole("menuitem", { name: "Models" })).toBeVisible();
  });
});

test("guest prism starts in Fold and remembers Blueprint and the device mode", async ({ page }) => {
  await page.route("**/v1/auth/me", route => route.fulfill({ status: 401, json: {} }));
  await page.goto("/#intro");
  const art = page.locator(".landing-field");
  const button = page.getByRole("button", { name: "Color theme" }).first();
  await expect(art).toHaveAttribute("data-landing-art", "fold");
  await expect(page.locator('header a[href^="https://craft.ing"]')).toHaveCount(0);
  await button.click();
  await page.getByRole("menuitemradio", { name: "Blueprint" }).click();
  await button.click();
  await page.getByRole("menuitemradio", { name: "Light" }).click();
  await page.reload();
  await expect(art).toHaveAttribute("data-landing-art", "blueprint");
  await expect(page.locator("html")).toHaveCSS("color-scheme", "light");
  await expect(page.locator("html")).not.toHaveAttribute("style", /--craft-fill/);
});

test("account artwork stays in the workspace and a device mode can be cleared", async ({ page }) => {
  await mockWorkspace(page);
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: "fixture-user", email: "studio@example.test", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
    appearance: { mode: "light", artwork_style: "blueprint", primary_color: "#216f78", secondary_color: "#ae683b" },
  } }));
  await page.goto(workspace + "/projects");
  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-artwork", "blueprint");
  await expect(root).toHaveAttribute("data-craft-mode", "light");
  const button = page.getByRole("button", { name: "Color theme" });
  await button.click();
  await page.getByRole("menuitemradio", { name: "Dark" }).click();
  await expect(root).toHaveAttribute("data-craft-mode", "dark");
  await button.click();
  await page.getByRole("menuitemradio", { name: /Account/ }).click();
  await expect(root).toHaveAttribute("data-craft-mode", "light");
  await root.evaluate(element => element.setAttribute("data-navigation-check", "workspace"));
  await page.getByRole("complementary").getByRole("link", { name: "TokenCraft home" }).click();
  await expect(page.locator(".landing-field")).toHaveAttribute("data-landing-art", "blueprint");
  await expect(root).toHaveAttribute("data-navigation-check", "workspace");
  await expect(root).not.toHaveAttribute("data-artwork");
  await expect(root).not.toHaveAttribute("style", /--craft-fill/);
});

test("signed-in setup follows account edits without replacing the page", async ({ page }) => {
  await mockWorkspace(page);
  let appearance = { mode: "light", artwork_style: "blueprint", primary_color: "#c9a0ff", secondary_color: "#7842bc" };
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: "fixture-user", email: "studio@example.test", email_verified: true },
    session_id: "fixture-session", sso_providers: [], appearance,
  } }));
  await page.goto("/connect");
  const root = page.locator("html");
  await expect(root).toHaveAttribute("data-artwork", "blueprint");
  await expect(root).toHaveAttribute("style", /#c9a0ff/);
  await root.evaluate(el => el.setAttribute("data-live-test", "mounted"));
  appearance = { mode: "dark", artwork_style: "fold", primary_color: "#216f78", secondary_color: "#ae683b" };
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(root).toHaveAttribute("data-artwork", "fold");
  await expect(root).toHaveAttribute("data-craft-mode", "dark");
  await expect(root).toHaveAttribute("style", /#216f78/);
  await expect(root).toHaveAttribute("data-live-test", "mounted");
});
