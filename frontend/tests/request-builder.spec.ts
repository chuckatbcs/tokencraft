import { expect, test, type Page } from "@playwright/test";

const account = "acct_studio";
const project = "proj_studio";
const batchId = "batch_01m881w0c8np13xfvetqsbk8m0";
const requestId = "req_01m881w0c8np13xfvetqsbk8m0";
const path = `/playground?account_id=${account}&project_id=${project}&playground_mode=builder`;

async function mockBuilder(page: Page, role = "admin", clientRef: string | null = null) {
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Unavailable in this fixture" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-user", email: "studio@example.test", display_name: "Studio Operator", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [
    { account_id: account, business_name: "Studio", role: "owner" },
  ] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Studio", role, is_default: true, client_ref: clientRef },
  ] }));
  await page.route("**/v1/catalog/models/scoped?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    return route.fulfill({ json: { providers: ["self_hosted", "openrouter"], models: [
      { id: "model-alpha", text: true, image: false, aspect_ratios: [] },
      { id: "model-beta", text: true, image: false, aspect_ratios: [] },
      { id: "stable-beta", resolved_model: "model-beta", text: true, image: false, aspect_ratios: [] },
      { id: "vision-only", text: false, image: true, aspect_ratios: [] },
    ] } });
  });
  await page.route(`**/v1/projects/${project}/presets?*`, (route) => {
    expect(new URL(route.request().url()).searchParams.get("account_id")).toBe(account);
    return route.fulfill({ json: { presets: [{ slug: "triage", revision: 7, config: { model: "model-alpha", system_message: "Review accurately." } }], next_after: null } });
  });
}

test("Request Builder reviews exportable JSON and retries an exact scoped batch after throttling", async ({ page }) => {
  await mockBuilder(page);
  await page.setViewportSize({ width: 360, height: 800 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async (value: string) => document.documentElement.setAttribute("data-copied-export", value) } });
  });
  const writes: { key: string; body: unknown }[] = [];
  await page.route("**/v1/chat/batches?*", (route) => {
    const http = route.request();
    const params = new URL(http.url()).searchParams;
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    expect(http.headers()["x-tokencraft-app-ref"]).toBe("playground-builder");
    expect(http.method()).toBe("POST");
    const input = http.postDataJSON();
    writes.push({ key: http.headers()["idempotency-key"], body: input });
    if (writes.length === 1) return route.fulfill({ status: 429, headers: { "Retry-After": "1" }, json: { error: { code: "submission_rate_limit", message: "Try again." } } });
    return route.fulfill({ status: 202, json: { id: batchId, item_count: 2, status: "in_progress",
      status_url: `/v1/chat/batches/${batchId}?account_id=${account}&project_id=${project}`,
      items: input.requests.map(({ custom_id }: { custom_id: string }, ordinal: number) => ({ ordinal, custom_id,
        status: "queued", request_id: requestId, error_code: null, can_cancel: true, status_url: `/v1/requests/${requestId}` })),
    } });
  });

  const prompt = "Review this client's example: $(printf 'literal') and `quoted`.";
  await page.goto(path);
  await expect(page.getByRole("heading", { name: "Request Builder", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Add request" }).click();
  await page.getByRole("textbox", { name: "Shared system instructions" }).fill("Be concise.");
  await page.getByRole("textbox", { name: "Shared user prompt" }).fill(prompt);
  await page.getByRole("spinbutton", { name: "Temperature" }).fill("0.2");
  await page.getByText("Advanced sampling", { exact: true }).click();
  await page.getByRole("spinbutton", { name: "Frequency penalty" }).fill("0");
  await page.getByRole("spinbutton", { name: "Presence penalty" }).fill("-0.875");
  await page.getByRole("spinbutton", { name: "Seed" }).fill("0");
  await page.getByRole("spinbutton", { name: "Reasoning token budget" }).fill("192");
  await page.getByRole("checkbox", { name: "Return token log probabilities" }).check();
  await page.getByRole("spinbutton", { name: "Top alternatives per token" }).fill("0");
  await page.getByRole("combobox", { name: "Response format" }).click();
  await page.getByRole("option", { name: "JSON Schema", exact: true }).click();
  const schema = { type: "object", properties: { summary: { type: "string" } }, required: ["summary"] };
  await page.getByRole("textbox", { name: "JSON Schema", exact: true }).fill(JSON.stringify(schema));
  await page.getByText("Provider routing", { exact: true }).click();
  await page.getByRole("textbox", { name: "Only these providers" }).fill("self_hosted");
  await page.getByRole("textbox", { name: "Prompt rate ceiling" }).fill("0");
  await page.getByRole("textbox", { name: "Completion rate ceiling" }).fill("2.000001");
  await page.getByRole("combobox", { name: "Service tier" }).click();
  await page.getByRole("option", { name: "Priority", exact: true }).click();
  await page.getByRole("combobox", { name: "Model routing shortcut" }).click();
  await page.getByRole("option", { name: ":nitro · Output throughput (p10)" }).click();
  await page.getByRole("button", { name: "Build requests" }).click();
  const output = page.getByRole("textbox", { name: "Generated export" });
  const standard = {
    messages: [{ role: "system", content: "Be concise." }, { role: "user", content: prompt }], max_completion_tokens: 512,
    temperature: 0.2, service_tier: "priority", response_format: { type: "json_schema", json_schema: { name: "result", schema } },
    frequency_penalty: 0, presence_penalty: -0.875, seed: 0, reasoning: { max_tokens: 192 },
    logprobs: true, top_logprobs: 0,
    provider: { only: ["self_hosted"], max_price: { prompt: "0", completion: "2.000001" } },
  };
  expect(JSON.parse(await output.inputValue())).toEqual({ model: "model-alpha:nitro", ...standard });
  await page.getByRole("button", { name: "cURL", exact: true }).click();
  await page.getByRole("button", { name: "Copy export" }).click();
  await expect(page.getByRole("status").filter({ hasText: "Copied." })).toBeVisible();
  const copied = await page.locator("html").getAttribute("data-copied-export");
  expect(copied).toContain('${TOKENCRAFT_API_KEY}');
  expect(copied).toContain(`client'"'"'s example`);
  expect(copied).toContain("--data-binary");
  await page.getByRole("button", { name: "TypeScript SDK", exact: true }).click();
  await expect(output).toHaveValue(/client\.chatCompletion/);
  await page.getByRole("button", { name: "Fetch", exact: true }).click();
  await expect(output).toHaveValue(/v1\/chat\/completions/);
  expect(writes).toHaveLength(0);

  await page.getByRole("button", { name: "JSON editor", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Request set JSON" });
  const imported = { requests: [
    { custom_id: "ticket-A", body: { model: "model-alpha:floor", ...standard } },
    { custom_id: "ticket-B", body: { model: "stable-beta", ...standard, max_completion_tokens: 256 } },
  ] };
  await editor.fill(JSON.stringify({ requests: [{ ...imported.requests[0], body: { ...imported.requests[0].body, logprobs: false } }] }));
  await page.getByRole("button", { name: "Apply request JSON" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "logprobs enabled" })).toBeVisible();
  await editor.fill(JSON.stringify({ requests: [{ ...imported.requests[0],
    body: { ...imported.requests[0].body, provider: { ...standard.provider, sort: "latency" } } }] }));
  await page.getByRole("button", { name: "Apply request JSON" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "shortcut conflicts" })).toBeVisible();
  await editor.fill(JSON.stringify({ requests: [{ ...imported.requests[0], body: { ...imported.requests[0].body, seed: 1.5 } }] }));
  await page.getByRole("button", { name: "Apply request JSON" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "signed 32-bit integer" })).toBeVisible();
  await editor.fill(JSON.stringify({ requests: [{ ...imported.requests[0], body: {
    ...imported.requests[0].body, reasoning: { max_tokens: 512 },
  } }] }));
  await page.getByRole("button", { name: "Apply request JSON" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "below the total output token limit" })).toBeVisible();
  await editor.fill(JSON.stringify({ ...imported, requests: [{ ...imported.requests[0], body: { ...standard, model: "outside-scope" } }] }));
  await page.getByRole("button", { name: "Apply request JSON" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "available to this project" })).toBeVisible();
  await editor.fill(JSON.stringify(imported));
  await page.getByRole("button", { name: "Apply request JSON" }).click();
  await page.getByRole("button", { name: "Batch JSON", exact: true }).click();
  expect(JSON.parse(await output.inputValue())).toEqual(imported);
  await page.getByRole("button", { name: "Review batch", exact: true }).click();
  await expect(page.getByRole("list", { name: "Reviewed requests" }).getByText("stable-beta")).toBeVisible();
  expect(writes).toHaveLength(0);
  await page.getByRole("button", { name: "Confirm batch submission" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Retry to recover" })).toBeVisible();
  await page.getByRole("button", { name: "Hide review" }).click();
  await page.getByRole("button", { name: "Resume batch review" }).click();
  const retry = page.getByRole("button", { name: "Retry original batch" });
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect(page.getByRole("link", { name: "Open batch" })).toHaveAttribute("href", `/dashboard/${account}/requests/batches?project_id=${project}&batch_id=${batchId}`);
  expect(writes).toEqual([{ key: writes[0].key, body: imported }, { key: writes[0].key, body: imported }]);
  expect(writes[0].key).toBeTruthy();
  expect(await page.evaluate((value) => Object.values(localStorage).some((entry) => entry.includes(value)), prompt)).toBe(false);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);
});

test("Request Builder exports the opt-in effective cache-cost sort", async ({ page }) => {
  await mockBuilder(page);
  await page.goto(path);
  await page.getByRole("textbox", { name: "Shared user prompt" }).fill("Review a synthetic cache example.");
  await page.getByText("Provider routing", { exact: true }).click();
  await page.getByRole("combobox", { name: "Performance ranking" }).click();
  await page.getByRole("option", { name: "Effective cache cost (p90 forecast)", exact: true }).click();
  await page.getByRole("button", { name: "Build requests" }).click();
  const output = page.getByRole("textbox", { name: "Generated export" });
  expect(JSON.parse(await output.inputValue()).provider.sort).toBe("effective_cost");
});

test("Request Builder reads scoped offers and preserves exact routing in the reviewed body", async ({ page }) => {
  await mockBuilder(page);
  await page.route("**/v1/catalog/models/model-alpha/offers?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("account_id")).toBe(account);
    expect(query.get("project_id")).toBe(project);
    return route.fulfill({ json: { model: "model-alpha", offers: ["chat-east", "chat-west"].map((id) => ({
      id, provider: "self_hosted", fixture: true, capabilities: [],
      pricing: { kind: "text", usd_nanos_per_1000_input_tokens: 1, usd_nanos_per_1000_output_tokens: 2 },
    })) } });
  });
  await page.goto(path);
  await page.getByRole("textbox", { name: "Shared user prompt" }).fill("Use the reviewed endpoints.");
  await page.getByText("Provider routing", { exact: true }).click();
  await page.getByText("Exact offer routing", { exact: true }).click();
  await page.getByText("Offers for model-alpha", { exact: true }).click();
  await expect(page.getByText("chat-east", { exact: true })).toBeVisible();
  await expect(page.getByText("chat-west", { exact: true })).toBeVisible();
  await page.getByRole("textbox", { name: "Only these offers" }).fill("chat-east, chat-west");
  await page.getByRole("textbox", { name: "Exclude offers" }).fill("chat-private");
  await page.getByRole("textbox", { name: "Preferred offer order" }).fill("chat-west, chat-east");
  await page.getByRole("combobox", { name: "Performance ranking" }).click();
  await page.getByRole("option", { name: "First output latency (p90)", exact: true }).click();
  await page.getByRole("button", { name: "Build requests" }).click();
  await expect(page.getByRole("alert")).toContainText("Exact offer order");
  await page.getByRole("combobox", { name: "Performance ranking" }).click();
  await page.getByRole("option", { name: "Use project policy", exact: true }).click();
  await page.getByRole("button", { name: "Build requests" }).click();
  const request = JSON.parse(await page.getByRole("textbox", { name: "Generated export" }).inputValue());
  expect(request.provider).toEqual({
    only_offers: ["chat-east", "chat-west"],
    ignore_offers: ["chat-private"],
    order_offers: ["chat-west", "chat-east"],
  });
});

test("Request Builder exports an exact project preset without allowing an incompatible batch", async ({ page }) => {
  await mockBuilder(page);
  let submissions = 0;
  await page.route("**/v1/chat/batches?*", (route) => { submissions++; return route.fulfill({ status: 500 }); });
  await page.goto(path);
  await page.getByRole("combobox", { name: "Model 1", exact: true }).click();
  await page.getByRole("option", { name: "@preset/triage@7", exact: true }).click();
  await page.getByRole("textbox", { name: "Shared user prompt" }).fill("Review this fictional support ticket.");
  await page.getByRole("button", { name: "Build requests" }).click();
  const output = page.getByRole("textbox", { name: "Generated export" });
  expect(JSON.parse(await output.inputValue()).model).toBe("@preset/triage@7");
  await page.getByRole("button", { name: "Batch JSON", exact: true }).click();
  await expect(page.getByText("A batch needs concrete model aliases in every row.", { exact: false }).first()).toBeVisible();
  await expect(page.getByRole("button", { name: "Review batch", exact: true })).toHaveCount(0);
  expect(submissions).toBe(0);
});

test("Request Builder validates private metadata and preserves it in the reviewed batch", async ({ page }) => {
  await mockBuilder(page);
  const writes: unknown[] = [];
  await page.route("**/v1/chat/batches?*", (route) => {
    const body = route.request().postDataJSON();
    writes.push(body);
    return route.fulfill({ status: 202, json: { id: batchId, item_count: 1, status: "in_progress",
      status_url: `/v1/chat/batches/${batchId}?account_id=${account}&project_id=${project}`,
      items: [{ ordinal: 0, custom_id: "request-1", status: "queued", request_id: requestId }],
    } });
  });
  await page.goto(path);
  await page.getByRole("textbox", { name: "Shared user prompt" }).fill("Review the example.");
  await page.getByText("Request metadata", { exact: true }).click();
  const field = page.getByRole("textbox", { name: "Private labels (JSON)" });
  const build = page.getByRole("button", { name: "Build requests" });
  for (const invalid of ['{"lane":3}', '{"bad[key]":"private"}', '{"lane":"one","lane":"two"}',
    JSON.stringify({ key: "x".repeat(513) }), JSON.stringify({ ["k".repeat(65)]: "" }),
    JSON.stringify(Object.fromEntries(Array.from({ length: 17 }, (_, n) => [`label-${n}`, ""])))]) {
    await field.fill(invalid);
    await build.click();
    await expect(page.getByRole("alert").filter({ hasText: "16 unique metadata labels" })).toBeVisible();
  }
  await field.fill(JSON.stringify(Object.fromEntries(Array.from({ length: 16 }, (_, n) => [`label-${n}`, "🚀".repeat(300)]))));
  await build.click();
  await expect(page.getByRole("alert").filter({ hasText: "16 KiB" })).toBeVisible();
  const metadata = { workflow: 'synthetic "private": label', version: "" };
  await field.fill(JSON.stringify(metadata));
  await build.click();
  const exportJson = page.getByRole("textbox", { name: "Generated export" });
  expect(JSON.parse(await exportJson.inputValue()).metadata).toEqual(metadata);
  await page.getByRole("button", { name: "JSON editor", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Request set JSON" });
  const draft = JSON.parse(await editor.inputValue());
  draft.requests[0].body.metadata.version = "2";
  await editor.fill(JSON.stringify(draft));
  await page.getByRole("button", { name: "Apply request JSON" }).click();
  expect(JSON.parse(await exportJson.inputValue()).metadata).toEqual({ ...metadata, version: "2" });
  await page.getByRole("button", { name: "Batch JSON", exact: true }).click();
  expect(JSON.parse(await exportJson.inputValue())).toEqual(draft);
  await page.getByRole("button", { name: "Review batch", exact: true }).click();
  await page.getByText("Exact reviewed batch JSON").click();
  await expect(page.getByRole("region", { name: "Review batch submission" }).locator("pre")).toContainText('"version": "2"');
  expect(writes).toEqual([]);
  await page.getByRole("button", { name: "Confirm batch submission" }).click();
  await expect(page.getByRole("link", { name: "Open batch" })).toBeVisible();
  expect(writes).toEqual([draft]);
  expect(await page.evaluate(() => JSON.stringify([Object.values(localStorage), Object.values(sessionStorage)]))).not.toContain("synthetic");
});

test("Request Builder exports original tool text with its explicit byte cap", async ({ page }) => {
  await mockBuilder(page);
  await page.goto(path);
  await page.getByRole("button", { name: "JSON editor", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Request set JSON" });
  const apply = page.getByRole("button", { name: "Apply request JSON" });
  const body = { model: "model-alpha", tool_result_max_bytes: 64, messages: [
    { role: "user", content: "What did the lookup return?" },
    { role: "assistant", content: null, tool_calls: [
      { id: "call_1", type: "function", function: { name: "lookup", arguments: "{}" } },
    ] },
    { role: "tool", tool_call_id: "call_1", content: "🧾 Résultat du document. ".repeat(260) },
  ] };
  await editor.fill(JSON.stringify({ ...body, tool_result_max_bytes: 63 }));
  await apply.click();
  await expect(page.getByRole("alert")).toContainText("64 to 4096");
  await editor.fill(JSON.stringify({ ...body, messages: [body.messages[0], body.messages[2]] }));
  await apply.click();
  await expect(page.getByRole("alert")).toContainText("matching preceding assistant tool call ID");
  await editor.fill(JSON.stringify(body));
  await apply.click();
  expect(JSON.parse(await page.getByRole("textbox", { name: "Generated export" }).inputValue())).toEqual(body);
  await expect(page.getByText("Tool exchanges and result byte limits can be exported as individual chat requests.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Review batch", exact: true })).toHaveCount(0);
});

test("Request Builder does not load for a project client viewer", async ({ page }) => {
  await mockBuilder(page, "client_viewer");
  await page.goto(path);
  await expect(page.getByText("Your client viewer role can inspect requests for this client.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Request Builder", exact: true })).toHaveCount(0);
});

test("AI planner uses one capped scoped request, recovers its receipt, and leaves execution for review", async ({ page }) => {
  const clientRef = "planner-client";
  await mockBuilder(page, "developer", clientRef);
  const drafts = { requests: [
    { custom_id: "first", body: { model: "model-beta", messages: [{ role: "user", content: "Summarize the sample." }] } },
    { custom_id: "second", body: { model: "stable-beta", messages: [{ role: "user", content: "Extract key points." }] } },
  ] };
  const posts: { key: string; body: unknown }[] = [];
  function planReceipt(done: boolean) {
    return { id: batchId, item_count: 1, status: done ? "completed" : "in_progress",
      status_url: `/v1/chat/batches/${batchId}?account_id=${account}&project_id=${project}`,
      items: [{ ordinal: 0, custom_id: "request-plan", status: done ? "succeeded" : "queued", request_id: requestId }],
    };
  }
  await page.route(/\/v1\/chat\/batches(?:[/?]|$)/, (route) => {
    const http = route.request();
    const url = new URL(http.url());
    expect(url.searchParams.get("account_id")).toBe(account);
    expect(url.searchParams.get("project_id")).toBe(project);
    expect(http.headers()["x-tokencraft-client-ref"]).toBe(clientRef);
    if (http.method() === "GET") {
      expect(url.pathname).toBe(`/v1/chat/batches/${batchId}`);
      return route.fulfill({ json: planReceipt(true) });
    }
    expect(http.headers()["x-tokencraft-app-ref"]).toBe("request-builder-planner");
    expect(http.headers()["x-tokencraft-max-cost-nanos"]).toBe("10000000");
    posts.push({ key: http.headers()["idempotency-key"], body: http.postDataJSON() });
    return posts.length === 1
      ? route.fulfill({ status: 429, json: { error: { code: "submission_rate_limit", message: "Retry planner admission." } } })
      : route.fulfill({ status: 202, json: planReceipt(false) });
  });
  await page.route(`**/v1/requests/${requestId}/result?*`, (route) => {
    const http = route.request();
    expect(http.headers()["x-tokencraft-client-ref"]).toBe(clientRef);
    expect(new URL(http.url()).searchParams.get("project_id")).toBe(project);
    return route.fulfill({ json: { result: { text: JSON.stringify(drafts), finish_reason: "stop" }, expires_at: new Date(Date.now() + 60_000).toISOString() } });
  });

  await page.goto(path);
  await page.getByRole("button", { name: "Plan with AI", exact: true }).click();
  await page.getByRole("combobox", { name: "Planner model", exact: true }).click();
  await page.getByRole("option", { name: "model-alpha", exact: true }).click();
  await page.getByRole("checkbox", { name: "model-beta", exact: true }).check();
  await page.getByRole("checkbox", { name: "stable-beta · model-beta", exact: true }).check();
  const instruction = "Make a concise summary request and a key-points request.";
  await page.getByRole("textbox", { name: "Planning instructions" }).fill(instruction);
  const generate = page.getByRole("button", { name: "Generate request plan" });
  await expect(generate).toBeDisabled();
  await page.getByRole("textbox", { name: "Maximum estimated planner cost (USD)" }).fill("0.01");
  await generate.click();
  await page.getByRole("button", { name: "Retry planner request" }).click();
  const editor = page.getByRole("textbox", { name: "Request set JSON" });
  await expect(editor).toBeVisible();
  expect(JSON.parse(await editor.inputValue())).toEqual(drafts);
  expect(posts).toHaveLength(2);
  expect(posts[0].key).toBeTruthy();
  expect(posts[0]).toEqual(posts[1]);
  const dispatched = posts[0].body as { requests: { custom_id: string; body: { model: string; messages: { role: string; content: string }[]; response_format: unknown } }[] };
  expect(dispatched.requests).toHaveLength(1);
  expect(dispatched.requests[0].body.model).toBe("model-alpha");
  expect(dispatched.requests[0].body.response_format).toEqual({ type: "json_object" });
  expect(dispatched.requests[0].body).not.toHaveProperty("tools");
  expect(JSON.parse(dispatched.requests[0].body.messages[1].content)).toEqual({ target_models: ["model-beta", "stable-beta"], instructions: instruction });
  await expect(page.getByRole("button", { name: "Review batch", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Confirm batch submission" })).toHaveCount(0);
});

test("AI planner rejects a foreign result receipt and a substituted target model", async ({ page }) => {
  await mockBuilder(page);
  let reads = 0;
  await page.route(/\/v1\/chat\/batches(?:[/?]|$)/, (route) => route.fulfill({ json: {
    id: batchId, item_count: 1, status: "completed", status_url: `/v1/chat/batches/${batchId}?account_id=${account}&project_id=${project}`,
    items: [{ ordinal: 0, custom_id: "request-plan", status: "succeeded", request_id: requestId }],
  } }));
  await page.route(`**/v1/requests/${requestId}/result?*`, (route) => route.fulfill({ json: {
    request_id: ++reads === 1 ? "req_01m881w0c8np13xfvetqsbk8m1" : requestId,
    result: { text: JSON.stringify({ requests: [{ custom_id: "wrong", body: { model: "model-alpha", messages: [{ role: "user", content: "Substituted target" }] } }] }) },
    expires_at: new Date(Date.now() + 60_000).toISOString(),
  } }));
  await page.goto(path);
  await page.getByRole("button", { name: "Plan with AI", exact: true }).click();
  await page.getByRole("combobox", { name: "Planner model", exact: true }).click();
  await page.getByRole("option", { name: "model-alpha", exact: true }).click();
  await page.getByRole("checkbox", { name: "model-beta", exact: true }).check();
  await page.getByRole("textbox", { name: "Planning instructions" }).fill("Draft a fictional summary request.");
  await page.getByRole("textbox", { name: "Maximum estimated planner cost (USD)" }).fill("0.01");
  await page.getByRole("button", { name: "Generate request plan" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "did not match the admitted request" })).toBeVisible();
  await page.getByRole("button", { name: "Read planner result again" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "did not keep the selected target models" })).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Request set JSON" })).toHaveCount(0);
});
