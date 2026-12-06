import { readFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";

const account = "acct_evaluation";
const project = "proj_evaluation";
const client = "fixtures:customer";
const batch = "batch_01m881w0c8np13xfvetqsbk8m0";
const ids = [1, 2, 3].map((n) => `req_${String(n).padStart(26, "0")}`);
const scope = `account_id=${account}&project_id=${project}`;
const url = `/playground?${scope}&playground_mode=evaluation`;
const cases = [
  { name: "Arithmetic", prompt: "Return only 21.", check: { exact: "21" } },
  { name: "JSON scalar", prompt: "Classify the fixture without using any examples.", check: { pointer: "/r~1c/0", equals: "gold-answer" } },
];

async function mockWorkspace(page: Page, role = "developer") {
  await page.route("**/v1/**", (route) => route.fulfill({ status: 404, json: { error: { code: "not_found" } } }));
  await page.route("**/v1/api_status", (route) => route.fulfill({ json: { ok: true } }));
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-user", email: "evaluation@example.test", email_verified: true }, session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: { accounts: [{ account_id: account, business_name: "Studio", role: "member" }] } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [{ id: project, name: "Studio", role, is_default: true, client_ref: null }] }));
  await page.route("**/v1/catalog/models/scoped?*", (route) => route.fulfill({ json: {
    models: ["alpha-stable", "beta-stable", "latest-alias", "auto-code"].map((id) => ({
      id, text: true, image: false, aspect_ratios: [], ...(id === "latest-alias" && { resolved_model: "alpha-stable" }),
    })),
  } }));
}

test("evaluation reviews and retries one capped batch, then grades retained results without sending answers", async ({ page }) => {
  await mockWorkspace(page);
  await page.setViewportSize({ width: 390, height: 844 });
  type Body = { requests: { custom_id: string; body: { model: string; messages: { content: string }[] } }[] };
  const posts: { key: string; input: Body }[] = [];
  let resultReads = 0;
  await page.route(/\/v1\/chat\/batches(?:[/?]|$)/, (route) => {
    const request = route.request();
    expect(request.headers()["x-tokencraft-client-ref"]).toBe(client);
    if (request.method() === "POST") {
      expect(request.headers()["x-tokencraft-app-ref"]).toBe("playground-evaluation");
      expect(request.headers()["x-tokencraft-max-cost-nanos"]).toBe("50000000");
      posts.push({ key: request.headers()["idempotency-key"], input: request.postDataJSON() });
      if (posts.length === 1) return route.fulfill({ status: 503, json: { error: { code: "database_busy" } } });
    }
    return route.fulfill({ json: {
      id: batch, status: request.method() === "GET" ? "completed" : "in_progress",
      status_url: `/v1/chat/batches/${batch}?${scope}`, item_count: 4,
      items: posts[0].input.requests.map(({ custom_id }, ordinal) => ({
        custom_id, ordinal, request_id: ids[ordinal] ?? null, status: ids[ordinal] ? "succeeded" : "failed",
        error_code: ids[ordinal] ? null : "provider_unavailable",
      })),
    } });
  });
  for (const [index, id] of ids.entries()) {
    await page.route(`**/v1/requests/${id}?*`, (route) => {
      expect(new URL(route.request().url()).searchParams.get("project_id")).toBe(project);
      expect(route.request().headers()["x-tokencraft-client-ref"]).toBe(client);
      return route.fulfill({ json: { id, project_id: project, client_ref: client, status: "succeeded",
        quote: { input: { model: index === 1 ? "beta-stable" : "alpha-stable" } },
        upstream: { reported_usd_nanos: "420000" },
        events: [{ kind: "accepted", at: "2026-01-01T00:00:00Z" }, { kind: "provider_completed", at: "2026-01-01T00:00:02Z" }],
      } });
    });
    await page.route(`**/v1/requests/${id}/result?*`, (route) => {
      expect(route.request().headers()["x-tokencraft-client-ref"]).toBe(client);
      resultReads++;
      const text = ["21\n", "22", '{"r/c":["gold-answer"]}'][index];
      return route.fulfill({ json: { request_id: id, expires_at: new Date(Date.now() + 120000).toISOString(), result: { text, finish_reason: "stop" } } });
    });
  }

  await page.goto(url);
  await expect(page.getByRole("heading", { name: "Model evaluations" })).toBeVisible();
  await expect(page.getByRole("checkbox", { name: "latest-alias" })).toHaveCount(0);
  await expect(page.getByRole("checkbox", { name: "auto-code" })).toHaveCount(0);
  await page.getByRole("textbox", { name: "Case suite JSON" }).fill(JSON.stringify(cases));
  await page.getByRole("textbox", { name: "Estimated cap per request (USD)" }).fill("0.05");
  await page.getByRole("textbox", { name: "Client reference (optional)" }).fill(client);
  await page.getByRole("button", { name: "Review evaluation" }).click();
  await expect(page.getByRole("heading", { name: "2 cases × 2 models" })).toBeVisible();
  expect(posts).toHaveLength(0);
  await page.getByRole("button", { name: "Run reviewed evaluation" }).click();
  await page.getByRole("button", { name: "Retry original evaluation" }).click();
  await expect(page.getByText("The evaluation batch finished.")).toBeVisible();
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual(posts[0]);
  expect(posts[0].input.requests.map(({ body }) => [body.model, body.messages[0].content])).toEqual([
    ["alpha-stable", cases[0].prompt], ["beta-stable", cases[0].prompt],
    ["alpha-stable", cases[1].prompt], ["beta-stable", cases[1].prompt],
  ]);
  expect(JSON.stringify(posts)).not.toContain("gold-answer");
  expect(resultReads).toBe(0);
  await page.getByRole("button", { name: "Grade retained outputs", exact: true }).click();
  await expect(page.getByText("4 of 4 results reviewed")).toBeVisible();
  const matrix = page.getByRole("table", { name: "Pass and fail by model and evaluation case" });
  await expect(matrix.getByRole("row").filter({ hasText: "Arithmetic" })).toContainText("Pass");
  await expect(matrix.getByRole("row").filter({ hasText: "Arithmetic" })).toContainText("Fail");
  await expect(matrix.getByText("2 / 2 graded")).toBeVisible();
  await expect(matrix.getByText("0 / 1 graded")).toBeVisible();
  await expect(matrix.getByText("Request failed", { exact: true })).toBeVisible();
  const frontier = page.getByRole("region", { name: "Evaluation trade-offs" });
  const plotted = frontier.getByRole("list", { name: "Models with complete evaluation evidence" });
  await expect(plotted.getByRole("button", { name: /alpha-stable.*2 \/ 2 passed/ })).toContainText("$0.00042");
  await expect(plotted.getByRole("button", { name: /beta-stable/ })).toHaveCount(0);
  await expect(frontier.getByRole("list", { name: "Models with incomplete evaluation evidence" })).toContainText("beta-stable · 1 / 2 cases graded");
  await frontier.getByRole("button", { name: "Completion time", exact: true }).click();
  const point = plotted.getByRole("button", { name: /alpha-stable/ });
  await expect(point).toContainText("2.00 s");
  await point.click();
  await expect(point).toHaveAttribute("aria-pressed", "true");
  expect(resultReads).toBe(3);
  const [file] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Download evaluation report" }).click()]);
  const report = await readFile(await file.path(), "utf8");
  expect(report).toContain(batch);
  expect(report).not.toContain("gold-answer");
  expect(report).not.toContain(cases[1].prompt);
  expect(await page.evaluate(() => [location.search, ...Object.values(sessionStorage), ...Object.values(localStorage)].join(" "))).not.toContain("gold-answer");
  await page.getByRole("button", { name: "Single run" }).click();
  await page.getByRole("button", { name: "Evaluations" }).click();
  await expect(matrix.getByText("2 / 2 graded")).toBeVisible();
  expect(resultReads).toBe(3);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
});

test("evaluation validates suites before sending and is unavailable to client viewers", async ({ page }) => {
  await mockWorkspace(page);
  let calls = 0;
  await page.route(/\/v1\/chat\/batches(?:[/?]|$)/, (route) => {
    calls++;
    return route.fulfill({ status: 403 });
  });
  await page.goto(url);
  await page.getByRole("textbox", { name: "Case suite JSON" }).fill(JSON.stringify([{ ...cases[0], check: { pointer: "missing-slash", equals: 1 } }]));
  await page.getByRole("textbox", { name: "Estimated cap per request (USD)" }).fill("0.05");
  await page.getByRole("button", { name: "Review evaluation" }).click();
  await expect(page.getByRole("alert").filter({ hasText: "needs an exact, contains, or JSON Pointer check" })).toBeVisible();
  await mockWorkspace(page, "client_viewer");
  await page.goto(url);
  await expect(page.getByText("Your client viewer role can inspect requests for this client.")).toBeVisible();
  await expect(page.getByRole("heading", { name: "Model evaluations" })).toHaveCount(0);
  expect(calls).toBe(0);
});

test("saved suites preserve exact revisions, recover a committed save and isolate client drafts", async ({ page }) => {
  await mockWorkspace(page, "admin");
  const slug = "fixture-regression";
  const created = "2026-12-06T00:00:00Z";
  const versions: { slug: string; revision: number; case_count: number; created_at: string; cases: typeof cases }[] = [];
  const edited = [{ ...cases[0], prompt: "Synthetic second prompt" }, cases[1]];
  let batchSends = 0;
  const writes: { method: string; body: unknown }[] = [];
  await page.route(/\/v1\/projects\/[^/]+\/evaluation-suites(\/[^?]*)?\?/, route => {
    const request = route.request();
    const target = new URL(request.url());
    expect(target.searchParams.get("account_id")).toBe(account);
    expect(target.pathname).toContain(`/projects/${project}/`);
    const namespace = request.headers()["x-tokencraft-client-ref"];
    if (namespace) {
      expect(namespace).toBe(client);
      return route.fulfill({ json: { suites: [], next_after: null } });
    }
    const summary = ({ slug, revision, case_count, created_at }: typeof versions[number]) => ({ slug, revision, case_count, created_at });
    if (request.method() === "POST" || request.method() === "PUT") {
      const data = request.postDataJSON();
      writes.push({ method: request.method(), body: data });
      if ((data.expected_revision ?? 0) !== versions.length) return route.fulfill({ status: 409, json: { error: { code: "conflict" } } });
      versions.unshift({ slug, revision: versions.length + 1, case_count: data.cases.length, created_at: created, cases: data.cases });
      return writes.length === 1 ? route.abort("connectionreset") : route.fulfill({ json: versions[0] });
    }
    const exact = target.pathname.match(/\/versions\/(\d+)$/)?.[1];
    if (exact) {
      const value = versions.find(item => item.revision === Number(exact));
      return value ? route.fulfill({ json: value }) : route.fulfill({ status: 404 });
    }
    if (target.pathname.endsWith("/versions")) {
      return route.fulfill({ json: { versions: versions.map(summary), next_before: null } });
    }
    return route.fulfill({ json: { suites: versions.length ? [summary(versions[0])] : [], next_after: null } });
  });
  let sentRows: { custom_id: string }[] = [];
  const idempotencyKeys: string[] = [];
  await page.route(/\/v1\/chat\/batches(?:[/?]|$)/, route => {
    const request = route.request();
    if (request.method() === "POST") {
      batchSends++;
      idempotencyKeys.push(request.headers()["idempotency-key"]);
      expect(request.headers()["x-tokencraft-app-ref"]).toBe(`ev.${slug}.1`);
      const input = request.postDataJSON();
      expect(input.evaluation_suite).toEqual({ slug, revision: 1 });
      expect(JSON.stringify(input)).not.toContain("gold-answer");
      expect(JSON.stringify(input)).not.toContain(edited[0].prompt);
      sentRows = input.requests;
    }
    return route.fulfill({ json: {
      id: batch, status: "completed", status_url: `/v1/chat/batches/${batch}?${scope}`, item_count: sentRows.length,
      evaluation_suite: { slug, revision: batchSends === 1 ? 2 : 1 },
      items: sentRows.map(({ custom_id }, ordinal) => ({
        custom_id, ordinal, request_id: null, status: "failed", error_code: "provider_unavailable",
      })),
    } });
  });
  await page.goto(url);
  const editor = page.getByRole("textbox", { name: "Case suite JSON" });
  await editor.fill(JSON.stringify(cases));
  await page.getByText("Saved suites", { exact: true }).click();
  await expect(page.getByText("No suites saved in this namespace.")).toBeVisible();
  await page.getByRole("textbox", { name: "New suite slug" }).fill(slug);
  await page.getByRole("button", { name: "Save new suite", exact: true }).click();
  await expect(page.getByText(`Saved ${slug} revision 1.`, { exact: true })).toBeVisible();
  expect(writes).toHaveLength(1);
  await editor.fill(JSON.stringify(edited));
  await page.getByRole("button", { name: `Save new revision of ${slug}` }).click();
  await expect(page.getByText(`Saved ${slug} revision 2.`, { exact: true })).toBeVisible();
  expect(writes[1]).toEqual({ method: "PUT", body: { expected_revision: 1, cases: edited } });
  await page.getByRole("combobox", { name: "Revision" }).click();
  await page.getByRole("option", { name: "1", exact: true }).click();
  await page.getByRole("button", { name: "Load revision" }).click();
  await expect(editor).toHaveValue(JSON.stringify(cases, null, 2));
  const draft = JSON.stringify([{ ...cases[0], prompt: "Preserve this conflicting draft" }, cases[1]]);
  await editor.fill(draft);
  await page.getByRole("button", { name: `Save new revision of ${slug}` }).click();
  await expect(page.getByRole("alert").filter({ hasText: "A newer revision exists" })).toBeVisible();
  await expect(editor).toHaveValue(draft);
  await page.getByRole("button", { name: "Load revision" }).click();
  await expect(editor).toHaveValue(JSON.stringify(cases, null, 2));
  expect(batchSends).toBe(0);
  await page.getByRole("textbox", { name: "Estimated cap per request (USD)" }).fill("0.05");
  await page.getByRole("button", { name: "Review evaluation" }).click();
  await expect(page.getByText(`Saved suite · ${slug} · revision 1`)).toBeVisible();
  await page.getByRole("button", { name: "Run reviewed evaluation" }).click();
  await expect(page.getByRole("heading", { name: "Evaluation results" })).toHaveCount(0);
  await page.getByRole("button", { name: "Retry original evaluation" }).click();
  await expect(page.getByText("The evaluation batch finished.")).toBeVisible();
  expect(batchSends).toBe(2);
  expect(idempotencyKeys[1]).toBe(idempotencyKeys[0]);
  await page.getByRole("button", { name: "Edit cases for a new run" }).click();
  await expect(editor).toHaveValue(JSON.stringify(cases, null, 2));
  await page.getByRole("textbox", { name: "Client reference (optional)" }).fill(client);
  await expect(editor).toHaveValue("");
  await page.getByText("Saved suites", { exact: true }).click();
  await expect(page.getByText("No suites saved in this namespace.")).toBeVisible();
});
