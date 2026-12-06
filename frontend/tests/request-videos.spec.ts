import { createHash } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";

const account = "acct_videostudio";
const project = "proj_videostudio";
const client = "studio:film";
const first = "req_01m881w0c8np13xfvetqsbk8m0";
const second = "req_01m881w0c8np13xfvetqsbk8m1";
const path = `/dashboard/${account}/requests/videos?project_id=${project}`;
const now = "2026-12-08T10:00:00Z";
const clip = Buffer.from("synthetic-video-fixture");
const checksum = createHash("sha256").update(clip).digest("hex");

const queued = {
  id: first, project_id: project, model: "studio-video", provider: "self_hosted", status: "queued",
  created: Date.parse(now) / 1000, client_ref: client, app_ref: "film-lab", operation: "image_to_video",
  duration_seconds: 5, resolution: "540p", requested_aspect_ratio: "16:9", applied_aspect_ratio: "16:9",
  estimated_usd_nanos: "500000000", cost_state: "estimated",
};

const completed = {
  ...queued, status: "succeeded", provider_charge: { unit: "credit", quantity: "1.25" }, content_status: "available",
  expires_at: "2026-12-08T11:00:00Z", video: { url: "https://untrusted.example/never-follow",
    content_type: "video/mp4", width: 960, height: 540, duration_ms: 5000,
    artifact: { slot: 0, byte_length: clip.length, sha256: checksum },
  },
};

async function workspace(page: Page, role = "admin", boundClient: string | null = null) {
  await page.route("**/untrusted.example/**", () => { throw new Error("A provider URL was requested"); });
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Fixture route unavailable" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: { user: { id: "fixture-user", email: "owner@example.test", display_name: "Studio Operator", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role: "owner" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Studio", role, is_default: true, client_ref: boundClient },
  ] }));
}

test("Videos polls a scoped job and verifies playback and download on mobile", async ({ page }) => {
  await page.clock.install({ time: new Date(now) });
  await workspace(page);
  await page.setViewportSize({ width: 360, height: 800 });
  const searches: URLSearchParams[] = [];
  let observations = 0;
  let transfers = 0;
  await page.route("**/v1/videos?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("account_id")).toBe(account);
    expect(query.get("project_id")).toBe(project);
    searches.push(query);
    return route.fulfill({ json: query.get("after") ? {
      videos: [{ ...queued, id: second, status: "failed", error_code: "provider_artifact_invalid" }], next_after: null,
    } : { videos: [queued], next_after: first } });
  });
  await page.route(`**/v1/videos/${first}?*`, (route) => {
    expect(new URL(route.request().url()).searchParams.get("client_ref")).toBe(client);
    observations++;
    const exposed = { "Access-Control-Expose-Headers": "ETag, Retry-After" };
    if (observations === 1) return route.fulfill({ json: queued, headers: { ...exposed, ETag: '"queued"', "Retry-After": "1" } });
    if (observations === 2) expect(route.request().headers()["if-none-match"]).toBe('"queued"');
    return route.fulfill({ json: completed, headers: { ...exposed, ETag: '"completed"' } });
  });
  await page.route(`**/v1/videos/${first}/content?*`, (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(Object.fromEntries(query)).toEqual({ account_id: account, project_id: project, client_ref: client });
    transfers++;
    return route.fulfill({ body: clip, headers: { "content-type": "video/mp4", "x-tokencraft-content-sha256": checksum,
      "Access-Control-Expose-Headers": "X-TokenCraft-Content-Sha256" } });
  });

  await page.goto(path);
  await expect(page.getByRole("link", { name: "Videos", exact: true })).toHaveAttribute("aria-current", "page");
  const row = page.getByRole("list", { name: "Video jobs" }).getByRole("listitem").first();
  await expect(row).toContainText("Image to video");
  await expect(row).toContainText("Queued");
  expect(observations).toBe(0);
  await row.getByRole("button", { name: `Inspect video ${first}` }).click();
  await expect.poll(() => observations).toBeGreaterThan(0);
  await page.clock.runFor(1500);
  await expect(row).toContainText("Succeeded");
  const detail = page.getByRole("region", { name: "Selected video job" });
  await expect(detail).toContainText("1.25 credits");
  await expect(detail.getByRole("link", { name: "Open full receipt" })).toHaveAttribute("href",
    `/dashboard/${account}/requests?project_id=${project}&request_id=${first}`);
  await detail.getByRole("button", { name: "Preview video" }).click();
  await expect(detail.getByLabel("Generated video preview")).toHaveAttribute("src", /^blob:/);
  const [download] = await Promise.all([
    page.waitForEvent("download"), detail.getByRole("button", { name: "Download video" }).click(),
  ]);
  expect(download.suggestedFilename()).toBe("tokencraft-video.mp4");
  expect(transfers).toBe(2);
  await page.clock.fastForward(61 * 60 * 1000);
  await expect(detail.getByText("Retained video is unavailable.")).toBeVisible();
  await expect(detail.getByLabel("Generated video preview")).toHaveCount(0);

  await page.getByRole("textbox", { name: "Model ID" }).fill("studio-video");
  await page.getByRole("textbox", { name: "Client reference" }).fill(client);
  await page.getByLabel("From (UTC)").fill("2026-12-04");
  await page.getByLabel("Through (UTC)").fill("2026-12-08");
  await page.getByRole("combobox", { name: "Video status" }).click();
  await page.getByRole("option", { name: "Failed", exact: true }).click();
  await page.getByRole("button", { name: "Apply video filters" }).click();
  await page.getByRole("button", { name: "Next page" }).click();
  await expect(page.getByText(second, { exact: true })).toBeVisible();
  expect(Object.fromEntries(searches.at(-1)!)).toEqual({ account_id: account, project_id: project,
    model: "studio-video", status: "failed", client_ref: client, from: "2026-12-04", to: "2026-12-09", after: first });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("Videos keeps the exact client binding and billing viewers never request video history", async ({ page }) => {
  await workspace(page, "client_viewer", client);
  await page.route("**/v1/videos?*", (route) => {
    expect(new URL(route.request().url()).searchParams.get("client_ref")).toBe(client);
    return route.fulfill({ json: { videos: [{ ...queued, client_ref: "studio:other" }], next_after: null } });
  });
  await page.goto(`${path}&client_ref=studio:other`);
  await expect(page.getByText(`Client scope · ${client}`)).toBeVisible();
  await expect(page.getByRole("alert")).toHaveText("The gateway did not return a matching video page.");
  await expect(page.getByText(first, { exact: true })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Client reference" })).toHaveCount(0);

  await page.unrouteAll();
  await workspace(page, "billing_viewer");
  let reads = 0;
  await page.route("**/v1/videos?*", (route) => { reads++; return route.fulfill({ json: { videos: [], next_after: null } }); });
  await page.goto(path);
  await expect(page.getByText("Your billing viewer role can read project usage.")).toBeVisible();
  await expect(page.getByRole("link", { name: "Videos", exact: true })).toHaveCount(0);
  expect(reads).toBe(0);
});
