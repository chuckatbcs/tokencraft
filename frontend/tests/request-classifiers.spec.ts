import { expect, test, type Page } from "@playwright/test";

const account = "acct_classifiers";
const project = "proj_classifiers";
const client = "fixture-client";
const source = "req_00000000000000000000000001";
const child = "req_00000000000000000000000002";
const created = "2025-03-01T12:00:00Z";
const future = "2099-03-01T12:00:00Z";
const projectBase = `/v1/projects/${project}`;
const history = `/dashboard/${account}/requests?project_id=${project}`;
const details = `${history}&request_id=${source}`;
const settings = `/dashboard/${account}/projects/classifiers?project_id=${project}`;
const capability = { kind: "chat", features: ["structured_output", "text_output"], output: {} };
const classifier = {
  slug: "triage", revision: 1, model: "text-judge", enabled: true, max_cost_usd_nanos: 10_000_000,
  taxonomy: { intent: { labels: ["billing", "support", "unknown"], description: "Select the primary intent." } },
  created_at: created,
};
const annotation = {
  parent_request_id: source, request_id: child, classifier: classifier.slug, revision: classifier.revision,
  client_ref: client, model: classifier.model, provider: "fixture", created_at: created,
  status: "succeeded", labels: { intent: "billing" },
};

async function session(page: Page, role: "admin" | "developer" = "admin") {
  await page.route("**/v1/auth/me", (route) => route.fulfill({ json: {
    user: { id: "fixture-user", email: "classifiers@example.test", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", (route) => route.fulfill({ json: {
    accounts: [{ account_id: account, business_name: "Classifier fixture", role: role === "admin" ? "admin" : "member" }],
  } }));
  await page.route("**/v1/projects?*", (route) => route.fulfill({ json: [
    { id: project, name: "Default", is_default: true, role, client_ref: role === "admin" ? null : client },
  ] }));
}

async function trace(page: Page) {
  const row = {
    id: source, model: "text-source", created_at: created, status: "succeeded", provider: "fixture",
    client_ref: client, cost_state: "estimated", estimated_usd_nanos: 100, chat_options: {},
    upstream: { finish_reason: "stop", result_expires_at: future, input_tokens: 12, output_tokens: 5, queue_state: null, reported_usd_nanos: null },
    mock_result: null, routing: null, mock_reported_usd_nanos: null, supplier_settlement: null, webhook_subscription_id: null,
  };
  await page.route("**/v1/model-requests?*", (route) => route.fulfill({ json: { requests: [row], next_after: null } }));
  await page.route(`**/v1/model-requests/${source}?*`, (route) => route.fulfill({ json: row }));
  await page.route(`**/v1/requests/${source}?*`, (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("account_id")).toBe(account);
    expect(query.get("project_id")).toBe(project);
    return route.fulfill({ json: { ...row, quote: { candidates: [], selected_offer_id: null, input: { workload: { kind: "text" } } } } });
  });
}

test("publishes scoped classifier revisions and inspects immutable taxonomy", async ({ page }) => {
  await session(page);
  const versions: typeof classifier[] = [];
  await page.route("**/v1/catalog/models/scoped?*", (route) => route.fulfill({ json: {
    revision: "fixture", models: [
      { id: "text-judge", text: true, image: false, aspect_ratios: [], capabilities: [capability] },
      { id: "rolling-judge", resolved_model: "text-judge", text: true, image: false, aspect_ratios: [], capabilities: [capability] },
    ],
  } }));
  await page.route("**/v1/catalog/models/text-judge/offers?*", (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("project_id")).toBe(project);
    expect(query.get("account_id")).toBe(account);
    return route.fulfill({ json: { model: classifier.model, offers: [{
      id: "judge-fixture", provider: "fixture", fixture: false, data_handling: { retention_seconds: 0 }, capabilities: [capability],
    }] } });
  });
  await page.route(`**${projectBase}/classifiers?*`, (route) => {
    expect(new URL(route.request().url()).searchParams.get("account_id")).toBe(account);
    return route.fulfill({ json: versions.slice(0, 1) });
  });
  await page.route(`**${projectBase}/classifiers/triage?*`, (route) => {
    expect(new URL(route.request().url()).searchParams.get("account_id")).toBe(account);
    expect(route.request().method()).toBe("PUT");
    const version = versions.length + 1;
    expect(route.request().postDataJSON()).toEqual({
      expected_revision: versions.length, model: "text-judge", max_cost_usd_nanos: 10_000_000,
      enabled: version === 1, taxonomy: classifier.taxonomy,
    });
    const result = { ...classifier, revision: version, enabled: version === 1 };
    versions.unshift(result);
    return route.fulfill({ json: result });
  });
  await page.route(`**${projectBase}/classifiers/triage/versions?*`, (route) => route.fulfill({ json: versions }));

  await page.goto(settings);
  await expect(page.getByRole("navigation", { name: "Project settings" }).getByRole("link", { name: "Request classifiers" })).toHaveAttribute("aria-current", "page");
  await page.getByLabel("Classifier identifier").fill("triage");
  await page.getByLabel("Maximum estimate per classification").fill("0.01");
  await page.getByLabel("Classifier model").fill("text-judge");
  await expect(page.getByText("Project offer lists structured output and zero upstream retention.")).toBeVisible();
  await page.getByLabel("Enable manual classification").check();
  await page.getByLabel("Dimension name").fill("intent");
  await page.getByLabel("Allowed labels").fill("billing, support, unknown");
  await page.getByLabel("Description (optional)").fill("Select the primary intent.");
  await page.getByRole("button", { name: "Publish revision" }).click();
  await expect(page.getByText("Published triage revision 1.")).toBeVisible();
  await page.getByLabel("Enable manual classification").uncheck();
  await page.getByRole("button", { name: "Publish revision" }).click();
  await expect(page.getByText("Published triage revision 2.")).toBeVisible();
  await page.getByText("Published revisions", { exact: true }).click();
  await page.getByText("Revision 1 · Enabled", { exact: true }).click();
  const revisionOne = page.locator("details").filter({ has: page.locator("summary").getByText("Revision 1 · Enabled", { exact: true }) }).last();
  await expect(revisionOne.getByText("billing", { exact: true })).toBeVisible();
  await expect(page.getByText("Revision 2 · Disabled · Current", { exact: true })).toBeVisible();
  expect(versions).toHaveLength(2);
});

test("reviews only final user text and recovers an interrupted classification without writing twice", async ({ page }) => {
  await session(page);
  await trace(page);
  let writeCount = 0;
  let sourceReadCount = 0;
  let exactReceiptChecks = 0;
  await page.route(`**${projectBase}/classifiers?*`, (route) => route.fulfill({ json: [classifier] }));
  await page.route(`**${projectBase}/classifications?*`, (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("parent_request_id")).toBe(source);
    expect(query.get("client_ref")).toBe(client);
    expect(query.get("account_id")).toBe(account);
    if (query.get("classifier")) {
      expect(query.get("classifier")).toBe("triage");
      expect(query.get("revision")).toBe("1");
      exactReceiptChecks += 1;
    }
    return route.fulfill({ json: { data: writeCount ? [annotation] : [], next_before: null } });
  });
  await page.route(`**/v1/requests/${source}/content?*`, (route) => {
    const query = new URL(route.request().url()).searchParams;
    expect(query.get("account_id")).toBe(account);
    expect(query.get("project_id")).toBe(project);
    const metadata = { phase: "available", archive_at: future, expires_at: future };
    if (query.get("metadata_only")) return route.fulfill({ json: metadata });
    sourceReadCount += 1;
    return route.fulfill({ json: { ...metadata, input: { messages: [
      { role: "system", content: "SYSTEM SECRET FIXTURE" }, { role: "user", content: "EARLIER SECRET FIXTURE" },
      { role: "user", content: [{ type: "text", text: "Please help with" }, { type: "text", text: "my latest invoice." }] },
      { role: "assistant", content: "ASSISTANT SECRET FIXTURE" },
    ] }, result: { text: "OUTPUT SECRET FIXTURE" } } });
  });
  await page.route(`**${projectBase}/requests/${source}/classifications?*`, (route) => {
    expect(route.request().method()).toBe("POST");
    expect(route.request().postDataJSON()).toEqual({ classifier: "triage", revision: 1 });
    expect(new URL(route.request().url()).searchParams.get("account_id")).toBe(account);
    writeCount += 1;
    return route.abort("failed");
  });

  await page.goto(details);
  await page.getByText("Classifications", { exact: true }).click();
  expect(sourceReadCount).toBe(0);
  await page.getByRole("combobox", { name: "Published classifier" }).click();
  await page.getByRole("option", { name: "triage · revision 1" }).click();
  await page.getByRole("button", { name: "Review input and cost" }).click();
  await expect(page.getByLabel("Final retained user message")).toHaveText("Please help with\nmy latest invoice.");
  await expect(page.getByText("Maximum estimate $0.01 USD")).toBeVisible();
  await expect(page.getByText(/SECRET FIXTURE/)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Classify request", exact: true })).toBeDisabled();
  expect(writeCount).toBe(0);
  await page.getByLabel("I approve sending this text and the estimated cost cap.").check();
  await page.getByRole("button", { name: "Classify request", exact: true }).click();
  await expect(page.getByRole("button", { name: "Check classification receipt" })).toBeEnabled();
  expect(exactReceiptChecks).toBe(2);
  expect(writeCount).toBe(1);
  expect(sourceReadCount).toBe(1);
  const persisted = await page.evaluate(() => Object.entries(sessionStorage).filter(([key]) => key.startsWith("tokencraft.classifications/")));
  expect(persisted).toHaveLength(1);
  expect(JSON.parse(persisted[0][1])).toEqual({ classifier: "triage", revision: 1 });
  await page.reload();
  await page.getByText("Classifications", { exact: true }).click();
  await page.getByRole("button", { name: "Check classification receipt" }).click();
  await expect(page.getByText("Classification receipt confirmed.")).toBeVisible();
  await expect(page.getByText("billing", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "Open classifier receipt", exact: true })).toHaveAttribute("href", `${history}&request_id=${child}`);
  expect(exactReceiptChecks).toBe(3);
  expect(writeCount).toBe(1);
  expect(sourceReadCount).toBe(1);
});

test("displays scoped existing labels for developers without opening source or admin settings", async ({ page }) => {
  await session(page, "developer");
  await trace(page);
  let forbiddenReads = 0;
  await page.route(`**${projectBase}/classifications?*`, (route) => {
    expect(new URL(route.request().url()).searchParams.get("client_ref")).toBe(client);
    return route.fulfill({ json: { data: [annotation], next_before: null } });
  });
  await page.route(`**${projectBase}/classifiers?*`, (route) => { forbiddenReads += 1; return route.abort(); });
  await page.route(`**/v1/requests/${source}/content?*`, (route) => {
    if (!new URL(route.request().url()).searchParams.has("metadata_only")) forbiddenReads += 1;
    return route.fulfill({ json: { phase: "available", archive_at: future, expires_at: future } });
  });
  await page.goto(details);
  await page.getByText("Classifications", { exact: true }).click();
  await expect(page.getByText("billing", { exact: true })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Classify retained chat" })).toHaveCount(0);
  expect(forbiddenReads).toBe(0);
});
