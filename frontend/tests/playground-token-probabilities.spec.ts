import { expect, test } from "@playwright/test";

test("Playground quotes token probability support and inspects retained evidence in provider order", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 800 });
  const account = "acct_probability";
  const project = "proj_probability";
  const plain = "fixture-plain";
  const model = "fixture-probability";
  const id = "req_01m881w0c8np13xfvetqsbk8m0";
  const deadline = "2099-01-01T00:00:00Z";
  const base = `/playground?account_id=${account}&project_id=${project}`;
  const prompt = "Synthetic prompt for probability inspection.";
  const features = ["text_output", "logprobs", "top_logprobs"];
  const capable = { kind: "chat", features, output: { formats: ["json"] } };
  const plainCapability = { ...capable, features: ["text_output"] };
  const quoteInputs: { model: string; operation?: { kind: string; features: string[] } }[] = [];
  const submissions: { key: string; body: Record<string, unknown> }[] = [];
  let offerReads = 0;
  const trace = {
    id, model, status: "succeeded", client_ref: null, provider: "self_hosted", created_at: "2026-11-01T12:00:00Z",
    cost_state: "estimated", chat_options: {}, routing: null, estimated_usd_nanos: 25,
    mock_reported_usd_nanos: null, mock_result: null, supplier_settlement: null,
    upstream: { adapter: "openai_compatible_chat", result_expires_at: deadline, input_tokens: 12, output_tokens: 26 },
  };
  const tokens = [
    { token: "Hello", logprob: -0.125, bytes: [72, 101, 108, 108, 111],
      top_logprobs: [{ token: "Hi", logprob: -3.5, bytes: [72, 105] }] },
    { token: " world", logprob: -0.4, bytes: null, top_logprobs: [] },
    ...Array.from({ length: 23 }, () => ({ token: "!", logprob: -0.1, bytes: [33] })),
    { token: " 🐱", logprob: -20, bytes: [32, 240, 159, 144, 177], top_logprobs: [{ token: "!", logprob: -0.01 }] },
  ];
  const text = tokens.map(({ token }) => token).join("");

  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-user", email: "test@example.test", email_verified: true }, session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Fixture", role: "owner" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [{ id: project, name: "Fixture", is_default: true, role: "developer", client_ref: null }] }));
  await page.route("**/v1/catalog/models/scoped?*", (route) => route.fulfill({ json: {
    revision: "fixture", models: [
      { id: plain, text: true, image: false, aspect_ratios: [], capabilities: [plainCapability] },
      { id: model, text: true, image: false, aspect_ratios: [], capabilities: [capable] },
    ],
  } }));
  await page.route("**/v1/catalog/models/*/offers?*", (route) => {
    offerReads++;
    return route.fulfill({ json: { model, offers: [] } });
  });
  await page.route("**/v1/catalog/quotes/scoped?*", (route) => {
    const scope = new URL(route.request().url()).searchParams;
    expect(scope.get("account_id")).toBe(account);
    expect(scope.get("project_id")).toBe(project);
    const input = route.request().postDataJSON();
    quoteInputs.push(input);
    return route.fulfill({ json: {
      id: "quo_probability_fixture", input, catalog_revision: "fixture", currency: "USD", prompt_mode: "chat", max_total_usd_nanos: null,
      candidates: [{ selected: true, live: true, reason: "eligible", estimated_usd_nanos: 25,
        capability: input.model === model ? capable : plainCapability }],
    } });
  });
  await page.route("**/v1/model-requests", (route) => {
    submissions.push({ key: route.request().headers()["idempotency-key"], body: route.request().postDataJSON() });
    if (submissions.length === 1) return route.fulfill({ status: 503, json: { error: { code: "database_busy", message: "Receipt interrupted." } } });
    return route.fulfill({ status: 202, headers: { "TokenCraft-Request-Id": id }, json: { id } });
  });
  await page.route(`**/v1/model-requests/${id}?*`, (route) => route.fulfill({ json: trace }));
  await page.route(`**/v1/requests/${id}/trace?*`, (route) => route.fulfill({ json: {
    revision: "fixture", observed_at: trace.created_at, analysis_available: false,
    evidence: { request_id: id, status: trace.status, steps: [], coverage: [] },
  } }));
  await page.route(`**/v1/model-requests/${id}/result?*`, (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    return route.fulfill({ json: { expires_at: deadline, result: { text, finish_reason: "stop", logprobs: { content: tokens } } } });
  });

  await page.goto(`${base}&model=${plain}`);
  await expect(page.getByRole("textbox", { name: "Message" })).toBeVisible();
  await page.getByText("Advanced settings", { exact: true }).click();
  await expect(page.getByRole("checkbox", { name: "Return token log probabilities" })).toHaveCount(0);
  await page.goto(`${base}&model=${model}`);
  await page.getByRole("textbox", { name: "Message" }).fill(prompt);
  await page.getByText("Advanced settings", { exact: true }).click();
  await page.getByRole("checkbox", { name: "Return token log probabilities" }).check();
  await page.getByRole("spinbutton", { name: "Top alternatives per token" }).fill("2");
  await expect.poll(() => quoteInputs.at(-1)?.operation?.features).toEqual(features);
  expect(offerReads).toBe(0);
  await page.getByRole("button", { name: "Run model" }).click();
  await expect(page.getByText("Receipt interrupted.")).toBeVisible();
  const original = submissions[0];
  expect(original.key).toBeTruthy();
  expect(original.body).toMatchObject({
    account_id: account, project_id: project, input: { model, operation: { kind: "chat", features } },
    messages: [{ role: "user", content: prompt }], chat_parameters: { logprobs: true, top_logprobs: 2 },
  });
  await page.getByRole("button", { name: "Recover receipt" }).click();
  await expect.poll(() => submissions).toEqual([original, original]);

  const result = page.getByRole("region", { name: "Provider result" });
  await expect(result.getByText(text, { exact: true })).toBeVisible();
  await result.getByText("Token probabilities", { exact: true }).click();
  const evidence = result.getByRole("region", { name: "Token probability evidence" });
  await expect(evidence.getByRole("list", { name: "Provider alternatives" })).toContainText('"Hi"');
  await expect(evidence.getByText("88.25% probability")).toBeVisible();
  const next = evidence.getByRole("button", { name: "Next token" });
  await next.focus();
  await page.keyboard.press("Enter");
  await expect(evidence.getByRole("button", { name: /^Inspect token 2,/ })).toHaveAttribute("aria-pressed", "true");
  await expect(evidence.getByText("No alternatives returned for this token.")).toBeVisible();
  await evidence.getByRole("button", { name: "Lowest probability" }).click();
  await expect(evidence.getByText("Token 26 of 26")).toBeVisible();
  await expect(evidence.getByText("<0.01% probability")).toBeVisible();
  await evidence.getByText("Token bytes", { exact: true }).click();
  await expect(evidence.getByText("20 f0 9f 90 b1")).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
  expect(await page.evaluate(() => JSON.stringify([location.href, history.state, { ...localStorage }, { ...sessionStorage }])))
    .not.toContain(prompt);
});
