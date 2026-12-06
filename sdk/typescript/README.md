# TokenCraft TypeScript SDK

Start with the [synthetic image quickstart](../../docs/quickstart.md#try-the-sdks) to exercise the packed SDK against an isolated gateway.

Use Node.js 22 and the SDK lockfile to build the package. The runtime client uses Node's built-in fetch.

```sh
cd sdk/typescript
npm ci --ignore-scripts
npm test
npm pack --ignore-scripts
```

Install the generated tarball in your server project. Set `TOKENCRAFT_API_KEY` to a scoped project key and `TOKENCRAFT_REQUEST_ID` to an existing request ID.

```ts
import { TokenCraft } from "@tokencraft/sdk";

const client = new TokenCraft({ baseUrl: "http://localhost:4000", apiKey: process.env.TOKENCRAFT_API_KEY });
const requestId = process.env.TOKENCRAFT_REQUEST_ID!;
const trace = await client.trace(requestId);
const baseline = await client.traceBaseline(requestId);
const otlpJson = JSON.stringify(await client.traceOtlp(requestId));
```

Read the [request diagnostics guide](../../docs/request-diagnostics.md) for scopes and baseline criteria. Provider IDs are the strings declared in the gateway catalog.

Native submissions and published workflow invocations make one attempt by default. Set `submitMaxAttempts: 3` to enable retries after a connection error, an interrupted success response, or a `429` or `503` with a valid `Retry-After` in seconds or as an HTTP date. The limit includes the first attempt. Every retry uses the same serialized body and idempotency key within the original `timeoutMs`. Persist the quote, submission options, and key so you can replay the same intent if the client exhausts its attempts. During polling, `wait` follows the same HTTP hints. If a connection drops, a response body is interrupted, or a single read times out, polling resumes at the configured interval with the last valid validator. The overall wait deadline still applies.

Native submissions verify that the receipt's request ID agrees with its status URL and any `TokenCraft-Request-Id` header. An inconsistent receipt returns `invalid_response` without an automatic retry. To recover its receipt, explicitly replay the original quote and options with the same idempotency key.

Artifact and workflow-output downloads also make one attempt by default. Set `downloadMaxAttempts: 3` to retry an interrupted transfer or a `429` or `503` with a valid `Retry-After`. Each attempt starts the download again and verifies the final file. A response that fails integrity validation returns an error. One `timeoutMs` and the caller's abort signal cover the full operation.

The SDK gives an HTTP error body up to one second and 64 KiB within the operation deadline. If it cannot decode the error details, `TokenCraftError` reports `http_error` with the HTTP status and any available request ID.

For a shared project key, pass the same `clientRef` to `quote(input, { clientRef })` and `submit(quote, { idempotencyKey, clientRef, ...options })`.

To link the active span of your application, pass its trace header to `submit(quote, { idempotencyKey, traceparent })`. Call `trace(receipt.id)` to read the stored correlation, or use `list({ traceId: callerTraceId })` to find the request by the caller's trace ID. [Trace correlation](../../docs/request-diagnostics.md#link-a-caller-trace)

## Verify the current API key

```typescript
const key = await client.currentKey();
console.log(key.label, key.project_id, key.scopes, key.monthly_usage?.totals.requests);
```

The gateway returns monthly usage for the exact credential when that key can read usage. A configured `budget` includes its cap, period, and next UTC reset. With `usage:read`, reserved and remaining amounts are exact decimal nano-USD strings.

For workloads with an operator-configured OIDC binding, call `exchangeWorkloadIdentity(binding, subjectToken)` on a `TokenCraft` client configured with your gateway URL. Construct the inference client with the returned `access_token` as its `apiKey`. Renew it using a fresh assertion from the identity provider before `expires_at`. [Workload identity](../../docs/api-contracts.md#exchange-an-oidc-workload-assertion)

## Connect a registered inference app

Create a proof with `inferenceAppProof()` and retain its state and verifier with the initiating app session. Pass the challenge, state, registered client ID, and exact callback URI to `client.inferenceAppAuthorizationUrl()` and open that URL in the user's browser.

The callback receives a form POST. Match its `state` and `iss` against the initiating session, then pass the code and original verifier to `client.exchangeInferenceAppCode()`. Use the returned `access_token` for the approved project. If the one-time exchange response is lost, ask the administrator to authorize the app again. [Inference app authorization](../../docs/api-contracts.md#connect-an-inference-app-with-pkce)

## Filter and page through Usage

Use a project key with `usage:read`. Group by `"api_key"` to see stable key
identities and their labels. An `apiKeyRef` keeps usage from all rotations of a
service principal together. Add `credentialId` to restrict the report to one
issued key. Amounts remain decimal strings in nano-USD.

```ts
import type { UsageOptions } from "@tokencraft/sdk";

const filters: UsageOptions = {
  clientRef: "example-client",
  groupBy: "api_key",
  limit: 20,
};
const first = await client.usage(filters);
if (first.next_after !== null) {
  const next = await client.usage({ ...filters, after: first.next_after });
  // Read next.groups here.
}
```

Reuse the same filters and pass the cursor unchanged. Each page's totals cover
the entire filtered window. [Usage API](../../docs/api-schema.md#page-a-usage-report)

Add a distinct `secondaryGroupBy` such as `"provider"` to split each primary
group. The response identifies `secondary_group_by`, and each row includes its
`secondary_key`, with `null` for an unattributed group.
Call `client.usageCsv(filters)` without `after` or `limit` to download the
complete filtered report as a UTF-8 string.

Usage reads make one attempt by default. Set `usageMaxAttempts: 3` on the client to
retry HTTP 429 or 503 responses with a valid `Retry-After` header. Each retry
uses the same filters and cursor, and all attempts share the original timeout.
A `usage_report_timeout` response calls for a shorter date window.

Use `analyticsMetadata()` to discover supported report settings and `queryAnalytics(spec)` to run the same specification as a saved console report. The project key needs `usage:read`. When paging across UTC midnight, reuse the first page’s dates as a fixed window. [Analytics API walkthrough](../../docs/api-schema.md#save-and-query-usage-reports)

## Trace requests behind a Usage report

Call `requestHistogram({ from, to, clientRef })` to count matching requests by UTC day and current status. The method accepts the usual history filters and reads the full window.

Use a key with `requests:read` and pass a Usage group's stable key reference
as `apiKeyRef` to `list`. Use `credentialId` for a single credential or
`apiKeyUnattributed: true` for requests without key attribution. Reuse the
same filters when passing `next_after`.

```ts
const page = await client.list({ clientRef: "example-client", apiKeyRef: stableKeyRef });
const row = page.requests[0];
if (row) {
  const detail = await client.get(row.id);
  const trace = await client.trace(detail.id);
}
```

A historical request can have a stable key reference with no recorded
credential ID. [Key attribution](../../docs/api-schema.md#report-by-api-key-and-client)

## Find models and inspect project offers

Use `catalogReleases({ before, limit })` to read public model additions, retirements, and alias promotions. Pass `next_before` as `before` to read earlier changes. The optional `rss_path` identifies the public subscription feed. Call `projectProviderDirectory()` with an inference key to inspect the region and retention declarations for offers visible in that key's scope.

Use `modelRetirements()` to read scheduled UTC cutoffs and visible replacements. Set `scope: "public"` to read public notices without credentials. [Model retirement schedules](../../docs/api-schema.md#read-model-retirement-schedules)

Use `modelRetirementImpact(model, { range: "7d", clientRef })` with a project key to read recent exact-model activity. The impact read requires catalog visibility and request-read access.

Use `models` with an alias substring, input and output modalities, an operation, required features, or a provider. Selected inputs and features must belong to the same offer capability. Any of the selected outputs can match. Set `scope: "public"` to query the public catalog without sending your key.

```ts
const { models } = await client.models({
  inputModalities: ["text"],
  outputModalities: ["image"],
  operation: "text_to_image",
});
if (models[0]) {
  const { offers } = await client.modelOffers(models[0].id);
}
```

`modelOffers` requires a key with `requests:submit` and returns configured prices, capabilities, and any recorded rate validity. Use a scoped quote to check availability and estimate the cost of a particular workload.

Pass `{ region: "eu-west-1", zdr: true }` to `models` or `compatibleModels` to require both declarations on an eligible offer. Set `zdr: false` to require a declared positive retention bound. [Catalog data filters](../../docs/api-schema.md#discover-offers-by-declared-data-handling)

Pass `{ modelAuthors: ["studio-labs"], arch: "studio-text" }` to the same methods to select reviewed model authors and families. Returned `model_metadata` follows the visible concrete model, including when a release alias resolves to it. [Model metadata filters](../../docs/api-schema.md#discover-models-by-author-and-family)

## Discover asset workload presets

Use `model.operation_workloads` to populate image edit and image-to-video
settings. Each video entry groups the aspect ratios, durations, and resolution
available together on an offer. Older gateways may omit the field. Confirm
the selected workload with a scoped quote. [Model workload presets](../../docs/api-schema.md#quote-with-a-private-input-asset)

```ts
const { models } = await client.models();
const model = models.find(({ id }) => id === "studio_video");
const videoPresets = model?.operation_workloads?.image_to_video
  ?.filter(preset => preset.kind === "video") ?? [];
```

## Read a project chat preset

An unbound project key with `requests:read` can read the current preset or a specific revision. Pass the pinned alias as the `model` in compatible chat requests that carry an `Idempotency-Key`.

```ts
import { chatPresetAlias } from "@tokencraft/sdk";

const preset = await client.chatPreset(projectId, "review-bot", { revision: 2 });
const model = chatPresetAlias(preset.slug, preset.revision);
```

Use `client.chatPresets(projectId)` to discover presets and `client.chatPresetVersions(projectId, slug)` to list revisions.

## Send compatible chat and inspect its receipt

```typescript
const input = {
  model: "my-chat-model",
  messages: [{ role: "user" as const, content: "Summarize the release in one line." }],
};
const { completion, receipt } = await client.chatCompletion(input, { cacheResponse: true });
console.log(completion.model, receipt.requestId, receipt.cacheStatus);

const streamingReceipt = await client.streamChatCompletion({
  models: ["my-chat-model", "my-backup-model"],
  messages: input.messages,
}, (chunk) => {
  const text = chunk.choices[0]?.delta.content;
  if (text) process.stdout.write(text);
}, { maxCostNanos: 2_000_000, includeUsage: true });
console.log(streamingReceipt.location);
```

Use `receipt.requestId` with `client.get()` to inspect the scoped request. A gateway stream error after admission carries the same request ID in `TokenCraftError`. A compatible call sends once. Supply a stable `idempotencyKey` for explicit replay when the request needs it. Opt into caching for eligible buffered text requests without an explicit idempotency key or trace context.

Call `client.responseCacheActivity()` to read recorded exact-response hits and coalesced replies attributed to the calling credential. `coverage` and `totals` are null for a date range outside measurement. [Exact response caching](../../docs/api-schema.md#reuse-an-exact-chat-response)

Set `context_compression: true` for one model to let TokenCraft drop complete older text turns when a declared offer context window blocks admission. Read the count from `receipt.contextMessagesDropped`. [Context compression](../../docs/api-schema.md#fit-a-conversation-within-an-offers-context-window)

Pass `ZERO_RATED_CHAT_MODEL` as `model` to select among operator-reviewed offers with zero catalog token rates. Read the scoped receipt for the concrete model and any supplier-reported charges. [Zero-rated chat](../../docs/api-schema.md#route-chat-with-zero-catalog-rates)

Set `session_id` on successive calls to one model or virtual router (`auto`, `auto-code`, or `zero-rated`) to prefer a recent successful route for that scoped session. For a virtual router, `applied_model` indicates that the previous model was eligible through a different offer. Set `provider.sort` to `latency`, `throughput`, or `balanced` to request performance-based selection. After admission, `client.generationMetadata(receipt.requestId)` returns the scoped route decision, timing, tokens, and cost evidence.

Set `provider.performance_targets` to prefer a recent first-output p90 or throughput p10 target while keeping other eligible offers available. For buffered calls with `response_format` set to `json_object` or `json_schema`, set `response_healing: true` and read `receipt.responseHealing` to see how the gateway handled the output.

Compatible chat accepts `service_tier` in the request body and returns the canonical tier on the buffered completion. Set `service_tier` on `QuoteInput` to use the same selection with native quotes. [Service tiers](../../docs/api-schema.md#select-a-service-tier)

## Queue a batch of chat requests

```typescript
const rows = [{ custom_id: "review-42", body: input }];
const batch = await client.createChatBatch(rows, { idempotencyKey: "reviews-20261206", clientRef: "studio" });
const status = await client.chatBatch(batch.id, { clientRef: "studio" });
for (const row of status.items) {
  if (row.status === "succeeded" && row.request_id) console.log((await client.result(row.request_id)).result.text);
}
```

Use a concrete model alias and text messages on each row. Recover interrupted admission with the original rows and key. `chatBatches()` lists recent batches, and `cancelQueuedChatBatch()` cancels eligible queued rows. Pass the same client reference on all batch calls.

## Run evaluation cases from CI

The SDK includes `tokencraft-eval`. In a checkout, build the SDK with `npm run build` and run `node bin/tokencraft-eval.mjs` from this directory. An installed SDK exports the same command as `tokencraft-eval`.

Use the same case array as Playground. A check can compare exact text, a case-sensitive substring, or a scalar at a JSON Pointer.

For a saved project suite, use `evaluationSuites` to list metadata, `evaluationSuiteVersions` to find a revision, and `evaluationSuite` with `{ revision }` to load its cases through a key with `requests:read`. Add `clientRef` when selecting an exact client namespace with an unbound key. Suite authoring uses the administrator console. [Scoped suites and batch provenance](../../docs/api-schema.md#save-private-evaluation-suites)

```json
[
  {
    "name": "Arithmetic",
    "prompt": "Reply with only the sum of 8 and 13.",
    "check": {"exact": "21"}
  }
]
```

Prepare a local plan before calling the gateway. Set `TOKENCRAFT_ACCOUNT_ID` and `TOKENCRAFT_PROJECT_ID` to the intended scope, then substitute the concrete models available to that project.

```sh
tokencraft-eval plan --cases cases.json --plan eval-plan.json \
  --account "$TOKENCRAFT_ACCOUNT_ID" --project "$TOKENCRAFT_PROJECT_ID" \
  --model first-model --model second-model --max-cost-nanos 5000000
```

The plan records the reviewed caps, a case-file digest, and an idempotency key. `plan` runs offline. Add `--client` to attribute the run to an exact client in the project. Set `TOKENCRAFT_GATEWAY` and `TOKENCRAFT_API_KEY` for the next commands. The CLI verifies the credential's scope and permissions with the gateway before submitting or grading.

```sh
tokencraft-eval submit --cases cases.json --plan eval-plan.json
tokencraft-eval grade --cases cases.json --plan eval-plan.json \
  --batch "$BATCH_ID" --wait-seconds 60 --require-pass > eval-report.json
```

Use `batch_id` from the submit response for `BATCH_ID`. Retry `submit` with the original files if admission is interrupted or the batch still shows `submitting`. `grade` reads the original receipts. Exit status 2 means the batch is still pending. With `--require-pass`, status 1 means at least one terminal case failed or remained ungraded. Reports contain grades, model and receipt IDs, and recorded timing and cost evidence where available. Case prompts travel with the batch. Expected answers stay in the local case file.

## Embed and rerank text

```typescript
const documents = ["Upload a file.", "Rotate a project API key."];
const vectors = await client.embeddings({ model: "catalog-embeddings", input: documents },
  { idempotencyKey: "docs-embeddings-v1" });
const ranked = await client.rerank({ model: "catalog-reranker", query: "How do I replace a key?", documents, top_n: 1 },
  { idempotencyKey: "docs-rerank-v1" });
console.log(vectors.embeddings.data, vectors.receipt.requestId, ranked.ranking.results);
```

Use configured catalog model IDs and a key with `requests:submit` and `requests:read`. Both methods return native receipt IDs. On `inference_pending`, use the error's request ID to poll or replay the same intent with the same idempotency key. [Embedding and reranking contract](../../docs/api-schema.md#embed-text)

## Generate and edit images

Use `imageModels` and `imageEndpoints` to find your project’s image models, supported settings, and configured rates. Call `previewImage` for a signed estimate, then submit with `submitImage`, the quote ID, and an idempotency key. Read the receipt with `image` and use `downloadArtifact` to verify the returned image bytes. See the [Image API walkthrough](../../docs/api-schema.md#generate-and-edit-images).

Use `videoModels` and `videoEndpoints` to discover project-scoped video settings. Call `previewVideo` for a signed estimate or submit directly with `submitVideo` and an idempotency key. Use `listVideos` for scoped history, poll a receipt with `video`, and use `downloadVideo` to verify the resulting MP4 bytes. See the [Video API walkthrough](../../docs/api-schema.md#generate-and-download-video).

Use `submitBackgroundResponse(input, { idempotencyKey })` to queue Responses work. Poll by its `resp_` ID with `backgroundResponse` and read `result_status` to check output availability. Use `cancelBackgroundResponse` to cancel a job before paid submission. See the [Responses API walkthrough](../../docs/api-schema.md#run-responses-in-the-background).

Attach `metadata` to `chatCompletion`, `streamChatCompletion`, or `submitBackgroundResponse` input. Call `requestMetadata(requestId, { clientRef })` with the native ID to read the retained labels. [Request metadata and expiry](../../docs/api-schema.md#attach-private-request-labels)

## Reference scoped media in chat

Pass the same upload or prior artifact reference to the scoped quote and to
the user message. When using multiple assets, preserve their order.

```ts
import type { AssetReference } from "@tokencraft/sdk";

const asset: AssetReference = {
  kind: "reference_audio", source: { type: "artifact", request_id: audioRequestId, slot: 0 },
};
const quote = await client.quote({
  model: "studio-chat",
  workload: { kind: "text", max_input_tokens: 5000, max_output_tokens: 200 },
  operation: { kind: "chat", assets: [asset], features: ["text_output"] },
});
const receipt = await client.submit(quote, {
  idempotencyKey: "studio-audio-context-01",
  messages: [{ role: "user", content: [{ type: "asset", asset }, { type: "text", text: "Describe this audio." }] }],
});
```

## Compare priced offers

Use offer IDs from your gateway's configured catalog. Quote the same workload across two to four offers, set a total estimate cap in whole nano-USD, and submit the same prompts to each offer.

```ts
import { planOfferComparison, refreshOfferComparison, runOfferComparison } from "@tokencraft/sdk";

const plan = await planOfferComparison(client, {
  runId: "image-test-01",
  input: { model: "studio_image", workload: { kind: "image", count: 1, aspect_ratio: "1:1" } },
  offerIds: ["studio-image-fal", "studio-image-local"],
  prompts: ["A still life with an orange glass vase"],
  maxEstimatedUsdNanos: 200_000_000,
});
const report = await runOfferComparison(client, plan);
// Save the plan and report in your own project storage.

const refreshed = await refreshOfferComparison(client, plan, report);
```

Refresh uses project-authorized request reads with the saved request IDs and works after the quotes expire. It preserves earlier output metadata and updates observed outcomes and costs. Each arm reports USD spending by evidence source and native amounts by provider and unit. Check each sample's `refreshErrorCode` for a read that could not update its observations.

## Read retained history

Use `contentMetadata` to check dates, phase, and any restore progress without fetching input or output. `warmContent` reads available warm content. `retrieveContent` reads an available archive. Each operation uses the project's `requests:read` scope and the API key's client restriction.

```ts
import { writeFile } from "node:fs/promises";

const metadata = await client.contentMetadata(requestId);
if (metadata.phase === "archived") {
  const { result } = await client.retrieveContent(requestId);
  if (result && "images" in result && result.images[0]?.artifact) {
    const file = await client.downloadArtifact(requestId, result.images[0].artifact, { location: "archived" });
    await writeFile("output.png", file.bytes);
  }
}
```

A cold object can return a `TokenCraftError` with status `409` and code `archive_retrieval_required`. A project administrator can start a restore in Requests. The SDK downloads stored output from the configured gateway and verifies the saved byte length and SHA-256. The default artifact location is `warm`. [Retention and restore guide](../../docs/chat-history.md)

## Run a published workflow

Create a client with the published workflow's application key. Use the active OpenAPI document to find the input names, supported file types, and named outputs. This example uses an endpoint with `video` and `narration` inputs and a `master` output.

```ts
import { readFile, writeFile } from "node:fs/promises";
import { TokenCraft } from "@tokencraft/sdk";

const client = new TokenCraft({ baseUrl, apiKey: workflowAppKey });
const endpoint = client.workflow(projectId, workflowId);
const contract = await endpoint.contract();
const video = await endpoint.upload("video/mp4", await readFile("source.mp4"));
const narration = await endpoint.upload("audio/wav", await readFile("narration.wav"));
const receipt = await endpoint.invoke({ video, narration }, { idempotencyKey: jobKey, clientRef: customerRef });
const run = await endpoint.wait(receipt.id, { timeoutMs: 120_000 });
if (run.status === "succeeded") {
  const output = await endpoint.downloadOutput(run.id, "master");
  await writeFile("master.mp4", output.bytes);
}
```

Supply `{ type: "workflow_output", run_id: priorRunId, output: "master" }` for a media input to reuse a compatible named output from a successful run of the same workflow, application, and client. The output must still be retained, and the application key needs both `runs:read` and `outputs:read` in addition to `runs:submit`.

Save the invocation inputs and job key to replay admission after an interruption. Once you have the run ID, use `get` or `wait` to reopen it. Pass `reuseRunId` for a new invocation that can reuse eligible steps from a prior run. A timeout or `AbortSignal` stops the local wait. Call `cancel` with a key that has `runs:cancel` to stop further admission. The download method builds a scoped gateway route from the run ID and output name and verifies the SHA-256 returned with the bytes. [Workflow permissions and lifecycle](../../docs/workflows.md#build-and-invoke)

`wait` also returns when the run reaches `awaiting_review`. Inspect `reviews` for the pending step and deadline. A project administrator records the decision in Workflows → Runs. Call `wait` again after they decide. [Workflow review](../../docs/workflows.md#pause-for-human-review)

## Verify budget alerts

```typescript
import { verifyBudgetWebhook } from "@tokencraft/sdk";

const event = await verifyBudgetWebhook(rawBody, headers, signingSecret);
console.log(event.id, event.data.threshold_percent, event.data.reserved_usd_nanos);
```

Pass the exact received bytes and use the signed delivery ID to tolerate retries. [Budget webhook setup](../../docs/api-contracts.md#manage-project-webhooks)

## Verify synthetic delivery tests

Call `verifyWebhookTest(rawBody, headers, signingSecret)` for a `webhook.test` event on an event, budget, or catalog receiver. Use `verifyOtlpTest` with the same arguments on an OTLP destination to verify the signed synthetic span. Acknowledge validated tests without applying business actions. Both verifiers expose the signed delivery `id` for deduplication. [Send a test](../../docs/api-contracts.md#verify-a-delivery-destination)

Use `verifyCatalogWebhook(rawBody, headers, signingSecret)` for `catalog.release`. The verified payload provides the project, publication channel and sequence, new model IDs, and current alias targets. Track the event ID for deduplication and the release sequence for ordering. [Catalog release subscriptions](../../docs/api-schema.md#send-catalog-release-webhooks)

## Verify a terminal webhook

Call `verifyWebhook(rawBody, headers, signingSecret)` for request events and `verifyWorkflowWebhook(rawBody, headers, signingSecret)` for [workflow events](../../docs/workflows.md#receive-terminal-events). Pass the original bytes before parsing the body. Both helpers enforce a five-minute timestamp window by default and accept overlapping keys during rotation. Native request events carry a verified project ID, terminal status, and relative fetch path that matches the request ID. Deduplicate by the verified event ID before applying side effects. Use the optional `event.data.client_ref` to read the client reference from a tagged request or run.
