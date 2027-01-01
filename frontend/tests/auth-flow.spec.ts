import { expect, test, type Page } from "@playwright/test";

const returnTo = "/connect?mode=agent#keys";
const redirectQuery = new URLSearchParams({ redirect_to: returnTo });
const authorizationUrl = "https://auth.craft.test/realms/artcraft/protocol/openid-connect/auth"
  + "?state=fixture-state&nonce=fixture-nonce&code_challenge=fixture-challenge&code_challenge_method=S256";

async function mockIdentity(page: Page, enabled = true) {
  const starts: unknown[] = [];
  await page.route("**/v1/auth/me", route => route.fulfill({ status: 401, json: {} }));
  await page.route("**/v1/auth/craft", route => route.fulfill({ json: { enabled } }));
  await page.route("**/v1/auth/craft/start", route => {
    const request = route.request().postDataJSON();
    starts.push(request);
    const url = new URL(authorizationUrl);
    if (request.intent === "register") url.searchParams.set("prompt", "create");
    if (request.reauthenticate || request.verify_email) url.searchParams.set("prompt", "login");
    return enabled ? route.fulfill({ json: { authorization_url: url.href } })
      : route.fulfill({ status: 503, json: {} });
  });
  await page.route("https://auth.craft.test/**", route => route.fulfill({ body: "Craft sign-in" }));
  return starts;
}

async function expectHandoff(page: Page, starts: unknown[], prompt?: "login" | "create") {
  const expected = new URL(authorizationUrl);
  if (prompt) expected.searchParams.set("prompt", prompt);
  await expect(page).toHaveURL(expected.href);
  const action = prompt === "create" ? { intent: "register" } : prompt === "login" ? { reauthenticate: true } : {};
  expect(starts).toEqual([{ return_to: returnTo, link: false, ...action }]);
}

for (const entry of ["/login", "/signup"]) {
  test(`${entry} takes the visitor directly to the matching Craft ID form`, async ({ page }) => {
    const starts = await mockIdentity(page);
    const availability: string[] = [];
    page.on("request", request => {
      if (new URL(request.url()).pathname === "/v1/auth/craft") availability.push(request.url());
    });
    await page.goto(`${entry}?${redirectQuery}`);
    await expectHandoff(page, starts, entry === "/signup" ? "create" : undefined);
    expect(availability).toEqual([]);
  });
}

test("retrying cancelled registration stays on the shared registration path", async ({ page }) => {
  const starts = await mockIdentity(page);
  await page.goto(`/signup?artcraft=cancelled&${redirectQuery}`);
  await expect(page.getByRole("alert")).toBeVisible();
  expect(starts).toEqual([]);
  await page.getByRole("button", { name: "Try again" }).click();
  await expectHandoff(page, starts, "create");
});

test("a Craft Auth signup opens registration with the requested destination and exposes recovery after cancellation", async ({ page }) => {
  const starts = await mockIdentity(page);
  await page.route("**/v1/auth/craft", route => route.fulfill({
    json: { enabled: true, legacy_sign_in: false, enterprise_sso: false,
      legacy_github_proof: false, legacy_google_proof: false },
  }));
  await page.goto(`/signup?${redirectQuery}`);
  await expectHandoff(page, starts, "create");

  await page.goto(`/login?craft=cancelled&${redirectQuery}`);
  await expect(page.getByRole("status").filter({ hasText: "Craft ID sign-in was cancelled." })).toBeVisible();
  await expect(page.getByRole("button", { name: "Connect an existing TokenCraft account" })).toBeVisible();
  await expect(page.getByLabel("Password", { exact: true })).toHaveCount(0);
  expect(starts).toHaveLength(1);
});

for (const { outcome, destination, invitation } of [
  { outcome: "network failure", destination: "/join?code=7F3K-QT9M", invitation: "7F3K-QT9M" },
  { outcome: "expired attempt", destination: returnTo, invitation: undefined },
] as const) {
  test(`interrupted Craft Auth profile setup starts fresh sign-in after ${outcome}`, async ({ page }) => {
    const starts = await mockIdentity(page);
    await page.route("**/v1/auth/craft", route => route.fulfill({
      json: { enabled: true, legacy_sign_in: false, enterprise_sso: false,
        legacy_github_proof: false, legacy_google_proof: false },
    }));
    const attempts: unknown[] = [];
    await page.route("**/v1/auth/craft/provision", route => {
      attempts.push(route.request().postDataJSON());
      return invitation ? route.abort() : route.fulfill({ status: 401, json: {} });
    });
    const query = new URLSearchParams({ craft: invitation ? "join" : "create", attempt: "fixture-attempt", redirect_to: destination });
    await page.goto(`/login?${query}`);
    await page.getByRole("button", { name: invitation ? "Create profile and join" : "Create TokenCraft profile" }).click();
    await expect(page.getByRole("alert")).toContainText("Sign in again with the same Craft ID");
    await page.getByRole("button", { name: "Sign in again", exact: true }).click();
    await expect(page).toHaveURL(authorizationUrl);
    expect(attempts).toEqual([{ confirmed: true, attempt: "fixture-attempt" }]);
    expect(starts).toEqual([{ action: "sign_in", return_to: destination, ...(invitation ? { invitation } : {}) }]);
  });
}

test("a slow handoff does not show an interstitial", async ({ page }) => {
  const starts = await mockIdentity(page);
  const { promise: release, resolve } = Promise.withResolvers<void>();
  await page.route("**/v1/auth/craft/start", async route => {
    await release;
    await route.fallback();
  });
  const request = page.waitForRequest("**/v1/auth/craft/start");
  await page.goto(`/login?${redirectQuery}`);
  await request;
  try {
    await expect(page.getByRole("heading", { name: "Sign in to TokenCraft" })).toHaveCount(0);
    await expect(page.getByText("Opening Craft ID", { exact: false })).toHaveCount(0);
  } finally {
    resolve();
  }
  await expectHandoff(page, starts);
});

test("Back from shared sign-in returns to the page that opened it", async ({ page }) => {
  const starts = await mockIdentity(page);
  await page.goto("/");
  await page.getByRole("link", { name: "Sign in", exact: true }).click();
  await expect(page).toHaveURL(authorizationUrl);
  expect(starts).toEqual([{ return_to: "/connect", link: false }]);

  await page.goBack();
  await expect(page.getByRole("link", { name: "Sign in", exact: true })).toBeVisible();
  await expect(page).toHaveURL("/");
});

for (const { button, prompt } of [
  { button: "Try another sign-in method", prompt: "login" },
  { button: "Register a Craft account", prompt: "create" },
] as const) {
  test(`a cancelled sign-in waits for ${button}`, async ({ page }) => {
    const starts = await mockIdentity(page);
    await page.goto(`/login?artcraft=cancelled&${redirectQuery}`);
    await expect(page.getByRole("alert")).toContainText("Craft ID sign-in was cancelled.");
    expect(starts).toEqual([]);

    await page.getByRole("button", { name: button }).click();
    await expectHandoff(page, starts, prompt);
  });
}

test("a matching original TokenCraft account reaches its recovery form", async ({ page }) => {
  const starts = await mockIdentity(page);
  await page.goto(`/login?artcraft=link_required&${redirectQuery}`);
  await expect(page.getByRole("alert")).toContainText("Sign in with your existing TokenCraft method");
  await expect(page.getByLabel("Password", { exact: true })).toBeVisible();
  expect(starts).toEqual([]);
});

test("the local signup form stays available when shared sign-in is disabled", async ({ page }) => {
  const starts = await mockIdentity(page, false);
  await page.goto(`/signup?${redirectQuery}`);
  await expect(page.getByLabel("Password", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Create account" })).toBeVisible();
  expect(starts).toEqual([{ return_to: returnTo, link: false, intent: "register" }]);
});

test("a Craft ID user with an unverified email reaches onboarding and can start verification", async ({ page }) => {
  const starts = await mockIdentity(page);
  const email = "new-craft@example.test";
  await page.route("**/v1/auth/me", route => route.fulfill({
    json: {
      session_id: "session-fixture",
      user: { id: "user-fixture", email, display_name: null, email_verified: false, is_staff: false, has_password: false },
      sso_providers: ["artcraft"],
    },
  }));
  await page.route("**/v1/accounts", route => route.fulfill({ json: { accounts: [] } }));

  await page.goto(returnTo);
  await expect(page.getByRole("heading", { name: "Get your API key" })).toBeVisible();
  await expect(page.getByText(/fixture requests incur no charges/i)).toHaveCount(0);
  await expect(page.getByText(`Confirm ${email}.`)).toBeVisible();
  await page.getByRole("button", { name: "Verify with Craft ID" }).click();
  await expect(page).toHaveURL(authorizationUrl + "&prompt=login");
  expect(starts).toEqual([{ return_to: returnTo, link: false, verify_email: true }]);
});

test("hosted homepage checks once and returns guests without an interactive login", async ({ page }) => {
  const starts: unknown[] = [];
  await page.route("**/v1/auth/me", route => route.fulfill({ status: 401, json: {} }));
  await page.route("**/v1/auth/craft", route => route.fulfill({ json: { enabled: true, legacy_sign_in: false } }));
  await page.route("**/v1/auth/craft/start", route => {
    starts.push(route.request().postDataJSON());
    return route.fulfill({ json: { authorization_url: authorizationUrl + "&prompt=none" } });
  });
  const home = new URL("/", test.info().project.use.baseURL);
  const check = page.waitForRequest("https://auth.craft.test/**");
  await page.route("https://auth.craft.test/**", route =>
    route.fulfill({ status: 302, headers: { Location: home.href + "?craft=checked" } }));
  await page.goto("/", { waitUntil: "commit" });
  expect(new URL((await check).url()).searchParams.get("prompt")).toBe("none");
  await expect(page).toHaveURL(home.href);
  await expect(page.getByRole("link", { name: "Sign in" }).first()).toBeVisible();
  expect(starts).toEqual([{ action: "resume" }]);
  const retry = page.waitForRequest("https://auth.craft.test/**");
  await page.reload({ waitUntil: "commit" });
  expect(new URL((await retry).url()).searchParams.get("prompt")).toBe("none");
  await expect(page).toHaveURL(home.href);
  await expect(page.getByRole("link", { name: "Sign in" }).first()).toBeVisible();
  expect(starts).toEqual([{ action: "resume" }, { action: "resume" }]);
});

test("a reloaded homepage does not silently sign in after a targeted local sign-out", async ({ page }) => {
  let active = true;
  const starts = await mockIdentity(page);
  await page.route("**/v1/auth/craft", route => route.fulfill({ json: { enabled: true, legacy_sign_in: false } }));
  await page.route("**/v1/auth/me", route => active ? route.fulfill({ json: {
    user: { id: "fixture-user", email: "studio@example.test", email_verified: true },
    session_id: "fixture-session", sso_providers: [], account_manager_url: "https://auth.craft.test/realms/artcraft/account/credentials",
  } }) : route.fulfill({ status: 401, json: {} }));
  await page.route("**/v1/auth/sessions/fixture-session", route => {
    expect(route.request().method()).toBe("DELETE");
    active = false;
    return route.fulfill({ status: 401, json: {} });
  });
  await page.goto("/");
  await page.reload();
  await page.getByRole("button", { name: "Account menu for Craft ID" }).click();
  await expect(page.getByText("s…@example.test")).toBeVisible();
  await page.getByRole("menuitem", { name: "Sign out of TokenCraft" }).click();
  await expect(page.getByText("Signed out of TokenCraft.")).toBeVisible();
  expect(await page.evaluate(() => Number(localStorage.getItem("tokencraft:local-sign-out")) > Date.now())).toBe(true);
  await page.reload();
  await expect(page.getByRole("link", { name: "Sign in" }).first()).toBeVisible();
  expect(starts).toEqual([]);
});

test("a late session read cannot undo a newer sign-out in another tab", async ({ page }) => {
  const starts = await mockIdentity(page);
  await page.route("**/v1/auth/craft", route => route.fulfill({ json: { enabled: true, legacy_sign_in: false } }));
  let signedIn = true;
  let delay = true;
  await page.route("**/v1/auth/me", async route => {
    if (!signedIn) return route.fulfill({ status: 401, json: {} });
    if (delay) {
      // Model the local write before the other tab's broadcast arrives.
      await page.evaluate(() => localStorage.setItem("tokencraft:local-sign-out", String(Date.now() + 60_000)));
    }
    return route.fulfill({ json: {
      user: { id: "fixture-user", email: "studio@example.test", email_verified: true },
      session_id: "fixture-session", sso_providers: [], account_manager_url: "https://auth.craft.test/realms/artcraft/account/credentials",
    } });
  });
  await page.goto("/");
  await expect(page.getByRole("button", { name: "Account menu for Craft ID" })).toBeVisible();
  signedIn = false;
  await page.reload();
  await expect(page.getByRole("link", { name: "Sign in" }).first()).toBeVisible();
  expect(starts).toEqual([]);

  // A deliberate subsequent sign-in allows silent visits again.
  signedIn = true;
  delay = false;
  await page.goto("/?craft=checked");
  await expect(page.getByRole("button", { name: "Account menu for Craft ID" })).toBeVisible();
  signedIn = false;
  const resumed = page.waitForRequest("**/v1/auth/craft/start");
  await page.reload();
  expect((await resumed).postDataJSON()).toEqual({ action: "resume" });
});
