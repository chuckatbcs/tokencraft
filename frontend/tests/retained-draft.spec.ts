import { expect, test, type Page } from "@playwright/test";

const account = "acct_retaineddraft";
const project = "proj_retaineddraft";
const other = "proj_otherdraft";
const id = "req_01m881w0c8np13xfvetqsbk8m0";
const newId = "req_01m881w0c8np13xfvetqsbk8m1";
const source = "  Synthetic retained design\n  café 🧪  ";
const image = "fixture/image";
const chat = "fixture-chat";
const receiptUrl = `/dashboard/${account}/requests?project_id=${project}&request_id=${id}`;
const deadline = "2099-01-01T00:00:00Z";

async function fixture(page: Page, options: { role?: string; kind?: "image" | "chat"; retained?: object; archiveAt?: string; failSend?: boolean;
  imageBackgrounds?: boolean } = {}) {
  const kind = options.kind ?? "image";
  const trace = {
    id, status: "succeeded", model: kind === "image" ? image : chat, client_ref: "client:studio", provider: "self_hosted",
    created_at: "2026-11-15T12:00:00Z", cost_state: "estimated", chat_options: {},
    estimated_usd_nanos: 14, supplier_settlement: null, mock_reported_usd_nanos: null, mock_result: null,
    routing: { data_requirements: { allowed_regions: ["eu-west"], max_retention_seconds: 0 } },
    upstream: { input_tokens: 12, output_tokens: 3, result_expires_at: deadline },
  };
  const retained = options.retained ?? (kind === "image"
    ? { kind, prompt: source, count: 2, aspect_ratio: "7:5", output: { format: "png", style: "studio" } }
    : { messages: [{ role: "user", content: source }], max_tokens: 128, options: { temperature: 0, top_p: 0.5 }, stream: false });
  const metadata = { phase: "available", media: kind === "image", archive_at: options.archiveAt ?? deadline, expires_at: "2099-02-01T00:00:00Z" };
  const calls: { reveal: number; metadata: number; quotes: Record<string, unknown>[]; submissions: { body: Record<string, unknown>; key: string }[] } = {
    reveal: 0, metadata: 0, quotes: [], submissions: [],
  };
  let removed = false;
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Unavailable in this fixture" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-owner", email: "owner@example.test", display_name: "Studio Operator", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role: "owner" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Studio", is_default: true, role: options.role ?? "developer", client_ref: null },
    { id: other, name: "Other Studio", is_default: false, role: "developer", client_ref: null },
  ] }));
  await page.route("**/v1/model-requests?*", (route) => route.fulfill({ json: { requests: [trace], next_after: null } }));
  await page.route(`**/v1/model-requests/${id}?*`, (route) => route.fulfill({ json: trace }));
  await page.route(`**/v1/model-requests/${newId}?*`, (route) => route.fulfill({ json: { ...trace, id: newId, status: "queued" } }));
  await page.route(`**/v1/requests/${id}/trace?*`, (route) => route.fulfill({ json: {
    revision: "fixture", observed_at: trace.created_at, analysis_available: false,
    evidence: { request_id: id, status: trace.status, steps: [], coverage: [] },
  } }));
  await page.route(`**/v1/requests/${id}/content?*`, (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("project_id")).toBe(project);
    expect(params.get("account_id")).toBe(account);
    if (params.get("metadata_only")) {
      calls.metadata++;
      return route.fulfill({ json: removed ? { ...metadata, phase: "removed" } : metadata });
    }
    calls.reveal++;
    return route.fulfill({ json: { ...metadata, input: retained } });
  });
  await page.route("**/v1/catalog/models/scoped?*", (route) => route.fulfill({ json: {
    revision: "fixture", models: [{ id: chat, text: true, image: false, aspect_ratios: [] },
      { id: image, image: true, text: false, aspect_ratios: ["1:1", "7:5"],
        ...(options.imageBackgrounds && { capabilities: [{ kind: "text_to_image", output: { formats: ["png"], backgrounds: ["transparent", "opaque"] } }] }) }],
  } }));
  await page.route("**/v1/catalog/quotes/scoped?*", (route) => {
    const input = route.request().postDataJSON();
    calls.quotes.push({ ...input, client: new URL(route.request().url()).searchParams.get("client_ref") });
    return route.fulfill({ json: {
      id: "quo_scoped_fixture", catalog_revision: "fixture", input, currency: "USD", max_total_usd_nanos: null,
      prompt_mode: input.workload.kind === "image" ? "image" : "chat", candidates: [{ selected: true, live: true,
        reason: "eligible", estimated_usd_nanos: 19, applied_aspect_ratio: input.workload.aspect_ratio ?? null,
        applied_output: input.operation?.output }],
    } });
  });
  await page.route("**/v1/model-requests", (route) => {
    expect(route.request().method()).toBe("POST");
    calls.submissions.push({ body: route.request().postDataJSON(), key: route.request().headers()["idempotency-key"] });
    if (options.failSend) return route.fulfill({ status: 503, json: { error: { code: "database_busy", message: "Receipt interrupted." } } });
    return route.fulfill({ status: 202, headers: { "TokenCraft-Request-Id": newId }, json: { id: newId } });
  });
  return { calls, remove: () => { removed = true; } };
}

test("Playground sends the reviewed PNG background with the original quote", async ({ page }) => {
  const { calls } = await fixture(page, { imageBackgrounds: true });
  const query = new URLSearchParams({ account_id: account, project_id: project, model: image });
  await page.goto(`/playground?${query}`);
  await page.getByRole("textbox", { name: "Image prompt" }).fill("Synthetic isolated shape");
  const background = page.getByRole("combobox", { name: "Background", exact: true });
  await background.click();
  await page.getByRole("option", { name: "Transparent", exact: true }).click();
  await expect.poll(() => calls.quotes.at(-1)?.operation).toEqual({ kind: "text_to_image", output: { background: "transparent" } });
  await page.getByRole("button", { name: "Run model", exact: true }).click();
  await expect.poll(() => calls.submissions.length).toBe(1);
  expect(calls.submissions[0].body).toMatchObject({
    quote_id: "quo_scoped_fixture", image_prompt: "Synthetic isolated shape",
    input: { model: image, operation: { kind: "text_to_image", output: { background: "transparent" } } },
  });
});

async function revealAndOpen(page: Page, kind = "media") {
  await page.goto(receiptUrl);
  await expect(page.getByRole("button", { name: "Open in Playground" })).toHaveCount(0);
  await page.getByRole("button", { name: `Reveal ${kind}` }).click();
  await page.getByRole("button", { name: "Open in Playground" }).click();
  await expect(page.getByText("Review retained input", { exact: true })).toBeVisible();
}

async function browserPersistence(page: Page) {
  return page.evaluate(() => JSON.stringify([location.href, history.state, { ...localStorage }, { ...sessionStorage }]));
}

test("retained image opens an exact scoped draft and submits only after a fresh estimate", async ({ page }) => {
  const { calls } = await fixture(page);
  await revealAndOpen(page);
  expect(calls.reveal).toBe(1);
  await expect(page.getByRole("textbox", { name: "Image prompt" })).toHaveValue(source);
  await expect(page.getByLabel(/Aspect ratio/)).toContainText("7:5");
  await expect(page.getByRole("spinbutton", { name: "Image count" })).toHaveValue("2");
  await expect(page.getByText("Retained output settings · PNG · studio")).toBeVisible();
  expect(await browserPersistence(page)).not.toContain("Synthetic retained design");
  const run = page.getByRole("button", { name: "Run model", exact: true });
  await expect(run).toBeEnabled();
  expect(calls.quotes.at(-1)).toMatchObject({ model: image, client: "client:studio",
    workload: { kind: "image", count: 2, aspect_ratio: "7:5", max_relative_error_bps: 0 },
    operation: { kind: "text_to_image", output: { format: "png", style: "studio" } },
    data_requirements: { allowed_regions: ["eu-west"], max_retention_seconds: 0 },
  });
  expect(JSON.stringify(calls.quotes)).not.toContain("Synthetic retained design");
  expect(calls.submissions).toHaveLength(0);
  await run.click();
  await expect.poll(() => calls.submissions.length).toBe(1);
  expect(calls.submissions[0].key).toMatch(/^[0-9a-f-]{36}$/);
  expect(calls.submissions[0].body).toMatchObject({ image_prompt: source, client_ref: "client:studio", account_id: account,
    project_id: project, quote_id: "quo_scoped_fixture", input: { model: image } });
  await expect(page.getByText("Review retained input", { exact: true })).toHaveCount(0);
  expect(calls.metadata).toBeGreaterThanOrEqual(3);
  expect(await browserPersistence(page)).not.toContain("Synthetic retained design");
});

test("single-message chat is preserved and removed retention blocks a new run", async ({ page }) => {
  const { calls, remove } = await fixture(page, { kind: "chat" });
  await revealAndOpen(page, "chat");
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveValue(source);
  await expect(page.getByRole("spinbutton", { name: "Max output tokens" })).toHaveValue("128");
  await expect(page.getByText("Temperature 0", { exact: true })).toBeVisible();
  await expect(page.getByText("Top p 0.5", { exact: true })).toBeVisible();
  const run = page.getByRole("button", { name: "Run model", exact: true });
  await expect(run).toBeEnabled();
  remove();
  await run.click();
  await expect(page.getByText("The retained input is no longer available for this draft.")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveValue("");
  expect(calls.submissions).toHaveLength(0);
});

test("retained text is cleared after an ambiguous submission and only the receipt can be recovered", async ({ page }) => {
  const { calls } = await fixture(page, { kind: "chat", failSend: true });
  await revealAndOpen(page, "chat");
  const run = page.getByRole("button", { name: "Run model", exact: true });
  await expect(run).toBeEnabled();
  await run.click();
  await expect(page.getByText("Receipt interrupted.", { exact: true })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveValue("");
  expect(calls.submissions[0].body).toMatchObject({ messages: [{ role: "user", content: source }], chat_options: { temperature: 0, top_p: 0.5 } });
  await expect(page.getByText(/Recovery checks the gateway for the original receipt/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Recover receipt", exact: true })).toBeVisible();
  expect(await browserPersistence(page)).not.toContain("Synthetic retained design");
});

test("a history-only role can reveal input without staging it", async ({ page }) => {
  const { calls } = await fixture(page, { role: "client_viewer" });
  await page.goto(receiptUrl);
  await page.getByRole("button", { name: "Reveal media" }).click();
  await expect(page.getByText(/Synthetic retained design/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Open in Playground" })).toHaveCount(0);
  expect(calls.submissions).toHaveLength(0);
});

test("tool histories stay readable without reducing them to a one-message draft", async ({ page }) => {
  const { calls } = await fixture(page, { kind: "chat", retained: {
    messages: [{ role: "user", content: source }, { role: "tool", content: "Synthetic tool output" }], max_tokens: 128,
  } });
  await page.goto(receiptUrl);
  await page.getByRole("button", { name: "Reveal chat" }).click();
  await expect(page.getByText(/Synthetic retained design/)).toBeVisible();
  await expect(page.getByRole("button", { name: "Open in Playground" })).toHaveCount(0);
  expect(calls.submissions).toHaveLength(0);
});

test("a retained draft clears when its warm window ends", async ({ page }) => {
  await page.clock.install({ time: new Date("2026-12-06T12:00:00Z") });
  const { calls } = await fixture(page, { kind: "chat", archiveAt: "2026-12-06T12:02:00Z" });
  await revealAndOpen(page, "chat");
  const prompt = page.getByRole("textbox", { name: "Message", exact: true });
  await expect(prompt).toHaveValue(source);
  await page.clock.fastForward(2 * 60_000);
  await expect(page.getByText(/The retained draft expired/)).toBeVisible();
  await expect(prompt).toHaveValue("");
  expect(calls.submissions).toHaveLength(0);
});
