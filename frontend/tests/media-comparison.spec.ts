import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

const account = "acct_studio";
const project = "proj_studio";
const client = "studio:media";
const now = "2026-12-10T09:00:00Z";
const future = "2026-12-10T09:15:00Z";
const path = `/dashboard/${account}/requests/media?project_id=${project}`;
const one = "req_01m881w0c8np13xfvetqsbk8m0";
const two = "req_01m881w0c8np13xfvetqsbk8m1";
const three = "req_01m881w0c8np13xfvetqsbk8m2";
const prompt = "Synthetic studio prompt containing exact private wording.";
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jZ1sAAAAASUVORK5CYII=", "base64");
const audio = Buffer.from("524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000000", "hex");

function checkScope(url: string) {
  const params = new URL(url).searchParams;
  expect(params.get("account_id")).toBe(account);
  expect(params.get("project_id")).toBe(project);
  return params;
}

async function workspace(page: Page, role = "client_viewer") {
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Unavailable in this fixture" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: { user: { id: "fixture-user", email: "owner@example.test", display_name: "Studio Operator", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role: "owner" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [{ id: project, name: "Studio", role, is_default: true, client_ref: client }] }));
}

function request(id: string, model: string, kind: "image" | "audio" | "video", ms: number, reported?: string, expiresAt: string | null = future) {
  return { id, project_id: project, client_ref: client, status: "succeeded", provider: "self_hosted",
    quote: { input: { model, workload: { kind, ...(kind === "image" && { aspect_ratios: ["1:1"] }) } }, selected_offer_id: "fixture",
      candidates: [{ offer_id: "fixture", estimated_usd_nanos: 30_000 }] },
    events: [{ kind: "accepted", at: now }, { kind: "provider_submit_started", at: now },
      { kind: "provider_completed", at: new Date(Date.parse(now) + ms).toISOString() }],
    upstream: { result_expires_at: expiresAt, reported_usd_nanos: reported, result_observed_at: new Date(Date.parse(now) + ms - 100).toISOString() },
  };
}

function artifact(bytes: Buffer, content_type: string) {
  return { url: "https://untrusted.example.test/never-load-media", content_type, artifact: { slot: 0, byte_length: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex") } };
}

async function serveReceipt(page: Page, row: ReturnType<typeof request>, result: unknown, bytes: Buffer, mime: string) {
  await page.route(`**/v1/requests/${row.id}?*`, (route) => {
    checkScope(route.request().url());
    return route.fulfill({ json: row });
  });
  await page.route(`**/v1/requests/${row.id}/result?*`, (route) => {
    checkScope(route.request().url());
    return route.fulfill({ json: { request_id: row.id, expires_at: row.upstream.result_expires_at, result } });
  });
  await page.route(`**/v1/requests/${row.id}/artifacts/0?*`, (route) => {
    checkScope(route.request().url());
    expect(route.request().headers().accept).toBe("application/octet-stream");
    return route.fulfill({ body: bytes, contentType: mime, headers: { "X-TokenCraft-Content-Sha256": createHash("sha256").update(bytes).digest("hex") } });
  });
}

test("Media comparison verifies scoped images and audio and sorts by a single evidence basis", async ({ page }) => {
  await page.clock.setFixedTime(new Date(now));
  await page.setViewportSize({ width: 360, height: 850 });
  await workspace(page);
  const runs = [request(one, "fixture-recraft", "image", 1_500, "1200000"), request(two, "fixture-image", "image", 500),
    request(three, "fixture-audio", "audio", 2_600, "500000")];
  let checks = 0;
  let external = 0;
  await page.route("https://untrusted.example.test/**", (route) => { external++; return route.abort(); });
  await page.route("**/v1/requests?*", (route) => {
    const params = checkScope(route.request().url());
    expect(params.get("client_ref")).toBe(client);
    expect(params.get("status")).toBe("succeeded");
    return route.fulfill({ json: { requests: runs, next_after: null } });
  });
  for (const row of runs) {
    const clip = row.id === three;
    await serveReceipt(page, row, clip ? { audio: { ...artifact(audio, "audio/wav"), duration_ms: 2300, sample_rate_hz: 16000, channels: 1 } }
      : { images: [{ ...artifact(png, "image/png"), width: 1, height: 1 }] }, clip ? audio : png, clip ? "audio/wav" : "image/png");
    await page.route(`**/v1/requests/${row.id}/content?*`, (route) => {
      checkScope(route.request().url());
      checks++;
      return route.fulfill({ json: { phase: "available", archive_at: future, expires_at: future, input: { prompt } } });
    });
  }
  await page.goto(path);
  for (const row of runs) await page.getByRole("button", { name: `Compare ${row.id}`, exact: true }).click();
  await expect(page.getByAltText("Image from fixture-recraft")).toBeVisible();
  await expect(page.getByAltText("Image from fixture-image")).toBeVisible();
  await page.getByRole("button", { name: "Preview audio" }).click();
  await expect(page.locator("audio")).toHaveAttribute("src", /^blob:/);
  await expect(page.getByRole("article", { name: "Media run fixture-recraft" }).getByRole("link", { name: "Open request receipt" }))
    .toHaveAttribute("href", `/dashboard/${account}/requests?project_id=${project}&request_id=${one}`);
  await expect(page.getByText("1.50 s", { exact: true })).toBeVisible();
  await page.getByRole("combobox", { name: "Sort selected runs" }).click();
  await page.getByRole("option", { name: "Lowest provider-reported cost" }).click();
  await expect(page.getByRole("article").locator("h3")).toHaveText(["fixture-audio", "fixture-recraft", "fixture-image"]);
  await page.getByRole("combobox", { name: "Sort selected runs" }).click();
  await page.getByRole("option", { name: "Fastest end-to-end time" }).click();
  await expect(page.getByRole("article").locator("h3")).toHaveText(["fixture-image", "fixture-recraft", "fixture-audio"]);
  expect(checks).toBe(0);
  await page.getByRole("button", { name: "Check retained prompts" }).click();
  await expect(page.getByText("Exact retained prompt text matches.")).toBeVisible();
  await page.getByText("Inspect retained prompt text").click();
  await expect(page.getByText(prompt, { exact: true }).first()).toBeVisible();
  expect(checks).toBe(3);
  const stored = await page.evaluate(() => Object.values(sessionStorage).join("\n"));
  expect(stored).toContain(one);
  expect(stored).not.toContain(prompt);
  expect(stored).not.toContain(artifact(png, "image/png").artifact.sha256);
  expect(page.url()).not.toContain(one);
  expect(external).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  await page.reload();
  await expect(page.getByRole("article")).toHaveCount(3);
  await expect(page.getByText(prompt, { exact: true })).toHaveCount(0);
});

test("Media comparison checks exact receipt scope and loads archived media only after review", async ({ page }) => {
  await page.clock.install({ time: new Date(now) });
  await workspace(page);
  const archived = request(one, "fixture-archive", "image", 900, undefined, null);
  const privateRow = { ...request(two, "sibling-private-model", "image", 500), client_ref: "studio:sibling" };
  let retrievals = 0;
  let leaked = 0;
  const expires = "2026-12-10T09:00:15Z";
  await page.route("**/v1/requests?*", (route) => route.fulfill({ json: { requests: [archived], next_after: null } }));
  await page.route(`**/v1/requests/${one}?*`, (route) => route.fulfill({ json: archived }));
  await page.route(`**/v1/requests/${one}/content?*`, (route) => {
    expect(checkScope(route.request().url()).get("metadata_only")).toBe("true");
    return route.fulfill({ json: { phase: "archived", archive_at: now, expires_at: expires } });
  });
  await page.route(`**/v1/requests/${one}/content/retrieve?*`, (route) => {
    checkScope(route.request().url());
    expect(route.request().method()).toBe("POST");
    retrievals++;
    return route.fulfill({ json: { phase: "archived", expires_at: expires,
      result: { images: [{ ...artifact(png, "image/png"), width: 1, height: 1 }] },
    } });
  });
  await page.route(`**/v1/requests/${one}/content/artifacts/0?*`, (route) => {
    checkScope(route.request().url());
    return route.fulfill({ body: png, contentType: "image/png", headers: { "X-TokenCraft-Content-Sha256": artifact(png, "image/png").artifact.sha256 } });
  });
  await page.route(`**/v1/requests/${two}?*`, (route) => route.fulfill({ json: privateRow }));
  await page.route(`**/v1/requests/${two}/result?*`, (route) => { leaked++; return route.abort(); });
  await page.goto(path);
  await page.getByRole("button", { name: `Compare ${one}` }).click();
  await expect(page.getByRole("button", { name: "Read archived output" })).toBeVisible();
  expect(retrievals).toBe(0);
  await page.getByRole("button", { name: "Read archived output" }).click();
  await expect(page.getByAltText("Image from fixture-archive")).toBeVisible();
  expect(retrievals).toBe(1);
  await page.getByRole("textbox", { name: "Request receipt ID" }).fill(two);
  await page.getByRole("button", { name: "Add receipt", exact: true }).click();
  await expect(page.getByText("This receipt is unavailable in the selected scope.")).toBeVisible();
  expect(leaked).toBe(0);
  await page.clock.fastForward(16_000);
  await expect(page.getByAltText("Image from fixture-archive")).toHaveCount(0);
});

test("Media comparison is unavailable to billing viewers", async ({ page }) => {
  await workspace(page, "billing_viewer");
  let historyReads = 0;
  await page.route("**/v1/requests?*", (route) => { historyReads++; return route.fulfill({ json: { requests: [], next_after: null } }); });
  await page.goto(path);
  await expect(page.getByText("Your billing viewer role can read usage for this project.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Media comparison" })).toHaveCount(0);
  expect(historyReads).toBe(0);
});

test("Blind image review renders verified anonymous images, records a tie, and exports scoped provenance", async ({ page }) => {
  await page.clock.setFixedTime(new Date(now));
  await page.setViewportSize({ width: 390, height: 850 });
  await workspace(page);
  const runs = [
    request(one, "private-first-review-model", "image", 1_500, "1200000"),
    { ...request(two, "private-second-review-model", "image", 820), provider: "openrouter",
      supplier_settlement: { amount_usd_nanos: "2200000" } },
    request(three, "private-third-review-model", "image", 685),
  ];
  let external = 0;
  let content = 0;
  await page.route("https://untrusted.example.test/**", (route) => { external++; return route.abort(); });
  await page.route("**/v1/requests?*", (route) => {
    expect(checkScope(route.request().url()).get("client_ref")).toBe(client);
    return route.fulfill({ json: { requests: runs, next_after: null } });
  });
  for (const row of runs) {
    await serveReceipt(page, row, { images: [{ ...artifact(png, "image/png"), width: 1, height: 1 }] }, png, "image/png");
    await page.route(`**/v1/requests/${row.id}/content?*`, (route) => {
      content++;
      return route.fulfill({ json: { phase: "available", expires_at: future, archive_at: future, input: { prompt } } });
    });
  }
  await page.goto(path);
  for (const row of runs) await page.getByRole("button", { name: `Compare ${row.id}`, exact: true }).click();
  await page.getByRole("button", { name: "Start blind review" }).click();
  const review = page.getByRole("region", { name: "Blind image review" });
  await expect(review.getByRole("heading", { name: "Blind image review" })).toBeFocused();
  const images = review.getByRole("img");
  await expect(images).toHaveCount(3);
  await expect.poll(() => images.evaluateAll((rows) => rows.every((row) => (row as HTMLImageElement).naturalWidth > 0))).toBe(true);
  const order = await images.evaluateAll((rows) => rows.map((row) => row.getAttribute("src")));
  for (const row of runs) {
    expect(await page.locator("body").innerHTML()).not.toContain(row.id);
    expect(await page.locator("body").innerHTML()).not.toContain(row.quote.input.model);
    expect(page.url()).not.toContain(row.id);
  }
  expect(new Set(order).size).toBe(3);
  expect(order.every((source) => source?.startsWith("blob:"))).toBe(true);
  await expect(review.getByRole("button", { name: "Reveal provenance" })).toBeDisabled();
  const inspect = review.getByRole("button", { name: "Inspect Candidate A" });
  await inspect.focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", { name: "Inspect Candidate A" }).getByAltText("Enlarged Candidate A")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(inspect).toBeFocused();
  for (const [index, letter] of ["A", "B", "C"].entries()) {
    const rank = review.getByRole("combobox", { name: `Rank Candidate ${letter}` });
    if (index === 0) {
      await rank.focus();
      await expect(rank).toBeFocused();
    }
    await rank.selectOption(index === 2 ? "3" : "1");
  }
  expect(await images.evaluateAll((rows) => rows.map((row) => row.getAttribute("src")))).toEqual(order);
  await review.getByRole("button", { name: "Reveal provenance" }).click();
  await expect(review.getByRole("link", { name: "Open request receipt" })).toHaveCount(3);
  const links = await review.getByRole("link", { name: "Open request receipt" }).evaluateAll((rows) => rows.map((row) => new URL((row as HTMLAnchorElement).href).searchParams.get("request_id")));
  expect(new Set(links)).toEqual(new Set([one, two, three]));
  await expect(review.getByText("$0.0012", { exact: true })).toBeVisible();
  await expect(review.getByText("1.50 s", { exact: true })).toBeVisible();
  const download = page.waitForEvent("download");
  await review.getByRole("button", { name: "Download scorecard" }).click();
  const text = await readFile((await (await download).path())!, "utf8");
  const score = JSON.parse(text);
  expect(score.project_id).toBe(project);
  expect(score.candidates.map((row: { request_id: string }) => row.request_id)).toEqual(links);
  expect(score.candidates.map((row: { rank: number }) => row.rank)).toEqual([1, 1, 3]);
  expect(score.candidates.find((row: { request_id: string }) => row.request_id === one)).toMatchObject({
    provider_reported_usd_nanos: "1200000", acceptance_to_completion_ms: 1_500, artifact_slot: 0,
  });
  for (const secret of [prompt, artifact(png, "image/png").artifact.sha256, "blob:", "untrusted.example.test"]) {
    expect(text).not.toContain(secret);
  }
  expect(content).toBe(0);
  expect(external).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("Blind review blocks mixed and expired receipts and resets verified images across project scope", async ({ page }) => {
  await page.clock.install({ time: new Date(now) });
  await workspace(page);
  const sibling = "proj_sibling";
  const siblingClient = "sibling:media";
  const expires = "2026-12-10T09:00:20Z";
  const retained = request(one, "first-studio-image", "image", 400, undefined, expires);
  const second = request(two, "second-studio-image", "image", 600, undefined, expires);
  const wrongKind = request(three, "studio-audio", "audio", 700);
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Studio", role: "client_viewer", is_default: true, client_ref: client },
    { id: sibling, name: "Sibling project", role: "client_viewer", is_default: false, client_ref: siblingClient },
  ] }));
  await page.route("**/v1/requests?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("account_id")).toBe(account);
    const inStudio = query.get("project_id") === project;
    expect(query.get("client_ref")).toBe(inStudio ? client : siblingClient);
    return route.fulfill({ json: { requests: inStudio ? [retained, second, wrongKind] : [], next_after: null } });
  });
  await serveReceipt(page, retained, { images: [artifact(png, "image/png")] }, png, "image/png");
  await serveReceipt(page, second, { images: [artifact(png, "image/png")] }, png, "image/png");
  await serveReceipt(page, wrongKind, { audio: artifact(audio, "audio/wav") }, audio, "audio/wav");
  await page.goto(path);
  for (const row of [retained, second, wrongKind]) await page.getByRole("button", { name: `Compare ${row.id}`, exact: true }).click();
  await expect(page.getByText("Blind review supports images. Remove video or audio runs to start a round.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Start blind review" })).toBeDisabled();
  await page.getByRole("button", { name: `Remove ${three}` }).click();
  await page.getByRole("button", { name: "Start blind review" }).click();
  const review = page.getByRole("region", { name: "Blind image review" });
  await expect(review.getByRole("img")).toHaveCount(2);
  const sources = await review.getByRole("img").evaluateAll((rows) => rows.map((row) => row.getAttribute("src")!));
  await page.getByRole("combobox", { name: "Project", exact: true }).click();
  await page.getByRole("option", { name: "Sibling project" }).click();
  await expect(review).toHaveCount(0);
  await expect(page.getByText("No matching media receipts on this page.")).toBeVisible();
  expect(await page.evaluate(async (values) => (await Promise.allSettled(values.map((url) => fetch(url)))).every((item) => item.status === "rejected"), sources)).toBe(true);
  await page.getByRole("combobox", { name: "Project", exact: true }).click();
  await page.getByRole("option", { name: "Default", exact: true }).click();
  await expect(page.getByRole("button", { name: "Start blind review" })).toBeEnabled();
  await page.getByRole("button", { name: "Start blind review" }).click();
  await expect(review.getByRole("img")).toHaveCount(2);
  await page.clock.fastForward(21_000);
  await expect(review.getByRole("img")).toHaveCount(0);
  await expect(review.getByRole("alert")).toContainText(/expired|no longer available/);
  await expect(review.getByRole("button", { name: "Reveal provenance" })).toHaveCount(0);
});

test("Blind reveal rechecks current access before exposing receipt identities", async ({ page }) => {
  await page.clock.setFixedTime(new Date(now));
  await workspace(page);
  const runs = [request(one, "first-private-identity", "image", 400), request(two, "second-private-identity", "image", 500)];
  let deny = false;
  let denied = 0;
  await page.route("**/v1/requests?*", (route) => route.fulfill({ json: { requests: runs, next_after: null } }));
  for (const row of runs) {
    await serveReceipt(page, row, { images: [artifact(png, "image/png")] }, png, "image/png");
    await page.route(`**/v1/requests/${row.id}?*`, (route) => {
      checkScope(route.request().url());
      if (!deny) return route.fulfill({ json: row });
      denied++;
      return route.fulfill({ status: 403, json: { error: { message: row.quote.input.model } } });
    });
  }
  await page.goto(path);
  for (const row of runs) await page.getByRole("button", { name: `Compare ${row.id}`, exact: true }).click();
  await page.getByRole("button", { name: "Start blind review" }).click();
  const review = page.getByRole("region", { name: "Blind image review" });
  for (const letter of ["A", "B"]) {
    await review.getByRole("combobox", { name: `Rank Candidate ${letter}` }).selectOption("1");
  }
  deny = true;
  await review.getByRole("button", { name: "Reveal provenance" }).click();
  await expect(review.getByRole("alert")).toContainText("unavailable in the current project or client scope");
  await expect(review.getByRole("img")).toHaveCount(0);
  await expect(review.getByRole("link", { name: "Open request receipt" })).toHaveCount(0);
  await expect(review.getByRole("button", { name: "Download scorecard" })).toHaveCount(0);
  expect(await page.locator("body").innerHTML()).not.toContain(runs[0].quote.input.model);
  expect(await page.locator("body").innerHTML()).not.toContain(runs[1].quote.input.model);
  expect(denied).toBeGreaterThan(0);
});
