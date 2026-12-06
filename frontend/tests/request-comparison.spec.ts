import { expect, test, type Page } from "@playwright/test";

const account = "acct_receipts";
const project = "proj_receipts";
const otherProject = "proj_otherreceipts";
const historyUrl = `/dashboard/${account}/requests`;
const a = `req_${"a".repeat(26)}`;
const b = `req_${"b".repeat(26)}`;
const c = `req_${"c".repeat(26)}`;
const client = "shared-client";
const accepted = "2026-12-03T00:00:00.000Z";
const sent = "2026-12-03T00:00:00.020Z";

function share(left = a, right = b, org = account) {
  return `${historyUrl}/compare?project_id=${project}&account_id=${org}&a=${left}&b=${right}`;
}

async function fixture(page: Page, boundClient?: string) {
  const events: { endpoint: string; account: string | null; project: string | null; client: string | undefined }[] = [];
  let expired = false;
  let sameAdapter = false;
  let inconsistent = false;
  let fallback = false;
  await page.route("**/v1/**", route => route.fulfill({ status: 404, json: { error: { message: "Unavailable in this fixture" } } }));
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: "receipt-fixture", email: "receipt-fixture@example.test", email_verified: true },
    session_id: "receipt-fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", route => route.fulfill({ json: {
    accounts: [{ account_id: account, business_name: "Receipt fixture", role: "member" }],
  } }));
  await page.route("**/v1/projects?*", route => route.fulfill({ json: [
    { id: project, name: "Default", is_default: true, role: boundClient ? "client_viewer" : "admin", client_ref: boundClient },
    { id: otherProject, name: "Other project", is_default: false, role: "admin" },
  ] }));
  await page.route("**/v1/model-requests?*", route => {
    const after = new URL(route.request().url()).searchParams.get("after");
    const base = { created_at: accepted, status: "succeeded", provider: "fal", cost_state: "estimated", upstream: null };
    return route.fulfill({ json: { requests: after
      ? [{ ...base, id: b, model: "Image model B", client_ref: client }]
      : [{ ...base, id: a, model: "Image model A", client_ref: client }, { ...base, id: c, model: "Other client", client_ref: "another-client" }],
    next_after: after ? null : "older" } });
  });
  await page.route(/\/v1\/(generations\/[^/?]+|requests\/[^/]+\/trace)\?/, route => {
    const url = new URL(route.request().url());
    const trace = url.pathname.endsWith("/trace");
    const id = url.pathname.split("/")[3];
    const isB = id === b;
    const provider = isB ? "openrouter" : "fal";
    const offer = isB ? "b-offer" : "a-offer";
    events.push({
      endpoint: url.pathname, account: url.searchParams.get("account_id"),
      project: url.searchParams.get("project_id"), client: route.request().headers()["x-tokencraft-client-ref"],
    });
    if (url.searchParams.get("project_id") !== project || url.searchParams.get("account_id") !== account) {
      return route.fulfill({ status: 404, json: { error: { message: "PRIVATE foreign scope" } } });
    }
    if (trace && isB && expired) return route.fulfill({ status: 410, json: { error: { message: "PRIVATE retained receipt" } } });
    if (trace) return route.fulfill({ json: {
      evidence: {
        request_id: id, status: inconsistent && isB ? "failed" : "succeeded",
        steps: [
          ...(fallback && isB ? [{ id: "route-retry-1", status: "Rejected before acceptance", component: "dispatch worker",
            attributes: [{ label: "Next offer", value: offer }] }] : []),
          { id: "provider", status: "Completion observed", started_at: sent,
          ended_at: isB ? "2026-12-03T00:00:00.130Z" : "2026-12-03T00:00:00.100Z" }],
      },
      provider_path: { admitted_offer_id: fallback && isB ? "original-offer" : offer, attempts: [
        ...(fallback && isB ? [{ provider: "fal", offer_id: "original-offer", step_id: "route-retry-1", state: "failed" }] : []),
        { provider, offer_id: offer, step_id: "provider", state: "succeeded",
          adapter: isB && !sameAdapter ? "openai_compatible_chat" : "connector_queue" },
      ] },
    } });
    return route.fulfill({ json: {
      id, account_id: account, project_id: project, client_ref: id === c ? "another-client" : client, status: "succeeded",
      route: { requested_model: "requested-alias", model: isB ? "Image model B" : "Image model A", provider,
        initial_offer_id: fallback && isB ? "original-offer" : offer, initial_provider: fallback && isB ? "fal" : provider,
        offer_id: offer, service_tier: "default", offer_switches: fallback && isB ? 1 : 0, same_offer_retries: 0 },
      timing: {
        admitted_at: accepted, sent_at: sent, terminal_at: "2026-12-03T00:00:01.000Z",
        time_to_send_ms: isB ? 20 : 10, end_to_end_ms: isB ? 280 : 300,
        routing_decision: { source: "gateway_admission_monotonic", duration_us: isB ? 4 : 0 },
      },
      costs: {
        currency: "USD", state: isB ? "supplier_settled" : "provider_reported", estimated_usd_nanos: isB ? "1003" : "1001",
        ...(isB ? { supplier_settled_usd_nanos: "2000" } : { provider_reported_usd_nanos: "1400" }),
      },
      tokens: { input: isB ? 8 : 0, output: 16, ...(!isB && { cached_input: 0 }) },
    } });
  });
  return {
    events,
    expire() { expired = true; },
    alignAdapters() { sameAdapter = true; },
    changeDuringRead() { inconsistent = true; },
    recordFallback() { fallback = true; },
  };
}

test("History builds a scoped pair across pages and compares exact recorded values", async ({ page }) => {
  const mock = await fixture(page);
  await page.goto(`${historyUrl}?project_id=${project}`);
  await page.getByRole("button", { name: "Compare receipts", exact: true }).click();
  const chooseA = page.getByRole("checkbox", { name: `Select ${a} for comparison` });
  await chooseA.focus();
  await page.keyboard.press("Space");
  await expect(chooseA).toBeChecked();
  await expect(page.getByRole("checkbox", { name: `Select ${c} for comparison` })).toBeDisabled();
  await page.getByRole("button", { name: "Older requests" }).click();
  await page.getByRole("checkbox", { name: `Select ${b} for comparison` }).click();
  expect(mock.events).toHaveLength(0);
  await page.getByRole("link", { name: "Compare 2 receipts" }).click();
  await expect(page).toHaveURL(share());
  const results = page.getByRole("region", { name: "Receipt comparison results" });
  await expect(results.getByRole("heading", { name: "Image model A" })).toBeVisible();
  await expect(results.getByRole("heading", { name: "Image model B" })).toBeVisible();
  expect(mock.events.map(event => [event.account, event.project])).toEqual(Array(4).fill([account, project]));
  expect(mock.events.filter(event => event.endpoint.endsWith("/trace")).map(event => event.client)).toEqual([client, client]);
  await expect(results.getByRole("row", { name: /^Routing estimate/ }).getByRole("cell").last()).toHaveText("+$0.000000002");
  await expect(results.getByRole("row", { name: /^Provider reported/ }).getByRole("cell").last()).toHaveAccessibleName("Unavailable");
  await expect(results.getByRole("row", { name: /^Input tokens/ }).getByRole("cell").first()).toHaveText("0");
  await expect(results.getByRole("row", { name: /^Cached input tokens/ }).getByRole("cell").last()).toHaveAccessibleName("Unavailable");
  await expect(results.getByRole("row", { name: /^Routing decision/ }).getByRole("cell").last()).toHaveText("+4 µs");
  const windows = results.getByRole("row", { name: /^Send to observed provider completion/ });
  await expect(windows.getByRole("cell").last()).toHaveText("Different adapters");
  await expect(results.getByRole("list", { name: "Receipt A route path" }).getByRole("link", { name: "a-offer" }))
    .toHaveAttribute("href", new RegExp(`request_id=${a}&step=provider$`));

  mock.alignAdapters();
  await page.getByRole("button", { name: "Refresh comparison" }).click();
  await expect(windows.getByRole("cell").last()).toHaveText("+30 ms");
  await page.getByRole("button", { name: "Swap A and B" }).click();
  await expect(page).toHaveURL(share(b, a));
  await expect(windows.getByRole("cell").last()).toHaveText("−30 ms");
  await page.setViewportSize({ width: 360, height: 800 });
  await expect(results.getByRole("table", { name: "Cost", exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  mock.recordFallback();
  await page.getByRole("button", { name: "Refresh comparison" }).click();
  await expect(results.getByRole("list", { name: "Receipt A route path" }).getByRole("link", { name: "original-offer" }))
    .toHaveAttribute("href", new RegExp(`request_id=${b}&step=route-retry-1$`));
  await expect(results.getByText("Rejected before acceptance")).toBeVisible();
  await expect(windows.getByRole("cell").first()).toHaveAccessibleName("Unavailable");
  await expect(windows.getByRole("cell").last()).toHaveAccessibleName("Unavailable");
});

test("Shared links clear evidence on unavailable or changing receipts and enforce scope", async ({ page }) => {
  const mock = await fixture(page, client);
  await page.goto(share());
  const results = page.getByRole("region", { name: "Receipt comparison results" });
  await expect(results.getByRole("heading", { name: "Image model B" })).toBeVisible();
  expect(mock.events.every(event => event.client === client)).toBe(true);

  mock.changeDuringRead();
  await page.getByRole("button", { name: "Refresh comparison" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Receipt evidence changed" })).toBeVisible();
  await expect(results).toHaveCount(0);
  mock.expire();
  await page.getByRole("button", { name: "Refresh comparison" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Both receipts must be available" })).toBeVisible();
  await expect(results).toHaveCount(0);
  await expect(page.getByText(/PRIVATE/)).toHaveCount(0);

  const beforeMismatch = mock.events.length;
  await page.goto(share(a, b, "acct_other"));
  await expect(page.getByRole("alert").filter({ hasText: "belongs to a different organization" })).toBeVisible();
  expect(mock.events).toHaveLength(beforeMismatch);

  await page.goto(share(a, c));
  await expect(page.getByRole("alert").filter({ hasText: "same client" })).toBeVisible();
  expect(mock.events.slice(beforeMismatch).map(event => event.endpoint).sort()).toEqual([`/v1/generations/${a}`, `/v1/generations/${c}`]);
  await expect(results).toHaveCount(0);

  const projectPicker = page.getByRole("combobox", { name: "Project" });
  await projectPicker.click();
  await page.getByRole("option", { name: "Other project" }).click();
  await expect(page).toHaveURL(new RegExp(`project_id=${otherProject}`));
  expect(new URL(page.url()).searchParams.has("a")).toBe(false);
  expect(new URL(page.url()).searchParams.has("b")).toBe(false);
  await expect(page.getByRole("textbox", { name: "Receipt A" })).toHaveValue("");
  expect(mock.events).toHaveLength(beforeMismatch + 2);
});
