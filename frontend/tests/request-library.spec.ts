import { expect, test, type Page } from "@playwright/test";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const account = "acct_library";
const project = "proj_library";
const history = `/dashboard/${account}/requests`;
const library = `${history}/library?project_id=${project}`;
const created = "2025-01-01T12:00:00Z";
const future = "2099-01-01T12:00:00Z";

function resultRow(id: string, model: string, expiresAt: string | null) {
  return { id, model, created_at: created, status: "succeeded", provider: "fal",
    upstream: { result_expires_at: expiresAt }, mock_result: null };
}

async function mockProject(page: Page, role: string, client: string | null = null) {
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: "fixture-user", email: "library@example.test", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", route => route.fulfill({ json: {
    accounts: [{ account_id: account, business_name: "Library fixture", role: "member" }],
  } }));
  await page.route("**/v1/projects?*", route => route.fulfill({ json: [
    { id: project, name: "Default", is_default: true, role, client_ref: client },
  ] }));
}

test("Requests Library opens scoped results and paginates into archived output", async ({ page }) => {
  const current = resultRow("req_current", "Live model", future);
  const archived = resultRow("req_archive", "Archived model", created);
  const sourceUrl = "https://grounded.example.test/archive";
  let sourceVisits = 0;
  await page.context().route(sourceUrl, (route) => {
    sourceVisits += 1;
    expect(route.request().headers().referer).toBeUndefined();
    return route.fulfill({ contentType: "text/html", body: "<title>Synthetic external source</title>" });
  });
  await mockProject(page, "client_viewer", "client-fixture");
  await page.route("**/v1/model-requests?*", route => {
    const params = new URL(route.request().url()).searchParams;
    if (!params.has("status")) return route.fulfill({ json: { requests: [], next_after: null } });
    expect(params.get("status")).toBe("succeeded");
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    expect(params.get("client_ref")).toBe("client-fixture");
    return route.fulfill({ json: params.has("after")
      ? { requests: [archived], next_after: null }
      : { requests: [current, { ...current, id: "req_removed", model: "Removed result", content_removed_at: created }], next_after: current.id } });
  });
  await page.route("**/v1/model-requests/req_current/result?*", route => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    return route.fulfill({ json: { expires_at: future, result: {
      text: "🚀 Fresh synthetic output",
      citations: [
        { url: sourceUrl, title: "Orbital archive", start_index: 2, end_index: 7 },
        { url: "javascript:alert(1)", title: "Unsafe source", start_index: 2, end_index: 7 },
        { url: sourceUrl, title: "Invalid range", start_index: 0, end_index: 40 },
      ],
    } } });
  });
  await page.route("**/v1/requests/req_archive/content?*", route => route.fulfill({ json: {
    phase: "archived", media: false, archive_at: created, expires_at: future,
  } }));
  await page.route("**/v1/requests/req_archive/content/retrieve?*", route => route.fulfill({ json: {
    phase: "archived", archive_at: created, expires_at: future,
    result: { text: "Archived synthetic output", citations: [
      { url: sourceUrl, title: "Archived source", start_index: 0, end_index: 8 },
    ] }, input: { prompt: "Archived prompt" },
  } }));

  await page.goto(`${history}?project_id=${project}`);
  const tab = page.getByRole("navigation", { name: "Requests navigation" }).getByRole("link", { name: "Library" });
  await tab.click();
  await expect(page).toHaveURL(library);
  await expect(tab).toHaveAttribute("aria-current", "page");
  const removed = page.getByRole("button", { name: /Removed result/ });
  await expect(removed).toContainText("Output unavailable");
  await removed.click();
  await expect(page.getByText("The saved output expired or was removed.")).toBeVisible();
  await page.getByRole("button", { name: /Live model/ }).click();
  await expect(page.getByText("Fresh synthetic output")).toBeVisible();
  const sources = page.getByRole("region", { name: "Provider sources" });
  const source = sources.getByRole("link", { name: "Orbital archive" });
  await expect(source).toHaveAttribute("href", sourceUrl);
  await expect(source).toHaveAttribute("rel", "noopener noreferrer");
  await expect(sources.getByText("Fresh", { exact: true })).toBeVisible();
  await expect(sources.getByRole("link")).toHaveCount(1);
  expect(sourceVisits).toBe(0);
  const [sourcePage] = await Promise.all([page.waitForEvent("popup"), source.click()]);
  await expect(sourcePage).toHaveTitle("Synthetic external source");
  await sourcePage.close();
  expect(sourceVisits).toBe(1);
  await expect(page.getByRole("link", { name: "View request" })).toHaveAttribute("href", `${history}?project_id=${project}&request_id=req_current`);

  await page.getByRole("button", { name: "Older", exact: true }).click();
  await expect(page.getByText("Page 2", { exact: true })).toBeVisible();
  await expect(page.getByText("Fresh synthetic output")).toHaveCount(0);
  await page.getByRole("button", { name: /Archived model/ }).click();
  await page.getByRole("button", { name: "Retrieve archived output" }).click();
  await expect(sources.getByRole("link", { name: "Archived source" })).toBeVisible();
  await expect(page.getByText("Archived synthetic output")).toBeVisible();
  await expect(page.getByText("Archived prompt")).toHaveCount(0);
});

test("Library displays provider timestamp ranges for live and archived transcripts", async ({ page }) => {
  await mockProject(page, "admin");
  const live = resultRow("req_recording", "Current recording", future);
  const archived = resultRow("req_oldrecording", "Archived recording", created);
  const transcription = {
    type: "transcription", text: "The recording is ready.", language: "english", duration: 2.5,
    segments: [{ start: 0.125, end: 2.25, text: "The recording is ready." }],
    words: [{ start: 0.625, end: 1.375, word: "recording" }],
  };
  await page.route("**/v1/model-requests?*", (route) => route.fulfill({ json: { requests: [live, archived], next_after: null } }));
  await page.route("**/v1/model-requests/req_recording/result?*", (route) => {
    const scope = new URL(route.request().url()).searchParams;
    expect(scope.get("account_id")).toBe(account);
    expect(scope.get("project_id")).toBe(project);
    return route.fulfill({ json: { expires_at: future, result: { inference: transcription } } });
  });
  const archive = { phase: "archived", archive_at: created, expires_at: future, media: true };
  await page.route("**/v1/requests/req_oldrecording/content?*", (route) => route.fulfill({ json: archive }));
  await page.route("**/v1/requests/req_oldrecording/content/retrieve?*", (route) => route.fulfill({ json: {
    ...archive, result: { inference: { ...transcription, text: "Archived recording says hello." } },
  } }));

  await page.goto(library);
  await page.getByRole("button", { name: /Current recording/ }).click();
  await expect(page.getByLabel("Transcript text")).toHaveText(transcription.text);
  await expect(page.getByText("Provider language")).toBeVisible();
  await expect(page.getByText("0:02.500", { exact: true })).toBeVisible();
  await page.getByText("Segment timestamps", { exact: false }).click();
  await expect(page.getByText("0:00.125 – 0:02.250")).toBeVisible();
  await page.getByText("Word timestamps", { exact: false }).click();
  await expect(page.getByText("0:00.625 – 0:01.375")).toBeVisible();

  await page.getByRole("button", { name: /Archived recording/ }).click();
  await expect(page.getByLabel("Transcript text")).toHaveCount(0);
  await page.getByRole("button", { name: "Retrieve archived output" }).click();
  await expect(page.getByLabel("Transcript text")).toHaveText("Archived recording says hello.");
  await page.getByText("Word timestamps", { exact: false }).click();
  await expect(page.getByText("0:00.625 – 0:01.375")).toBeVisible();
});

test("billing viewers cannot load Library results through a direct link", async ({ page }) => {
  await mockProject(page, "billing_viewer");
  const reads: string[] = [];
  await page.route("**/v1/model-requests?*", route => {
    reads.push(route.request().url());
    return route.fulfill({ json: { requests: [], next_after: null } });
  });
  await page.goto(library);
  await expect(page.getByText("Your billing viewer role can read usage for this project.")).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Requests navigation" }).getByRole("link", { name: "Library" })).toHaveCount(0);
  expect(reads).toEqual([]);
});

test("Library verifies scoped image previews and downloads", async ({ page }) => {
  await mockProject(page, "admin");
  const image = {
    ...resultRow("req_image", "Image model", future),
    applied_output: { format: "png", dimensions: { width: 1024, height: 768 } },
    upstream: { result_expires_at: future, input_tokens: 128, output_tokens: 0, reported_usd_nanos: "25000000" },
    app_ref: "image-studio",
  };
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZ1sAAAAASUVORK5CYII=", "base64");
  const sha256 = createHash("sha256").update(png).digest("hex");
  await page.route("**/v1/model-requests?*", route => route.fulfill({ json: { requests: [image], next_after: null } }));
  let resultReads = 0;
  await page.route("**/v1/model-requests/req_image/result?*", route => {
    resultReads += 1;
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    return route.fulfill({ json: {
      expires_at: future, result: { images: [{ width: 1, height: 1, content_type: "image/png",
        artifact: { slot: 0, byte_length: png.length, sha256 } }] },
    } });
  });
  await page.route("**/v1/model-requests/req_image/artifacts/0?*", route => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    return route.fulfill({ contentType: "image/png", body: png, headers: { "X-TokenCraft-Content-Sha256": sha256 } });
  });

  await page.goto(library);
  await expect(page.getByRole("navigation", { name: "Requests navigation" }).getByRole("link", { name: "Exports" })).toBeVisible();
  const grid = page.getByRole("button", { name: "Grid", exact: true });
  const list = page.getByRole("button", { name: "List", exact: true });
  const results = page.getByRole("list", { name: "Generated results" });
  const thumbnail = results.getByRole("img", { name: "Output preview for Image model" });
  await expect(grid).toHaveAttribute("aria-pressed", "true");
  await expect(results).toHaveCSS("display", "grid");
  await expect(thumbnail).toHaveJSProperty("naturalWidth", 1);
  await expect(results.getByText("PNG · 1024 × 768 px")).toBeVisible();
  await expect(results.getByText("128 in · 0 out")).toBeVisible();
  await expect(results.getByText("Provider reported", { exact: true })).toBeVisible();
  await expect(results.getByText("$0.025")).toBeVisible();
  await expect(results.getByText("image-studio", { exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Provider result" })).toHaveCount(0);

  await list.click();
  await expect(list).toHaveAttribute("aria-pressed", "true");
  await expect(results).toHaveCSS("display", "block");
  await expect(thumbnail).toBeVisible();
  expect(resultReads).toBe(1);
  await expect(page).toHaveURL(`${library}&layout=list`);
  await page.reload();
  await expect(list).toHaveAttribute("aria-pressed", "true");
  await expect(thumbnail).toHaveJSProperty("naturalWidth", 1);
  await page.setViewportSize({ width: 320, height: 800 });
  expect(await results.evaluate((element) => element.scrollWidth)).toBeLessThanOrEqual(320);
  await page.setViewportSize({ width: 1280, height: 720 });
  await grid.click();
  await expect(results).toHaveCSS("display", "grid");
  await page.getByRole("button", { name: /Image model/ }).click();
  const preview = page.getByRole("img", { name: "Generated image 1" });
  await expect(preview).toBeVisible();
  await expect(preview).toHaveJSProperty("naturalWidth", 1);
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download image 1" }).click();
  expect((await downloading).suggestedFilename()).toBe("tokencraft-image.png");
});

test("Library drops its thumbnail at the result deadline and skips removed output", async ({ page }) => {
  await page.clock.install({ time: new Date("2025-01-02T12:00:00Z") });
  await mockProject(page, "admin");
  const image = resultRow("req_image", "Image model", future);
  const gone = { ...image, id: "req_gone", model: "Removed result", content_removed_at: created };
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZ1sAAAAASUVORK5CYII=", "base64");
  const sha256 = createHash("sha256").update(png).digest("hex");
  await page.route("**/v1/model-requests?*", route => route.fulfill({ json: { requests: [image, gone], next_after: null } }));
  const reads: string[] = [];
  await page.route("**/v1/model-requests/*/result?*", route => {
    reads.push(new URL(route.request().url()).pathname);
    return route.fulfill({ json: {
      expires_at: "2025-01-02T12:01:00Z", result: { images: [{ width: 1, height: 1, content_type: "image/png",
        artifact: { slot: 0, byte_length: png.length, sha256 } }] },
    } });
  });
  await page.route("**/v1/model-requests/req_image/artifacts/0?*", route => route.fulfill({
    contentType: "image/png", body: png, headers: { "X-TokenCraft-Content-Sha256": sha256 },
  }));

  await page.goto(library);
  const thumbnail = page.getByRole("img", { name: "Output preview for Image model" });
  await expect(thumbnail).toHaveJSProperty("naturalWidth", 1);
  await expect(page.getByRole("button", { name: /Removed result/ })).toContainText("Output unavailable");
  await page.clock.fastForward(61_000);
  await expect(thumbnail).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Image model/ })).toBeVisible();
  expect(reads).toEqual(["/v1/model-requests/req_image/result"]);
});

test("Library can retry a list error and show an empty project", async ({ page }) => {
  await mockProject(page, "admin");
  let retry = false;
  await page.route("**/v1/model-requests?*", route => retry
    ? route.fulfill({ json: { requests: [], next_after: null } })
    : route.fulfill({ status: 503, json: { error: { code: "unavailable", message: "Library temporarily unavailable" } } }));

  await page.goto(library);
  await expect(page.getByRole("alert").filter({ hasText: "Library temporarily unavailable" })).toBeVisible();
  retry = true;
  await page.getByRole("button", { name: "Retry history" }).click();
  await expect(page.getByText("No generated results to show.")).toBeVisible();
});

test("History drills from a UTC day into request costs, events, timing samples, and retained images", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 850 });
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await mockProject(page, "admin");
  const subject = {
    ...resultRow("req_image_run", "Synthetic Recraft", future),
    client_ref: null, cost_state: "supplier_settled", chat_options: {},
    estimated_usd_nanos: 24_000_000,
    correlation: { trace_id: "4".repeat(32), caller_trace_id: "1".repeat(32) },
    upstream: { result_expires_at: future, reported_usd_nanos: "22000000", input_tokens: null, output_tokens: null },
    supplier_settlement: { revision: 2, amount_usd_nanos: "0", recorded_at: created },
  };
  const prior = { ...subject, id: "req_prior", created_at: "2024-12-31T12:00:00Z" };
  const failed = { ...subject, id: "req_failed", status: "failed", estimated_usd_nanos: null, upstream: null, supplier_settlement: null };
  const asset = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZ1sAAAAASUVORK5CYII=", "base64");
  const sha256 = createHash("sha256").update(asset).digest("hex");
  const checkScope = (url: string) => {
    const params = new URL(url).searchParams;
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    return params;
  };
  await page.route("**/v1/model-requests?*", route => {
    const params = checkScope(route.request().url());
    return route.fulfill({ json: { requests: params.has("from") ? [subject, failed] : [subject, failed, prior], next_after: null } });
  });
  await page.route("**/v1/requests/histogram?*", route => {
    const params = checkScope(route.request().url());
    const days = params.has("from") ? ["2025-01-01"] : [
      "2024-12-26", "2024-12-27", "2024-12-28", "2024-12-29", "2024-12-30", "2024-12-31", "2025-01-01",
    ];
    return route.fulfill({ json: { project_id: project, client_ref: null, from: days[0], to: "2025-01-02",
      total: params.has("from") ? 2 : 3, buckets: days.map((day) => {
        const succeeded = day >= "2024-12-31" ? 1 : 0;
        const failed = day === "2025-01-01" ? 1 : 0;
        return { day, total: succeeded + failed, succeeded, failed, canceled: 0, queued: 0, running: 0, awaiting_reconciliation: 0 };
      }) } });
  });
  await page.route("**/v1/model-requests/req_*?*", route => route.fulfill({ json: route.request().url().includes(prior.id) ? prior : subject }));
  const dispatch = "2025-01-01T12:00:00.200Z";
  const observed = "2025-01-01T12:00:03.700Z";
  const completed = "2025-01-01T12:00:04.000Z";
  const completion = { at: completed, code: "provider.completed", message: "Worker recorded provider completion.", severity: "ok" };
  const warning = { at: dispatch, code: "provider.rate_limited", message: "Provider asked the gateway to retry.", severity: "warning" };
  const steps = [
    { id: "queue", name: "Gateway queue", component: "scheduler", started_at: created, ended_at: dispatch, kind: "interval", logs: [] },
    { id: "provider", name: "Provider window", component: "connector", started_at: dispatch, ended_at: observed, kind: "interval", logs: [warning] },
    { id: "artifact-publication", name: "Artifact publication", component: "artifact worker", started_at: observed, ended_at: completed, kind: "interval", logs: [completion] },
    { id: "outcome", name: "Request outcome", component: "gateway", started_at: completed, ended_at: null, kind: "point", logs: [completion] },
  ].map((step) => ({ ...step, parent_id: null, status: "Recorded", tone: "ok", attributes: [] }));
  await page.route("**/v1/requests/req_*/trace?*", route => {
    const id = new URL(route.request().url()).pathname.split("/")[3];
    return route.fulfill({ json: { revision: "fixture", observed_at: completed, analysis_available: false,
      evidence: { request_id: id, status: "succeeded", delivery_status: null, steps, coverage: [] } } });
  });
  const generation = { id: subject.id, account_id: account, project_id: project, status: "succeeded",
    route: { model: "Synthetic Recraft", provider: "fal" }, costs: { state: "supplier_settled", supplier_settled_usd_nanos: "0" } };
  await page.route(`**/v1/generations/${subject.id}?*`, route => {
    checkScope(route.request().url());
    return route.fulfill({ json: generation });
  });
  let baselineReads = 0;
  await page.route("**/v1/requests/req_*/trace/baseline?*", route => {
    checkScope(route.request().url());
    if (++baselineReads === 1) return route.fulfill({ status: 503, json: { error: { message: "Baseline temporarily unavailable" } } });
    const earlier = route.request().url().includes(prior.id);
    return route.fulfill({ json: { offer_id: "fixture-offer", request_ids: earlier ? [] : [prior.id],
      window_start: "2024-12-25T12:00:00Z", window_end: created,
      timings: [
        { metric: "elapsed", request_ms: 4000, median_ms: earlier ? null : 5000, samples: earlier ? 0 : 1 },
        { metric: "queue", request_ms: 200, median_ms: earlier ? null : 100, samples: earlier ? 0 : 1 },
        { metric: "publication", request_ms: 300, median_ms: null, samples: 0 },
      ] } });
  });
  await page.route("**/v1/requests/req_image_run/content?*", route => {
    const params = checkScope(route.request().url());
    const content = { phase: "available", media: true, archive_at: future, expires_at: future };
    return route.fulfill({ json: params.has("metadata_only") ? content : { ...content, result: { images: [{ width: 1, height: 1,
      content_type: "image/png", artifact: { slot: 0, byte_length: asset.length, sha256 } }] } } });
  });
  let artifactReads = 0;
  await page.route("**/v1/requests/req_image_run/artifacts/0?*", route => {
    checkScope(route.request().url());
    artifactReads++;
    return route.fulfill({ contentType: "image/png", body: asset, headers: { "X-TokenCraft-Content-Sha256": sha256 } });
  });

  await page.goto(`${history}?project_id=${project}`);
  await page.getByRole("button", { name: "Filter to 2025-01-01 UTC, 2 requests, 1 failed or unconfirmed" }).click();
  await expect(page).toHaveURL(/from=2025-01-01&to=2025-01-02/);
  const rows = page.getByRole("row").filter({ hasText: "Synthetic Recraft" });
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText("$0.000 · Supplier settled");
  await rows.first().getByRole("button", { name: /Synthetic Recraft/ }).click();
  const costs = page.getByLabel("Request cost lifecycle in USD");
  await expect(costs).toContainText("$0.022");
  await expect(costs).toContainText("Revision 2 · $0.024 below estimate");
  await expect(page.getByRole("group", { name: "Recorded lifecycle timings" })).toContainText("3.50 s");
  const downloading = page.waitForEvent("download");
  await page.getByRole("button", { name: "Download generation metadata" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe(`tokencraft-${subject.id}-generation.json`);
  expect(JSON.parse(await readFile((await download.path())!, "utf8"))).toEqual(generation);
  expect(baselineReads).toBe(0);
  expect(artifactReads).toBe(0);

  await page.getByRole("button", { name: "Output", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Output and provider usage" })).toBeFocused();
  await page.getByRole("button", { name: "Reveal media" }).click();
  await expect(page.getByRole("img", { name: "Generated image 1" })).toHaveJSProperty("naturalWidth", 1);
  expect(artifactReads).toBe(1);
  await page.getByRole("button", { name: "Hide media" }).click();
  await expect(page.getByRole("img", { name: "Generated image 1" })).toHaveCount(0);

  await page.getByText("Event log", { exact: false }).click();
  const events = page.locator(".tc-trace-events");
  await expect(events.getByText("2 of 2 events")).toBeVisible();
  await events.getByRole("combobox", { name: "Event severity" }).selectOption("Warning");
  await events.getByRole("searchbox", { name: "Search trace events" }).fill("connector rate_limited");
  await expect(events.getByText("1 of 2 events")).toBeVisible();
  await events.getByRole("button", { name: "Provider window" }).click();
  const evidence = page.getByRole("region", { name: "Step evidence" });
  await expect(evidence.getByRole("heading", { name: "Provider window" })).toBeFocused();
  await evidence.getByRole("button", { name: "Copy step link" }).click();
  await expect(evidence.getByRole("status")).toHaveText("Link copied");
  const stepUrl = new URL(await page.evaluate(() => navigator.clipboard.readText()));
  expect(stepUrl.pathname + stepUrl.search).toBe(`${history}?project_id=${project}&request_id=${subject.id}&step=provider`);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);

  await page.getByRole("button", { name: "Compare similar requests" }).click();
  const baseline = page.getByRole("region", { name: "Timing baseline" });
  await expect(baseline.getByRole("alert")).toHaveText("Baseline temporarily unavailable");
  await baseline.getByRole("button", { name: "Retry baseline" }).click();
  await expect(baseline.getByRole("row", { name: /Queue before dispatch/ })).toContainText("100 ms longer");
  await expect(baseline.getByRole("row", { name: /Artifact publication/ })).toContainText("0 samples");
  await baseline.getByText("Sample requests", { exact: true }).click();
  await baseline.getByRole("link", { name: prior.id }).click();
  await expect(page).toHaveURL(/from=2025-01-01&to=2025-01-02&request_id=req_prior/);
  await page.getByRole("button", { name: "Compare similar requests" }).click();
  await expect(baseline.getByText(/No earlier successful requests matched/)).toBeVisible();
  await page.getByRole("button", { name: "Same model" }).click();
  await expect(page).toHaveURL(/model=Synthetic\+Recraft&exact_model=true$/);
  await expect(page.getByRole("region", { name: "Request trace", exact: true })).toHaveCount(0);

  await page.setViewportSize({ width: 1024, height: 900 });
  await expect(page.getByRole("columnheader", { name: "Cost (USD)" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(1024);
  await rows.first().getByRole("button", { name: /Synthetic Recraft/ }).click();
  await page.getByRole("button", { name: /Filter history by caller trace ID/i }).click();
  await expect(page).toHaveURL(new RegExp(`project_id=${project}&trace_id=${subject.correlation.caller_trace_id}$`));

  await page.goto(stepUrl.href);
  await expect(evidence.getByRole("heading", { name: "Provider window" })).toBeFocused();
});
