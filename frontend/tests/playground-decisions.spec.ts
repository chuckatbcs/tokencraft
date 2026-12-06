import { expect, test, type Page } from "@playwright/test";

const account = "acct_studio";
const project = "proj_studio";
const id = "req_01m881w0c8np13xfvetqsbk8m0";
const query = `account_id=${account}&project_id=${project}`;
const path = `/playground?${query}&playground_mode=decisions`;
const receipt = { id, project_id: project, status_url: `/v1/requests/${id}?${query}`, decision_url: `/v1/decisions/${id}?${query}` };

async function mockWorkspace(page: Page, role = "admin", clientRef: string | null = null) {
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Unavailable in this fixture" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: { user: { id: "fixture-owner", email: "owner@example.test", display_name: "Studio Operator", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role: "owner" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Studio", role, is_default: true, client_ref: clientRef },
  ] }));
  await page.route("**/v1/catalog/models/scoped?*", (route) => route.fulfill({ json: { models: [
    { id: "model-alpha", text: true, image: false, aspect_ratios: [] },
    { id: "image-only", text: false, image: true, aspect_ratios: ["1:1"] },
  ] } }));
}

function checkScope(url: string) {
  const params = new URL(url).searchParams;
  expect(params.get("account_id")).toBe(account);
  expect(params.get("project_id")).toBe(project);
  return params;
}

test("Decisions reviews scoped choice JSON, recovers a throttled admission, and shows the typed result", async ({ page }) => {
  await mockWorkspace(page, "developer", "triage:client");
  await page.setViewportSize({ width: 360, height: 800 });
  const writes: { key: string; body: unknown }[] = [];
  const source = '{"ticket":"Order arrived late","refund_requested":true}';
  const expected = { model: "model-alpha", input: source, question: "Which case queue should receive this ticket?", app_ref: "playground-decisions",
    answer: { type: "choice", options: ["routine", "needs_review"] }, client_ref: "triage:client", max_total_usd_nanos: 10_000_000 };
  const decisionUrl = `${receipt.decision_url}&client_ref=triage:client`;
  await page.route("**/v1/decisions?*", (route) => {
    const http = route.request();
    checkScope(http.url());
    expect(http.method()).toBe("POST");
    writes.push({ key: http.headers()["idempotency-key"], body: http.postDataJSON() });
    return writes.length === 1
      ? route.fulfill({ status: 429, headers: { "Retry-After": "1" }, json: { error: { code: "submission_rate_limit", message: "Too many decisions." } } })
      : route.fulfill({ status: 202, json: { ...receipt, decision_url: decisionUrl }, headers: { Location: decisionUrl, "TokenCraft-Request-Id": id } });
  });
  let reads = 0;
  await page.route(`**/v1/decisions/${id}?*`, (route) => {
    expect(checkScope(route.request().url()).get("client_ref")).toBe("triage:client");
    const done = ++reads >= 2;
    return route.fulfill({ json: { ...receipt, status: done ? "succeeded" : "running", model: "model-alpha", provider: "self_hosted",
      answer_spec: expected.answer, ...(done && { answer: { type: "choice", value: "needs_review" } }),
      usage: { input_tokens: 14, output_tokens: 6 }, estimated_usd_nanos: "10000000", provider_reported_usd_nanos: "1200000",
      cost_state: "provider_reported",
    } });
  });
  await page.goto(path);
  await page.getByRole("textbox", { name: "Source state" }).fill(source);
  await page.getByRole("textbox", { name: "Question", exact: true }).fill(expected.question);
  await page.getByRole("textbox", { name: "Choice IDs, one per line" }).fill("routine\nroutine");
  await page.getByRole("button", { name: "Review decision", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("distinct choice IDs");
  await page.getByRole("textbox", { name: "Choice IDs, one per line" }).fill("routine\nneeds_review");
  await page.getByRole("textbox", { name: "Maximum estimated cost (USD)" }).fill("0.01");
  await page.getByRole("button", { name: "Review decision", exact: true }).click();
  expect(JSON.parse(await page.getByRole("textbox", { name: "Reviewed decision JSON" }).inputValue())).toEqual(expected);
  expect(writes).toHaveLength(0);
  await page.getByRole("button", { name: "Submit decision", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Too many decisions.");
  const retry = page.getByRole("button", { name: "Retry original decision" });
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect(page.getByText("needs_review", { exact: true })).toBeVisible();
  await expect(page.getByText("$0.0012", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open request receipt" })).toHaveAttribute("href", `/dashboard/${account}/requests?project_id=${project}&request_id=${id}`);
  await expect(page).toHaveURL(new RegExp(`decision_request=${id}$`));
  expect(writes[0].key).toBeTruthy();
  expect(writes).toEqual([{ key: writes[0].key, body: expected }, { key: writes[0].key, body: expected }]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  await page.reload();
  await expect(page.getByText("needs_review", { exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Source state" })).toHaveValue("");
  expect(writes).toHaveLength(2);
});

test("Decisions recovers a durable score receipt after reload without storing source state", async ({ page }) => {
  await mockWorkspace(page);
  let posted = "";
  let recovery = "";
  const source = "Synthetic private weekly notes";
  await page.route("**/v1/decisions?*", (route) => {
    checkScope(route.request().url());
    posted = route.request().headers()["idempotency-key"];
    expect(route.request().postDataJSON()).toMatchObject({ input: source, answer: { type: "score", min: -4, max: 4 } });
    return route.fulfill({ status: 503, json: { error: { code: "database_busy", message: "Decision receipt unavailable." } } });
  });
  await page.route("**/v1/requests/receipt?*", (route) => {
    checkScope(route.request().url());
    recovery = route.request().headers()["idempotency-key"];
    return route.fulfill({ json: receipt });
  });
  await page.route(`**/v1/decisions/${id}?*`, (route) => route.fulfill({ json: { ...receipt, status: "succeeded", model: "model-alpha", provider: "self_hosted",
    answer_spec: { type: "score", min: -4, max: 4 }, answer: { type: "score", value: 0 }, cost_state: "estimated",
  } }));
  await page.goto(path);
  await page.getByRole("textbox", { name: "Source state" }).fill(source);
  await page.getByRole("textbox", { name: "Question", exact: true }).fill("How urgent is the trend?");
  await page.getByRole("combobox", { name: "Answer type" }).click();
  await page.getByRole("option", { name: "Integer score", exact: true }).click();
  await page.getByRole("spinbutton", { name: "Minimum score" }).fill("-4");
  await page.getByRole("spinbutton", { name: "Maximum score" }).fill("4");
  await page.getByRole("button", { name: "Review decision", exact: true }).click();
  await page.getByRole("button", { name: "Submit decision", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("Decision receipt unavailable.");
  const localValues = await page.evaluate(() => [...Object.values(sessionStorage), ...Object.values(localStorage)]);
  expect(localValues.join("\n")).not.toContain(source);
  expect(localValues.join("\n")).toContain(posted);
  await page.reload();
  await page.getByRole("button", { name: "Recover decision receipt" }).click();
  await expect(page.getByText("0", { exact: true })).toBeVisible();
  expect(recovery).toBe(posted);
  await expect(page.getByRole("textbox", { name: "Source state" })).toHaveValue("");
});

test("Decisions displays a false answer and clears it when the result expires", async ({ page }) => {
  await mockWorkspace(page);
  let expired = false;
  await page.route(`**/v1/decisions/${id}?*`, (route) => expired
    ? route.fulfill({ status: 410, json: { error: { code: "decision_result_expired", message: "No result remains." } } })
    : route.fulfill({ json: { ...receipt, status: "succeeded", model: "model-alpha", provider: "self_hosted",
      answer_spec: { type: "boolean" }, answer: { type: "boolean", value: false }, cost_state: "estimated",
    } }));
  await page.goto(`${path}&decision_request=${id}`);
  await expect(page.getByText("False", { exact: true })).toBeVisible();
  expired = true;
  await page.reload();
  await expect(page.getByRole("alert")).toContainText("This decision result is no longer retained.");
  await expect(page.getByText("False", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Open request receipt" })).toBeVisible();
});

test("Decisions admission is unavailable to a project client viewer", async ({ page }) => {
  await mockWorkspace(page, "client_viewer", "view-only");
  await page.goto(`${path}&decision_request=${id}`);
  await expect(page.getByText("Your client viewer role can inspect requests for this client.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Decisions", exact: true })).toHaveCount(0);
});
