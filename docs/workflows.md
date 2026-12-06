# Workflows

A workflow runs a typed graph of TokenCraft requests in a project. Each draft can be tested. A successful test lets a project administrator publish the tested version to a private, stable endpoint and issue application credentials.

## Enable Workflows

Apply all migrations to the gateway database before starting its API and workers, then configure the scoped gateway catalog. By default, the gateway derives the key that encrypts workflow data and verifies application credentials from its persistent `TOKENCRAFT_DEMO_PAYLOAD_KEY`. Use the same payload key on every API and worker replica, and save it with your recovery credentials. If your deployment already uses an explicit `TOKENCRAFT_WORKFLOW_KEY`, keep the same value on all replicas and during restores so existing workflow data and application credentials remain usable.

Set `TOKENCRAFT_DISABLE_BYOK_AND_WORKFLOWS=true` on each gateway API replica to disable the Workflows API and console entry points. Workflow workers finish previously admitted runs. Keep the workflow keys and tool bindings in place to drain those runs and regain access to saved workflows and results when the feature is enabled again.

## Build and invoke

The workflow editor and planner use the selected project's catalog, including private models shared with that project. For session calls to `/v1/workflows/capabilities` and `/v1/workflows/plan`, pass both `account_id` and `project_id` for this view. Calls without either filter use the public catalog. Tests and publication check the current project's provider access.

1. In a project, open **Workflows**, then create a draft. Choose generation steps and any approved tools from the component library. Connect inputs and outputs and set generation spending limits and a total run cap.
2. Run the draft as a project developer or admin. Review the child request IDs and tool statuses, then wait for success.
3. Publish the tested draft revision as a project admin. Create an application with only the scopes the caller needs. Save its key in the application secret store.
4. Invoke the endpoint and poll its status URL with the same application key. An identical resubmission with the same idempotency key returns the original run.

If a save loses its response, retry the same draft and expected revision. The gateway returns the saved draft if the revision advanced once and the saved graph matches. The editor keeps changes made during the save and asks you to save them before testing or publishing. If publication loses its response, retry the same revision. When that draft is already active, the gateway returns the current endpoint. If someone rolled back the endpoint, use release history to activate the existing version when ready.

```sh
curl --request POST "$TOKENCRAFT_URL/v1/projects/$PROJECT_ID/workflow-endpoints/$WORKFLOW_ID/runs" \
  --header "Authorization: Bearer $WORKFLOW_API_KEY" \
  --header "Idempotency-Key: studio-run-001" \
  --header "Content-Type: application/json" \
  --data '{"inputs":{"brief":"A studio portrait on a blue background."}}'
```

Fetch the workflow's OpenAPI document at `GET /v1/projects/{project_id}/workflow-endpoints/{workflow_id}/openapi.json` with an application key that has `runs:submit`. The document includes the active version's input fields, accepted upload media types, and named outputs. Each operation lists its required permission in `x-workflow-required-scope`. Set your deployed gateway URL as the base URL when importing the contract. Use `Retry-After` from the run receipt and `ETag` from the status response to poll efficiently.

The SDKs provide a scoped `workflow(project, workflow)` client for the contract, uploads, invocation, conditional polling, cancellation, and verified output downloads. They also preserve the same serialized submission during opt-in retries. [Rust workflow example](../sdk/rust/README.md#run-a-published-workflow) · [TypeScript workflow example](../sdk/typescript/README.md#run-a-published-workflow)

Only published application keys with `runs:submit` can invoke that endpoint. Use `runs:read` to read the application's runs, `outputs:read` to retrieve its output artifacts, and `runs:cancel` to cancel a run. Cancellation stops new child admission and cancels child requests that still allow cancellation. Jobs past the paid dispatch boundary can continue. Retrying a successful cancellation returns `204`. Rotating a key preserves the application identity.

If cancellation returns `503 cancellation_busy`, wait for `Retry-After` and retry cancellation of the same run. The run's cancellation and child cleanup commit together.

An application can have two active runs across all its keys and API replicas. A workflow can have ten active runs across all applications and draft tests. Queued, running, reconciling, and review-paused runs count toward capacity. On `429` with `active_request_limit`, wait for the `Retry-After` delay and retry with the same body and idempotency key. An identical replay of an already admitted run still returns its receipt.

Draft tests and published runs can return `503 database_busy` when admission reaches its database limit. Wait for `Retry-After` and retry with the same body and idempotency key.

Fetch an output's download URL while its content is available. On `503 artifact_download_capacity`, wait for `Retry-After` and retry the same download.

Before returning a download, the gateway rechecks the workflow key or session, run ownership, and the retained checkpoint. The workflow's output links and downloads expire seven days after its terminal checkpoint. The underlying artifact can expire sooner under its own retention policy.

In the Runs view, the console verifies the output's SHA-256 before saving it. It retries once when a busy response supplies a delay of up to five seconds. The Runs view stays open if the transfer fails.

The run timeline pauses background polling while its tab is hidden and stops after the run reaches a terminal state. If a status read fails temporarily, the console labels the last confirmed timeline and respects the gateway's `Retry-After` before reconnecting. Refresh reads both recent runs and the selected timeline.

If run status returns `503 status_read_busy`, keep the previous `ETag` and repeat the same read after `Retry-After`.

Each new draft test or published run consumes one credit from the [organization submission quota](capacity.md#enforce-limits-where-identity-and-state-are-available). Each newly admitted generation step consumes a credit from the same quota. Replays and rejected runs use no new credit. On `429 submission_rate_limit`, wait for the numeric `Retry-After` and retry with the same body and idempotency key. If the worker reaches the quota while admitting a generation step, it waits and retries under the existing run deadline.

If a draft test loses its response, use **Recover test receipt**. While the editor is open, it can retry with the original inputs and key. After a reload in the same tab, it sends a read-only lookup using the saved key. The console saves the key and timestamp for the signed-in user and workflow in tab storage. Check **Runs** before dismissing an unresolved test.

A signed-in project developer or admin can look up their own draft receipt with `GET /v1/projects/{project_id}/workflows/{workflow_id}/test-runs/receipt?account_id={account_id}` and the original `Idempotency-Key` header. A found receipt points to the original run. A `404` with `TokenCraft-Receipt-Checked-At` reports when the gateway checked after acquiring the workflow admission lock.

For `503 receipt_recovery_busy`, wait the number of seconds in `Retry-After` and retry the same lookup with the original key. The console retries one hinted lookup within its deadline.

Workflow versions pin the graph. The backend checkpoints runs under database leases and replays child admission using a stable step key. Each generation step passes the current project allocation and provider policy checks. Each tool step pins a reviewed project binding and an operation revision. Media results are accessed under the workflow's existing project and app scope.

Admission reserves the sum of the generation step caps. The reservation counts toward organization and project estimate budgets, the published app's client budgets, and any budget for the supplied customer reference. A run that exceeds a monthly budget returns `409 monthly_budget_exceeded` before any step is admitted. Other client limits return `409 client_budget_exceeded`. Each admitted child transfers its estimated spend from the run reservation into its own budget record in the same transaction. Ending a run releases the unused reservation. Monthly accounting uses the parent's original UTC month. Daily and weekly client accounting uses the child's admission time and includes outstanding reservations across reset boundaries. [Client budget windows](api-contracts.md#limit-a-clients-estimated-spend)

Runs have a 30-minute deadline. When the worker processes a due run past that deadline, PostgreSQL records `expired` and releases its unused reservation even if the saved checkpoint is unreadable. The status endpoint reports `run_deadline_exceeded`. Workers need a current lease to start a child or save a checkpoint. Previously admitted children retain their own execution and accounting.

Use the uploaded-file source in the step inspector when a workflow starts from existing media. For opt-in binding setup, upload API examples, and the typed tool standard, see [Media tool plugins](media-tools.md).

For a published workflow, pass a compatible named media output from an earlier run of that workflow as an input.

```json
{
  "client_ref": "studio-customer-42",
  "inputs": {
    "audio": {"type": "workflow_output", "run_id": "<source run ID>", "output": "speech"}
  }
}
```

The source run must have succeeded under the same application and the same `client_ref`. If the source omitted `client_ref`, omit it from the new invocation too. The application key needs `runs:submit`, `runs:read`, and `outputs:read`. The named output remains eligible while the workflow checkpoint and underlying result are retained, including after the result moves to accessible archive storage. An unavailable source returns `404`. Replaying an accepted invocation with the same idempotency key and body still returns its original receipt after the source expires.

For a draft test, choose **Existing result** for a media field and enter the result's request ID and artifact slot. A signed-in project developer or admin can send the same reference as `{"type":"artifact","request_id":"<request ID>","slot":0}`. Supply the source's client reference when it has one. The source must be within the session's permitted project and client scope. The draft timeline shows the client reference, and generation requests use that reference in request history and usage. Published application keys use named workflow outputs and receive `403` for raw request artifact references.

An image or video step can override its output format, quality, dimensions, or style when a scoped offer can honor the combination. In a draft graph, put these fields in the step's optional `output` object, such as `{"format":"mp4","style":"comic"}`. Unspecified fields inherit from the project, organization, and gateway in that order. Open the child request to review the requested and applied settings.

When a video step uses a private first frame, the gateway evaluates the configured routing policy and prices across eligible connectors that accept workflow frames. The gateway encrypts the PNG in a separate queue attachment and removes it when the submit payload is cleared. The frame bytes are excluded from the child's warm history and archive.

## Search reviewed public sources in a workflow

Add **Web search** from the workflow component library, choose a model and its exact reviewed offer, and set the step spending cap. Connect **Search query** to a request input, the text from a previous step, or a template. A fixed query also works. Supply plain language up to 800 UTF-8 bytes and choose one to ten results. The connector uses the offer’s reviewed source domains.

```json
{
  "id": "research",
  "title": "Research",
  "kind": "web_search",
  "model": "reviewed-web-search",
  "pinned_offer_id": "exa-reviewed-search",
  "max_usd_nanos": 10000000,
  "settings": {
    "query": {"source":"request","field":"topic"},
    "max_results": {"source":"fixed","value":5}
  }
}
```

Connect the search output to a text step or a template such as `{{step.research}}`. It supplies a bounded JSON projection of untrusted citations and excerpts. A named response output returns `type: "web_search"`, its native `request_id`, `results`, projected `text`, and `expires_at` to callers with `outputs:read`. The run timeline retains the child receipt. The named result follows native search retention and disappears on a fresh read after expiry or removal. A downstream inference already admitted has its own ordinary retention and receipt.

Each executed search uses one priced request and participates in the workflow’s step cap, total reservation, current scope, and outbound data policies. If the exact offer loses eligibility, the step cannot switch to a different offer. Retrying the same workflow invocation preserves its original run and child receipt. Explicit reuse in a new run reruns search and the steps that depend on it. Upgrade API and workflow workers before publishing search graphs, and keep referenced search offers available until queued runs drain. [Governed Web Search and connector setup](api-schema.md#search-reviewed-public-sources)

## Read a cached public page in a workflow

Add **Web fetch**, choose its exact reviewed offer, and enter a fixed public HTTPS **Page URL**. The URL accepts up to 2,048 UTF-8 bytes and excludes credentials, ports, queries, and fragments. The connector checks the offer's reviewed domain allowlist and asks Exa for the cached copy of that exact page. The destination cannot come from a run input, template, or previous step.

```json
{
  "id": "source",
  "title": "Read the source",
  "kind": "web_fetch",
  "model": "reviewed-web-fetch",
  "pinned_offer_id": "exa-reviewed-fetch",
  "max_usd_nanos": 10000000,
  "settings": {
    "url": {"source":"fixed","value":"https://www.example.org/evidence"}
  }
}
```

Connect the output to a text step or a template such as `{{step.source}}` for a bounded excerpt marked as untrusted source data. A named output sourced directly from the fetch step has type `web_fetch` and contains its native `request_id`, projected `text`, `expires_at`, and `page` for callers with `outputs:read`. A cached page includes its HTTPS citation, text, and truncation flag. A successful cache miss has `page: null` and supplies a short text status downstream. After the child result expires or is erased, fresh reads omit the named output. A downstream request already admitted follows its own retention rules.

Each fetch uses one priced request under the step cap, aggregate reservation, and current scope and outbound policies. The step stays pinned to its configured offer. Retrying the same invocation recovers its original run and child receipt. Explicit reuse in a new run executes the fetch and its dependent steps again. Upgrade workflow API and worker processes before saving or publishing fetch graphs, and keep the exact offers available until queued runs drain. [Governed Web Fetch and connector setup](api-schema.md#fetch-a-cached-public-page)

## Rank text candidates

Add **Rerank** and choose an exact reviewed text reranking offer. Bind **Ranking query** and one to eight ordered **Candidate** fields to fixed text, request text, a previous text step, or a template. A **Web search** or **Web fetch** step supplies one candidate through its bounded source projection. Each query and candidate accepts up to 4,000 UTF-8 bytes. Choose how many results to keep. The default is three or the number of candidates, whichever is smaller.

```json
{
  "id": "rank",
  "title": "Rank candidate sources",
  "kind": "rerank",
  "model": "reviewed-reranker",
  "pinned_offer_id": "reviewed-rerank-offer",
  "max_usd_nanos": 10000000,
  "settings": {
    "query": {"source":"request","field":"question"},
    "document_1": {"source":"step","step":"research"},
    "document_2": {"source":"request","field":"candidate"},
    "top_n": {"source":"fixed","value":1}
  }
}
```

Connect the result to a Text step or a text comparison. The workflow supplies selected excerpts in ranked order and marks them as untrusted source data. It resolves the original candidates while the run is active, using retained source receipts where applicable. A downstream step that still needs an expired ranking or source stops before it sends. A generation already admitted has its own receipt and retention rules.

A named output sourced directly from **Rerank** contains `type: "rerank"`, the child `request_id`, `ranking`, and `expires_at` for callers with `outputs:read`. Each ranking item contains the original zero-based `index` and the provider's `score`. The named output follows the ranking receipt's expiry and erasure. To publish a text answer, connect the result to **Generate text** and publish that step's output.

The offer charges for the number of submitted candidates and is subject to the step cap, run reservation, and current scope and outbound policies. Retrying a workflow invocation recovers its original receipt, while explicit reuse in a new run reruns ranking and dependent steps. Keep a queued run's exact offer available until it drains, and upgrade the workflow API and workers before publishing Rerank graphs. [Native rerank](api-schema.md#rerank-retrieval-candidates)

## Route on a typed decision

Add **Decision** and choose an exact offer that declares structured chat output. Give it a fixed question of up to 512 UTF-8 bytes. Bind **Decision input** to request text, a prior text output, a template, or fixed text. The input uses the workflow text limit and the native decision's encoded input budget. A configured step cap applies to the actual input when the step runs.

```json
{
  "id": "review",
  "title": "Check the note",
  "kind": "decision",
  "model": "reviewed-structured-chat",
  "pinned_offer_id": "reviewed-production-offer",
  "max_usd_nanos": 10000000,
  "settings": {
    "input": {"source":"request","field":"note"},
    "question": {"source":"fixed","value":"Does the note require follow-up?"}
  }
}
```

Choose an **Answer format** to match the inputs on later steps.

- **Boolean** is the default. Wire its Boolean port to **Is true**.
- **Choice** accepts 2 to 16 distinct labels. Set `decision_answer` to `{"type":"choice","options":["continue","review"]}`. Wire the chosen label to **Text equals** or to a text input.
- **Score** accepts inclusive integer bounds from −10,000 to 10,000. Set `decision_answer` to `{"type":"score","min":-2,"max":2}`. Wire the integer to a numeric condition. A threshold may be zero or negative.

Connect a Condition's True and False ports to the steps you want to run, then use **Select** to join the branches. The workflow author defines the branches and answer choices. The native [Decisions API](api-schema.md#request-a-typed-decision) validates answers before a branch can run. An invalid or unavailable answer stops the workflow.

A named output wired directly from a Decision returns `type: "decision"` for Boolean, `"decision_choice"` for Choice, or `"decision_score"` for Score. Each includes the native `request_id`, typed `value`, and `expires_at` for callers with `outputs:read`. The answer disappears from fresh reads when the child result expires or is erased. Previously executed branches have their own receipts and retention rules. The step uses the workflow's project and client permissions, outbound policies, and aggregate reservation, and stays on the reviewed offer. Retrying an invocation recovers the original run and receipts. Explicit output reuse in a new run reevaluates the decision and dependent steps. Upgrade API and workflow workers before publishing decision graphs.

## Use the run date and time

Add **Run date and time** from the component library. Choose an IANA time zone and an output format, then connect its text result to a step, a template such as `{{step.clock_1}}`, or a named response output. The step uses the gateway's recorded admission time, so a queued run, a worker retry, and an idempotent replay agree on the timestamp. Each new run uses its own admission time, including a run that reuses independent outputs.

The workflow definition uses `kind: "date_time"`, `model: ""`, and `max_usd_nanos: 0`. Optional settings are fixed text bindings. `timezone` defaults to `UTC` and follows the selected zone's daylight saving rules. `format` accepts `rfc3339` for a timestamp with a UTC offset, `date` for the local `YYYY-MM-DD`, or `unix_seconds` for epoch seconds. Every format produces text. The step runs locally with zero provider calls and no inference reservation. Upgrade workflow API and worker processes together before saving a clock step.

## Add conditions and branch results

Use **Flow control** in the component library to add **Condition** and **Select**. Condition evaluates a typed comparison. Its **True** and **False** ports control which connected steps run. Its **Result** port supplies the Boolean value to another condition or a named response.

For example, build a workflow that generates a standard image for most callers and generates a premium image when the caller requests it.

1. Add a Boolean request field called `premium` and set its default to **False**.
2. Add a **Condition** with **Is true** and connect the request field to **Value**.
3. Connect the condition’s **True** port to **Run when** on the premium image step. Connect **False** to **Run when** on the standard image step. You can also set the condition and outcome in each step’s inspector.
4. Add **Select** with **Image** as its result type. Connect the condition’s **Result** to **Condition**, and wire the image steps to **When true** and **When false**. Wire Select to a response output or the next tool.
5. Test with both values. The Runs timeline shows the evaluated condition, skipped steps, and the request ID for the model that ran. Publish the tested draft when it is ready.

Available operators cover Boolean checks and combinations, case-sensitive text equality and substring matching, and integer equality and ordering. Pick fixed values, request fields, or compatible step outputs. Text operands can also use templates. A Select branch can use a text or Boolean request field or fixed value, which is useful when a branch simply returns a default.

### Graph and execution behavior

**Observation.** The existing workflow runtime compiles a typed graph and advances it in dependency order. Provider admission uses a stable ID per run and step. The worker stores outputs in an encrypted checkpoint. Published runs pin a tested graph revision.

**Design.** A condition emits a Boolean. A step gated by that condition waits for the decision and runs only for the configured outcome. A normal data connection from a gated step inherits the gate, including a reference in a text template. This lets an entire branch follow one decision. An independent step with no gated dependency continues on either path.

Select joins two paths at a typed port. It reads only the chosen input and preserves any verified artifact reference from that input. Join a nested decision before connecting its result to an outer Select. The validator rejects cycles, incompatible types, steps that require contradictory outcomes, and named outputs that could be skipped. An unconditional step can provide a common input to both branches.

Condition results and skipped steps use the same encrypted, leased checkpoint as other step results. A worker resumes from that record on retry. A skipped step creates no child request or media tool job. A failure in the active branch still fails the run. Published run status lists any `skipped_steps`. To expose the Boolean explicitly, declare a named response output on the condition.

Admission still validates both branches against the project’s catalog and tool bindings. Required request fields apply to the whole invocation. Reserve spending for the sum of all step caps, including both paths. Only active generation steps move spend into child requests, and terminal runs release unused reservations. Explicit reuse can reuse eligible independent steps and re-evaluates the conditional part of the graph.

The graph uses the existing draft schema. A Condition step has `kind: "condition"`, an empty `model`, a zero cap, a `condition` operator such as `"is_true"`, and a `settings.left` binding. Binary operators also use `settings.right`. A gated step sets `"when": {"condition":"route","outcome":true}`. A Select step has `kind: "select"`, an empty `model`, a zero cap, a `select_type`, and bindings in `settings.condition`, `settings.on_true`, and `settings.on_false`. Supply Boolean inputs as JSON `true` or `false`. Boolean response outputs use `{"type":"boolean","value":false}`.

**Proposal.** Add structured output fields for routing on model classifications or tool metadata. With production usage data, evaluate path-aware budget estimates, independent branch scheduling, and test coverage across distinct outcomes.

## Pause for human review

Add **Human review** from **Flow control** and give the step a name that tells the reviewer what they are deciding. Connect its Boolean output to the **Value** input of an **Is true** Condition. Connect that Condition’s **True** port to **Run when** on any work that needs approval. A named Boolean output can record the decision for the calling app. Add a **Select** if the workflow should return a result on both paths.

```json
{
  "id": "approval",
  "title": "Approve this draft for generation?",
  "kind": "approval",
  "model": "",
  "max_usd_nanos": 0,
  "settings": {}
}
```

When the run reaches this step, **Runs** shows **Awaiting review**. A project administrator can open the run and choose **Approve and resume** or **Decline and resume**. The workflow receives `true` or `false` on that step and continues the original run. Use the condition to decide which downstream action follows each outcome. The gateway checks current routing policies and spending controls when later work is admitted.

The pending review survives an API or worker restart. It releases the execution lease and retains the run’s existing deadline, active-run slot, and unused reservation. Canceling or expiring the run closes its pending review. A review step consumes no provider call and adds no inference charge. Workflows with review steps require a fresh run when changing inputs, and each approval applies only to the run where it was recorded.

Status reads report `awaiting_review` and a `reviews` array with exact step IDs, request timestamps, and run deadlines. A decided entry separately includes `approved` and `decided_at`. Workflow app keys with `runs:read` can inspect the state and history under their normal scope. Reviewer identities are retained for database audit. Status and review responses carry no reviewer ID or private run content from the review itself. The Rust and TypeScript SDK `wait` methods return when a run reaches a terminal state or needs review. Call `wait` again after a review is resolved.

The console sends the decision to `POST /v1/projects/{project_id}/workflows/{workflow_id}/runs/{run_id}/reviews/{node_id}?account_id={account_id}` with `{"approved":true}` or `{"approved":false}` and the administrator’s authenticated browser session. Repeat the same choice if a response was lost. A different choice after a decision has been recorded returns `409`. Publishing still requires a successful test of the saved draft.

Apply migration `0202_workflow_run_reviews.sql`, refresh the runtime grants, and upgrade gateway API and workflow workers before importing or saving a graph with human review. The editor offers the component when the gateway advertises `approval_step`. [OpenRouter human review pattern](https://openrouter.ai/blog/tutorials/human-in-the-loop-tools/)

## Receive terminal events

Copy the app ID from the workflow's endpoint settings. In the same project's **Routing and access → Delivery** settings, select **Workflow app**, choose an operator-configured destination, and enter the app ID. An administrator can also create the project subscription with `workflow_app_id` through the [webhook management API](api-contracts.md#manage-project-webhooks). Each app can have one active subscription. Save its signing secret on the receiver.

The gateway pins the subscription when it admits a published run. Draft tests and runs admitted before registration are excluded. The gateway saves the terminal state and enqueues `workflow.run.succeeded`, `workflow.run.failed`, `workflow.run.canceled`, or `workflow.run.expired` in the same transaction. The event includes the run ID, workflow ID, project ID, version, status, and relative status URL. Use an app key with `runs:read` to fetch the run.

Verify the signature against the raw request body and timestamp with `verify_workflow_webhook` in the [Rust SDK](../sdk/rust/README.md) or `verifyWorkflowWebhook` in the [TypeScript SDK](../sdk/typescript/README.md). Acknowledge promptly and deduplicate using `webhook-id`. Retries and redrives preserve the original event identity and body. Inspect attempts and disable or rotate subscriptions from **Webhooks**.

## Monitor workflow operations

Open **Workflows** in the separate [TokenCraft Operations console](../deploy/monitoring/README.md). It shows active runs, eligible work, deadline overruns and recent terminal outcomes by cell or configured account and project scope. The Delivery view includes webhook backlog for both inference requests and workflow runs. Use the project workflow page or API to inspect an individual run.

## Verify a release

The **Gateway, connector, and SDKs** CI job runs the published workflow against disposable PostgreSQL, separate API and worker processes, and the standard-library delivery pack. From a source checkout with matching gateway and migration binaries and PostgreSQL tools on `PATH`, reproduce the check with `python3 -B scripts/smoke_workflow_contract.py target/debug/api-gateway target/debug/admin-cli`.
