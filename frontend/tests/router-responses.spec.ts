import { expect, test, type Page } from "@playwright/test";

const scope = { account_id: "acct_routes", project_id: "proj_routes" };
const scopeQuery = new URLSearchParams(scope).toString();
const nativeId = "req_01m881w0c8np13xfvetqsbk8m0";
const responseId = "resp_01m881w0c8np13xfvetqsbk8m0";
const nativePath = `/v1/requests/${nativeId}`;
const responsePath = `/v1/responses/${responseId}`;
const routers = `/dashboard/${scope.account_id}/requests/routers?project_id=${scope.project_id}`;
const playground = `/playground?${scopeQuery}&playground_mode=responses`;
const model = "fixture-background";

async function workspace(page: Page, client: string | null = null, role = "developer") {
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Fixture unavailable." } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: { user: {
    id: "fixture-operator", email: "operator@example.test", display_name: "Operator", email_verified: true,
  }, session_id: "fixture-session", sso_providers: [] } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: scope.account_id, business_name: "Routes", role: "owner" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: scope.project_id, name: "Routes", role, is_default: true, client_ref: client },
  ] }));
  await page.route("**/v1/catalog/models/scoped?*", (route) => route.fulfill({ json: { models: [] } }));
  await page.route("**/v1/models?*", (route) => {
    expect(checkScope(route.request().url()).get("operation")).toBe("chat");
    return route.fulfill({ json: { object: "list", data: [{ id: model }] } });
  });
}

function checkScope(url: string, client?: string | null) {
  const query = new URL(url).searchParams;
  expect(query.get("account_id")).toBe(scope.account_id);
  expect(query.get("project_id")).toBe(scope.project_id);
  if (client !== undefined) expect(query.get("client_ref")).toBe(client);
  return query;
}

function identity(client?: string) {
  return { id: responseId, object: "response", background: true, request_id: nativeId, project_id: scope.project_id,
    status_url: `${nativePath}?${scopeQuery}`, response_url: `${responsePath}?${scopeQuery}${client ? `&client_ref=${client}` : ""}`,
  };
}

test("router activity shows the active route, separates observed zero from missing cost, and drills into a day", async ({ page }) => {
  const client = "route:client";
  await workspace(page, client, "client_viewer");
  await page.setViewportSize({ width: 360, height: 800 });
  const window = { from: "2026-12-01", to: "2026-12-04" };
  const first = { day: "2026-12-01", model: "fixture-cheap", provider: "self_hosted", requests: 2,
    succeeded: 1, pending: 0, failed: 1, unconfirmed: 0, canceled: 0, fell_back: 1,
    provider_cost_requests: 1, estimated_usd_nanos: "3210000", provider_reported_usd_nanos: "0",
    latest_request_id: nativeId, latest_request_at: "2026-12-01T05:36:04Z",
  };
  const second = { ...first, day: "2026-12-02", model: "fixture-fast", provider: "fixture_spare", requests: 1,
    failed: 0, fell_back: 0, provider_cost_requests: 0, provider_reported_usd_nanos: null, latest_request_at: "2026-12-02T23:36:04Z",
  };
  await page.route("**/v1/requests/router-activity?*", (route) => {
    const params = checkScope(route.request().url(), client);
    expect(params.get("from")).toBe(window.from);
    expect(params.get("to")).toBe(window.to);
    const router = params.get("router");
    return route.fulfill({ json: { project_id: scope.project_id, client_ref: client, router, ...window,
      buckets: router === "auto-code" ? [first, second] : [],
    } });
  });
  await page.goto(`${routers}&from=${window.from}&to=${window.to}`);
  await expect(page.getByRole("heading", { name: "Router activity" })).toBeVisible();
  const table = page.getByRole("table", { name: "Routing outcomes and costs by model and provider" });
  await expect(table.getByRole("row", { name: /fixture-cheap/ })).toContainText("$0.000 reported for 1");
  await expect(table.getByRole("row", { name: /fixture-fast/ })).toContainText("No reported USD");
  await page.getByRole("button", { name: "Dec 1, 2 requests" }).click();
  await expect(page).toHaveURL(/day=2026-12-01$/);
  await expect(table.getByRole("row", { name: /fixture-fast/ })).toHaveCount(0);
  await expect(table.getByRole("link", { name: "Latest receipt" })).toHaveAttribute("href", new RegExp(`request_id=${nativeId}$`));
  await page.getByRole("button", { name: "Show all days" }).click();
  await expect(table.getByRole("row", { name: /fixture-fast/ })).toBeVisible();
  await page.getByRole("combobox", { name: "Router", exact: true }).click();
  await page.getByRole("option", { name: "Zero-rated", exact: true }).click();
  await page.getByRole("button", { name: "Apply filters" }).click();
  await expect(page.getByText("This router has no admitted requests in the selected window.")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("billing viewers cannot request Router activity through a deep link", async ({ page }) => {
  let reads = 0;
  await workspace(page, null, "billing_viewer");
  await page.route("**/v1/requests/router-activity?*", (route) => { reads++; return route.fulfill({ status: 403 }); });
  await page.goto(routers);
  await expect(page.getByText("Your project role cannot read router activity.")).toBeVisible();
  expect(reads).toBe(0);
});

test("Background Responses recovers an interrupted admission on reload and clears expired output", async ({ page }) => {
  const client = "writer:client";
  await workspace(page, client);
  await page.setViewportSize({ width: 360, height: 800 });
  let writes = 0;
  let key = "";
  let expiresAt = "";
  const input = "A synthetic private prompt.";
  const output = "A retained synthetic response.";
  const metadata = { workflow: "background-fixture-private-label" };
  await page.route("**/v1/responses?*", (route) => {
    const request = route.request();
    checkScope(request.url(), client);
    expect(request.headers()["x-tokencraft-max-cost-nanos"]).toBe("60000000");
    expect(request.headers()["x-tokencraft-app-ref"]).toBe("playground-responses");
    expect(request.postDataJSON()).toEqual({ model, input, instructions: "Respond briefly.", max_output_tokens: 128,
      background: true, store: true, metadata });
    writes++;
    key = request.headers()["idempotency-key"];
    return route.fulfill({ status: 503, json: { error: { code: "busy", message: "Receipt delivery interrupted." } } });
  });
  await page.route("**/v1/requests/receipt?*", (route) => {
    checkScope(route.request().url(), null);
    expect(route.request().headers()["idempotency-key"]).toBe(key);
    expiresAt = new Date(Date.now() + 3800).toISOString();
    return route.fulfill({ json: { id: nativeId, project_id: scope.project_id, status_url: `${nativePath}?${scopeQuery}` } });
  });
  await page.route(`**${responsePath}?*`, (route) => {
    checkScope(route.request().url(), client);
    return route.fulfill({ json: { ...identity(client), status: "completed", request_status: "succeeded", can_cancel: false, model,
      result_status: "available", result_expires_at: expiresAt,
      output: [{ id: "msg_fixture", type: "message", content: [{ type: "output_text", text: output }] }],
      usage: { input_tokens: 9, output_tokens: 0 }, error: null, incomplete_details: null,
    } });
  });

  await page.goto(playground);
  await page.getByRole("textbox", { name: "Input", exact: true }).fill(input);
  await page.getByRole("textbox", { name: "Instructions (optional)" }).fill("Respond briefly.");
  await page.getByRole("spinbutton", { name: "Maximum output tokens" }).fill("128");
  await page.getByRole("textbox", { name: "Maximum estimated cost (USD)" }).fill("0.06");
  await page.getByText("Conversation context", { exact: true }).click();
  await page.getByRole("checkbox", { name: "Keep this turn for future responses" }).check();
  await page.getByText("Request metadata", { exact: true }).click();
  const labels = page.getByRole("textbox", { name: "Private labels (JSON)" });
  await labels.fill('{"workflow":false}');
  await page.getByRole("button", { name: "Review background job" }).click();
  await expect(page.getByRole("alert")).toContainText("Values must be strings");
  await labels.fill(JSON.stringify(metadata));
  await page.getByRole("button", { name: "Review background job" }).click();
  await expect(page.getByText("$0.060 estimated cost cap")).toBeVisible();
  await page.getByText("Exact request JSON").click();
  await expect(page.getByText(/background-fixture-private-label/)).toBeVisible();
  expect(writes).toBe(0);
  await page.getByRole("button", { name: "Submit background job" }).click();
  await expect(page.getByRole("alert")).toContainText("Receipt delivery interrupted.");
  const stored = await page.evaluate(() => Object.values(sessionStorage).join("\n"));
  expect(stored).toContain(key);
  expect(stored).not.toContain(input);
  expect(stored).not.toContain(metadata.workflow);
  await page.reload();
  await page.getByRole("button", { name: "Recover receipt" }).click();
  await expect(page).toHaveURL(new RegExp(`background_response=${responseId}$`));
  await expect(page.getByText(output, { exact: true })).toBeVisible();
  await expect(page.getByText("Input · 9 tokens · Output · 0 tokens")).toBeVisible();
  await expect(page.getByRole("button", { name: "Continue conversation" })).toBeEnabled();
  await expect(page.getByText("The retained output is unavailable.")).toBeVisible({ timeout: 6000 });
  await expect(page.getByText(output, { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Continue conversation" })).toHaveCount(0);
  expect(writes).toBe(1);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("Background Responses reviews retained context and continues only after a new confirmation", async ({ page }) => {
  const client = "writer:client";
  const firstInput = "Synthetic turn one, private to this browser session.";
  const nextInput = "Synthetic turn two, private to this browser session.";
  const posts: { key: string; body: unknown }[] = [];
  await workspace(page, client);
  await page.route("**/v1/responses?*", (route) => {
    const request = route.request();
    checkScope(request.url(), client);
    posts.push({ key: request.headers()["idempotency-key"], body: request.postDataJSON() });
    if (posts.length === 1) {
      const receipt = identity(client);
      return route.fulfill({ status: 202, headers: { Location: receipt.response_url, "TokenCraft-Request-Id": nativeId,
        "Access-Control-Expose-Headers": "Location, TokenCraft-Request-Id" },
        json: { ...receipt, status: "queued", store: true } });
    }
    return route.fulfill({ status: 404, json: { error: { code: "not_found", message: "previous response context is unavailable" } } });
  });
  await page.route(`**${responsePath}?*`, (route) => {
    checkScope(route.request().url(), client);
    return route.fulfill({ json: { ...identity(client), status: "completed", request_status: "succeeded",
      result_status: "available", result_expires_at: new Date(Date.now() + 120_000).toISOString(), model, can_cancel: false,
      output: [{ id: "msg_fixture", type: "message", content: [{ type: "output_text", text: "First retained result." }] }],
      usage: null, error: null, incomplete_details: null,
    } });
  });
  await page.goto(playground);
  const input = page.getByRole("textbox", { name: "Input", exact: true });
  const cap = page.getByRole("textbox", { name: "Maximum estimated cost (USD)" });
  const optIn = page.getByRole("checkbox", { name: "Keep this turn for future responses" });
  const previous = page.getByRole("textbox", { name: "Previous response ID (optional)" });
  await input.fill(firstInput);
  await cap.fill("0.05");
  await page.getByText("Conversation context", { exact: true }).click();
  await expect(optIn).not.toBeChecked();
  await previous.fill("upstream-invalid-id");
  await page.getByRole("button", { name: "Review background job" }).click();
  await expect(page.getByRole("alert")).toContainText("starts with resp_");
  await previous.clear();
  await optIn.check();
  await page.getByRole("button", { name: "Review background job" }).click();
  await expect(page.getByText("Keep this turn for up to one hour.", { exact: true })).toBeVisible();
  expect(posts).toEqual([]);
  await page.getByRole("button", { name: "Submit background job" }).click();
  await expect(page.getByRole("button", { name: "Continue conversation" })).toBeEnabled();
  expect(posts[0].body).toEqual({ model, input: firstInput, max_output_tokens: 1024, background: true, store: true });

  await page.reload();
  await page.getByRole("button", { name: "Continue conversation" }).click();
  await expect(input).toBeFocused();
  await expect(previous).toHaveValue(responseId);
  await expect(optIn).not.toBeChecked();
  await expect(input).toHaveValue("");
  expect(posts).toHaveLength(1);
  await input.fill(nextInput);
  await cap.fill("0.06");
  await page.getByText("Reasoning", { exact: true }).click();
  await page.getByRole("spinbutton", { name: "Reasoning token budget" }).fill("256");
  await page.getByRole("button", { name: "Review background job" }).click();
  await page.getByText("Exact request JSON").click();
  await expect(page.getByRole("region", { name: "Review background job" }).locator("pre")).toContainText(`"previous_response_id": "${responseId}"`);
  expect(posts).toHaveLength(1);
  await page.getByRole("button", { name: "Submit background job" }).click();
  await expect(page.getByRole("alert")).toContainText("That conversation is unavailable.");
  expect(posts[1].body).toEqual({ model, input: nextInput, max_output_tokens: 1024, background: true,
    store: false, previous_response_id: responseId, reasoning: { max_tokens: 256 } });
  expect(posts[1].key).not.toBe(posts[0].key);
  await expect(input).toHaveValue(nextInput);
  await expect(page.getByRole("button", { name: "Continue conversation" })).toHaveCount(0);
  const browserStorage = await page.evaluate(() => JSON.stringify([Object.values(localStorage), Object.values(sessionStorage)]));
  expect(browserStorage).not.toContain(firstInput);
  expect(browserStorage).not.toContain(nextInput);
});

test("Background Responses can cancel a queued job through its scoped durable identifier", async ({ page }) => {
  await workspace(page);
  const client = "explicit:client";
  let canceled = false;
  const wire = () => ({ ...identity(client), status: canceled ? "cancelled" : "queued", request_status: canceled ? "canceled" : "queued",
    can_cancel: !canceled, model, output: [], usage: null, error: null, incomplete_details: null,
  });
  await page.route(`**${responsePath}?*`, (route) => {
    checkScope(route.request().url(), client);
    return route.fulfill({ json: wire() });
  });
  await page.route(`**${responsePath}/cancel?*`, (route) => {
    checkScope(route.request().url(), client);
    expect(route.request().method()).toBe("POST");
    canceled = true;
    return route.fulfill({ json: wire() });
  });
  await page.goto(`${playground}&background_response=${responseId}&response_client=${encodeURIComponent(client)}`);
  await page.getByRole("button", { name: "Cancel job" }).click();
  await expect(page.getByText(`Canceled · ${model}`)).toBeVisible();
  await expect(page.getByRole("button", { name: "Cancel job" })).toHaveCount(0);
});
