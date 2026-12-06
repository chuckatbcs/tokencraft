import { expect, test } from "@playwright/test";

const endpoint = (url: URL) => url.pathname === "/v1/catalog/releases";
const observed_at = "2026-12-04T19:15:00Z";
const latest = { sequence: 15, observed_at };
const newModel = "public-coding-assistant-release-with-a-long-canonical-model-id";
const rss_path = "/v1/catalog/releases.rss";
const retirements = (url: URL) => url.pathname === "/v1/catalog/retirements";

test.beforeEach(async ({ page }) => {
  await page.route(retirements, (route) => route.fulfill({
    json: { catalog_revision: "fixture", checked_at: observed_at, retirements: [] },
  }));
});

test("model retirement notices show UTC cutoffs, alias impact, and visible replacements", async ({ page, context }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.route(endpoint, (route) => route.fulfill({ json: { enabled: false, latest: null, releases: [], next_before: null } }));
  await page.route(retirements, (route) => {
    expect(route.request().headers()["authorization"]).toBeUndefined();
    expect(route.request().headers()["cookie"]).toBeUndefined();
    return route.fulfill({ json: { catalog_revision: "fixture", checked_at: observed_at, retirements: [
      { model: "old-model", retire_at: "2026-11-04T13:15:00Z", retired: true, aliases: [] },
      { model: "upcoming-model", retire_at: "2026-12-30T13:15:00Z", retired: false, aliases: ["stable-alias"], replacement_model: newModel },
    ] } });
  });
  await page.goto("/models/releases");
  const schedule = page.getByRole("region", { name: "Model retirement schedule" });
  await expect(schedule).toBeVisible();
  const expired = schedule.getByRole("listitem").filter({ hasText: "old-model" });
  const upcoming = schedule.getByRole("listitem").filter({ hasText: "upcoming-model" });
  await expect(expired).toContainText("Retired");
  await expect(expired.getByText("Suggested replacement")).toHaveCount(0);
  await expect(upcoming).toContainText("Retires");
  await expect(upcoming).toContainText("stable-alias");
  await expect(upcoming.locator("time")).toHaveAttribute("datetime", "2026-12-30T13:15:00Z");
  await upcoming.getByRole("button", { name: `Copy model ID ${newModel}` }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(newModel);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("model releases shows the exact public changes and lets visitors pin a promoted model", async ({ page, context }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  let reads = 0;
  await page.route(endpoint, (route) => {
    reads += 1;
    const before = new URL(route.request().url()).searchParams.get("before");
    expect(route.request().headers()["authorization"]).toBeUndefined();
    if (before === "15") {
      return route.fulfill({ json: { enabled: true, latest, next_before: null, releases: [{
        sequence: 12, previous_sequence: 11, observed_at, added_models: ["public-legacy"],
        retired_models: [], alias_promotions: [],
      }] } });
    }
    expect(before).toBeNull();
    return route.fulfill({ json: { enabled: true, latest, next_before: 15, rss_path, releases: [{
      sequence: 15, previous_sequence: 14, observed_at,
      added_models: [newModel], retired_models: ["public-retired"],
      alias_promotions: [{ alias: "public-latest", previous_model: "public-prior", model: newModel }],
    }] } });
  });
  await page.goto("/models");
  await page.getByRole("link", { name: "Model releases" }).click();
  await expect(page.getByRole("heading", { name: "Model releases" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Release 15", exact: true })).toBeVisible();
  const alias = page.getByRole("region", { name: "Alias promotions" });
  for (const value of ["public-latest", "public-prior", newModel]) {
    await expect(alias.getByText(value, { exact: true })).toBeVisible();
  }
  await alias.getByRole("button", { name: `Copy model ID ${newModel}` }).click();
  await expect(alias.getByRole("status")).toHaveText("Model ID copied.");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(newModel);
  const feedUrl = new URL(rss_path, page.url()).href;
  await expect(page.getByRole("link", { name: "RSS feed", exact: true })).toHaveAttribute("href", feedUrl);
  await page.getByRole("button", { name: "Copy RSS feed URL" }).click();
  await expect(page.getByRole("status").filter({ hasText: "RSS feed URL copied." })).toHaveCount(1);
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(feedUrl);
  await expect(page.getByRole("region", { name: "Added models" }).getByText(newModel)).toBeVisible();
  await expect(page.getByRole("region", { name: "Retired models" }).getByText("public-retired")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);

  await page.getByRole("link", { name: "Earlier releases" }).click();
  await expect(page).toHaveURL(/\/models\/releases\?before=15$/);
  await expect(page.getByRole("heading", { name: "Release 12", exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Release 15", exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Earlier releases" })).toHaveCount(0);
  await page.getByRole("link", { name: "Latest releases" }).click();
  await expect(page.getByRole("heading", { name: "Release 15", exact: true })).toBeVisible();
  expect(reads).toBe(3);
});

test("model releases retries a busy read and treats the first observation as the baseline", async ({ page }) => {
  let retries = 0;
  await page.route(endpoint, (route) => {
    retries += 1;
    if (retries === 1) {
      return route.fulfill({ status: 503, json: { error: { message: "Catalog history is temporarily busy." } } });
    }
    if (retries === 2) {
      return route.fulfill({ json: { enabled: true, latest, next_before: null, releases: [{
        sequence: 14, previous_sequence: 13, observed_at: "invalid-clock",
        added_models: ["<invalid model>"], retired_models: [], alias_promotions: {},
      }] } });
    }
    return route.fulfill({ json: { enabled: true, latest, releases: [], next_before: null } });
  });
  await page.goto("/models/releases");
  await expect(page.getByRole("alert")).toContainText("Catalog history is temporarily busy.");
  await page.getByRole("button", { name: "Retry release history" }).click();
  await expect(page.getByRole("alert")).toContainText("The gateway returned an invalid release history.");
  await page.getByRole("button", { name: "Retry release history" }).click();
  await expect(page.getByText(/The catalog baseline is recorded/)).toBeVisible();
  await expect(page.getByRole("heading", { name: "Release 15", exact: true })).toHaveCount(0);
});

test("model releases describes an untracked catalog without showing fixture changes", async ({ page }) => {
  await page.route(endpoint, (route) => route.fulfill({
    json: { enabled: false, latest: null, releases: [], next_before: null },
  }));
  await page.goto("/models/releases");
  await expect(page.getByText("Release history is unavailable for this catalog.")).toBeVisible();
  await expect(page.getByRole("list", { name: "Catalog release history" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "RSS feed", exact: true })).toHaveCount(0);
});

test("a release item link focuses the exact historical release after the read finishes", async ({ page }) => {
  await page.route(endpoint, (route) => {
    expect(new URL(route.request().url()).searchParams.get("before")).toBe("13");
    return route.fulfill({ json: { enabled: true, latest, next_before: null, rss_path, releases: [{
      sequence: 12, previous_sequence: 11, observed_at, added_models: ["public-legacy"],
      retired_models: [], alias_promotions: [],
    }] } });
  });
  await page.goto("/models/releases?before=13#catalog-release-12");
  await expect(page.getByRole("heading", { name: "Release 12", exact: true })).toBeFocused();
});

test("project retirement impact reads exact scope on demand and opens the vetted replacement", async ({ page }) => {
  const account = "acct_retirement";
  const project = "proj_retirement";
  const emptyProject = "proj_otherretirement";
  const model = "retiring-image-model";
  const replacement = "new-chat-model";
  const client = "customer.review";
  const path = "/v1/catalog/retirements/scoped";
  const projects = [
    { id: project, name: "Primary", is_default: true, role: "admin" },
    { id: emptyProject, name: "Other project", is_default: false, role: "admin" },
  ];
  const notice = { model, retire_at: "2026-12-24T00:00:00Z", retired: false, aliases: ["old-stable"], replacement_model: replacement };
  const impactReads: { project: string | null; client: string | null; range: string | null }[] = [];
  const modelEstimates: string[] = [];
  let replacementAvailable = true;
  await page.setViewportSize({ width: 360, height: 800 });
  await page.route("**/v1/**", route => route.fulfill({ status: 404, json: { error: { code: "not_found" } } }));
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: "fixture-retirement", email: "retirement@example.test", email_verified: true }, session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", route => route.fulfill({ json: {
    accounts: [{ account_id: account, business_name: "Retirement fixture", role: "owner" }],
  } }));
  await page.route("**/v1/projects?*", route => route.fulfill({ json: projects }));
  await page.route(url => url.pathname === path, route => {
    expect(new URL(route.request().url()).searchParams.get("account_id")).toBe(account);
    return route.fulfill({ json: { checked_at: observed_at, catalog_revision: "fixture", retirements: [notice] } });
  });
  await page.route(url => url.pathname === `${path}/${model}/impact`, route => {
    const url = new URL(route.request().url());
    const requestedProject = url.searchParams.get("project_id");
    const requestedClient = route.request().headers()["x-tokencraft-client-ref"] ?? null;
    const range = url.searchParams.get("range");
    expect(url.searchParams.get("account_id")).toBe(account);
    impactReads.push({ project: requestedProject, client: requestedClient, range });
    if (requestedProject === emptyProject) return route.fulfill({ status: 404, contentType: "text/plain", body: "Not found" });
    const requests = requestedClient ? 0 : 28;
    return route.fulfill({ json: {
      account_id: account, project_id: project, client_ref: requestedClient,
      catalog_revision: "fixture-current", retirement: { ...notice, aliases: ["current-stable"], ...requestedClient && { replacement_model: undefined } },
      range, from: range === "7d" ? "2026-11-28" : "2026-11-05", to: "2026-12-05", as_of: observed_at,
      requests, last_admitted_at: requests ? "2026-12-04T12:02:00Z" : null,
      send_authorized_requests: requests ? 19 : 0, last_send_authorized_at: requests ? "2026-12-04T12:03:00Z" : null,
      truncated: false,
    } });
  });
  await page.route("**/v1/catalog/models/scoped?*", route => route.fulfill({ json: {
    models: [
      { id: "unrelated-image", image: true, text: false, aspect_ratios: ["1:1"] },
      ...(replacementAvailable ? [{ id: replacement, text: true, image: false, aspect_ratios: [] }] : []),
    ],
  } }));
  await page.route("**/v1/quotes/scoped?*", route => {
    const requested = route.request().postDataJSON();
    modelEstimates.push(requested.model);
    expect(requested.workload.kind).toBe("text");
    return route.fulfill({ json: { input: requested, candidates: [] } });
  });

  const scoped = `/compare?view=project&account_id=${account}&project_id=${project}&catalog=retirements`;
  await page.goto(scoped);
  const schedule = page.getByRole("region", { name: "Model retirement schedule" });
  const open = schedule.getByText("Review project impact", { exact: true });
  await expect(open).toBeVisible();
  expect(impactReads).toHaveLength(0);
  await open.click();
  await expect(schedule.getByText("28", { exact: true })).toBeVisible();
  await expect(schedule.getByText("19", { exact: true })).toBeVisible();
  await expect(schedule.locator('time[datetime="2026-12-04T12:03:00Z"]')).toBeVisible();
  await expect(schedule.getByText("current-stable", { exact: true })).toBeVisible();
  const requests = schedule.getByRole("link", { name: "Open matching requests" });
  await expect(requests).toHaveAttribute("href", `/dashboard/${account}/requests?project_id=${project}&model=${model}&exact_model=true&from=2026-11-05&to=2026-12-05`);
  const vetted = schedule.getByRole("link", { name: "Compare reviewed replacement" });
  const vettedPath = await vetted.getAttribute("href");
  expect(vettedPath).toContain(`retirement_replacement=${replacement}`);

  const window = schedule.getByRole("combobox", { name: "Window" });
  await window.click();
  await page.getByRole("option", { name: "7 UTC days", exact: true }).click();
  await schedule.getByRole("textbox", { name: "Client reference" }).fill(client);
  await schedule.getByRole("button", { name: "Read impact", exact: true }).click();
  await expect(schedule.getByText("No matching requests in this window.")).toBeVisible();
  await expect(schedule.getByText("No reviewed replacement is visible in this scope.")).toBeVisible();
  await expect(vetted).toHaveCount(0);
  await expect(requests).toHaveCount(0);
  expect(impactReads).toEqual([{ project, client: null, range: "30d" }, { project, client, range: "7d" }]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);

  await page.getByRole("combobox", { name: "Project", exact: true }).click();
  await page.getByRole("option", { name: "Other project", exact: true }).click();
  await expect(schedule.getByText("No matching requests in this window.")).toHaveCount(0);
  expect(impactReads).toHaveLength(2);
  await open.click();
  await expect(schedule.getByRole("alert").filter({ hasText: "does not expose retirement impact evidence" })).toBeVisible();
  expect(impactReads[2]).toEqual({ project: emptyProject, client: null, range: "30d" });

  expect(vettedPath).not.toBeNull();
  await page.goto(vettedPath!);
  await expect(page.getByRole("heading", { name: "Provider offers by model" })).toBeVisible();
  await expect.poll(() => modelEstimates).toEqual([replacement]);
  replacementAvailable = false;
  await page.goto(vettedPath!);
  await expect(page.getByText(`The reviewed replacement ${replacement} is unavailable for comparison in this project.`)).toBeVisible();
  expect(modelEstimates).toEqual([replacement]);
});

test("project catalog watch persists settings, marks releases read and resets at a project switch", async ({ page }) => {
  const account = "acct_watch";
  const project = "proj_watch";
  const otherProject = "proj_otherwatch";
  const model = "fixture-current-watch-model";
  const channel = "reviewed-main";
  const watchPath = `/compare?view=project&catalog=watch&account_id=${account}&project_id=${project}`;
  const releases = [
    { sequence: 20, previous_sequence: 17, observed_at, added_models: [model], alias_promotions: [] },
    { sequence: 17, previous_sequence: 15, observed_at, added_models: [], alias_promotions: [{ alias: "reviewed-stable", model }] },
  ];
  type Settings = { revision: number; preferences: { added_models: boolean; alias_promotions: boolean }; read_through: number | null };
  let settings: Settings = { revision: 0, preferences: { added_models: true, alias_promotions: true }, read_through: null };
  const reads: URLSearchParams[] = [];
  const writes: unknown[] = [];
  await page.route("**/v1/**", route => route.fulfill({ status: 404, json: { error: { code: "not_found" } } }));
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: "fixture-catalog-watch", email: "fixture@example.test", email_verified: true }, session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", route => route.fulfill({ json: {
    accounts: [{ account_id: account, business_name: "Watch fixture", role: "member" }],
  } }));
  await page.route("**/v1/projects?*", route => route.fulfill({ json: [
    { id: project, name: "Primary", is_default: true, role: "developer", client_ref: null },
    { id: otherProject, name: "Side project", is_default: false, role: "developer", client_ref: null },
  ] }));
  await page.route(endpoint, route => route.fulfill({
    json: { enabled: false, latest: null, releases: [], next_before: null },
  }));
  await page.route(retirements, route => route.fulfill({
    json: { catalog_revision: "fixture", checked_at: observed_at, retirements: [] },
  }));
  await page.route(/\/v1\/projects\/[^/]+\/catalog-watch\?/, route => {
    const request = route.request();
    const url = new URL(request.url());
    const target = url.pathname.split("/")[3];
    expect(url.searchParams.get("account_id")).toBe(account);
    if (request.method() === "PUT") {
      const body = request.postDataJSON();
      expect(target).toBe(project);
      expect(body.channel).toBe(channel);
      writes.push(body);
      if (body.expected_revision === settings.revision) settings = {
        revision: settings.revision + 1, preferences: body.preferences, read_through: body.mark_read_through ?? settings.read_through,
      };
      // The first preference change is committed, but its response is lost.
      if (writes.length === 1) return route.abort("connectionreset");
      return route.fulfill({ json: { account_id: account, project_id: project, channel, settings } });
    }
    reads.push(url.searchParams);
    const belongs = target === project;
    const older = url.searchParams.get("before") !== null;
    return route.fulfill({ json: {
      status: belongs ? "ready" : "awaiting_publication",
      account_id: account, project_id: target, channel,
      latest: belongs ? { sequence: 20, observed_at, baseline: false } : null,
      settings: belongs ? settings : { revision: 0, preferences: { added_models: true, alias_promotions: true }, read_through: null },
      releases: belongs && !older ? releases.filter(release => settings.preferences.alias_promotions || release.alias_promotions.length === 0)
        .map(release => ({ ...release, unread: release.sequence > (settings.read_through ?? 0) })) : [],
      next_before: belongs && !older ? 17 : null,
    } });
  });
  await page.route("**/v1/catalog/models/scoped?*", route => route.fulfill({ json: {
    models: [{ id: "unrelated-text", text: true, image: false, aspect_ratios: [] }],
  } }));
  await page.setViewportSize({ width: 360, height: 800 });
  await page.goto("/models/releases");
  const link = page.getByRole("link", { name: "Open project catalog watch" });
  await expect(link).toBeVisible();
  expect(reads).toHaveLength(0);
  await link.click();
  const watch = page.getByRole("region", { name: "Project catalog watch" });
  await expect(watch.getByRole("heading", { name: "Release 20" })).toBeVisible();
  await expect(watch.getByText("reviewed-stable")).toBeVisible();
  await expect(watch.getByRole("link", { name: "Project model retirements" })).toHaveAttribute("href",
    new RegExp(`project_id=${project}.*catalog=retirements`));
  const nextModel = await watch.getByRole("region", { name: "New models in release 20" }).getByRole("link", { name: model }).getAttribute("href");
  expect(nextModel).toContain(`watch_model=${model}`);
  expect(writes).toHaveLength(0);

  await watch.getByRole("checkbox", { name: "Alias moves" }).click();
  await watch.getByRole("button", { name: "Save watch preferences" }).click();
  await expect(watch.getByRole("alert").filter({ hasText: "could not be confirmed" })).toBeVisible();
  await watch.getByRole("button", { name: "Retry original update" }).click();
  await expect(watch.getByText("Watch preferences saved.")).toBeVisible();
  expect(writes[1]).toEqual(writes[0]);
  await expect(watch.getByText("reviewed-stable")).toHaveCount(0);
  await watch.getByRole("button", { name: "Mark read through latest" }).click();
  await expect(watch.getByText("Marked read through release 20.")).toBeVisible();
  await expect(watch.getByText("Unread", { exact: true })).toHaveCount(0);
  await watch.getByRole("button", { name: "Older releases" }).click();
  await expect(watch.getByText("No project-visible changes on this page.")).toBeVisible();
  expect(reads.at(-1)?.get("before")).toBe("17");
  await watch.getByRole("button", { name: "Newer releases" }).click();
  await expect(watch.getByRole("heading", { name: "Release 20" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  await page.goto(watchPath);
  await expect(watch.getByRole("checkbox", { name: "Alias moves" })).not.toBeChecked();
  await expect(watch.getByText("Unread", { exact: true })).toHaveCount(0);

  await page.getByRole("combobox", { name: "Project", exact: true }).click();
  await page.getByRole("option", { name: "Side project", exact: true }).click();
  await expect(watch.getByText("Waiting for the active reviewed catalog release to be observed.")).toBeVisible();
  await expect(watch.getByRole("heading", { name: "Release 20" })).toHaveCount(0);
  await page.goto(nextModel!);
  await expect(page.getByText(`The watched model ${model} is unavailable for comparison in this project.`)).toBeVisible();
});
