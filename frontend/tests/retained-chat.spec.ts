import { expect, test } from "@playwright/test";

test("retained chat filters ordered messages and counts UTF-8 text after reveal", async ({ page }) => {
  const account = "acct_chathistory";
  const project = "proj_chathistory";
  const id = "req_chat_history";
  const saved = { phase: "available", archive_at: "2099-01-01T12:00:00Z", expires_at: "2099-02-01T12:00:00Z" };
  const request = {
    id, status: "succeeded", model: "Synthetic chat model", client_ref: "client_fixture", provider: "openrouter",
    created_at: "2025-01-01T12:00:00Z", cost_state: "estimated", chat_options: {},
    estimated_usd_nanos: 0, supplier_settlement: null, mock_reported_usd_nanos: null, mock_result: null,
    upstream: { input_tokens: 12, output_tokens: 3, result_expires_at: saved.archive_at },
  };
  await page.route("**/v1/auth/me", route => route.fulfill({ json: {
    user: { id: "fixture-user", email: "chat-history@example.test", email_verified: true },
    session_id: "fixture-session", sso_providers: [],
  } }));
  await page.route("**/v1/accounts", route => route.fulfill({ json: {
    accounts: [{ account_id: account, business_name: "Retained chat fixture", role: "member" }],
  } }));
  await page.route("**/v1/projects?*", route => route.fulfill({ json: [
    { id: project, name: "Default", is_default: true, role: "client_viewer", client_ref: "client_fixture" },
  ] }));
  await page.route("**/v1/model-requests?*", route => route.fulfill({ json: { requests: [request], next_after: null } }));
  await page.route(`**/v1/model-requests/${id}?*`, route => route.fulfill({ json: request }));
  await page.route(`**/v1/requests/${id}/trace?*`, route => route.fulfill({ json: {
    revision: "fixture", observed_at: request.created_at, analysis_available: false,
    evidence: { request_id: id, status: request.status, steps: [], coverage: [] },
  } }));

  let reveals = 0;
  await page.route(`**/v1/requests/${id}/content?*`, route => {
    const params = new URL(route.request().url()).searchParams;
    expect(params.get("account_id")).toBe(account);
    expect(params.get("project_id")).toBe(project);
    if (params.has("metadata_only")) return route.fulfill({ json: saved });
    reveals++;
    return route.fulfill({ json: { ...saved, input: { messages: [
      { role: "system", content: "Help." },
      { role: "user", content: [{ type: "text", text: "café 🧪" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] },
      { role: "assistant", content: null, tool_calls: [{ id: "call_fixture", type: "function", function: { name: "fixture", arguments: "{}" } }] },
      { role: "user", content: "?" },
    ] }, result: { text: "Synthetic completion" } } });
  });

  await page.goto(`/dashboard/${account}/requests?project_id=${project}&request_id=${id}`);
  const reveal = page.getByRole("button", { name: "Reveal chat" });
  const breakdown = page.getByRole("region", { name: "Input breakdown" });
  await expect(reveal).toBeVisible();
  await expect(breakdown).toHaveCount(0);
  expect(reveals).toBe(0);

  await reveal.click();
  await expect(breakdown.getByText("4 messages · 16 UTF-8 text bytes")).toBeVisible();
  await expect(breakdown.getByText("Image attachment")).toBeVisible();
  await expect(breakdown.getByText("0 B · 1 tool call")).toBeVisible();
  await breakdown.getByRole("button", { name: /user 11 B/ }).click();
  await expect(breakdown.getByRole("heading")).toHaveText(["Input breakdown", "2. user", "4. user"]);
  await expect(breakdown.getByText("café 🧪")).toBeVisible();
  await expect(page.getByText("Synthetic completion")).toBeVisible();
  expect(reveals).toBe(1);

  await page.getByRole("button", { name: "Hide chat" }).click();
  await expect(breakdown).toHaveCount(0);
  await expect(page.getByText("Synthetic completion")).toHaveCount(0);
  await reveal.click();
  await expect(breakdown.getByRole("button", { name: "All roles" })).toHaveAttribute("aria-pressed", "true");
});
