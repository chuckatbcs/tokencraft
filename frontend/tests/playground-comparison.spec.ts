import { expect, test, type Page } from "@playwright/test";

const account = "acct_studio";
const project = "proj_studio";
const batch = "batch_01m881w0c8np13xfvetqsbk8m0";
const request = "req_01m881w0c8np13xfvetqsbk8m0";
const scope = `account_id=${account}&project_id=${project}`;
const path = `/playground?${scope}`;

async function mockProject(page: Page, role = "admin") {
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found", message: "Unavailable in this fixture" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/commerce", (route) => route.fulfill({ json: { managed_credits: false, checkout: false } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-user", email: "studio@example.test", display_name: "Studio Operator", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role: "owner" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [{ id: project, name: "Studio", role, is_default: true, client_ref: null }] }));
}

test("Playground compares scoped model outputs and recovers the original throttled admission", async ({ page }) => {
  await mockProject(page);
  await page.route("**/v1/catalog/models/scoped?*", (route) => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    return route.fulfill({ json: { models: ["model-alpha", "model-beta", "model-vision"].map((id) => ({
      id, text: id !== "model-vision", image: id === "model-vision", aspect_ratios: [],
    })) } });
  });
  await page.route("**/v1/catalog/quotes/scoped?*", (route) => route.fulfill({ json: {
    id: "quote-fixture", input: route.request().postDataJSON(), prompt_mode: "chat",
    candidates: [{ selected: true, live: true, estimated_usd_nanos: 100_000 }],
  } }));

  const writes: { key: string; body: unknown }[] = [];
  const expiresAt = new Date(Date.now() + 60_000).toISOString();
  function receipt(done: boolean) {
    return { id: batch, created_at: "2026-05-02T12:00:00Z", item_count: 2, status_url: `/v1/chat/batches/${batch}?${scope}`,
      status: done ? "completed" : "in_progress", progress: {
        submitting: 0, running: 0, queued: done ? 0 : 1, succeeded: done ? 1 : 0, failed: 1, canceled: 0, awaiting_reconciliation: 0,
      }, items: [
        { ordinal: 0, custom_id: "model-alpha", status: done ? "succeeded" : "queued", request_id: request,
          status_url: `/v1/requests/${request}?${scope}`, error_code: null, can_cancel: !done },
        { ordinal: 1, custom_id: "model-beta", status: "failed", request_id: null,
          status_url: null, error_code: "provider_credential_unavailable", can_cancel: false },
      ],
    };
  }

  await page.route(/\/v1\/chat\/batches(?:[/?]|$)/, (route) => {
    const http = route.request();
    const url = new URL(http.url());
    expect(url.searchParams.get("account_id")).toBe(account);
    expect(url.searchParams.get("project_id")).toBe(project);
    if (http.method() === "GET") {
      expect(url.pathname).toBe(`/v1/chat/batches/${batch}`);
      return route.fulfill({ json: receipt(true) });
    }
    expect(http.headers()["x-tokencraft-app-ref"]).toBe("playground-comparison");
    writes.push({ key: http.headers()["idempotency-key"], body: http.postDataJSON() });
    return writes.length === 1
      ? route.fulfill({ status: 429, headers: { "Retry-After": "1" }, json: { error: { code: "submission_rate_limit", message: "Submission rate limit reached." } } })
      : route.fulfill({ status: 202, json: receipt(false) });
  });

  await page.route(`**/v1/requests/${request}?*`, (route) => {
    expect(new URL(route.request().url()).searchParams.get("project_id")).toBe(project);
    return route.fulfill({ json: { id: request, project_id: project, provider: "self_hosted", status: "succeeded",
      quote: { selected_offer_id: "alpha-offer", input: { model: "model-alpha" }, candidates: [{ offer_id: "alpha-offer", estimated_usd_nanos: 100_000 }],
        provider_routing: { sort: "throughput" }, performance_window: { applied: true, targets_outcome: "met" } },
      supplier_settlement: { amount_usd_nanos: "200000", revision: 1, recorded_at: "2026-05-02T12:00:03Z" },
      upstream: { result_expires_at: expiresAt, output_tokens: 42, reported_usd_nanos: "300000" },
      events: [{ kind: "accepted", at: "2026-05-02T12:00:00Z" }, { kind: "provider_completed", at: "2026-05-02T12:00:02.500Z" }],
    } });
  });
  await page.route(`**/v1/requests/${request}/result?*`, (route) => {
    expect(new URL(route.request().url()).searchParams.get("account_id")).toBe(account);
    expect(new URL(route.request().url()).searchParams.get("project_id")).toBe(project);
    return route.fulfill({ json: { request_id: request, result: { text: "Alpha’s answer", finish_reason: "stop" }, expires_at: expiresAt } });
  });

  const prompt = "Use the same synthetic prompt for every model.";
  await page.goto(path);
  await page.getByRole("textbox", { name: "Message", exact: true }).fill("Separate single-run draft.");
  await page.getByRole("button", { name: "Compare models", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Compare chat models" })).toBeVisible();
  await page.getByRole("textbox", { name: "Shared prompt" }).fill(prompt);
  await page.getByRole("spinbutton", { name: "Output tokens per model" }).fill("150");
  await page.getByRole("combobox", { name: "Routing preference" }).click();
  await page.getByRole("option", { name: "Output throughput" }).click();
  await page.getByRole("combobox", { name: "Service tier" }).click();
  await page.getByRole("option", { name: "Flex", exact: true }).click();
  await page.getByText("Performance targets", { exact: true }).click();
  await page.getByRole("spinbutton", { name: "Maximum first-output p90 (ms)" }).fill("350");
  await page.getByRole("spinbutton", { name: "Minimum throughput p10 (tokens/s)" }).fill("25");
  await page.getByRole("button", { name: "Run comparison" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "Submission rate limit reached." })).toBeVisible();
  const retry = page.getByRole("button", { name: "Retry comparison" });
  await expect(retry).toBeEnabled();
  await retry.click();
  await expect(page).toHaveURL(new RegExp(`comparison_batch=${batch}$`));
  expect(writes).toHaveLength(2);
  expect(writes[0].key).toBeTruthy();
  expect(writes[1]).toEqual(writes[0]);
  expect(writes[0].body).toEqual({ requests: ["model-alpha", "model-beta"].map((model) => ({
    custom_id: model, body: { model, messages: [{ role: "user", content: prompt }], max_completion_tokens: 150, service_tier: "flex",
      provider: { sort: "throughput", performance_targets: { max_first_output_p90_ms: 350, min_throughput_p10_tokens_per_second: 25 } } },
  })) });
  const alpha = page.getByRole("article", { name: "Result for model-alpha" });
  const beta = page.getByRole("article", { name: "Result for model-beta" });
  await expect(alpha.getByText("Alpha’s answer")).toBeVisible();
  await expect(alpha.getByText("2.50 s", { exact: true })).toBeVisible();
  await expect(alpha.getByText("Supplier settled", { exact: true })).toBeVisible();
  await expect(alpha.getByText("Self-hosted", { exact: true })).toBeVisible();
  await expect(alpha.getByText("Ranked by output throughput")).toBeVisible();
  await expect(alpha.getByText("Matched at admission")).toBeVisible();
  await expect(alpha.getByRole("link", { name: "Open request" })).toHaveAttribute("href", `/dashboard/${account}/requests?project_id=${project}&request_id=${request}`);
  await expect(beta.getByText("This model was not admitted. provider credential unavailable.")).toBeVisible();

  await page.getByRole("button", { name: "Single run", exact: true }).click();
  await expect(page.getByRole("textbox", { name: "Message", exact: true })).toHaveValue("Separate single-run draft.");
  await page.getByRole("button", { name: "Compare models", exact: true }).click();
  await expect(alpha.getByText("Alpha’s answer")).toBeVisible();
  expect(await page.evaluate((sharedPrompt) => Object.values(localStorage).some((value) => value.includes(sharedPrompt)), prompt)).toBe(false);
  expect(new URL(page.url()).search).not.toContain("synthetic");
  await page.reload();
  await expect(alpha.getByText("Alpha’s answer")).toBeVisible();
  await expect(page.getByRole("textbox", { name: "Shared prompt" })).toHaveValue("");
  expect(writes).toHaveLength(2);
});

test("Playground omits the comparison mode for a project client viewer", async ({ page }) => {
  await mockProject(page, "client_viewer");
  await page.goto(`${path}&playground_mode=compare&comparison_batch=${batch}`);
  await expect(page.getByText("Your client viewer role can inspect requests for this client.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Run comparison" })).toHaveCount(0);
});
