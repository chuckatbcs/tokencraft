# API schema walkthrough

Open **Docs → API reference** in the TokenCraft console to browse `/docs/api`. Each operation has a shareable page with its credential requirements, request fields, headers, response codes, content types, and expandable schemas. The [backend design](../frontend/public/design/index.html#api-schema/caller) follows the same contract across the gateway and workers.

The reference renders the checked-in [OpenAPI 3.1 contract](../contracts/openapi.json). Pages labeled **Handler source** cover operations outside that snapshot, including project administration, archives, routing, and MCP. Feature-dependent paths require the corresponding gateway configuration. Use the [served contract](api-contracts.md) for client generation and compare it against the gateway you run.

## API conventions

| Boundary | What the caller should preserve or inspect |
| --- | --- |
| Authentication | Send `Authorization: Bearer` with a scoped project key for app traffic. Media submission requires `requests:submit`, polling requires `requests:read`, and compatible chat needs both. Account administrators use the session cookie with the authorized account and project. |
| Discovery | Read `GET /v1/catalog/models` for public aliases and `GET /v1/catalog/models/scoped` for the project’s view. Match the workload to the model's configured capabilities. |
| Quote | `POST /v1/quotes/scoped` returns `id`, normalized `input`, candidate estimates, and an expiry. Preserve the quoted model, workload, client scope, and offer pin when supplied. For media, `dry_run: true` returns a model quote with `200` and creates zero jobs. |
| Admission | `POST /v1/requests` requires a quote ID and `Idempotency-Key`. The same project, key, and normalized intent recover the original receipt, including after a policy change. A changed intent under the same key conflicts. New work returns `202` and a replay returns `200`. |
| Status | Follow `Location`. Send the previous `ETag` as `If-None-Match` to the scoped status endpoint. A matching representation returns `304`. Respect `Retry-After` while work is queued or running. If status returns `503 status_read_busy`, keep the previous validator and retry the same read after the indicated delay. |
| Errors | Native handler errors contain `error.code` and `error.message`. Treat `quote_stale` as a signal to quote again. Native and compatible text admissions return a numeric `Retry-After` for `429 active_request_limit` and `429 submission_rate_limit`. After the suggested delay, retry with the same key and intent. Body extraction, compatible text, and MCP can return different wire formats. |
| Submission rate | New admissions share a per-organization bucket. The default is 120 requests/minute and a 20-request burst. An admitted replay and a quote preview consume zero new-work credits. Read or request the next policy tier with the [rate-limit APIs](capacity.md#request-a-higher-limit). |
| Money | A nano-USD is one billionth of a US dollar. Media's `max_estimated_cost_micros` uses whole millionths of a dollar. The header `X-TokenCraft-Max-Cost-Nanos` is an alternative on supported routes. Some usage and settlement totals are decimal strings. Keep estimate, provider report, and settlement evidence distinct. |
| Pagination | Continue with the cursor and the same filters and scope. Request history uses `next_after`. Some management lists use `next_before`. Export data uses response headers and versioned NDJSON. |
| Compatibility | The typed REST generation endpoints and OpenAI-compatible text endpoints each have their own wire shape. Both use the durable request lifecycle. Treat the public gateway contract, the connector protocol, and the vendor API as separate versioned interfaces. |

Flat media submissions and previews and native request submissions accept JSON bodies up to 48 KiB. The legacy base64 image edit route has its own media envelope. Authenticated Chat Completions, Responses, and Messages accept JSON bodies up to 1 MiB. Chat text uses a 6,000-byte budget, including eight bytes per message. Scoped chat media is limited to 384 KiB per asset and 768 KiB per request, subject to the selected offer’s limits.

In a user message on any of these three chat interfaces, use TokenCraft's `asset` content block to reference a scoped upload or a prior verified artifact by slot. Set `asset.kind` to `reference_image`, `reference_audio`, `reference_video`, or `document`. Set `asset.source` to `{ "type": "upload", "id": "<asset id>" }` or `{ "type": "artifact", "request_id": "<request id>", "slot": 0 }`. The selected offer must support the role and media. Standard Responses and Messages `file_id` blocks still refer to scoped uploads.

### Read public catalog releases

Read `GET /v1/catalog/releases` for the catalog channel published by the connected gateway. The browser shows the same history at **Models → Model releases**. The feed reports the latest observed sequence and only lists releases with public model additions, retirements, or exact alias promotions. A retirement describes removal from the public catalog. The response includes canonical model IDs that callers can use to pin a version.

The feed is public and served with `Cache-Control: private, no-store` so a response stays with the deployment that served it. It includes public model identifiers from reviewed non-fixture offers. An alias promotion requires a public target in both observations. No private model names, provider bindings, or rates are included. Catalogs without a publication declaration return `enabled: false`.

The first observation establishes the baseline. Later observations compare against the previous observed sequence. Each page returns up to eight changes by default. Set `limit` from 1 through 20 and pass `next_before` unchanged as `before` to read older changes. [Publish catalog release history](provider-connectors.md#publish-public-catalog-release-history)

When `rss_path` is present, subscribe to `GET /v1/catalog/releases.rss` from an RSS reader or copy the URL from **Model releases**. The RSS 2.0 feed is public and includes the latest 20 changed releases with stable IDs, links to each release in the console, and categories for additions, retirements, promotions, and affected public model and alias IDs. Price-only publications and the baseline produce no items. The feed uses the configured `APP_BASE_URL` for console links and returns `404` when release history or this URL is unavailable.

### Watch project catalog changes

Open **Compare → Project catalog watch** or follow the project watch link on **Model releases**. Watch settings belong to the signed-in user, project, and publication channel. A direct session with project catalog access can call `GET /v1/projects/{project}/catalog-watch?account_id={account}`. The latest observed sequence is the publication verified for the active API catalog. The first observation establishes a baseline. A missing or conflicting publication has an explicit status and no change entries.

### Send catalog release webhooks

To send these updates to a configured receiver, an organization owner or admin can open **Projects → Routing and access → Delivery** and select **Catalog release webhook**. The corresponding request is `POST /v1/projects/{project}/webhooks/creations?account_id={account}` with an `Idempotency-Key` and `{"name":"Catalog releases","destination_id":"operations","format":"catalog"}`. The destination must be in the operator’s webhook registry. Creation starts after the currently observed reviewed release. One project can have four active catalog subscriptions. The subscription covers the project and the publication channel.

The signed event has `type:"catalog.release"`, `schema_version:1`, and the observed release number as `sequence`. The event `data` includes `project_id`, `channel`, `added_models`, `alias_promotions` with `alias` and current target `model`, and `omitted_entries`. Each list includes up to 64 visible entries. The count reports any excess visible entries. The console shows the release sequence, attempts, and final state. Test sends use a synthetic `webhook.test` event. Verify raw bytes with TypeScript `verifyCatalogWebhook` or Rust `verify_catalog_webhook`.

Automatic events advance in publication order per subscription. Empty or invisible changes can leave gaps. Retried attempts reuse the original delivery ID and body. Deduplicate by `webhook-id` and use the publication sequence when applying updates. An administrator can redrive an older delivery explicitly. The worker rechecks scoped visibility before each attempt and closes a delivery if its entries no longer qualify.

The watch shows reviewed public model additions that still have an eligible offer in this project. An alias move appears when the current alias still points to its eligible new target. Historical public removals do not establish a project's prior access. Use the linked project retirement schedule for currently visible notices. Follow `next_before` when present, including when no items on the current page match the project's current catalog or watch preferences.

Use `PUT` on the same route with `channel`, `expected_revision`, and `preferences` containing the `added_models` and `alias_promotions` booleans. Include `mark_read_through` to acknowledge that observed sequence and earlier releases. The cursor moves forward within its publication channel. An already applied change can be replayed, and a conflicting revision returns `409`. The console links releases to scoped model comparisons and keeps the read position across devices. Apply migration 197 and refresh runtime grants before enabling the watch.

### Read model retirement schedules

Use `GET /v1/catalog/retirements` for public models or `GET /v1/catalog/retirements/scoped` with a project key that has `requests:submit`. Authorized sessions pass `account_id` and `project_id`. Each notice includes the concrete model, its current release aliases, `retire_at`, and whether that instant has passed at the server's `checked_at` timestamp. The optional `replacement_model` appears when a reviewed replacement is visible under the same access and routing rules and its own retirement has yet to pass. In the console, read **Models → Model releases** or **Compare → Project model retirements**.

Before the cutoff, native model discovery can include `retire_at` and compatible `GET /v1/models` can include `expiration_date`. Scoped quotes for eligible offers expire by the applicable retirement cutoff. A newly evaluated quote can show `model_retired` with `model_retire_at`. Matching idempotent retries retain the original receipt. If an admitted request reaches its worker after retirement and has yet to reach the provider, its receipt can fail with `provider_model_retired`. An accepted or ambiguous upstream attempt follows ordinary completion or reconciliation. A recommendation never substitutes a model automatically.

Open **Review project impact** on a project notice, or call `GET /v1/catalog/retirements/scoped/{model}/impact` with the exact concrete model. This read requires both `requests:submit` and `requests:read` and accepts the usual scope parameters plus an authorized `X-TokenCraft-Client-Ref`. Use `range=7d` or the default `30d`. The report covers the specified UTC dates, through `as_of` on the current day. `from` is inclusive and `to` is the next UTC date.

The count reflects admissions whose recorded current or final concrete model matches the retiring release. A receipt can match even if it never reached a provider. The latest admission and current-route send authorization have separate timestamps. A send authorization marks the gateway's dispatch boundary. At more than 50,000 matching receipts, `truncated` marks a lower bound and send-authorization metrics are unavailable. Current aliases and any reviewed replacement come from the scoped catalog at review time. Open the matching Requests window for receipts, or compare the replacement's current project offers.

### Hold an exact provider offer

In **Providers → Dispatch policy → Offer holds**, an organization administrator can hold one offer in one project or in every project in the organization. A hold starts when saved and ends automatically at its UTC resume time. A hold matches an exact offer ID, including when that offer was approved as a fallback. New scoped quotes return `offer_dispatch_held` and `available_after` for otherwise eligible held offers. Alternate offers that satisfy the request remain eligible. A project and organization hold on the same offer take effect until the later resume time.

Use a direct administrator session for `GET` and `PUT /v1/operations/offer-holds?account_id=…`. Send `expected_revision` from the read and an array of up to 64 `holds`. Each hold has `offer_id`, `resume_at` up to seven days in the future, and optional `project_id`. Saving replaces the active set. Omit a hold to end it early. The related provider pause controls share the same revision, so a concurrent update returns `409`. An empty active list is valid even if an earlier hold has expired.

Already-admitted requests on a held offer wait before sending and keep their original receipt and queue deadline. A hold can outlast that deadline, in which case the queued request expires. Already authorized sends, accepted provider jobs, and reconciliation continue under the existing worker rules. [Deploy exact offer holds](deployment.md#roll-out-compatible-database-changes)

### Investigate provider dispatch impact

Open **Providers → Dispatch policy → Provider impact** to find requests whose provider calls were authorized during an incident window. Filter by an exact provider ID, including providers removed from the catalog. Narrow the results by project, client reference, concrete model, or exact offer, and open the linked receipt to check acknowledgement and outcome.

Use a direct organization owner or administrator session for `GET /v1/operations/provider-impact`. Send `account_id`, `provider`, and a half-open RFC 3339 window using `from` and `to`. The window can span up to 31 days. Optional filters are `project_id`, `client_ref`, `model`, and `offer_id`. Each private page returns up to 50 records. Set `limit` from 1 to 50 and reuse `next_before` with the same filters to page back in time.

Each record represents a committed gateway send authorization. Retries and approved fallbacks appear separately with their active offer and concrete model. The authorization occurs before the network call. The API returns a coverage start from migration 188. Upgrade the API and workers together and rerun runtime grants when applying the migration. Use `coverage_started_at` when investigating a window that starts before the rollout. [Database cutover](deployment.md#cut-over-without-schema-overlap) · [OpenRouter provider incident response](https://openrouter.ai/blog/announcements/data-processing-incidents-on-inference-providers/)

### Compare model benchmarks

Use `GET /v1/catalog/benchmarks?models=model-a,model-b` for public models or `GET /v1/catalog/benchmarks/scoped` with the same query and a project credential with `requests:submit`. The scope follows model discovery. Use one to eight distinct concrete names or release aliases and an optional `series` identifier to select a benchmark. Both responses use `private, no-store`. Names without a visible concrete offer are omitted, and a series appears only when it has a score for at least one selected model.

The response maps each `requested_model` to its `resolved_model` in the current reviewed catalog. The scores always name the concrete model tested. Two aliases that point to the same release share the same measurement. Each series defines its publisher, task, date, metric, unit, score range, and direction, with a source citation when the operator supplied one. Compare scores within a series. In **Compare models**, benchmark evidence has its own panel alongside recorded examples or project offers. Provider history continues to show measured outcomes from actual requests. [Publish benchmark evidence](provider-connectors.md#publish-reviewed-model-benchmarks) [OpenRouter benchmark API](https://openrouter.ai/docs/api/api-reference/benchmarks/list-benchmarks)

### Use a model release alias

Use a deployment-configured release alias such as `support-chat-latest` in a compatible chat request or a native quote. Model listings include an alias when its concrete target is visible in the same scope. The scoped offers endpoint reports that target's rates and capabilities. `resolved_model` identifies the target on aliased model listings, offers, and quotes.

Compatible response bodies and streams report the concrete model that served the request. The receipt records the requested name in `quote.input.model` and the admitted release in `quote.resolved_model`. A fallback list retains the requested names and records its visible concrete candidates in `quote.resolved_model_order`. A replay under the original idempotency key keeps the recorded release even after promotion. Send the concrete model ID to select an available version directly. [Catalog configuration](provider-connectors.md#promote-a-model-release-alias)

### Run a chat preset

Create and edit presets in **Projects → Chat presets**. A preset contains a primary model and can also save ordered fallback models, provider rules, a system message, or sampling defaults. In Chat Completions, Responses, or Messages, use `@preset/review-bot` as the model to resolve the latest project revision. Use `@preset/review-bot@2` for an exact revision. An explicit `Idempotency-Key` requires a pinned revision. The `TokenCraft-Chat-Preset` response header identifies the exact revision used, and the response model identifies the model that served a fallback completion. The receipt includes the configured model order and selected route evidence when applicable.

The gateway prepends the preset's system message. An explicit `temperature` or `top_p` takes precedence over the preset's value. The system message counts toward the chat input budget. Presets use the unbound project scope, and each request still routes under project access, data requirements, estimated cost caps, and normal retry rules. With saved provider routing, send the pinned alias without provider overrides. **Open in Playground** provides a scoped estimate for ordinary single-model presets. Use **Open in Request Builder** to export a pinned compatible request for a routed revision. [Preset management API](api-contracts.md#manage-project-chat-presets)

### Save private evaluation suites

Use **Playground → Evaluations → Saved suites** to save manually curated test cases with an exact, contains, or JSON Pointer check against a scalar. A suite contains 1–8 named cases. Each prompt accepts up to 5,000 UTF-8 bytes, and the compact case array is limited to 64 KiB. Review submitted material for the project's data-handling rules before saving it.

- `GET /v1/projects/{project}/evaluation-suites` lists metadata in slug order. Continue with `after` from `next_after`.
- `GET /v1/projects/{project}/evaluation-suites/{slug}` reads the latest revision. Use `/versions` for metadata in descending revision order, with optional `before` from `next_before`, or `/versions/{revision}` to read exact cases.
- `POST /v1/projects/{project}/evaluation-suites?account_id={account}` creates revision 1 with `{ "slug": "support-regression", "cases": [...] }`. `PUT /v1/projects/{project}/evaluation-suites/{slug}?account_id={account}` appends with `{ "expected_revision": 1, "cases": [...] }`. Conflicting writes return `409`; previous revisions remain readable.

Reads require `requests:read` and the exact organization, project, and client namespace. A client-bound credential uses its own namespace automatically. Unbound credentials use the project-wide namespace unless they select a client with `X-TokenCraft-Client-Ref`. Creating or appending requires a direct organization administrator session. Lists include no case names, prompts, or expected answers. Case content is encrypted with the configured TokenCraft content key and bound to its scope and exact revision. Suite revisions have their own storage and do not follow request-result retention. Apply the migration and rerun the [runtime grant script](deployment.md#roll-out-compatible-database-changes) before opening the console workflow.

Pass `"evaluation_suite": {"slug":"support-regression","revision":1}` alongside the ordered `requests` array in `POST /v1/chat/batches` to bind a run to the saved revision. For each case in suite order, submit one row for each of the same 2–4 distinct named models in the same order. Each `body` contains exactly `model`, a single `messages` entry with `role: "user"` and the saved `content`, and a common `max_completion_tokens` from 1 to 64,000. The gateway verifies the prompts in the exact client namespace. Batch history and the receipt show the verified reference when read in that namespace. Replay with the same key recovers that revision after a newer one is saved. Providers receive the prompt. Expected answers remain in the suite for grading. Use `create_evaluation_chat_batch` in Rust or `createChatBatch` with `evaluationSuite` in TypeScript.

### Request a typed decision

Send `POST /v1/decisions` with `Idempotency-Key` and an authorized key or session. Choose a catalog model with structured text output, then provide `input`, `question`, and one `answer` shape. This request uses the usual routing policy, estimated cost reservation, provider usage, and durable request receipt.

```json
{
  "model": "support-chat",
  "input": "A customer says their package arrived damaged.",
  "question": "Which queue should review this report?",
  "answer": { "type": "choice", "options": ["shipping", "billing", "other"] }
}
```

Choice accepts 2 to 16 distinct opaque identifiers. Boolean uses `{"type":"boolean"}`. Score uses `{"type":"score","min":0,"max":10}` and accepts an integer within the inclusive bounds. Supply ordered bounds between −10,000 and 10,000. Input accepts up to 4,096 UTF-8 bytes and the question up to 512, subject to the encoded chat input budget. `max_total_usd_nanos`, `client_ref`, and `app_ref` can constrain cost and attribute the request. Session callers can send `account_id` and `project_id` in the query.

The `202` receipt includes `decision_url` and the native `status_url`. A same-intent replay returns `200` and the original receipt. Poll `decision_url` with `requests:read`. After a valid completion, it returns a tagged answer such as `{"type":"choice","value":"shipping"}` with the request status, model, provider, and available usage and cost evidence. A malformed or out-of-range answer fails with `provider_decision_invalid` on the receipt. Use the typed value as a model judgment when deciding how your application should proceed. The answer follows the usual result retention and returns `410` after removal or expiry.

Roll the API and workers together before making Decisions available. A worker needs to understand the decision payload before it can send the structured request to a provider.

The TypeScript SDK exposes `submitDecision` and `decision`. The Rust SDK exposes `submit_decision` and `decision` with typed answer enums. Use the receipt ID to poll the decision within the same project and client scope.

### Generate and edit images

`GET /v1/images/models` lists image models visible to a project. Use the `operation_profiles` entries to find valid combinations of ratio, input roles, and output settings. `GET /v1/images/models/{model}/endpoints` lists each offer’s capability and unit price. Check the scoped quote for current availability.

Send `POST /v1/images` with a model, a prompt, and an `Idempotency-Key`. The default operation is `text_to_image` with one image at `1:1`. The selected offer must support the requested count, ratio, and output settings. Set `operation: "image_edit"` and include a `source_image` reference for editing. References point to scoped uploads or retained artifact slots.

```json
{
  "model": "studio_flux_image",
  "prompt": "Geometric editorial illustration of a red sailboat.",
  "aspect_ratio": "4:3",
  "n": 1,
  "output": { "format": "png" },
  "max_total_usd_nanos": 50000000,
  "dry_run": true
}
```

A dry run returns a signed quote and requires no idempotency key. Remove `dry_run` and submit with the same workload, the returned `quote_id`, and an idempotency key to require that quote. You can also submit without a quote to price and admit the request in one call. New admission returns `202`. Retry with the same key and body to recover the same receipt with `200`, even after output expiry.

Use `"output":{"format":"png","background":"transparent"}` to request pixels with transparency or use `"background":"opaque"` for fully opaque pixels. Choose a background declared in the same offer’s `capabilities[].output.backgrounds`. Omitting the field uses the applicable routing or provider default. The selected quote records the applied background. The worker checks support before dispatch and verifies the decoded pixels before publishing each artifact. A transparent result can contain both opaque and translucent pixels. A mismatch fails with `provider_artifact_invalid`.

Follow the receipt’s `image_url` to read status and cost evidence. The view exposes the estimate, provider charge in its reported unit, and any supplier settlement as separate amounts. Successful requests include `data` with dimensions, content type, artifact slots, byte lengths, and SHA-256 hashes. Download the bytes through the authenticated artifact URL. The view supports `ETag` polling and returns `410` after retained output is removed or expires. Sessions can supply `account_id` and `project_id` in the query. Use the same project and applicable client scope when discovering, submitting, and reading.

Supported image connectors can include provider-reported `usage` on the image view after verified completion. The report includes `input_tokens`, `output_tokens`, and `total_tokens`, plus any supplied and consistent input subtotals in `input_tokens_details.image_tokens` and `input_tokens_details.text_tokens`. Counts are independent of the estimate and any charge. Missing or invalid token reports leave the image available. The native request status retains this metadata at `upstream.image_usage` even after the image is removed or expires. [OpenAI image streaming events](https://developers.openai.com/api/reference/resources/images/generation-streaming-events)

### Compare image models on the same prompt

In **Playground → Image comparison**, select two or three different models and a reviewed offer for each. Pick an aspect ratio and output format supported by every offer. Recraft offers are available when the project catalog includes them. **Review estimates** quotes each exact offer without starting generation. The console shows each estimate and their total before you choose **Generate**.

Each image has its own request receipt. **Recover receipt** checks for an existing admission before the console offers a retry. If no receipt exists and the original submission is still in memory, retry sends the same request with the same key. The console can recover accepted receipts after reload using scoped pointers. The prompt and signed quotes stay in memory only. Use the app reference `playground-image-comparison` in Requests or Usage to find these runs.

Results show available timing and charge evidence alongside estimates. Open retained raster results together in **Requests → Media** for blind review. Verified SVG results can be downloaded from their own cards or receipts.

### Generate JPEG or WebP

Choose a reviewed GPT Image offer that declares `jpeg` or `webp` in its output formats. Send `"output":{"format":"webp","output_compression":75}` on a one-image text-to-image request. Supply compression only when the offer lists the format in `output.compression_formats`. Accepted values are integers from 0 to 100, including explicit zero. Leave the field out to use the applicable default. Review the selected quote’s `applied_output` before submitting.

WebP supports `background:"transparent"` on an offer that declares it. JPEG accepts an opaque background. JPEG and WebP requests support generation from text without input references or live previews. The gateway fully decodes the selected format and verifies its dimensions and background before preserving the supplier bytes. Download the verified `.jpg` or `.webp` through the scoped receipt. The existing token usage fields apply when the connector reports counts. [OpenAI Image API](https://developers.openai.com/api/reference/resources/images/methods/generate) · [Connector setup](../plugins/providers/inference/openai-images/README.md#enable-jpeg-and-webp)

### Generate editable SVG

Send one text-to-image request with `"output":{"format":"svg"}`. Choose a model offer that declares `svg` in its output formats. A reviewed Fal Recraft V4.1 Vector offer produces native editable geometry. SVG is explicit in both the dry-run quote and the submitted request and supports one image without input references, background settings, or live previews. [Fal Recraft V4.1 Vector API](https://fal.ai/models/fal-ai/recraft/v4.1/text-to-vector/api) · [OpenRouter Unified Image API](https://openrouter.ai/blog/announcements/image-api/)

```json
{
  "model": "recraft-v41-vector",
  "prompt": "A two-color vector illustration of a sailboat.",
  "aspect_ratio": "4:3",
  "output": { "format": "svg" }
}
```

The gateway checks a single static UTF-8 SVG up to 2 MiB, with dimensions matching the applied aspect ratio and edges no larger than 2,048. It accepts shapes, paths, groups, simple gradients, clipping, and matching local paint references. Unsupported markup, inline styles, active elements, document entities, and external references fail the receipt with `provider_artifact_invalid`. A verified artifact retains the original editable bytes.

Open the ordinary scoped image receipt and download the `image/svg+xml` artifact using its verified SHA-256 and filename. TokenCraft serves the file as a private attachment. The Playground exposes **SVG (editable)** for supporting models and a verified **Download SVG** action for completed output. [Operator setup](../plugins/providers/inference/fal/README.md#enable-editable-svg-generation)

### Generate an animated GIF

Choose a reviewed GPT Image 2.6 offer that declares `gif` and `output.animation` in scoped image discovery. Send one text-to-image request with explicit dimensions, frame count, and frame delay. Use the same settings when previewing a signed quote and submitting it.

```json
{
  "model": "openai-image-animation",
  "prompt": "A small lantern rises gently and settles into a loop.",
  "aspect_ratio": "1:1",
  "output": {
    "format": "gif",
    "dimensions": { "width": 1024, "height": 1024 },
    "animation": { "frame_count": 3, "frame_duration_ms": 120 }
  }
}
```

GIF accepts 2–16 frames, a delay of 20–2,000 ms in 10 ms steps, and reviewed dimensions in multiples of 16 with edges up to 2,048 pixels. TokenCraft caps the expanded canvas at 16,777,216 pixels across frames and the final file at 2 MiB. Image references, masks, compression, custom backgrounds, and live previews are unavailable for this format. Offers can set tighter frame and delay limits. Their rate estimates one full animation.

TokenCraft checks the complete GIF container, canvas size, and each decoded frame's delay before publication. A mismatch fails with `provider_artifact_invalid`. The scoped result includes verified `animation` values and the original GIF bytes. If the supplier reports valid usage, the result exposes it separately from the estimate. In **Playground**, choose **GIF (animated)** and use **Play animation** or **Download GIF** when the receipt completes. [GPT Image animated GIF guide](https://developers.openai.com/api/docs/guides/image-generation#generate-animated-gif-output) · [Operator configuration](../plugins/providers/inference/openai-images/README.md#enable-animated-gifs)

### Read live image previews

Set `"preview": true` on a single PNG text-to-image request in `POST /v1/images`, including its dry run. Choose an offer whose text-to-image capability lists `"image_previews"`. Use an ordinary signed quote and cost cap if you want to approve its estimate before admission. Native quotes declare `operation.features: ["image_previews"]` for the same single-image workload. Offers must have an operator-reviewed rate for this mode. Providers can charge for generated previews as part of the original supplier generation. [OpenAI image generation pricing guidance](https://developers.openai.com/api/docs/guides/image-generation#partial-images-cost)

Poll the private `preview_url` in the admission receipt, or use `GET /v1/images/{id}/preview?after=0` for a native request. Use `requests:read` and the original project and client scope. Advance `after` to the last observed `X-TokenCraft-Preview-Sequence` value. The successful response is a verified `image/png` up to 2 MiB with a content digest. A pending or unchanged preview returns `204` and `Retry-After`. A request may emit fewer than two frames, and a poll can skip an intermediate frame. Each connector read returns only the newest frame. The read never starts another supplier generation.

A terminal, expired, or removed request returns `410` for previews. Continue on the original `image_url` for the final result. A preview is temporary and has no retained artifact slot. In **Playground**, **Show live previews** appears for eligible one-image requests. Opening the active receipt shows the latest valid frame until the final result is ready.

Use `imagePreviewFrame` in TypeScript or `image_preview_frame` in Rust to read and verify the bytes. [OpenRouter streaming previews](https://openrouter.ai/blog/announcements/image-api/#streaming-previews-for-gpt-image-models) · [OpenAI GPT Image connector setup](../plugins/providers/inference/openai-images/README.md)

### Generate and download video

Use `GET /v1/videos/models` to find video models visible to your project and `GET /v1/videos/models/{model}/endpoints` to inspect each offer's duration, resolution, ratios, input roles, and configured rates. A scoped quote confirms current routing availability and estimated cost.

Send `POST /v1/videos` with a model, prompt up to 2,048 UTF-8 bytes, duration in seconds, aspect ratio, and resolution. Text-to-video takes no input references. Image-to-video requires one `first_frame` and supports other roles when the selected offer declares them. Each reference points to a scoped upload or a retained artifact slot. Additional references retain their order. The gateway resolves and verifies private inputs in the original account, project, and client scope.

```json
{
  "model": "studio-video",
  "prompt": "A slow turntable view of a blue ceramic vase.",
  "duration_seconds": 5,
  "aspect_ratio": "16:9",
  "resolution": "540p",
  "max_total_usd_nanos": 250000000,
  "dry_run": true
}
```

Set `dry_run` to obtain a signed quote before admission. To apply that quote, remove `dry_run`, include its ID as `quote_id`, and send an `Idempotency-Key`. You can also quote and admit in one request by omitting `quote_id`. Admission returns `202`. Retrying the same request with the same key returns the original receipt with `200`.

Poll the receipt's `video_url` using a credential with `requests:read`. Use `Retry-After` while queued or running and `If-None-Match` on subsequent polls. The read includes the estimated cost, any provider charge in its reported unit, and any supplier settlement. Once successful, `video` provides the verified MP4 dimensions, duration, artifact checksum, size, download URL, and an `expires_at` on the response. Its private `GET /v1/videos/{id}/content` download returns `video/mp4` and `X-TokenCraft-Content-Sha256`. A pending download returns `409`. After the warm output is removed or expires, the download returns `410` and the receipt keeps its terminal status with `content_status: "unavailable"`. Use the standard request archive flow for any separately retained copy.

Project credentials use their bound scope. Session callers can send `account_id` and `project_id` in the query. Send the same `client_ref` where applicable for submit, status and content.

Use `GET /v1/videos` to list the most recent 25 video jobs within that scope. The list includes video receipts from both the dedicated and native generation routes. Filter by `model`, `status`, `client_ref`, or a UTC window with inclusive `from` and exclusive `to` dates. Pass the response's `next_after` as `after` with the same filters for the next page. Rows include admitted generation settings and the latest status and cost evidence. Open the receipt for the current availability and checksum of its warm output. The console's **Requests → Videos** tab provides the same filters and verified playback or download after selecting a job.

### Choose a video seed

Use an integer `seed` from `0` through `4294967295` on `POST /v1/videos`. A native scoped quote puts it in `operation.output.seed`. Supply the same seed in the quote and submission. The selected offer must advertise `output.seed: true` for the text-to-video preset. In Playground, the **Seed** field appears for those presets. Leave it blank to let the provider choose a seed.

The video status and history include `requested_seed` when supplied. A verified retained MP4 can also include `video.provider_reported_seed` from the provider completion. Its absence means the provider did not supply a usable value. If the provider returns a different seed, the status view shows both values. The same seed and settings can help reproduce a result. Exact output depends on the provider and model version. [Fal seed semantics](https://fal.ai/models/wan/v2.6/text-to-video/api) · [Operator configuration](../plugins/providers/inference/fal/README.md#enable-wan-26-video-seeds)

### Extract typed fields

Send `POST /v1/extractions` with `Idempotency-Key` and a key or session authorized to submit requests. Choose a named catalog model or release alias with structured text output. Supply source text up to 4,096 UTF-8 bytes within the encoded chat input budget, up to four scoped reference images or documents, or both. The selected offer must support the media types and attachment roles. Use the same scoped asset references as chat.

```json
{
  "model": "support-chat",
  "input": "Order 1092 arrived on 2026-11-12. A replacement was requested.",
  "fields": {
    "order": { "type": "integer" },
    "delivery_date": { "type": "date" },
    "replacement_requested": { "type": "boolean" },
    "product_codes": { "type": "list", "items": "text" }
  },
  "max_output_tokens": 128
}
```

Supply 1 to 16 named fields. Use `text`, `number`, `integer`, `boolean`, `date`, or `list`. Each list holds up to 16 items of one scalar type. Text results accept up to 1,024 UTF-8 bytes, dates use `YYYY-MM-DD`, and integers stay within the safe JavaScript integer range. A field can include `instructions` up to 256 UTF-8 bytes. `max_output_tokens` defaults to 512 and accepts 1 to 4,096. Use `max_total_usd_nanos` to cap the estimated cost and `client_ref` or `app_ref` for attribution. Session callers can specify `account_id` and `project_id` in the query.

The `202` receipt includes `extraction_url` and the native `status_url`. A same-intent replay returns the original receipt with `200`. Poll `extraction_url` with `requests:read` in the original project and client scope. A successful result includes every requested field. An unknown value is `null`. An empty list, `false`, and `0` retain their usual meaning. Values are model-generated, with structure and types checked by TokenCraft. A missing, extra, duplicate, or incorrectly typed field causes `provider_extraction_invalid` and omits the values. The receipt still reports any available provider usage and cost. Normal retention applies, including `410` after result removal or expiry.

Set `source_evidence: true` with inline `input` and no attachments, or select **Include verified source excerpts** in **Playground → Extraction**. A successful result includes a `source_evidence` entry for every field. For a scalar, it is either `{"start":0,"end":10,"excerpt":"Order 1092"}` or `null`. Ranges are zero-based and half-open `[start,end)`, in Unicode scalar values of the literal input. Lists return parallel arrays of excerpts or nulls in item order. A null value has null evidence, and an empty list has empty evidence. A non-null value can have null evidence when the model picks no unambiguous excerpt.

TokenCraft locates each supplied excerpt in the original input and computes its coordinates. A nonempty exact quote must appear once, including overlapping matches, and fit within 256 UTF-8 bytes. An invalid or ambiguous supplied quote fails the extraction with `provider_extraction_invalid`. The excerpt verifies a location in the source. Field interpretation remains model-generated. Projects that would redact the submitted source block this mode before sending. Excerpts are retained and removed with the private result. Allow extra output tokens for this mode. [OpenRouter Extractions](https://openrouter.ai/blog/announcements/extractions-api/)

Upgrade the API and workers together before accepting Extractions. The TypeScript SDK exposes `submitExtraction` and `extraction`. The Rust SDK exposes `submit_extraction`, `submit_extraction_with_source_evidence`, and `extraction`.

### Classify a retained request

An organization administrator can configure a project classifier and run it on a retained chat request. Choose a concrete structured-output model that is distinct from the source model and has a configured declaration of zero upstream retention. Project routing, region requirements, budgets, and the classifier's estimated cost cap all apply to the child request.

Send `PUT /v1/projects/{project}/classifiers/{slug}?account_id={account}` from a direct administrator session. Use `expected_revision: 0` to create a classifier. On update, send the current revision. Each successful update creates an immutable revision.

```json
{
  "expected_revision": 0,
  "enabled": true,
  "model": "classification-model",
  "max_cost_usd_nanos": 250000,
  "taxonomy": {
    "task": {
      "labels": ["support", "billing", "unknown"],
      "description": "Choose the primary topic of the request."
    }
  }
}
```

Provide 1 to 8 dimensions with 2 to 16 distinct labels each. Classifier, dimension, and label identifiers are lowercase, start with a letter, and accept letters, digits, underscores, and hyphens up to 40 characters. A dimension description can contain up to 160 UTF-8 bytes. Choose a label such as `unknown` where ambiguity is expected. Read current settings at `GET /v1/projects/{project}/classifiers` and revision history at `GET /v1/projects/{project}/classifiers/{slug}/versions`. History returns up to 100 revisions. Set `before_revision` to the last revision in the previous page to continue.

Send `POST /v1/projects/{project}/requests/{id}/classifications?account_id={account}` with `classifier` and the current enabled `revision`. The source must be a successful chat request with a warm retained last user message containing text alone, up to 4,096 UTF-8 bytes within the chat budget. The worker sends that message as source data. A new execution returns `202` with a native child receipt. The same parent and revision recover the original receipt with `200`.

Use `GET /v1/projects/{project}/classifications` with `requests:read` in the original project and client scope. Filter by `parent_request_id`, `classifier`, `revision`, or a `dimension` and `label` pair within a classifier. Continue with `before` from `next_before`. Each successful label map contains one configured value per dimension. Invalid classifier output fails with `provider_classification_invalid`, while available provider usage stays on the child receipt.

Source retention and current administrator consent are checked again before dispatch. Removing a source or child removes its labels. Labels expire with the retained source, and the parent, child, and taxonomy revision remain available as audit metadata. Each classification needs an explicit submission. Upgrade the API and workers together before enabling classifiers.

### Responses output settings

On `POST /v1/responses`, set `text.format` for plain text, a JSON object, or a JSON schema. The response includes the validated format, declared function tools, tool choice and parallel setting in buffered and streamed envelopes. If you force a function for the first turn, change `tool_choice` to `none` on the follow-up when you want the model to answer using its result. [OpenAI Responses request reference](https://developers.openai.com/api/reference/resources/responses/methods/create)

### Inspect inline routing evidence

Send `X-TokenCraft-Routing-Metadata: enabled` with compatible Chat Completions or Responses. The optional `tokencraft_metadata` object reports the receipt's recorded routing strategy, service tier, and whether data requirements, an estimate cap, or principal and credential guardrails applied. It can also include the requested provider sort, recorded performance sorting, dropped message count, observed offer switches and retries, and structured output repair disposition. It contains no candidate list, provider identifiers, prompts, output, or configuration values. Omit the header or send `disabled` for the standard response. The header can change on an exact replay without affecting admission or receipt identity.

Buffered successes return the object in their response. Chat streams attach it to the finish-reason chunk. Responses streams attach it to the existing terminal event's `response` object. Background admission can return `stage: "admission"`. Send the header on each authorized background GET for current or terminal evidence. The response can omit evidence when the optional scoped read is busy or for whole-response cache reuse. Certain authenticated submission failures add `tokencraft_metadata.admission_rejection`, a bounded reason such as `estimate_cap` or `credential_budget`. Existing error codes, statuses, and retry instructions still apply.

TypeScript accepts `routingMetadata: true` on compatible chat and background Responses options. Python accepts `routing_metadata=True` on compatible chat and Responses methods. Rust exposes `chat_completion_with_routing_metadata`, `submit_background_response_with_routing_metadata`, and `background_response_with_routing_metadata`. [OpenRouter Responses routing metadata](https://openrouter.ai/docs/api/api-reference/responses/create-a-response)

### Run Responses in the background

Set `"background": true` in a buffered Responses request and send a stable `Idempotency-Key`. Omit `stream` or set it to false. The gateway validates and queues the request, then returns `202` with a `resp_…` ID, native `request_id`, and `response_url` in the body and `Location` header. Retrying the same intent and key returns the original receipt with `200`. A changed input or background mode conflicts with an already admitted key. Use `X-TokenCraft-Max-Cost-Nanos` for an estimated cost cap, `X-TokenCraft-App-Ref` for app attribution, and the same project and client scope throughout.

Poll `GET /v1/responses/{id}` with `requests:read`. The view includes compatible status, native `request_status`, and, when available, the buffered text, function calls, citations, and provider-reported token usage. Honor `Retry-After` and send the supplied `ETag` as `If-None-Match` for unchanged status. A successful job keeps its terminal status after the warm output is removed or expires. Use `result_status` to determine availability and `result_expires_at` for the UTC retention deadline. The native `status_url` shows routing, cost, and any available archives.

Send `POST /v1/responses/{id}/cancel` with `requests:cancel` to cancel a job before paid provider submission. The response remains inspectable with status `cancelled`. If a submit response is interrupted, retry the original input with the same key or recover the native receipt with `GET /v1/requests/receipt` using the original actor and scope. Replace its `req_` prefix with `resp_`, then verify the result against `GET /v1/responses/{id}` with the original client selector.

Project and account credentials carry their existing scope. Signed-in console callers can submit and inspect background jobs using `account_id` and `project_id` in the query. Supply `client_ref` in the query or use `X-TokenCraft-Client-Ref` with the matching value.

### Continue a retained Responses conversation

Set `store: true` on a buffered, streamed, or background Responses request to make its plain-text turn available for continuation. Send the returned TokenCraft `resp_` ID as `previous_response_id` in a new request from the same account, project, client, and actor. Key callers must use the same credential. Stateful requests need both `requests:submit` and `requests:read`. Browser sessions can use this option on the background route.

```json
{
  "model": "studio_text_chat",
  "input": "Continue the example with one more recommendation.",
  "store": true,
  "previous_response_id": "resp_01m881w0c8np13xfvetqsbk8m0"
}
```

Use a single plain-text input without tools. A continuation includes prior user and assistant text in chronological order. Set `instructions` on the new request when needed. TokenCraft applies current routing, cost caps, and outbound user-text policy to the assembled input. The chat text input limit and a maximum of eight turns include the new input. Omit `store` or set it to `false` to keep the new turn outside the chain.

Each stored input expires one hour after its admission. Continuation requires every ancestor to have a complete, retained text result and a retained input. Erasing a turn or losing its retained output prevents new references to any descendant that depends on that turn. TokenCraft checks the chain at admission and again at the provider send boundary. Replaying the same authorized idempotent request still returns the original receipt, subject to the new request's own output retention. Supply the same `store`, previous response ID, and input on replay. Outbound calls carry ordinary text messages and TokenCraft keeps conversation identifiers internal.

Use `store` and `previous_response_id` with the existing Responses methods in the SDKs. Buffered and streamed callers obtain the response ID from the corresponding Responses envelope. Background callers can use the submitted response ID as a parent once its job has completed successfully. [OpenRouter Responses reference](https://openrouter.ai/docs/api/api-reference/responses/create-a-response)

In **Playground → Background Responses**, expand **Conversation context** to retain a turn or supply a previous response ID. A successful stored job confirmed in the current tab offers **Continue conversation** while its output is available. This fills the previous response ID for a fresh review. Enter an authorized response ID yourself when reopening a job from another tab.

### Attach private request labels

Set `metadata` on a Chat Completions or Responses request to attach up to 16 string labels. Keys must contain 1–64 characters and exclude square brackets and controls. Each value accepts up to 512 characters. The complete JSON object may use up to 16 KiB after encoding. Use the same labels when retrying with an `Idempotency-Key`. Object key order is interchangeable. A changed label conflicts with the existing receipt. [OpenRouter Responses metadata](https://openrouter.ai/docs/api/api-reference/responses/create-a-response)

TokenCraft encrypts labels at rest and retains them for one hour after admission. Removing stored request content also removes its labels. Responses includes available labels in buffered replies, response envelopes on the event stream, and background admission and polling. In **Requests**, choose **Show request metadata** on the receipt, or send `GET /v1/requests/{id}/metadata` with `requests:read` and the original client scope. The read returns a map and an expiry when labels are retained, or an empty map after expiry or erasure.

The label map stays within TokenCraft and authorized responses. Provider transport, receipt history exports, and OTLP omit it. A labeled call uses its own durable admission, bypassing whole-response reuse. In **Playground**, expand **Request metadata** in **Request Builder** for individual Chat exports or batch submissions, or in **Background Responses** before reviewing a job.

### Set advanced chat sampling

In Chat Completions and compatible chat batch items, use optional `frequency_penalty`, `presence_penalty`, and `seed`. Penalties are JSON numbers from −2 through 2 with up to six decimal places of precision. A higher frequency penalty discourages tokens in proportion to how often they have appeared. A higher presence penalty discourages tokens once they have appeared. The seed accepts a signed 32-bit integer. Identical results with the same seed depend on the upstream model and provider. [OpenRouter sampling parameters](https://openrouter.ai/docs/api-reference/parameters)

Omit a field to use the provider's default. Explicit zero is forwarded. TokenCraft requires one eligible offer to declare every supplied control. Use `GET /v1/models?supported_parameters=frequency_penalty,presence_penalty,seed` to find offers supporting all three. Admission, fallback, and worker dispatch enforce the declarations. A queued attempt can fail with `provider_sampling_unavailable` if the serving offer withdraws support. Receipts and routing traces record the controls, and idempotent replays keep the original receipt. Requests with advanced sampling bypass whole-response reuse. In **Playground → Request Builder**, expand **Advanced sampling** to include the controls in a reviewed export or chat batch.

### Return token log probabilities

Set `"logprobs":true` in Chat Completions or a compatible chat batch item to request the serving provider's text-token log probabilities. Optionally supply `top_logprobs` as an integer from 0 through 20 to choose how many alternatives can be returned per token. Even zero requires `logprobs:true`. Omit `logprobs` or set it to false to leave probabilities off. Use `GET /v1/models?supported_parameters=logprobs,top_logprobs` for offers that support both controls. [OpenRouter Chat Completions request](https://openrouter.ai/docs/api/api-reference/chat/create-a-chat-completion)

The request needs a compatible offer that declares every supplied control. Probabilities are supported for text output without tools or local response healing. Valid provider evidence appears in `choices[0].logprobs.content` on buffered responses and on streaming chunks that carry it. Entries preserve the reported token, log probability, optional bytes, and alternatives in provider order. The gateway only accepts finite nonpositive scores from an upstream response that identifies the selected model. Missing, invalid or oversized evidence within the response read limit is omitted. Each completion retains at most 4,096 token records and 256 KiB of probability data under the result's normal scope and expiry. When a stream has gaps, its retained result omits the aggregate while valid chunks remain available during stream replay.

Workers check the current offer's declaration before reaching the provider. A queued request can fail with `provider_logprobs_unavailable` if support is withdrawn. Idempotent replays use the original retained output, and probability requests bypass whole-response caching. Open **Playground → Request Builder → Advanced sampling** to review the fields before exporting or submitting a batch.

In the standard Playground text form, open **Advanced settings** and enable **Return token log probabilities** on a model with a supporting offer. Expand **Token probabilities** below the retained text to inspect a token in provider order, jump to the lowest returned probability, or review the reported alternatives and token bytes.

### Repair buffered structured output

Set `response_healing: true` on Chat Completions or Responses and request `json_object` or `json_schema`. TokenCraft can remove a whole Markdown fence and trailing commas when the result parses without changing a JSON value. Repaired schema output must also pass TokenCraft's local structural checks. For schemas with constraints outside those checks, the gateway accepts valid provider JSON through the ordinary structured-output path and leaves malformed output unrepaired.

A successful buffered response reports `unchanged`, `repaired`, or `skipped` in `TokenCraft-Response-Healing`. A truncated result keeps its provider finish reason. A malformed completed response that cannot be repaired yields `provider_structured_output_invalid` on its native receipt, along with any reported provider usage and cost. Repair runs locally after provider completion and records its disposition in the request and generation metadata. An idempotent replay returns the same processed result. Whole-response caching is bypassed while healing is enabled.

Apply migration 158 and upgrade the API and workers before enabling response healing.

### Route a compatible chat request

On `POST /v1/chat/completions` and `POST /v1/responses`, set `provider` to control which TokenCraft catalog providers can serve a request. Use the `provider` object or the `X-TokenCraft-Provider` and `X-TokenCraft-Preferred-Providers` headers. The estimated cost cap header can be used with either form.

| Provider field | Effect |
| --- | --- |
| `order` | Prefer the listed providers in order, skipping offers that cannot serve the request. |
| `only` | Restrict every attempt to these providers. |
| `ignore` | Exclude these providers from every attempt. |
| `order_offers` | Prefer these exact catalog offer IDs in order within each model. |
| `only_offers` | Restrict every attempt to these exact catalog offer IDs. |
| `ignore_offers` | Exclude these exact catalog offer IDs from every attempt. |
| `allow_fallbacks` | With provider controls, defaults to `true`. Set to `false` to dispatch a single offer. It also restricts admission to the entries of `order` or `order_offers` when supplied. |
| `sort` | Use `price` for the lowest eligible estimate, `effective_cost` for a cache-aware forecast, `latency` for the lowest recent p90 time to first stored output, `throughput` for the highest recent p10 output tokens per second, `balanced` to trade off price, time, and reliability, or `tool_quality` for observed tool-call validity. Supply `sort` or `order`. |
| `performance_targets` | Prefer routes with a measured `max_first_output_p90_ms`, `min_throughput_p10_tokens_per_second`, or both. Supply targets as positive integers. |
| `zdr` | Set to `true` to require a zero-retention declaration for the full upstream path. TokenCraft applies its own content retention policy separately. |
| `quantizations` | Require one of the listed operating precisions declared by the chat offer. Applies to primary selection and same-model or model fallback. |
| `max_price` | Limit the configured prompt rate, completion rate, or both, in USD per million tokens. Each ceiling is inclusive and applies to every attempt. |

Organization and project policy, provider access, and workload requirements still apply. Provider lists accept up to 32 distinct TokenCraft provider IDs. An ordered provider must satisfy `only` and `ignore`, and the two filters cannot contain the same provider.

Use `"provider":{"only_offers":["chat-us-east","chat-us-west"],"order_offers":["chat-us-west","chat-us-east"]}` to prefer one reviewed endpoint and authorize the other for pre-acceptance fallback. Exact controls use the `id` values from `GET /v1/catalog/models/{model}/offers` or **Playground → Request Builder → Provider routing → Exact offer routing**. Each list accepts up to 32 distinct case-sensitive offer IDs. An ordered offer must satisfy the exact allow and exclude lists. Use `only_offers` to keep every attempt inside the list, or supply one ID to pin a single offer. An order alone lets other eligible offers follow the listed entries if fallbacks are enabled.

Combine exact filters with provider allowlists and exclusions, data rules, unit-price ceilings, and the estimated cost cap. Exact order takes precedence over inherited preferences and session affinity. It conflicts with provider order, sort, performance targets, routing suffixes that apply a sort, and a required project sort. Model chains keep their existing model order and retry rules. As with other request-level provider controls, a pinned preset can use them only if its revision has no saved provider routing rules. Receipts preserve the selected offer, approved fallbacks, and input controls for idempotent replay. [OpenRouter endpoint targeting](https://openrouter.ai/blog/insights/model-routing/#targeting-a-specific-provider-endpoint)

For example, use `"provider":{"quantizations":["bf16","fp8"]}` in Chat Completions, Responses, or a compatible Chat batch item. The setting accepts one to eleven distinct values. `fp4` also matches `mxfp4` and `nvfp4`, and `fp8` also matches `mxfp8`. Asking for a named subformat requires that subformat. Offers without a declaration are excluded when the filter is set. Discover matching chat offers with `GET /v1/models?quantizations=bf16,fp8`, which applies the precision alongside any other filters to the same offer. Inspect `quantization` on scoped model offers or the receipt's offer candidates. Ineligible candidates can report `quantization_unsupported`. If a queued offer no longer matches its request at send time, that request records `provider_quantization_unavailable`. A grouped provider prompt-cache request can use the same filter. [OpenRouter quantization controls](https://openrouter.ai/docs/guides/routing/provider-selection#quantization)

Use `"provider":{"max_price":{"prompt":"0.25","completion":"1.50"}}` in Chat Completions, Responses, or a compatible Chat batch item. Supply one or both fields as plain decimal strings or JSON numbers from 0 through 1000 with up to six decimal places. Omit a field to leave its rate unrestricted. Zero requires a zero rate. Receipts and saved presets record canonical decimal strings. The Request Builder uses decimal strings to preserve precision when importing and exporting JSON.

TokenCraft compares the reviewed rates, including active rate-feed updates, before ranking and again immediately before dispatching each approved offer. Candidates above a ceiling report `provider_unit_price_exceeded`. A queued primary can record `provider_unit_price_unavailable` if its current rate expires or rises above the ceiling. A fallback that exceeds a ceiling or has expired rates is excluded from further dispatch. Admitted idempotent replays return the original receipt or result. `X-TokenCraft-Max-Cost-Nanos` independently limits the estimated total, and supplier billing follows the provider's reported usage or settlement.

Performance sorting uses up to 100 observations per eligible endpoint from the last seven days. The observations match the account, project, client, workload, and output shape. Each comparable offer needs at least 20 measurements for the selected metric. Latency measures provider send to the first durably stored streaming output. Throughput divides provider-reported output tokens by elapsed time from send to completion. Buffered and streaming requests support these sorts. If too few comparable offers have evidence, admission uses estimated cost and records the reason in the request trace. Model fallback aliases retain the requested order.

`provider.sort: "balanced"` ranks eligible priced offers for the same model and output shape. It weights estimated price at 40%, p90 latency at 20%, p10 output throughput at 15%, and completion reliability at 25%. Price and latency penalties divide the measurement by its sum with the cohort median positive value. A zero estimate contributes zero price penalty. An offer with no estimate stays outside the score comparison. The throughput penalty divides the median positive throughput by its sum with the offer’s throughput. The reliability penalty is the share of comparable accepted runs without a confirmed successful result.

Balanced uses one latency clock for the group. It prefers first stored output when every scored offer has 20 such observations, then tries time to completion. A performance metric participates only when every scored offer meets its sample minimum. The remaining weights are normalized. When the group lacks shared performance evidence, estimated cost determines order. Lower scores rank first within the same performance-target outcome. Ties use estimated cost and then offer ID. `quote.candidates[].performance.balanced` records the component penalties and total on a 0 to 10,000 scale. The trace records the ranked offers and why estimated cost was used if scoring was unavailable.

`provider.sort: "tool_quality"` requires enabled function tools on the request. It compares the share of evaluated replies that met the tool contract. Evidence comes from complete buffered replies and complete streams with a confirmed upstream model. Each reply contributes at most one outcome. TokenCraft counts malformed JSON arguments, calls to undeclared tools, and contract violations such as missing required calls and supported schema mismatches. Ordinary text with optional tools, incomplete replies, and argument contracts that TokenCraft cannot evaluate contribute no sample. This evidence measures contract validity. Tool execution and task accuracy have no bearing on it.

Tool quality sorting uses the latest 100 evaluated replies per offer over seven days, matching the current binding, model, client, workload, output, and exact tool parameters. Every comparable offer at the selected priority needs at least 20 evaluated replies. With sparse evidence or tied ratios, the existing estimated-cost order applies. The quote records the counts and available rate on `quote.candidates[].tool_quality`, and the trace records the requested sort and whether it applied. Choose this sort per request.

Apply migration `0170` and upgrade every API and worker that admits or executes compatible chat before submitting requests with this sort. Updated workers start collecting eligible observations after rollout.

### Choose a provider sort with a model suffix

Append `:floor` to a concrete chat model or release alias to sort its eligible offers by estimated total cost. Append `:nitro` to sort by measured p10 output tokens per second. Use the same model reference in Chat Completions, Responses, or a compatible chat batch item. For example, `"model":"studio_text_chat:nitro"` requests the throughput sort. If comparable throughput evidence is too sparse, TokenCraft sorts by estimated cost and records the reason. Both shortcuts use the selected or default service tier. Set `service_tier` separately to select another declared tier. [OpenRouter routing shortcuts](https://openrouter.ai/blog/announcements/introducing-nitro-and-floor-price-shortcuts/)

A visible exact model or release alias takes precedence over shortcut syntax, even if its offers cannot serve the workload. The gateway treats only the final suffix as a shortcut. If its base also ends in a suffix, that base must be an actual model or release alias. Use an explicit `provider.sort` to route a base model when its suffix conflicts with an exact name. An explicit matching sort can coexist with the shortcut. Conflicting sorts or provider order produce an error. Shortcut ordering applies across a supplied ordered model chain, and the model sequence stays in its original priority order. Saved presets keep using their declared model IDs and provider rules.

Forced project sorts, provider eligibility, per-unit price ceilings, and total cost caps still apply. The receipt records `chat_routing_shortcut` and the effective provider controls when a shortcut applies. Replays preserve the admitted route even if the catalog adds a conflicting exact name. Whole-response caching is bypassed for suffix-shaped references. Use **Playground → Request Builder → Provider routing** to review the shorthand before exporting or submitting a batch.

### Check a chat tool contract

Use **Playground → Tool checks** or `POST /v1/chat/tool-checks` to evaluate completed assistant turns without a provider call, tool execution, receipt, or spend. Use a project session or bearer key with `requests:submit`. Session callers send `account_id` and can supply `project_id` in the query. `X-TokenCraft-Client-Ref` must match a credential's client binding when present. The gateway evaluates the submitted data in memory.

Supply Chat Completions `tools`, optional `tool_choice` and `parallel_tool_calls`, and one to sixteen `cases`. Each case takes up to sixteen `tool_calls`, with each function's `arguments` as the original JSON string. Supply `expected_tools` to require an exact ordered list of declared function names. Use an empty list to require a turn without calls. For example, an intentional no-call case can use:

```json
{
  "tools": [{"type":"function","function":{"name":"find_booking","parameters":{"type":"object"}}}],
  "tool_choice": "auto",
  "cases": [{"tool_calls":[],"expected_tools":[]}]
}
```

The result includes one case report in input order. Its status is `passed`, `failed`, or `inconclusive`. Issues report a machine-readable code and, where applicable, the zero-based `call_index`. The gateway reports missing required calls, unexpected order, duplicate IDs or argument keys, invalid arguments, and structural schema mismatches using the same argument evaluator as tool-quality routing. Unsupported schema keywords or values beyond its evaluation limits produce an inconclusive status when there is no known violation. An HTTP `200` means the suite ran, so check each case status in CI. The request body limit is 128 KiB. The gateway omits submitted argument values from the report.

Use up to sixteen separate `argument_checks` per case to check actual values after parsing the arguments. For example, `{"call_index":0,"pointer":"/booking_id","equals":"demo-42"}` checks the first call. Comparisons use exact decoded JSON scalar values, including `null`. A missing call or path produces a distinct issue with its zero-based `assertion_index`. [JSON Pointer specification](https://www.rfc-editor.org/rfc/rfc6901.html)

Rust exposes `check_chat_tool_calls`. TypeScript exposes `checkChatToolCalls`. [OpenRouter's tool-calling evaluation guide](https://openrouter.ai/blog/tutorials/how-to-test-tool-calling-accuracy-in-ai-agents/)

### Set provider performance targets

Performance targets use the same measurements. For example, `{"sort":"price","performance_targets":{"max_first_output_p90_ms":350,"min_throughput_p10_tokens_per_second":25}}` prefers the lowest estimated cost among comparable offers in the highest-priority group that meet both targets. Offers with missing evidence or measurements outside the targets stay eligible as fallbacks. If none meets both targets, the gateway keeps the normal route order. The trace, `quote.performance_window.targets_outcome`, and generation metadata show `met`, `no_match`, or `insufficient_evidence` for the admission decision. These are routing preferences based on observed performance.

#### Compare effective cache costs

Set `"provider":{"sort":"effective_cost"}` on a compatible Chat Completions or Responses request to compare eligible offers for the same text model. Each comparable offer needs current reviewed cache-read and cache-write rates on a direct managed binding and at least 20 complete reports in the past seven days. TokenCraft checks up to 100 matching completions for each of up to 32 offers. The evidence uses the same account, project, client, workload, service tier, binding, and reviewed pricing terms. A cache count of zero is valid. Missing counts, partial usage, and mismatched terms are excluded. The forecast uses each report's input-token proportions at the current request's input bound and its observed bounded output usage, then ranks offers by the 90th percentile. When evidence is incomplete, ranking follows list prices. [OpenRouter effective-price routing](https://openrouter.ai/blog/announcements/how-we-rebuilt-provider-routing/)

The total estimate cap, prompt-rate ceiling, and budget reservation use conservative admitted exposure, including any declared cache-write premium. The worker checks current prices against the admitted ceiling before a new send. Upgrade all API and worker replicas before sending requests that use this mode. Scoped request and generation reads show the forecast separately from the list estimate, admitted estimate, and supplier charge. If the forecast could not rank the offers, `effective_cost_fallback` records the reason. The **Performance ranking** control in the Request Builder and the routing control in **Playground → Compare** can generate the option.

With provider fallback enabled on a single model, admission can approve up to three distinct compatible bindings and reserve the highest admitted estimate. A definitive provider rate limit before output can advance to an approved binding. Each send rechecks current policy and the approved estimate. The request keeps its original receipt, and the trace records each attempt. A replay under the original idempotency key must use the same provider controls.

#### Set a project chat provider sort

Organization owners and admins can open **Projects → Routing and access → Routing policy → Provider routing** and set **Chat provider sort**, or save `"chat_provider_routing": {"sort":"throughput","enforce":false}` through the project-scoped `PUT /v1/routing-policy` with the current revision. Omit the field to keep the existing routing behavior. The selected sort replaces general provider priority and route ranking for compatible chat admissions that use the project default. This includes Chat Completions, Responses, model fallbacks, and chat batch items.

With `enforce: false`, a caller's sort, order, preferred-provider header, performance targets, or session affinity takes precedence. With `enforce: true`, conflicting sorts, provider ordering, and performance targets receive HTTP 403. The configured sort takes precedence over session affinity. A batch reports the policy rejection on the affected item. Provider allowlists, exact provider requirements, workload and budget limits, evidence minimums, and authorized fallback settings continue to apply. If the performance sort lacks comparable observations, admission uses estimated cost.

The admitted quote records `routing.chat_provider_sort` alongside the project revision. The request trace and generation metadata also show whether the project default, project requirement, or caller preference governed the selection. Replays keep the prior receipt and route after a policy change. Upgrade the API and workers before saving this project field.

#### Assign named routing guardrails

Organization owners and admins can open **Projects → Routing and access → Named routing guardrails**. Save a set of model, provider, region, retention, or training-use restrictions and assign it to active service principals or exact project API credentials. An assigned credential must satisfy its own guardrail, the principal’s named and direct rules, and organization and project policy. An enabled empty model or provider allowlist blocks all offers. An omitted allowlist adds no restriction. Existing budgets still apply independently.

Use a direct administrator session for `GET /v1/projects/{project}/routing-guardrails?account_id=…` and `PUT` on the same URL. The response includes the current project routing `revision`, `guardrails.definitions` keyed by name, and `guardrails.assignments` mapping principal IDs to names. `guardrails.key_assignments` maps exact project credential IDs to names when assignments exist. Submit a current `expected_revision` and one `change`.

| `change.action` | Fields within `change` |
| --- | --- |
| `save` | `name` and `guardrail` with at least one restriction |
| `assign` | `name` and `principal_id` |
| `unassign` | `principal_id` |
| `assign_key` | `name` and active project credential `key_id` |
| `unassign_key` | `key_id` |
| `delete` | `name` |

A name uses 1–48 lowercase letters, digits, and single hyphens. Each project supports 64 names, 256 principal assignments, and 256 exact key assignments. Each principal or key can have one named policy. Saving a definition updates all its assignments in one routing revision. A stale revision returns `409`. Read the newest settings before retrying. Deleting an assigned name also returns `409`. Revocation or expiration retains an assignment for admitted work until an administrator unassigns it. The direct principal guardrail response adds `assigned_guardrail` when present and reports eligibility for the principal.

Rotating a selected project key with `source_key_id` copies its assignment to the replacement in the same transaction as issuance. Both credentials keep separate accounting. An independently issued credential starts with the principal and project rules. Exact assignments accept project credential IDs beginning with `pkey_`. Organization API keys continue to use organization and default project rules.

Workers recheck the exact credential recorded at admission before dispatch and fallback. Tightening a named policy can block queued work admitted under an earlier revision. An admitted idempotent replay retains its original receipt and attribution. The quote records `routing.credential_guardrail` when an exact credential policy contributed to admission. [Rollout and inheritance](deployment.md#routing-policy-precedence)

#### Protect outbound chat text

Organization owners and admins can open **Projects → Routing and access → Routing policy → Outbound chat content**. Choose the organization to set rules inherited by every project, or select a project to add its rules. Add a stable ID, a Rust regular expression, and a **Block** or **Redact** action, then choose **Apply rules**. To edit through the API, add `account_id` and optionally `project_id` to `GET /v1/routing-policy` and `PUT /v1/routing-policy`. Send the current `expected_revision` and set `policy.chat_content_rules` to an array such as `[{"id":"internal-label","pattern":"INTERNAL-[0-9]{6}","action":"redact"}]`. Omit `action` for a block. An empty array clears rules at the selected layer. Omitting the field preserves them. A matching block at either layer takes precedence over redaction. [OpenRouter guardrails](https://openrouter.ai/docs/guides/features/guardrails#custom-content-filters)

Each layer can save up to eight unique IDs. An ID starts with a lowercase ASCII letter and uses up to 40 lowercase letters, digits, underscores, or hyphens. A pattern uses up to 256 UTF-8 bytes. Use Rust regex syntax and inline flags such as `(?i)`. The gateway rejects patterns that match empty text, contain literal control characters, use unsupported constructs such as backreferences or look-around, or exceed its compilation limits.

TokenCraft checks text in each normalized user message. For multipart user messages it checks the individual text parts and their concatenation within that message. This covers Chat Completions, Responses, Messages, native chat requests, regular chat batch items that carry typed chat messages, and the user prompt in each provider-native chat batch row. The worker also checks materialized user text when a classifier request becomes a chat call. System, developer, assistant, and tool content, tool metadata, binary assets, URLs, media prompts, embeddings, reranking, and provider output are outside this policy. Quoting and routing-impact previews do not scan content.

A new matching submission receives HTTP 403 and no new chat receipt. Chat Completions, Responses, and native requests return `outbound_chat_text_blocked` with the rule ID in the error message. Messages uses its standard `permission_error` envelope. Chat batches record the code on the individual rejected item. Accepted replays keep their receipt, and workers check the current rules before sending new or retried chat attempts. A queued match fails the receipt with `upstream.error_code: "outbound_chat_text_blocked"` before the provider call. TokenCraft emits no text or matched span with the policy outcome. Deploy the updated API and workers before saving rules.

**Sensitive data** in the same panel offers local detectors for common email addresses, valid IPv4 addresses, checksum-validated payment cards, formatted US phone numbers, and hyphenated US Social Security numbers. For example, `"chat_sensitive_info":{"email":"redact","payment_card":"block"}` masks recognized email addresses and rejects recognized card numbers. Use `{}` to clear the detectors or omit `chat_sensitive_info` to keep the existing settings. Unknown detector names and actions receive HTTP 422. These detectors inspect the same outbound user text as custom rules and cover common formats.

Redaction replaces a match with up to three asterisks per text part, including when a value spans adjacent text parts. Before admission, a block takes precedence over a redaction of the same text. The encrypted dispatch input is already masked at admission, so turning a detector off cannot restore a redacted value in queued work. Workers apply the current rules before a send and can redact or block additional text. The original scoped intent still governs idempotent replays. This feature governs provider dispatch. The project's content-history and source asset retention settings continue to govern locally retained content.

Use **Test draft rules** to check a sample before saving. An organization administrator can send `POST /v1/routing-policy/chat-content/preview?account_id={account}&project_id={project}` with `text` (1–6,000 UTF-8 bytes), optional `chat_sensitive_info`, and optional `chat_content_rules`. Include `project_id` to evaluate the project draft alongside the current organization policy. Omit it to test an organization draft. The response reports `clear`, `redacted` with the masked text, or `blocked` with the rule ID. The preview runs with `Cache-Control: private, no-store` and creates no receipt, provider call, or policy revision.

#### Preview the impact of a project routing policy draft

Organization owners and admins can open **Projects → Routing and access → Routing policy → Policy impact report**. The draft used here is independent of the saved settings editor.

From the same session, send `POST /v1/routing-policy/impact?account_id={account}&project_id={project}` with `expected_revision`, the draft `policy`, and optional `window_days` of 7 or 30. The gateway compares up to eight recent provider-backed admissions. Both previews use the same current catalog and database snapshot, including current eligibility and prices. The result links the exact sampled receipts and reports selected routes, known rejections, and cases with insufficient evidence.

Paired totals include rows with matching output settings and an estimate on both sides. They are decimal nano-USD amounts based on current quotes. The sample represents recent admissions. Context-dependent routes such as retained session affinity, asset-dependent or extended chat capabilities, Advisor selections, and derived requests may be unknown. The report compares routing and estimated prices and never opens retained prompts, updates the project policy, or submits provider work.

### Select a service tier

Set top-level `service_tier` in Chat Completions or Responses, or include it on the native `QuoteInput`. Use `default`, `flex`, `priority`, or `ultrafast`. `fast` is accepted as `priority`. Omission selects default offers. The project model offers endpoint lists the declared tier and rates for each offer.

Admission checks the requested tier alongside scope, provider policy, cost caps, and data-handling requirements. An unavailable tier leaves the request without an eligible route. Provider and model fallbacks stay in the requested tier, and workers recheck it before sending. Each route uses its own configured rates. Native quote submission uses the returned input, which preserves a non-default tier. Buffered compatible replies return the canonical `service_tier` field. Buffered and streaming replies also include `TokenCraft-Service-Tier`, and generation metadata exposes the recorded tier. The gateway applies cached responses, performance evidence, and routing affinity within the same tier. [Configure tiers](provider-connectors.md#configure-chat-service-tiers)

### Control reasoning effort

Set `"reasoning":{"effort":"high"}` on Chat Completions or Responses. The equivalent top-level `"reasoning_effort":"high"` is accepted as a shorthand. Supply one form. Native text quotes use `reasoning_effort` and preserve it on submission. Allowed values are `none`, `minimal`, `low`, `medium`, `high`, and `xhigh`. An explicit `none` requires an offer that declares support for it. Omission leaves the upstream's configured behavior in effect.

Use the project model offers endpoint to discover each offer's `reasoning.supported_efforts`. Admission and approved fallbacks require a configured compatible chat binding that supports the exact requested effort. Workers recheck support before sending. The quoted output budget and rates apply to the selected binding, and provider performance comparisons match the recorded effort. [Configure reasoning support](provider-connectors.md#configure-chat-reasoning-efforts)

Buffered Chat replies and Chat streams with `stream_options.include_usage` report a valid provider count at `usage.completion_tokens_details.reasoning_tokens`. Responses reports it in buffered usage and the terminal SSE response at `usage.output_tokens_details.reasoning_tokens`. The count is included in the provider's output token total. A provider-reported zero stays zero. Missing, malformed, or incomplete counts are omitted. Whole-response cache reuse omits this counter, and replay by idempotency key retains the original usage.

Native request metadata includes `upstream.reasoning_tokens`, generation metadata includes `tokens.reasoning`, and Usage JSON and CSV report `provider_reasoning_tokens` across the selected window and filters. TokenCraft exposes the requested reasoning setting and the reported count.

### Set a reasoning token budget

Set `"reasoning":{"max_tokens":1024}` in Chat Completions, Responses, or a compatible Chat batch row. Use a positive integer below the total completion limit and choose a model with a matching native budget offer. Send either a reasoning budget or an effort setting. Native text quotes use `reasoning_max_tokens` and preserve it on submission. For example, `max_completion_tokens: 4096` in Chat Completions or `max_output_tokens: 4096` in Responses allows up to 4096 total completion tokens while requesting a 1024-token reasoning budget.

Use `GET /v1/models?supported_parameters=reasoning_max_tokens` and the scoped model offers endpoint to see declared `reasoning.budget` ranges. TokenCraft routes only to offers that accept the requested integer and sends it directly using the offer's configured dialect. Fallbacks and dispatch rechecks apply the same requirement. Cost uses the full admitted completion limit, and changing the budget changes the idempotency intent. Budgeted requests bypass whole-response reuse.

Results and usage expose only valid provider-reported reasoning counts. The recorded `requested_reasoning_max_tokens` in generation metadata is the request setting. In **Playground**, review the budget under **Request Builder → Advanced sampling** or **Background Responses → Reasoning**. The Rust SDK's `quote_with_reasoning_budget` helper preserves the selected budget on native submission. [Configure a native reasoning budget](provider-connectors.md#configure-native-reasoning-token-budgets) · [OpenRouter reasoning guide](https://openrouter.ai/docs/guides/best-practices/reasoning-tokens)

### Keep a conversation on a successful route

Use `model: "auto"` on compatible Chat Completions or Responses to route text output through eligible bound chat offers. The current scoped routing policy and workload determine the selection. The response identifies the concrete model that served the turn. `session_id` is optional for automatic routing.

Set `session_id` in the JSON body of Chat Completions or Responses. Use a stable identifier for the conversation with one concrete catalog model or a virtual router (`auto`, `auto-code`, or `zero-rated`). Model chains in `models` use their explicit order and cannot be combined with this field. Session identifiers accept 1 to 128 ASCII letters, digits, periods, underscores, or hyphens. After a successful upstream request, TokenCraft prefers the same offer and binding for an hour. For virtual routers, if the exact offer becomes ineligible but the previous concrete model has another eligible offer, TokenCraft prefers that model. Each successful turn refreshes the window using the model and binding that actually served it, including after an approved fallback.

Explicit provider order, sort, performance targets, route pins, inherited preferences, and forced project sorts take precedence. Data-handling and assurance rules, BYOK and model allowlists, price and budget caps, and reviewed coding floors still apply. An expired or unavailable model returns the request to normal routing. The receipt's `quote.session_affinity` records `applied`, `applied_model`, `no_recent_success`, `prior_route_unavailable`, or `routing_override`. Provider prompt-cache counters can show whether the upstream actually reused cached input.

### Inspect conversation sessions

Requests → **Sessions** groups Chat Completions and Responses receipts admitted with a `session_id`. Groups are independent of model, service tier, and selected provider. They are scoped to the account, project, client, actor, and exact admitting credential. The client label and internal routing digest stay private. Sessions created before grouping support have no historical grouping backfill. Replays return the original receipt in its original group.

`GET /v1/requests/sessions` lists opaque `ses_…` IDs with exact status counts and first and last admission times, sorted by latest receipt. `GET /v1/requests/sessions/{session_id}` returns the selected group's totals, assigned provider counts with observed upstream responses, and linked request receipts. Both endpoints require `requests:read`, accept an authorized `client_ref`, and use private, non-storable responses. Session callers can select `account_id` and `project_id` using existing project permissions. A group outside the authorized scope or selected window returns `404`.

Pass `from` (inclusive) and `to` (exclusive) as RFC 3339 timestamps. The default window is the last hour, and the maximum is seven days. To keep totals exact, a matching window with over 5,000 receipts returns `400`. Choose a shorter window. `limit` accepts 1–50 rows. Pass the returned `next_after` and repeat both bounds from `window` to advance the page. Detail totals cover the entire selected range, regardless of receipt page size.

Estimates and observed provider USD are separate decimal nano-USD strings. A provider total is `null` when no receipt in the window has verified billed USD evidence and is `"0"` for explicit zero. `provider_reported_requests` records the coverage of the reported total. Token fields preserve observed zero and missing values, including reasoning, cache reads, and cache writes. [OpenRouter session grouping and trace metadata](https://openrouter.ai/docs/guides/features/broadcast#optional-trace-data)

Use `requestSessions` and `requestSession` in the TypeScript SDK or `request_sessions` and `request_session` in Rust.

Affinity is scoped to the account, project, client, actor, exact admitting credential, service tier, and requested model or virtual router. TokenCraft stores a keyed digest and keeps the caller's identifier out of the receipt and upstream request. Use the same identifier on explicit idempotency retries. Requests with a session identifier use ordinary admission when whole-response caching is requested.

Apply migration 190 and update API and workers before using virtual-router affinity. A newer API uses a prior virtual route only when it can verify the successful request that established its concrete model.

### Inspect router activity

Use `GET /v1/requests/router-activity?router=auto-code` or `router=zero-rated` with `requests:read` to see the latest recorded model and provider for admissions through that router. The report uses request admission days in UTC. Omit dates for the most recent seven UTC days, or pass inclusive `from` and exclusive `to` dates for a window of up to 31 days. Session callers select the project and may select one exact client using `client_ref`. Client-bound credentials always see their own requests.

Each date, model, and provider row includes request outcomes, recorded offer fallbacks, estimated USD, separately recorded provider USD, its coverage count, and a linkable receipt ID. Pending and failed receipts show their last recorded route. A missing reported amount is `null`; a reported zero is `"0"`. The gateway returns `400` if the window has more than 10,000 matching router admissions or 2,000 date, model, and provider rows. In **Requests → Router activity**, select a populated day to narrow the breakdown and open a receipt.

Rust exposes `router_activity` and TypeScript exposes `routerActivity`.

### Read generation metadata

Use `GET /v1/generations/{id}` with the native request ID and request-read permission. The compact response includes the requested and current model, routing decisions, timing, provider-reported token counts, and separate cost estimates, provider reports, and supplier settlements in decimal nano-USD. It includes links to the scoped receipt and full trace. Send `X-TokenCraft-Client-Ref` to restrict the lookup to one authorized client.

Unavailable measurements are omitted. A measured zero remains zero. Timing distinguishes admission, provider send, first stored streaming output, and a terminal outcome when recorded. Use `If-None-Match` with the returned `ETag` to poll the same scope. An authorized, unchanged read returns `304`. **Generation JSON** in the console waterfall downloads this same view.

`timing.routing_decision` carries the gateway’s measured admission routing duration in microseconds. The full trace exposes the same observation as `evidence.routing_decision`. [Request diagnostics](request-diagnostics.md)

In **Playground → Compare models**, choose two to four text models, enter one shared prompt, and optionally select a service tier, routing preference, or performance targets. Each result shows the provider, recorded duration, cost basis, and request link. Comparison calls use the selected offers’ chat rates and appear under the `playground-comparison` application reference in Usage.

In **Playground → Evaluations**, compare two to four concrete chat models across up to eight cases. Each JSON case has a unique `name`, a `prompt`, and a `check`. Use `{"exact":"21"}` to compare after trimming outer whitespace, `{"contains":"result"}` for a case-sensitive substring, or `{"pointer":"/category","equals":"fish"}` for a scalar at a JSON Pointer. An empty pointer matches the entire JSON output.

Review the ordered batch, optional client reference, per-request estimated cost cap, and total capped estimate before running. The batch sends prompts and output limits through normal chat admission under `playground-evaluation`. A specified client reference applies that client's project budgets. Expected answers stay in the browser tab. When the batch finishes, grade available completed text, inspect request receipts and recorded provider cost, or download a report containing grades and receipt IDs. The case suite and grades are held for the current Playground session, and the admitted batch stays in request history.

In **Playground → Request Builder**, compose a set of requests in the form or edit their JSON directly. **Plan with AI** runs one scoped planner request with the model and maximum estimated cost you select, then opens the validated draft for review. Inspect or copy individual request bodies, cURL, Fetch or TypeScript SDK examples, or the batch JSON. Use the reviewed batch submission to run the drafted requests independently and follow their receipts. Exact preset revisions are available for individual compatible requests.

### Compare chat token limits

`GET /v1/catalog/models/{model}/offers` and quote candidates can include `chat_limits.context_length` and `chat_limits.max_completion_tokens`. Each limit applies to the binding represented by that offer. When an operator omits a limit, that field is absent.

Search `GET /v1/models?operation=chat&context=32768&supported_parameters=tools&sort=context-high-to-low` for project models with a single visible offer that meets those requirements. Read `chat_offers` to see which provider and service tier declare each limit. The same route lists non-chat operations when you omit `operation`. [Model discovery filters](provider-connectors.md#find-models-within-a-project)

Use `sort=pricing-low-to-high` or `sort=pricing-high-to-low` on `GET /v1/models` and `GET /v1/catalog/models/scoped`. Each model ranks by the lowest equal-weight average of prompt and completion rates on one matching chat offer. The server compares the integer sum of the two rates in nano-USD per 1,000 tokens. Model ID breaks equal-price ties before pagination, and models without an eligible price appear last in either direction. `chat_price` identifies the offer, provider, service tier, both component rates, and any verified rate-feed source and validity window. `price_sort_at` records the time used to check that window.

Pricing uses the caller's current project visibility, data rules, configured provider bindings, and credential availability. Expired rates, virtual chat routers, and models without matching compatible chat rates produce no ranked price. A scoped quote evaluates a particular workload and token mix. Open **Model catalog → Project model prices** to browse the same server order and expand individual provider offers.

### Discover models by author and family

Use `model_authors=studio-labs,independent-research&arch=studio-text` on `GET /v1/models`, `GET /v1/catalog/models/scoped`, or `GET /v1/catalog/models`. A model must match one listed author and the requested family when both filters are present. Supply up to 16 distinct author IDs and at most one family ID. Each ID is 1 to 64 lowercase letters, digits, and single hyphen separators. Provider, capability, privacy, and pricing filters still apply to the matching offer. Filtering happens before stable sorting and pagination.

Rows with reviewed declarations expose `model_metadata.author` and `model_metadata.family` when present. Release aliases use the metadata of their current visible target. Virtual routers and models with unknown metadata do not match a filter for that field. The model author is independent of the provider serving the offer. In **Project model prices**, enter IDs or select an author or family on a visible model. [Review model metadata](provider-connectors.md#review-model-authors-and-families)

### Discover offers by declared data handling

Use `GET /v1/models?region=eu-west-1&zdr=true&sort=pricing-low-to-high` or the same filters on `GET /v1/catalog/models/scoped`. Choose an exact operating region ID from the deployment catalog. An offer matches `region` when its complete declared processing path stays within that region. IDs use 2–32 lowercase ASCII letters, digits, and hyphens, starting with a letter.

`zdr=true` requires an explicit zero-second upstream retention bound. `zdr=false` requires a declared positive bound. Omit `zdr` to allow any retention declaration, including unknown, under the current policies. An explicit region or retention filter excludes offers without the corresponding declaration.

One eligible offer must satisfy the data filters together with selected provider, modalities, and capabilities. The scoped listing applies the current organization, project, and principal policies. Matching offer details in `chat_offers` and the offer supplying `chat_price` include their own `data_handling` declarations when available. The public `GET /v1/catalog/models` applies the same filter semantics within its public projection.

In **Project model prices**, set **Processing region** and **Upstream retention** before comparing rates. Open **Inspect offer data handling** to verify the declaration for the priced offer. To enforce limits on a generation, configure the project's data policy or send the request's supported routing constraints. [OpenRouter model discovery](https://openrouter.ai/docs/api/api-reference/models/list-all-models-and-their-properties)

### Apply token limits to a request

A text quote can mark an offer `context_length_exceeded` if the input and requested completion budgets exceed the context window. It can mark an offer `max_completion_tokens_exceeded` if the completion budget alone exceeds the offer limit. Automatic routing and fallback skip these offers. An admission that cannot select an offer due to these limits returns HTTP 400 with the corresponding error code. A caller can lower the token budget, shorten the input, or choose a model with suitable offers.

Queued requests retain the admitted token bounds in the quote. When an offer changes, the request status records `provider_context_length_exceeded` or `provider_max_completion_tokens_exceeded` if the currently selected offer can no longer serve those bounds. A declared limit requires recorded bounds that the worker can verify. Otherwise the request records `provider_chat_limit_unverified`. An admitted replay still returns the same receipt. [Catalog configuration](provider-connectors.md#declare-chat-token-limits)

### Fit a conversation within an offer’s context window

Set `context_compression: true` on a buffered or streaming `POST /v1/chat/completions` call for one model. A concrete model, release alias, or pinned preset can supply that model. For an ordered chain, use `models` with the full conversation.

TokenCraft first looks for an eligible route that can serve the full request. If a declared context window blocks admission, it tries dropping complete middle turns, oldest first, until an offer qualifies. A removable turn contains one text user message and one text assistant reply. Opening and latest user turns, system and developer instructions, and complete tool exchanges are preserved. Only text input and output with complete tool exchanges qualify for trimming. The gateway applies each offer’s original provider restrictions, data and cost policy, and requested completion budget. Existing message count and request size limits apply.

The `TokenCraft-Context-Messages-Dropped` header reports the number of messages removed from an admitted opt-in request. A value of `0` means the full request fit. The scoped quote snapshot and recovered receipt include `context_compression` with the count and conservative input token bounds before and after trimming. Any retained request content reflects the messages prepared for the provider. Replay with the same key and the original request body to recover the same receipt and disclosure.

### Bound plain-text tool results

Set `tool_result_max_bytes` to an integer from 64 through 4096 on `POST /v1/chat/completions` or `POST /v1/responses`. TokenCraft applies the limit to each oversized tool message string or Responses `function_call_output.output` string before estimating input and choosing a route. The supplied tool call IDs and output order are preserved. Shortened text retains its beginning and end at UTF-8 code point boundaries with a `[TokenCraft truncated tool result]` marker between them. The marker and its surrounding newlines count toward the byte cap.

The gateway preserves complete JSON strings and typed content arrays as supplied. The ordinary message, request size, and context limits still apply. System, developer, user, assistant, and tool definition content are unaffected. Omission keeps the original behavior. The option is available for individual compatible requests, including streaming Chat Completions and Responses. Opt-in calls use the ordinary provider execution path and bypass the whole-response cache. In Developer Request Builder, add the option in the JSON editor and export the individual request.

Admitted calls report the count in `TokenCraft-Tool-Results-Truncated`. An explicit `0` means no result was shortened. The scoped quote, receipt, and generation metadata include `tool_result_clipping` with `max_bytes_per_result`, `truncated_results`, `original_bytes`, and `sent_bytes`. Byte totals cover shortened results only and exclude ordinary message framing. Retained chat history records the prepared text. Replay with the same scoped key, cap, and original request body to recover the same receipt and disclosure. [OpenRouter tool result guidance](https://openrouter.ai/blog/tutorials/reduce-token-usage-ai-agents/)

### Route chat with zero catalog rates

Set `model: "zero-rated"` on Chat Completions or Responses. TokenCraft selects among visible, operator-reviewed text-output offers with exactly zero input and output token rates. Provider, data, capability, context, and project policy still apply. The completion identifies the concrete model that served it, and the receipt retains `zero-rated` as the requested model. Set `provider.allow_fallbacks: false` to keep the selected offer. Otherwise an eligible pre-acceptance fallback can only use another reviewed zero-rated offer.

Use scoped model discovery to find the route and `GET /v1/catalog/models/zero-rated/offers` to inspect the visible concrete models and rates. For native admission, obtain a scoped text quote using `model: "zero-rated"`, then pass the signed quote, its input, and the chat messages to `POST /v1/requests`.

The gateway estimate and reservation are zero nano-USD. Supplier charges, if reported, appear separately on the request and may be nonzero. Before sending queued work, TokenCraft checks the offer, current rates, and binding again. A request keeps its original receipt on an identical replay after catalog changes. [Catalog configuration](provider-connectors.md#configure-zero-rated-chat-offers)

### Route coding requests within an estimate cap

Set `model: "auto-code"` and send `X-TokenCraft-Max-Cost-Nanos` on Chat Completions or Responses. The header caps TokenCraft’s estimate in nano-USD. Project limits can lower the cap. Auto Code considers only operator-reviewed text-output coding offers that can serve the request under the current policies, capability and token limits, and credentials.

Eligible offers follow the applicable provider preference, then the operator’s coding priority, then estimated cost and offer ID. A lower coding priority value comes first. Latency, throughput, and balanced provider sorting use comparable offers at the selected model and coding priority. Coding priorities reflect the operator’s review and do not measure coding quality.

For benchmark-based selection, add `"coding_benchmark": {"series_id": "coding-eval-2026", "min_score_bps": 7800}` to the Chat Completions, Responses, or scoped native quote body. Use the ID of a published series marked `coding_quality`. A score of 7800 means 78%. Applicable provider preference comes first, followed by lowest estimated cost among qualifying offers. Higher scores break equal-cost ties before coding priority and offer ID. Provider performance sorting still operates within comparable bindings of the selected model and priority.

Offers with missing, expired, or below-floor evidence are ineligible for admission and fallback. Scoped quotes report `coding_benchmark_unavailable` or `below_coding_score` and include the measured score when available. The worker rechecks the current series before each new provider send. `GET /v1/generations/{id}` reports the active offer’s score and observation date from admission. Discover series through the [reviewed benchmark routes](#compare-model-benchmarks).

Use scoped discovery and `GET /v1/catalog/models/auto-code/offers` to inspect the visible concrete models, rates, and coding priorities. For native admission, request a scoped text quote with `model: "auto-code"` and `max_total_usd_nanos`. Submit its signed quote, input, and messages to `POST /v1/requests`.

Buffered and streamed completions identify the model that produced the output. The receipt retains the requested alias and quote evidence for the reviewed candidates. Generation metadata reports the active offer’s recorded `coding_priority`. When compatible fallback is enabled, a definitive pre-acceptance rate limit can advance to an approved reviewed offer on the same receipt. The worker rechecks the active offer’s review status, binding, and estimate before sending. Replay the original request with the same key to recover its recorded receipt after a catalog change. [Catalog configuration](provider-connectors.md#configure-auto-code-chat-offers)

### Fall back across chat models

On Chat Completions and Responses, supply `models` in place of `model` to name up to four distinct catalog aliases in priority order. For example, send `"models": ["primary_chat", "backup_chat"]` with the same messages or input you would send to one model. Admission uses the first eligible model and approves one compatible offer per eligible backup model. Provider filters, cost caps, and project policy apply to every model in the list. A list with backup models requires fallback to be enabled.

A definitive provider rate limit before output can advance to an approved backup, including a different upstream model on the same binding. TokenCraft keeps one receipt and uses the approved reservation. An interrupted stream or unconfirmed provider outcome keeps the original attempt for reconciliation. Buffered and streamed responses identify the catalog model that actually produces output. Request history records the active model and the trace shows the model for each attempt. Replay with the same ordered list and idempotency key. Roll the API and workers together before using model fallback.

### Reuse an exact chat response

Send `X-TokenCraft-Cache: true` on buffered `POST /v1/chat/completions` to opt in. Reuse applies to plain-text requests for a concrete model on eligible platform-managed compatible bindings. It matches the normalized messages and generation options, the exact credential and account/project/client/application scope, and the current catalog and routing policy. Entries expire five minutes after reservation. The existing encrypted result and its content-retention policy still apply.

For a shorter lifetime, send `X-TokenCraft-Cache-TTL` by itself with a whole number of seconds from `1` to `300`. Sending both cache headers returns `400`. The selected lifetime is part of the exact cache match. An explicit `300` shares the default five-minute cache. Clients using different shorter lifetimes may each admit requests within the same period. In the SDKs, use `cacheTtlSeconds` or `cache_ttl_seconds`.

| `TokenCraft-Cache-Status` | Outcome |
| --- | --- |
| `HIT` | The gateway returned a completed response and its original receipt. |
| `MISS` | The gateway admitted a new request. |
| `COALESCED` | A matching request shared an existing admission and receipt. |
| `BYPASS` | The request used ordinary admission because its options or scope were ineligible, or the matching cache slot was unavailable. |

Reuse makes zero new upstream calls and counts zero new requests in usage. Explicit idempotency keys, trace context, streaming, presets, provider routing objects, multi-model fallback, tool or media output configuration, attachments, and explicit webhook attachment use ordinary admission. If concurrent removal, expiry, or a policy change invalidates a reused result before delivery, retry after `409 cache_invalidated`.

The reservation deadline is fixed before admission. Hits and concurrent callers with the same lifetime keep that deadline. A coalesced caller that waits past the deadline gets `409 cache_invalidated` after completion. Follow the receipt or use an explicit idempotency key when callers need recovery independent of the cache window.

Apply migration 153 and update API and worker replicas before relying on cross-replica reuse with custom lifetimes. Older APIs treat the TTL-only header as an ordinary request, which can admit a new provider call during a rolling upgrade.

Open **Usage → Exact response cache** to see recorded successful `HIT` and `COALESCED` gateway replies by the time of reuse. `GET /v1/usage/response-cache` uses the same project, UTC `from` and `to`, client, app, provider, model, principal, and exact credential filters as Usage. A project key with `usage:read` can read only its own exact credential activity. Browser sessions use their existing project and client Usage permissions.

The endpoint returns `coverage` and `totals` as null for windows outside instrumentation or retention. A covered window with zero counts has no recorded reuse for the chosen filters. The gateway records successful prepared replies and can omit records during contention or downtime. Counters represent observed handoffs and carry no token, cost, or savings estimate. Apply migration 176 and upgrade API replicas to start recording on each replica. Workers expire daily counters after 92 UTC calendar days.

### Read provider source citations

For buffered Chat Completions and Responses, TokenCraft can return URL citations supplied by the serving provider. The upstream OpenAI-compatible chat endpoint must attach `url_citation` annotations to the assistant message, report the model configured for the active offer, and finish with a complete text answer. Chat Completions returns `choices[0].message.annotations[].url_citation`. Responses returns a flat `url_citation` object in the `annotations` array of an `output_text` part.

Each citation has a title, an HTTP(S) URL without credentials, and `start_index` and `end_index` relative to the exact returned text. These are zero-based Unicode scalar offsets with an exclusive end. In JavaScript, use `Array.from(text).slice(start_index, end_index).join("")` to retrieve a cited span. TokenCraft preserves up to 16 distinct citations. Malformed annotations and ranges outside the answer are omitted. Citations require an unchanged, complete buffered text answer. Streams, tool-only replies, and answers rewritten by JSON repair have no citation evidence. [OpenRouter annotation examples](https://openrouter.ai/docs/api_reference/responses/web-search#annotation-processing)

The authorized native result and retained content expose the citation list at `result.citations`. Exact replays preserve the same answer and citations under the original retention policy. In Requests, expand the stored result to see **Sources**. Each link opens only when selected. TokenCraft preserves the provider’s attribution and validates the metadata and text bounds. It performs no source fetch or verification of the provider’s claims, and trace and telemetry exports exclude citation URLs and titles.

### Group compatible requests for provider prompt caching

Set the optional `prompt_cache_key` body field on Chat Completions or Responses, including streaming requests, or on a Chat batch item submitted with an API credential. Use 1–128 ASCII letters, digits, periods, underscores, or hyphens. Choose a stable label for requests that share a reusable prompt prefix. Discover offers with `supported_parameters=prompt_cache_key` on the scoped model catalog or inspect their chat capabilities. [Configure an offer](provider-connectors.md#declare-provider-prompt-cache-key-support)

Admission and fallback consider only eligible offers whose operator declared support. TokenCraft sends a derived 64-character partition key to the actual binding and model. It separates groups across accounts, projects, client references, app references, and exact API credentials. A switch to another binding or model, or a credential rotation, changes the key. Erasing the support declaration can block a queued request before dispatch. An exact idempotency replay keeps the existing receipt and makes no new provider call. The caller label and derived key stay out of response metadata, request history, and traces.

This hint scopes provider prefix caching. Providers decide whether they reuse a prefix and which normal retention settings apply. A cache hit, price change, or change in retention is never implied by the key. Grouped calls use ordinary admission and bypass TokenCraft’s separate whole-response reuse. The optional conversation `session_id` still controls best-effort TokenCraft routing affinity on eligible offers. [OpenAI prompt caching](https://developers.openai.com/api/docs/guides/prompt-caching) [OpenRouter prompt caching and sticky routing](https://openrouter.ai/blog/tutorials/prompt-caching-sticky-routing/)

### Read provider prompt-cache usage

When the upstream chat provider reports prompt-cache usage, Chat Completions includes `usage.prompt_tokens_details.cached_tokens` and `cache_write_tokens`. Chat SSE includes these counters in the final usage frame when `stream_options.include_usage` is enabled. Responses includes them under `usage.input_tokens_details` in its terminal response. A missing field means the provider did not supply a usable count. An explicit zero is a measured count.

These counters describe a subset of the reported input tokens. Token totals and charges continue to use the original usage and billing evidence. The scoped request receipt exposes `upstream.cached_input_tokens` and `upstream.cache_write_input_tokens` after the provider reports them. An explicit idempotency replay preserves the receipt's evidence. A whole-response cache `HIT` or `COALESCED` omits the counters from its compatible response because it makes no provider call.

### Estimate the cost effect of provider prompt caching

Successful compatible chat receipts can include `upstream.prompt_cache_cost`. The same evidence appears at `costs.prompt_cache` on `GET /v1/generations/{id}` and in the request's upstream details in the console. TokenCraft uses the serving offer's reviewed rates from the admission quote and the provider-reported cache counts. A fallback uses its own quoted rates.

Read savings compare cached tokens with the ordinary input rate. Write premiums measure the extra cost of writing those tokens at the quoted write rate. Net savings can be negative, and appear when both components are supported by the recorded rates and counts. Values are signed nano-USD strings. Each component rounds to the nearest nano-USD, and the net rounds after subtraction. These estimates describe the prompt-cache effect at quoted rates. Provider-reported and settled charges have separate fields. [Configure prompt-cache rates](provider-connectors.md#record-prompt-cache-rates) · [OpenRouter cache cost evidence](https://openrouter.ai/docs/api/api-reference/generations/get-generation)

### Anthropic Messages clients

Send a TokenCraft project key with `requests:submit` and `requests:read` in `x-api-key`. The model name must identify a configured TokenCraft model with the requested capabilities. TokenCraft accepts Anthropic's optional `metadata.user_id` at the request boundary. It omits that identifier and Claude Code's standalone system billing header from the routed messages. A tool result marked `is_error` reaches the model as a failed execution with the original text.

Use the model's normal generation controls. Disable vendor-specific prompt caching and thinking in the client and omit provider context management and `output_config.effort`. For Claude Code, use a model alias that produces ordinary Messages requests and choose an output token limit supported by its offers. [Anthropic Messages request reference](https://platform.claude.com/docs/en/api/messages/create)

## Follow a request from quote to delivery

1. **Quote.** Send the workload to the scoped quote endpoint. The gateway validates the workload, resolves requester scope, merges request and inherited policy, checks eligible capabilities and provider access, and ranks candidates. Quote previews detail the price and any allowed adjustment. Invalid JSON fields or task combinations can fail before routing.
2. **Admit.** Send the quote's `id` as `quote_id`, its `input` unchanged, and the modality payload. Save the idempotency key and the submitted intent before transmitting. In the home cell, admission durably commits the receipt, reservation and job together. A concurrent retry waits for the admission transaction to finish. An identical retry recovers the committed receipt even if routing or pricing changes.
3. **Execute.** A worker claims the job, checks its pinned binding and credentials, and maps the normalized request to the selected adapter. A queued media connector receives the [version 1 job](provider-connectors.md#queued-media-protocol-version-1) and returns a stable handle. An OpenAI-compatible chat binding receives text messages and generation options. A self-hosted binding can route execution among its eligible compute targets.
4. **Read.** Poll request status for asynchronous work and fetch result metadata, artifact bytes, or trace data using the authorized request ID. Artifact URLs appear after publication. Read headers such as `Content-Type` and `X-TokenCraft-Content-Sha256` when validating a download. Request history and traces carry lifecycle evidence. [Request diagnostics](request-diagnostics.md)
5. **Deliver.** For chat, `stream: true` selects SSE. Chat Completions emits `data:` frames and successful streams end with `[DONE]`. Responses uses named events with `sequence_number`. Replay the original text request and key to recover retained output. The worker owns upstream execution and the API serves retained chunks. For async completion, configure a webhook subscription. Verify the raw signed body and deduplicate on `webhook-id` before committing a side effect. [Content retention](chat-history.md) · [Webhook management](api-contracts.md#manage-project-webhooks)

The gateway ends an SSE read when it cannot queue another frame for 10 seconds or reaches its 45-second delivery deadline. It sends `stream_backpressure` or `request_pending` if the connection can accept the error frame. The worker continues processing any unfinished request. Poll the URL in `Location` or replay the original request and idempotency key. The gateway releases the reader slot before recording detachment in the trace and may skip that trace write during database contention.

For buffered and streamed text, the gateway rechecks the bearer key against the original account, project, and client after reading stored output. It checks again before queueing a frame that waited for space. A revoked key loses delivery access, and frames already queued may still drain. An active key for the same service principal can replay the accepted request.

Automatic quotes retain `input.model: "auto"` for submission and idempotent replay. Match `selected_offer_id` to a candidate to find its resolved `model`. Model request status and usage use the resolved model. [Routing policy precedence](deployment.md#routing-policy-precedence)

Signed quotes bind the resolved account, project, and client reference. With a shared project key, send `client_ref` in the scoped quote's query and the same value in the native submission body. On a flat media endpoint, send `X-TokenCraft-Client-Ref` on both the dry run and submission. Keys already bound to a client inherit that reference. If the attribution changes, obtain a fresh quote.

### Compare and approve offers

Scoped quotes, routing previews, and asset metadata endpoints return `503 routing_evidence_busy` with `Retry-After` when their read reaches its budget. Retry with the same inputs and scope. For asset-backed quotes, the gateway reads asset metadata and routing evidence in the same snapshot before issuing a signed quote.

Quotes may include a community `model_rating`. A quote still returns when the optional rating lookup is busy. Public review pages and reads of your own review return `503 model_reviews_busy` with a `Retry-After` header when their database budget is exhausted. Retry the same review cursor after that delay.

When the advisory lookup is unavailable, the scoped native and model quote endpoints return `unverified` in `catalog_rate_status` for priced provider offers. The signed quote retains its estimated price and routing terms.

Use `selected_offer_id` for the recommendation on a native quote. When present, `other_supported_offers` shows up to three eligible offers for the same model and applied output shape. The model-only response provides an anonymous version of the comparison. When your credential can read project requests, a scoped comparison can include completed and unconfirmed sample counts and median completion time for comparable queued media and direct chat. The observation uses the exact project, client, workload, operation, and applied output. Direct chat also matches declared input roles and measures from the recorded worker-authorized send to successful completion. Its `latency_basis` is `provider_send_to_completion`. Queued media measures from the provider's acknowledgement. Small samples show counts without a comparison median when price controls selection.

For chat offers, `performance.chat` in scoped comparisons includes the p90 send-to-completion time, the p90 time to the first stored streaming output, and the p10 and median output tokens per second. Throughput uses provider-reported completion tokens divided by send-to-completion time. The metrics use up to 100 comparable runs in seven days and each reports its own eligible sample count. A metric needs 20 eligible observations before the API returns its percentile.

Send `offer_thresholds` on `POST /v1/quotes/scoped` to require a minimum observed success fraction (`min_success_rate_bps`, from 0 to 10,000) or a maximum median completion time (`max_median_latency_ms`) using the offer's clock. The request requires `requests:read` and uses at least 20 comparable accepted requests in the recent observation window. Direct-chat samples require an authorized send and a recorded upstream handle. The quote explains which candidates lack sufficient evidence or miss a threshold. Submit its signed quote and returned input unchanged. Admission and approved fallback re-evaluate the thresholds against current evidence and routing policy.

To opt in to fallback, send up to three distinct `fallback_offer_ids` in order to `POST /v1/quotes/scoped` for a named model. Use the existing `pinned_offer_id` query and admission field to choose an exact primary when needed. Each alternative must match the primary's adapter and applied output shape. Submit the signed quote and its returned input to `POST /v1/requests`. The response's `fallback_max_estimated_usd_nanos` is the highest estimated spend reserved for that request's approved offers. At send authorization, each alternate must meet the current policy, its approved estimate, the reserved budget, and the quote deadline. The request's active estimate reflects the qualifying price at that boundary. The estimate does not guarantee supplier billing or availability.

Each authorized send produces its own `request.dispatched` export event. The event keeps the admitted `offer_id` and records the provider and estimate at that send. The request routing detail identifies the offer used for each attempt.

A definitive connector rejection or a chat rate limit before output can enqueue an approved replacement binding. The replacement retains the request ID and leaves a separate attempt in its trace. Connector capacity delays keep their existing retry and receipt rules. After uncertain acceptance or any streamed output, the existing request is preserved for reconciliation. Models and previously used bindings are never substituted automatically. Roll the API and provider workers together before using this option.

### Read provider endpoint history

Use `GET /v1/catalog/performance/endpoints` to list the concrete model offers whose history is available under current project data and routing policy. Both discovery and history require `requests:read`. A credential bound to one client can read only that client. A project-wide caller can add `client_ref` to narrow the read.

Read `GET /v1/catalog/models/{model}/offers/{offer_id}/performance?range=7d` for one offer. The model can be concrete or a release alias that currently resolves to it. Choose `24h` for hourly buckets, or `7d` and `30d` for daily buckets. Buckets use the request's UTC admission time, include gaps, and end with the current partial interval. The observations must match the current provider, offer, concrete model, binding, upstream target, and service tier. A catalog change can leave the new endpoint with no samples.

The outcome counts describe acknowledged requests with a recorded success, qualifying provider failure, or unconfirmed outcome. They cover the latest accepted attempt for each receipt across workload shapes. Requests declined before acceptance, cancellation, and gateway-only failures are outside this cohort. Each bucket includes up to its newest 500 observations and reports whether older ones were omitted. Empty buckets report zero counts and null percentiles. These are observed outcomes from project traffic, and the gateway sends no availability probes.

Completion time starts at the authorized provider send for compatible chat and at the upstream acknowledgement for queued connectors. First-output time measures the first stored streaming payload on successful chat runs. Throughput divides provider-reported output tokens by send-to-completion time. Each metric reports its eligible sample count. Medians are available from one observation. The p90 timing and p10 throughput values require 20 eligible observations within that bucket.

Chat offer buckets include `tool_quality` when there are evaluated replies in scope. This separate cohort spans tool contracts and workload shapes. It reports up to 500 evaluated replies with counts for valid, malformed arguments, unknown tool, and contract violation, plus its own `truncated` flag. `valid_bps` is available from 20 evaluated replies. The console shows the counts and rate in **Usage → Provider performance** and includes them in the CSV.

### Page a Usage report

`GET /v1/usage` returns up to 50 groups by default. Set `limit` to an integer from 1 to 92 to change the page size. Pass `next_after` unchanged as `after` with the same filters and scope. Totals cover the full filtered window on every page.

Use `group_by=day&limit=92` to read every populated UTC day and the full-window totals together. Usage windows cover up to 92 days. The MCP `get_usage` tool accepts the same limit.

Add `secondary_group_by` to split each primary group by a second dimension, such as `group_by=model&secondary_group_by=provider`. Both dimensions accept `model`, `provider`, `client`, `app`, `api_key`, or `day`, and they must differ. Paired rows contain `key` and `secondary_key`, with `null` for an unattributed value. A paired cursor preserves both keys. The console links each breakdown row to authorized request history with both dimensions applied.

**Download CSV** exports the active filters and dimensions from one report snapshot. API clients can call `GET /v1/usage.csv` with the same filters and omit `after` and `limit`. The CSV contains the total first, then every group, with the project's ID, UTC window, observation time, and filters. Nano-USD columns preserve their exact decimal values and distinguish an empty measurement from zero. Provider charges retain their original units and exact decimal quantities in `provider_charges_json`. Formula-sensitive text and text beginning with `text:` receive a visible `text:` prefix. To recover the original text in a program, remove one leading `text:`. Exports above 2,000 groups or 8 MiB require narrower filters.

### Inspect provider prompt-cache usage

For compatible chat, TokenCraft records cache-read and cache-write input tokens when the provider reports valid counts. Chat Completions returns them in `usage.prompt_tokens_details` as `cached_tokens` and `cache_write_tokens`. Responses uses `usage.input_tokens_details`. A missing count stays absent and an explicit zero remains zero. The scoped native receipt exposes the recorded counts on `upstream.cached_input_tokens` and `upstream.cache_write_input_tokens`.

Usage includes `totals.prompt_cache` and the matching breakdown fields when at least one request in scope has provider evidence. `requests` counts the requests represented by either counter. A null counter indicates that count was unavailable for the reporting window. TokenCraft response-cache reuse skips the provider. It leaves the original receipt available and adds no new provider usage.

### Save and query Usage reports

In **Usage → Saved reports**, save the applied filters, primary and secondary dimensions, chart metric, interval, and previous-period comparison. **Keep current dates** preserves the UTC range. **Roll with today in UTC** reapplies the same number of days when the report opens. Choose **Project readers** to share the link with current project readers who have an unbound session. Private reports remain within the creator’s project and client access. Opening a report runs the query against current observations.

Call `GET /v1/analytics/meta` with a session or a bearer that can read Usage to discover dimensions, chart options, and limits. Run a saved or custom specification with `POST /v1/analytics/query`.

```json
{
  "spec": {
    "window": { "type": "rolling", "days": 7 },
    "filters": { "app_ref": "image-studio" },
    "group_by": "model",
    "secondary_group_by": "provider",
    "chart": { "metric": "provider", "interval": "day", "compare_previous": true }
  },
  "limit": 20
}
```

The API returns the standard Usage totals, ordered groups, and `next_after`. Chart selections describe presentation. Use `group_by: "day"` to query daily buckets. For a fixed window use `{ "type": "fixed", "from": "2026-11-01", "to": "2026-11-08" }`. The ending date is exclusive. When paging, pin a rolling window to the dates returned by the first query. Estimates, reported USD, other provider charge units, and supplier settlements retain their separate accounting fields. Rust exposes `analytics_metadata` and `query_analytics`. TypeScript exposes `analyticsMetadata` and `queryAnalytics`.

To report on labeled requests, add `"classification": { "classifier": "topics", "revision": 1, "dimension": "subject", "label": "billing" }` alongside `spec`. The selector requires `usage:read` and `requests:read`. It counts the original requests and their usage in the same project and client scope. Classifier child charges remain visible through ordinary Usage. Labels that expire or are removed stop matching. Use the same exact selector when paging. TypeScript accepts `classification` in `queryAnalytics` options. Rust exposes `query_classified_analytics`.

### Inspect the current API key

Call `GET /v1/key` with the API key you want to inspect. The response `data` includes the key kind, credential ID, stable API key reference, bound client, label, scopes, and expiration. A project key includes its service principal and project. An account key reports its existing default project when one exists.

When the key can read usage and a project exists, `usage_windows` includes `daily`, `weekly`, `monthly`, and `lifetime` totals with one `as_of` observation time. Calendar windows start at midnight UTC and weeks start on Monday. The start date is inclusive and the end date is exclusive. Current windows count admissions through `as_of`. Lifetime has a null `window` and covers the available exact-credential receipt history. The original `monthly_usage` contains the same month, `as_of`, and totals as `usage_windows.monthly`.

The totals cover requests admitted by the exact credential in its project and client scope. Credentials issued under the same service principal have separate totals. Account keys use their existing default project and report no usage if it has yet to be created. Money fields are decimal strings in USD nanodollars. Provider-reported and supplier-settled amounts retain their separate accounting sources, with null for unavailable amounts. When receipts explicitly record a funding choice, the window includes request counts and recorded estimates for `managed_credits`, `provider_account`, and any `unclassified` requests. Funding estimates do not represent captured charges. This endpoint returns a private, non-storable response.

### Review organization credentials

Organization owners and administrators can open **Organization API keys → Credential inventory** or call `GET /v1/organizations/{account}/credential-inventory` from a direct browser session. The response lists organization API keys, project inference keys, and project management keys with masked prefixes. The route returns private, non-storable metadata.

Filter by `project_id`, `kind` (`account`, `project`, `management`), `status` (`active`, `revoked`, `expired`), `expires_before` (exclusive UTC date), or `has_budget` (`true` or `false`, applicable only to inference keys). Filter changes start a new page sequence. Results order by creation time and credential ID, newest first. Set `limit` from 1 to 50 and pass the returned `next_before` as `before` to continue with the same filters.

The **Review active credential safety** controls use the server's `as_of` timestamp. Configure `inactivity_days` and `expiry_days` from 1 to 365, defaulting to 90 and 30. `review=older_observation` returns active credentials whose latest known observation predates `inactive_before`. `review=no_activity_evidence` returns active credentials with no observation. `review=expiring` finds active credentials expiring by `expiry_review_through`. Use `review=no_expiry` or `review=no_budget` for active credentials without an expiry or an exact inference cap. Review filters run before paging.

Organization keys show a best-effort key stamp. Project inference keys show their latest retained gateway admission attributed to the exact key, including queued and failed requests. Management keys show a best-effort stamp from a successful authorized management read or committed operation, coalesced to one observation per key every ten minutes. Operations served before management activity recording have no management stamp. Activity coverage varies by source. Check dependencies before revoking a credential, including those with an older observation or no activity evidence.

A revoked service principal makes its keys show as revoked. The `budget` object shows the exact inference key's revision, period, and cap in USD nanodollars. A null cap means the exact key has no configured cap. Zero is a configured cap. Management keys return a null budget object. Organization, project, principal, and client caps apply independently. **Key settings** opens the exact credential's normal project or organization controls. Apply migration 196 and update the runtime grants before enabling management activity tracking.

Choose **Budget alerts** on an inference credential to inspect its recorded 80% and 100% reservation thresholds, including the cap revision and the applicable UTC window. [Read budget alert history](api-contracts.md#read-budget-alert-history)

### Configure the organization maximum API key lifetime

Direct organization owners and administrators can configure **Maximum key lifetime** in Credential inventory. The optional cap covers organization API keys and all project inference and management keys in the organization. A value from 1 to 365 counts fixed 24-hour days from credential creation. Freshly issued credentials use the shorter of their requested or already-governing expiry and the organization cap. Indefinite organization key issuance under an active cap receives a finite expiry. Workload and OAuth inference tokens also retain their independent, shorter lifetime limits. Browser sessions and workflow endpoint credentials have their own lifecycle.

Use `GET /v1/organizations/{account}/key-lifetime` for `maximum_days` and `revision`. Add `preview_days` to include a point-in-time count of how many otherwise-active keys in each family would fail that cap. Use `PUT` on the same path with `expected_revision` and `maximum_days`, including explicit JSON null to disable the cap. A conflicting revision returns `409`. A write requesting the current value returns its current revision, allowing a client to reconcile a lost response. Changes produce an organization audit event. In Credential inventory, `review=lifetime_blocked` lists active credentials rejected by the policy. Their stored expiry and revocation state remain available for review.

At authentication and again at applicable admission or management write boundaries, an active cap blocks existing credentials issued indefinitely or with a recorded lifetime above the configured maximum. For example, a 90-day key presented on its second day fails a 30-day cap. Existing key expirations remain recorded as issued. Relaxing or clearing the policy restores eligibility only for otherwise-live credentials and preserves the shorter expiry already recorded for newly issued keys. Previously admitted requests retain their normal reconciliation behavior. Apply migration 198 using the [non-overlapping database cutover](deployment.md#cut-over-without-schema-overlap) so older authorizers cannot serve requests once the policy is available.

### Restrict API credentials by network

Open **API keys → Credential inventory → Edit network policy**. An organization owner or administrator can restrict account keys, project inference keys, management keys, workflow endpoint keys, and MCP access tokens to approved source networks. Project credentials issued through a workload identity or inference app follow the same rule. Direct browser sessions can review or change the policy from any address.

Use `GET /v1/organizations/{account}/key-networks` with a direct administrator session. The response includes `revision`, `networks`, `source_ip`, and `source_allowed`. The source describes the current connection as verified by the gateway. Use `PUT` on the same path with `expected_revision` and `networks`. Supply up to 32 IPv4 or IPv6 addresses or CIDRs. CIDRs must have zero host bits. An empty list disables the policy. Stale changes return `409`. Repeating the current configuration returns its existing revision. Audit events record the actor, revision, and network counts.

A key from outside an enabled allowlist receives `403`. Policy updates apply to new authentication and to in-flight admission authority checks. Previously admitted requests keep their receipts and can finish. Configure every proxy-backed API replica to accept forwarded addresses only from its verified ingress peer. [Trusted proxy configuration](deployment.md#configure-the-private-proxy)

### Automate project inference key management

In **Projects → Management keys**, an organization administrator can issue a dedicated management bearer, inspect its masked metadata, or revoke it. Browser management uses `GET` and `POST /v1/projects/{project}/management-keys?account_id={account}` and `DELETE /v1/projects/{project}/management-keys/{id}?account_id={account}`. Use a direct administrator session for these routes.

Add `credential_id` to the browser list query to inspect one exact management credential within the selected project. Omit `before` for this read.

Create an inference management key with `name`, `access`, `expires_in_days`, and an optional `client_ref`. Its purpose defaults to `inference_credentials`. Omit `client_ref` to manage unattributed credentials in that project. A `read_only` key lists metadata. A `read_write` key requires `allowed_scopes`, which can include `requests:submit`, `requests:read`, `requests:cancel`, and `usage:read`. The purpose, project, client, access level, and scope ceiling are fixed at issuance. Expiration defaults to 90 days and accepts 1 to 365 days.

Send the `tc_mgmt_` bearer to these management routes.

| Route | Action |
| --- | --- |
| `GET /v1/management/inference-keys` | List masked inference key metadata in the exact project and client scope. Use `limit` up to 100 and `before` from `next_before`. |
| `POST /v1/management/inference-keys` | Create an unattached inference principal and key with `name`, `scopes`, optional `expires_in_days`, and optional credential `budget`. |
| `POST /v1/management/inference-keys/{key}/rotate` | Create a replacement key for the same principal. Send `{}` to use the default lifetime or provide `expires_in_days`. Verify the replacement before revoking the old key. |
| `DELETE /v1/management/inference-keys/{key}` | Revoke an eligible inference credential. Repeating a completed revocation returns `204`. |

Write access covers unattached, non-federated principals whose scopes fit the ceiling. Key expiration is capped by the management bearer's expiration. This bearer lists inference credentials and performs the listed mutations within its project and client scope. Use a separate appropriately scoped credential for inference, requests, or Usage.

Supply `Idempotency-Key` on all issuance and rotation requests. First issuance returns `201` with `token`. A replay with identical intent returns `200` and the original credential's metadata. The token is supplied once. If the first response was lost, look up the receipt using the same request, revoke that credential, and use a fresh idempotency key to issue a replacement. Browser-issued management keys and automation-issued inference keys follow the same recovery rule. Audit history attributes automation to the management key ID. Every inference credential has its own expiry and revocation operation.

TypeScript exposes `managedInferenceKeys`, `issueManagedInferenceKey`, `rotateManagedInferenceKey`, and `revokeManagedInferenceKey`. Rust exposes the equivalent `managed_inference_keys`, `issue_managed_inference_key`, `rotate_managed_inference_key`, and `revoke_managed_inference_key` methods. For a capped issuance, set `budget` in the TypeScript input or call Rust's `issue_managed_inference_key_with_budget`. Configure the SDK with the management bearer for these calls.

Apply migration 166 and reapply the runtime grants before starting the new gateway.

### Automate project chat presets

Use **Projects → Management keys → New management key** and select **Chat presets**, or issue a key with `purpose: "chat_presets"` through the browser management key API. Choose `read_only` for inventory and immutable revisions or `read_write` to also create presets and append revisions. Both access levels cover the issuing project. Omit `client_ref` and leave `allowed_scopes` empty. Use [inference-purpose credentials](#automate-project-inference-key-management) for key rotation and delegation.

| Route | Action |
| --- | --- |
| `GET /v1/management/presets` | List current presets. Continue with `after=next_after`. |
| `POST /v1/management/presets` | Create revision 1 with `slug` and the standard chat preset `config`. |
| `GET /v1/management/presets/{slug}` | Read the current revision. |
| `PUT /v1/management/presets/{slug}` | Append a revision using `expected_revision` and the full `config`. |
| `GET /v1/management/presets/{slug}/versions` | List revisions newest first. Continue with `before=next_before`. |
| `GET /v1/management/presets/{slug}/versions/{revision}` | Read one immutable revision. |

The management bearer determines its account and project. Creating an existing slug or updating against a stale revision returns `409`. After a lost mutation response, read the current revision and compare its configuration before deciding whether to append another version. The account audit records the actor, project, slug, and revision. Existing pinned aliases and historical revisions remain usable through the ordinary inference authorization path.

Configure the SDK client with the preset-purpose bearer. TypeScript exposes `managedChatPresets`, `managedChatPreset`, `managedChatPresetVersions`, `createManagedChatPreset`, and `updateManagedChatPreset`. Rust exposes the corresponding snake-case methods. [OpenRouter workspace management keys](https://openrouter.ai/blog/announcements/scoped-management-keys/)

### Report by API key and client

Use `group_by=api_key` on `GET /v1/usage` for usage under each service principal or account API key. Both `GET /v1/usage` and `GET /v1/requests` accept `api_key_ref` for that stable identity and `credential_id` for the exact credential that admitted the request. Combine either with `client_ref`. The authenticated account and project still determine which rows a caller can read. For request history, use `api_key_unattributed=true` to find requests without direct API key attribution.

Request history includes `api_key_ref` and `credential_id` when known. A rotated project key shares its service principal with its predecessor. Replaying a request keeps the credential from the original admission. Historical project-key requests remain attributed to the principal and omit the exact credential when the gateway did not record it.

MCP clients can group `get_usage` by `api_key`, then pass the group key as `api_key_ref` to `list_requests`. Add `client_ref` or `credential_id` to narrow the results. `list_requests` and `get_request` include the attribution fields when available. Discover the supported filters in `tools/list`. The OAuth grant selects the account and project, and subsequent pages use the same filters with `next_after` passed as `after`.

### Provider data handling

Send `data_requirements.allowed_regions`, `data_requirements.max_retention_seconds`, `data_requirements.require_no_training: true`, `data_requirements.require_abuse_prevention_only: true`, or `data_requirements.require_current_assurance: true` to constrain upstream handling. The gateway intersects allowed regions, applies the shortest retention limit, and enforces each boolean requirement when enabled at any applicable request, organization, project, service-principal, or exact credential layer. An offer must meet these requirements for its full upstream path, including any downstream aggregator. The quote returns the effective limits under `routing.data_requirements`. Submit the normalized `input` as returned so the signed quote and stable idempotency key can be reused.

No-training requires `data_handling.training_use: "not_allowed"`. Offers with `"allowed"` or an omitted declaration fail this requirement and may show `provider_training_unmet` in quotes. Retention is evaluated independently. Review declared values and effective project restrictions in **Providers → Provider data handling**. TokenCraft reports operator declarations about the configured offer.

The abuse-prevention restriction permits explicit zero retention or reviewed abuse-prevention-only retention. General-purpose and unknown retention fail it with `provider_retention_purpose_unmet` in quotes. Supply `provider.require_abuse_prevention_only: true` in Chat Completions, Responses, or a compatible chat batch item to apply it per request. Duration, processing region, and training restrictions still apply independently. Workers check current declarations before upstream sends, including fallback. In a revisioned policy update, omit a boolean privacy restriction to keep its current setting or send `false` to clear that layer's setting.

Set `provider.require_current_assurance: true` in compatible Chat Completions, Responses, or a Chat batch item to require a current review for that item. A review covers at least one of the offer's declared fields. Applicable retention, training, and processing-region limits each require review of the corresponding field, including processing regions imposed by the cell boundary. Missing, expired, withdrawn, or incomplete reviews fail the requirement with `provider_assurance_unmet` in quotes. Workers recheck the admitted requirement against the current exact offer before a new or fallback send. Buffered Chat bypasses whole-response reuse when assurance is required. [Configure dated assurance](provider-connectors.md#record-dated-provider-assurance)

Authorized scoped quotes show the dates, covered fields, and evidence citation on visible offers. The scoped provider directory returns `assurance_status` as `current`, `expired`, `withdrawn`, or `missing` at read time. The directory and quotes describe operator review of declared handling. Public quotes and general catalog projections omit review details and citations.

Filter model discovery and `GET /v1/catalog/providers/scoped` with `retention_tier=zero|abuse_prevention_only|general_purpose|unknown`. The filter uses declarations on the same eligible offer as other model filters. `zdr=true` remains the stricter zero-retention filter on model discovery. In the console, review the declared purpose and policy under **Providers → Provider data handling**, or filter by upstream retention in **Models → Project model prices**.

When the gateway catalog sets a cell processing boundary, it further intersects the allowed regions for every new send. Public and project model discovery list offers that meet the cell boundary. The catalog, scoped provider directory, and resolved quote policy can expose `cell_processing_regions` so operators can distinguish the cell declaration from the effective `routing.data_requirements.allowed_regions`. An empty effective intersection excludes every provider. Workers preserve the original permitted regions and apply the current cell and offer declaration again before a new or fallback send. [Configure a regional cell](deployment.md#restrict-provider-processing-to-a-cell)

### Read a media receipt

A minimal fixture quote for `POST /v1/quotes/scoped` looks like this.

```json
{
  "model": "example_image",
  "workload": { "kind": "image", "count": 1, "aspect_ratio": "1:1" }
}
```

Submit the returned `input` and ID through `POST /v1/requests`. The placeholder below stands for the actual returned quote ID.

```json
{
  "quote_id": "COPY_THE_SCOPED_QUOTE_ID",
  "input": {
    "model": "example_image",
    "workload": { "kind": "image", "count": 1, "aspect_ratio": "1:1" }
  },
  "image_prompt": "A paper lantern under a starry sky."
}
```

The new request returns `202`, `Location`, and `TokenCraft-Request-Id`. The receipt JSON has `id`, `project_id`, and `status_url`. Store the full receipt and URL. Read the final status using a credential for the same project.

If admission returns `503 database_busy`, wait for `Retry-After` and retry with the original request and idempotency key. Admission retries still check current permissions.

If canceling a request returns `503 cancellation_busy`, wait for `Retry-After` and retry cancellation of the same request ID. A repeat of a successful cancellation returns the current canceled state.

In Playground and Compare, use **Recover receipt** if the original submission may have been accepted. While the original form is open, recovery reuses its request and key even after you refresh the estimate or edit the draft. After reloading or returning to the project in the same tab, recovery sends a read-only lookup using the saved key. The tab saves the key and staging time for that user and project. The prompt and source media stay in memory while the form is open. If the gateway does not expose the lookup, check Request history before dismissing recovery.

API clients can make this read with `GET /v1/requests/receipt`, the original `Idempotency-Key` header, and the same scoped identity. When the scoped lookup returns 404 with `TokenCraft-Receipt-Checked-At`, no admission was visible at the reported gateway time after any matching in-flight admission finished.

A busy lookup returns `503 receipt_recovery_busy` with `Retry-After`. Keep the original key and retry the same lookup after the delay. The console retries one hinted lookup within its deadline.

### Quote with a private input asset

Read `capabilities` in `GET /v1/catalog/models/scoped` to discover the operations behind a model alias. Each capability describes input roles, accepted media types and limits, and the output settings an offer can honor. Quote candidates include the matched capability and `applied_output` when you request an operation.

Use `operation_profiles` on the public or scoped model catalog to find
combinations one offer supports together. Under the operation key, each entry
pairs a `capability` with a `workload`. Filter profiles by the requested
preset before showing input role, media type, or output choices. The
capability's optional `max_output_count` limits images per request for offers
that declare it. A quote then tests the specific inputs and output options
against each eligible offer.

Use `operation_workloads` on the public or scoped model catalog to find
workload presets for image editing and image-to-video. A model can offer
different presets for animation and for text-to-video. Each video entry keeps
the ratios, durations, and resolution from one compatible offer. The existing
`aspect_ratios`, `image_edit_aspect_ratios`, and `video` fields remain
available for clients that use the aggregate model catalog.

```json
{
  "image_edit": [{ "kind": "image", "aspect_ratios": ["1:1"] }],
  "image_to_video": [{
    "kind": "video", "aspect_ratios": ["16:9"], "durations_seconds": [5], "resolution": "720p"
  }]
}
```

Upload a file with `POST /v1/assets`. Send its raw bytes with `Content-Type`, `Content-Length`, and the lowercase hexadecimal SHA-256 in `X-TokenCraft-Content-Sha256`. The caller needs `requests:submit`. Session callers can select the account and project in the query. If you attribute requests to a client, send the same `X-TokenCraft-Client-Ref` on the upload. The receipt returns `id`, `content_type`, `byte_length`, `sha256`, and `expires_at`. New uploads are private and expire after one hour. Matching uploads in the same scope can reuse an active asset and return its current receipt, including any existing retention.

Use `GET /v1/assets/{asset_id}` with the same account, project, client
reference, and `requests:submit` permission to retrieve the upload receipt.
Image receipts include verified `image_width` and `image_height` in pixels when
available. Use the verified MIME type and byte length when constructing a
transcription request. The metadata response is private and non-storable.
An expired, retired, or out-of-scope asset returns `404`.

In **Request Library → Input assets**, upload files, copy asset IDs, and use **Keep for 30 days** to retain an upload for reuse. **Kept only** filters the library to those files. Choose an exact client reference or leave it empty for unattributed uploads. A client-bound caller uses its assigned reference.

`GET /v1/assets` returns unexpired upload metadata in descending asset-ID order within the authorized account, project, and exact client scope. The caller needs `requests:submit` and `requests:read`. The page includes `client_ref`, `items`, and `next_before`. Pass the previous page's cursor as `before` with the same scope and filters. Use `limit` from 1 to 32, with a default of 16. Set `include_retired=true` to include retired uploads while their metadata is available. Set `retained_only=true` to list kept files. Entries include the asset ID, media type, byte length, available image dimensions, expiry, a nullable `retired_at`, and `retained_at` for kept files.

`POST /v1/assets/{asset_id}/retain` requires `requests:submit`, `requests:read`, and the original exact scope. It returns `200` with the current receipt, including `retained_at` and a deadline 30 days from the first retention. Continue using the same ID in quotes and submissions. Retrying retention returns the same deadline. Retired, expired, and out-of-scope assets return `404`. The retained quota is 16 assets totaling up to 64 MiB across all clients in a project. Reaching that quota returns `409`. Temporary uploads have their own project quota of 32 assets totaling up to 128 MiB.

`DELETE /v1/assets/{asset_id}` requires `requests:cancel` and the original exact scope. Retirement returns `204` and blocks fresh admissions, including submissions using an earlier quote. Accepted requests use their staged inputs and recover their original receipt on an identical replay. Repeating retirement before expiry returns `204`. Retired temporary uploads count toward the temporary quota until their original expiry. A retired kept upload counts toward the retained quota until its original deadline or one hour after retirement, whichever comes first.

Rust exposes `list_assets`, `retain_asset`, and `retire_asset`. TypeScript exposes `listAssets`, `retainAsset`, and `retireAsset`. Python exposes `retain_asset`. [Schema rollout](deployment.md#cut-over-without-schema-overlap)

If stored input reads are busy during submission, the gateway returns `503 input_asset_capacity` and `Retry-After`. Retry the original body with the same idempotency key after the delay. An identical replay of an accepted request can recover its receipt while storage is busy.

For native chat, quote a text workload with a chat operation and the
`text_output` feature for a text reply. Keep references in the same order in
`input.operation.assets` and the submitted user messages. The
quoted `max_input_tokens` must cover the verified asset budget and at least
eight units for a user message. The gateway counts at least 4,096 units per
image or audio asset and 8,192 per video. A PDF counts one unit per 16 bytes
rounded up, with a minimum of 8,192. A plain text document contributes its UTF-8
byte length. Include the message text, additional message overhead, and any
tool and schema input in the requested budget. Submit the sealed quote and its
returned input to `POST /v1/requests` for a queued receipt.

Include the asset in `POST /v1/quotes/scoped`, for example:

```json
{
  "model": "flux_general_edit",
  "workload": { "kind": "image", "count": 1, "aspect_ratio": "1:1" },
  "operation": {
    "kind": "image_edit",
    "assets": [
      { "kind": "source_image", "source": { "type": "upload", "id": "<asset id>" } }
    ],
    "output": { "format": "png", "dimensions": { "width": 1024, "height": 1024 } }
  }
}
```

Alternatively set the input source to `{"type":"artifact","request_id":"<request id>","slot":0}` to use a published result. The source result must be readable in the same account, project and client scope. This form requires `requests:read`. For image-to-video, use a video workload and the `image_to_video` operation with the `first_frame` role. The image edit and first-frame adapters currently take one PNG source up to 2 MiB.

Submit the returned quote's `input` unchanged to `POST /v1/requests`, with the `quote_id`, the matching `image_prompt` or `video_prompt`, and an `Idempotency-Key`. The gateway verifies and encrypts the source for the job during admission. An accepted replay returns the same receipt, even after the original upload or artifact expires.

Output settings resolve field by field from the request, project, and organization. With no explicit format on an operation that has one transport format, the quote reports that format. Structured responses use JSON. A required setting removes any incompatible offer from eligibility.

### Quote and submit a source image edit

In Playground, choose **Image**, then **Edit image** when the project also has image generation routes. Select a PNG and enter the edit instructions to see the estimate. If receipt delivery fails, **Recover receipt** retries the original edit from the open page.

Use `image_edit_aspect_ratios` in `GET /v1/catalog/models/scoped` to find models that can edit a source image. Select an allowed ratio and one to four outputs. Use a project key with `requests:submit`, or an authorized session with its account and project query parameters.

Preview `POST /v1/image/edits` with this shape. Replace the example digest with the lowercase SHA-256 of your source PNG.

```json
{
  "input": {
    "model": "flux_general_edit",
    "workload": { "kind": "image", "count": 1, "aspect_ratio": "1:1" },
    "max_total_usd_nanos": 50000000
  },
  "prompt": "Change the background to pale blue",
  "source_sha256": "67a1780c05cd985ae257a30621670dff9fcc33cceb9dc741698dce3a0975f9a54",
  "dry_run": true
}
```

Submit to the same path with the quoted `input`, the same prompt and `source_sha256`, `quote_id` set to the preview's `id`, and `source_image_base64` containing standard base64 of the PNG. Omit `dry_run` and supply `Idempotency-Key`. The source limit is 2 MiB before base64 encoding. The quote binds the source digest and the account, project, and client scope. Send the same `X-TokenCraft-Client-Ref` on both calls when attributing a shared key to a client.

TokenCraft encrypts the source with the admitted request and passes the bytes to the selected connector for execution. Poll the receipt's `status_url` with `requests:read`. A repeat submission with the same key and intent verifies the source digest and recovers the receipt. If the gateway returns `503 image_processing_capacity`, retry the original request with the same key after the `Retry-After` interval. A changed source, client, or quote requires a fresh preview before a new admission. Use the scoped quote and `POST /v1/requests` flow for `input.operation`, including asset IDs, prior artifacts, masks, and typed output options.

### Edit with GPT Image

Choose a reviewed OpenAI GPT Image edit offer. Use `POST /v1/image/edits` for the source-only PNG form, or send scoped `source_image` and optional `mask` references to `/v1/images` with `operation: "image_edit"`. The same typed roles work with `/v1/quotes/scoped` and `/v1/requests`. Inputs are still PNGs up to 2 MiB each and at most 2,048 pixels per edge. Both files must use normal orientation and the mask must match the source dimensions.

Set the mask alpha to zero where you want the model to edit. The mask guides GPT Image and may allow changes outside the marked area. A mask without any fully transparent pixels fails before the supplier send with `provider_image_edit_input_invalid` on the receipt. The quote reports the exact output dimensions. The connector returns one verified PNG with any reported image token usage on the scoped result. Edit previews and alternate output formats are unavailable on this binding. [GPT Image mask guidance](https://developers.openai.com/api/docs/guides/image-generation#edit-an-image-using-a-mask) · [Operator configuration](../plugins/providers/inference/openai-images/README.md#enable-private-gpt-image-editing)

### Submit connector inference

When `GET /v1/requests/{id}/result` returns `503 result_read_busy`, wait for `Retry-After` and retry the same scoped result read. The console retries once within its read and retention deadlines. The gateway checks current credentials and result retention before it returns stored output.

Use `POST /v1/inference` with a project key and an `Idempotency-Key`. The gateway checks the operation against the model's offers, project policy, and quote before queueing. The normal request receipt provides the status, result, usage, and trace paths.

| `input.type` | Input fields | Result at `/v1/requests/{id}/result` |
| --- | --- | --- |
| `speech_synthesis` | `text`, `voice` | Verified PCM WAV artifact |
| `transcription` | `audio` scoped upload or artifact, `byte_length`, optional `language` and `timestamp_granularities` | `result.inference.text` and requested provider timestamps |
| `embeddings` | `input` array of strings, optional `dimensions` | `result.inference.embeddings` in input order |
| `rerank` | `query`, `documents` array of strings or scoped image documents, optional `top_n` | `result.inference.ranking` with zero-based indices and descending scores |
| [`chat_batch`](#submit-a-provider-native-chat-batch) | Ordered `rows` with `custom_id`, `prompt`, and `max_output_tokens` | `result.inference.rows` with one outcome per row in submission order |

For example, an embeddings request contains `{"model":"example-embeddings","input":{"type":"embeddings","input":["red","blue"],"dimensions":2}}`. A transcription input uses `audio: {"type":"upload","id":"asset_…"}` or `audio: {"type":"artifact","request_id":"req_…","slot":0}`. The admitted audio bytes must match the supplied length and the selected offer's declared limits. The outer request also accepts `quote_id` and an optional `pinned_offer_id` from that quote, along with `max_total_usd_nanos`, `preferred_providers`, and `data_requirements`. To use an approved fallback, repeat the signed quote's same ordered `fallback_offer_ids` at the outer level.

Use `POST /v1/inference/batches` with its own `Idempotency-Key` and a `requests` array of 1–32 inference requests. The returned batch provides a status URL and ordered child request IDs or admission error codes. Children use ordinary per-request results and usage. If submission is interrupted, replay the original body and the same key to resume admission. When using a client reference, send the same `X-TokenCraft-Client-Ref` when reading the batch.

### Synthesize speech and transcribe audio

Use a bearer with `requests:submit` and `requests:read` to submit and receive audio results. Discover configured offers through `GET /v1/audio/speech/models` and `GET /v1/audio/transcriptions/models`. Both return `{ "object": "list", "data": [...] }`. Append `/{model}` to retrieve one model or release alias. The model identifies its operation and lists exact visible offers, each with its provider, offer ID, and response formats. An alias includes `resolved_model`. Discovery requires `requests:submit`, applies the caller's account, project, and optional `client_ref` scope, and supports browser sessions with `account_id` and `project_id`. Responses are private and cannot be stored by a cache. A missing model and a model outside the caller's scope both return `404` on the detail route. [OpenRouter speech-to-text model discovery](https://openrouter.ai/docs/guides/overview/multimodal/stt#model-discovery)

Speech offers expose `voices` when the operator reviewed and declared exact, case-sensitive voice IDs. Transcription offers report accepted `input_audio.media_types` and `input_audio.max_bytes` for one file. They also include `timestamp_granularities` and optional `language_hints` when available. Language hints are operator-provided guidance. Use a scoped quote to check offer availability, prices, and eligibility for an exact workload.

Send `POST /v1/audio/speech` with `model`, `input`, and `voice`. Use a voice supported by the model's connector and text up to 10,000 Unicode characters. `response_format` defaults to `wav`. A completed response returns `audio/wav` bytes with `X-TokenCraft-Content-Sha256`.

For a voice-aware native quote, set `operation` to `{ "kind": "speech_synthesis", "output": { "format": "wav" }, "speech_voice": "studio" }` and use `"voice":"studio"` in the inference input. A reviewed voice restriction applies to primary and fallback offers. A voice-free quote estimates general eligibility and can submit when the actual voice leaves its approved route and fallback terms eligible. Offers without a reviewed allowlist continue to accept valid voice IDs and let their connectors decide support.

```json
{ "model": "catalog-speech", "input": "The recording is ready.", "voice": "studio", "response_format": "wav" }
```

Send `POST /v1/audio/transcriptions` with `model` and optional `language`. The response is a JSON object with `text`.

| Request format | Audio input |
| --- | --- |
| Multipart form | One `file` part and UTF-8 `model` and optional `language` form fields. |
| JSON with inline audio | `input_audio: { "data": "<standard base64>", "format": "wav" }`. |
| JSON with a scoped reference | `audio: { "type": "upload", "id": "<asset id>" }` or `audio: { "type": "artifact", "request_id": "<request id>", "slot": 0 }` and the exact `byte_length`. |

The gateway accepts up to 3 MiB of WAV, MP3, FLAC, or OGG for inline or multipart submissions and checks the audio signature before admission. A scoped upload or prior artifact must belong to the same project and client scope.

The default `response_format` is `json`, which returns `{"text":"…"}`. Select `verbose_json` to request provider timestamps. It defaults to `segment`. You can also request `word` or both. In JSON, send `"timestamp_granularities":["segment","word"]`. In multipart, repeat `timestamp_granularities[]` once per value. Duplicate values and timestamp requests with plain `json` are rejected. Native inference takes `timestamp_granularities` directly on the transcription input, and a scoped quote declares the same set in the inference workload.

Verbose output includes every requested timestamp array. `segments` contains `{ "start": 0, "end": 0.875, "text": "Hello." }` entries and `words` contains `{ "start": 0, "end": 0.375, "word": "Hello" }` entries. Times are seconds from the beginning of the recording. The response includes `language` and `duration` in seconds when the connector supplies them. Empty arrays are valid for empty transcripts. Results are available on the compatible response and in the authorized native or retained result. [OpenRouter speech-to-text formats](https://openrouter.ai/docs/guides/overview/multimodal/stt#verbose-transcripts)

Only offers that declare every requested timestamp granularity are eligible. Narrow discovery with `?operation=transcription&features=transcription_segment_timestamps,transcription_word_timestamps`. A connector that returns missing or invalid requested timestamps produces a failed receipt. Timestamp fields do not change audio-byte metering.

Use `X-TokenCraft-Max-Cost-Nanos` to cap the estimate. Routing, cost evidence, and retention follow the durable native inference lifecycle. Usage records connector-reported quantities in their original units. Success includes `TokenCraft-Request-Id` and a native request `Location`. If a request is still running after eight seconds, the endpoint returns `504 inference_pending` with those same headers. Follow `Location` to poll status and read the native result, or repeat the original input with its `Idempotency-Key` to recover the compatible response. The same inline audio bytes and options can replay across JSON and multipart. Omission of `Idempotency-Key` starts a new request on each POST. Results follow normal retention and can return `410 result_unavailable` after expiry or removal.

Use `audioModels` and `audioModel` in TypeScript or `audio_models` and `audio_model` in Rust for scoped model discovery. The TypeScript SDK exposes `speech` and `transcribe`, with multipart upload through a `Blob` file. The Rust SDK exposes `speech`, `transcribe`, and `transcribe_upload`. Use `transcribe_with_format` or `transcribe_upload_with_format` for verbose results in Rust. Both SDKs verify the WAV digest and preserve the request receipt.

### Queue a chat batch

Submit `POST /v1/chat/batches` with `Idempotency-Key` and 1–32 ordered rows in a JSON body up to 256 KiB. Use a unique `custom_id` of 1–64 ASCII letters, digits, dots, colons, underscores, or hyphens in each row. Each `body` uses the compatible chat shape with one model alias, text messages, and optional sampling or output token limits. Structured text output is supported on eligible offers.

```json
{
  "requests": [
    {"custom_id":"ticket-001","body":{"model":"studio_chat_wire_demo","messages":[{"role":"user","content":"Classify this example ticket as billing or support."}]}}
  ]
}
```

Each valid row gets a native request receipt and runs asynchronously under its ordinary provider rate, policy, budget, and retention rules. Check the batch `status_url` for per-row status, admission errors, and receipt links. Read stored output at `GET /v1/requests/{request_id}/result`. Each body may include optional [private request labels](#attach-private-request-labels). TokenCraft validates labels per row and makes them available through the individual receipt metadata endpoint in the original scope. Batch status and result exports omit labels. If admission is interrupted or throttled, replay the original ordered body, including any labels, with the same headers and key. TokenCraft reuses already-admitted receipts and continues recording the remaining rows. `completed` means every row reached an outcome. Check `progress` and the individual rows for successes, failures, and cancellations.

List recent batches with `GET /v1/chat/batches?limit=20`. Append `before=<next_cursor>` for the next page. Send `POST /v1/chat/batches/{id}/cancel` after admission to cancel rows that have yet to start a paid provider submission. The response contains updated progress and each row's status. Project keys need `requests:read` for all batch routes, plus `requests:submit` to create or `requests:cancel` to cancel. Browser sessions use their normal account and project query parameters and role permissions. Send the same `X-TokenCraft-Client-Ref` on all batch calls when using explicit client attribution.

In the console, open **Requests → Chat batches** to enter one prompt per line or import JSONL with the same `custom_id` and `body` fields. Review each row’s outcome, open its request receipt, and cancel queued rows from the batch details.

Open a completed batch and choose **Download results JSONL** for one row per `custom_id` in submission order. Each row has its request status, receipt ID when present, and either the retained text and finish reason or a short diagnostic. Results that are unavailable or expired still have a row. The console checks the active project and client scope and builds the download locally from up to 32 authorized rows, with an 8 MiB file limit.

### Synthesize retained chat replies

In **Playground → Compare**, run a comparison and open **Synthesize replies**. Select replies from two to four different models, choose a separate synthesis model, and enter a task and maximum estimated cost. Review the signed quote before submitting. The answer and each source receipt are available from the comparison. The synthesis model receives the selected complete text and is asked to attribute contributions and identify material conflicts.

Send `POST /v1/chat/batches/{id}/synthesis/quote` with `model`, `question`, `ordinals` and `max_total_usd_nanos`. Ordinals are zero-based. Use a concrete synthesis model and a question of up to 2,000 UTF-8 bytes. Each selected row must have a complete retained plain-text reply from a distinct model. The assembled input must fit the gateway's buffered text input limit. The quote binds the question, source receipts, retained contents and route. Its deadline is at most five minutes and may be shorter when source evidence or a route rate will expire.

Send that same body as `input` alongside the signed `quote_id` to `POST /v1/chat/batches/{id}/synthesis` with `Idempotency-Key`. Both routes require `requests:submit` and `requests:read` in the batch's exact project and client scope. Include `X-TokenCraft-Client-Ref` for a batch with explicit client attribution when your credential does not already supply it. Quote and admission enforce the most restrictive upstream data requirements from the original replies and current policy. A new request fails if evidence was removed or expired. The worker rechecks that evidence and records `provider_synthesis_evidence_unavailable` if it disappears before sending. Replaying the same intent and key can still recover a previously accepted receipt.

Read `quote.synthesis` on the native request receipt for source models and IDs. Read the answer from `GET /v1/requests/{id}/result` under normal result retention. Use `quoteChatSynthesis` and `submitChatSynthesis` in TypeScript, or `quote_chat_synthesis` and `submit_chat_synthesis` in Rust and Python. [OpenRouter Fusion](https://openrouter.ai/blog/insights/fusion-explainer/)

Upgrade the provider workers before accepting synthesis requests on a new API replica.

### Submit a provider-native chat batch

Use `POST /v1/inference` with an `Idempotency-Key`, an explicit `max_total_usd_nanos`, and a named catalog model that has a reviewed `chat_batch` offer. A model may expose separate synchronous and batch offers. This operation submits a single supplier job and returns one durable request receipt. Its independent outcomes are addressed by the ordered `custom_id` values in the result. [OpenRouter Batch API](https://openrouter.ai/blog/announcements/batch-api/)

```json
{
  "model": "batch-chat-mini",
  "max_total_usd_nanos": 2000000,
  "input": {
    "type": "chat_batch",
    "rows": [
      { "custom_id": "ticket-001", "prompt": "Classify this message as billing or support.", "max_output_tokens": 32 },
      { "custom_id": "ticket-002", "prompt": "Summarize this example ticket in one sentence.", "max_output_tokens": 64 }
    ]
  }
}
```

Supply 1–32 rows. Use unique 1–64 character ASCII IDs with letters, digits, dots, colons, underscores, or hyphens. Each nonblank prompt accepts up to 4,096 UTF-8 bytes and each output limit is an integer from 1 to 4,096. The reserved workload sums the prompt byte count, eight framing units, and the requested output limit for every row, up to 131,072 units. The admitted estimate uses this bound and the configured offer's rate in USD nanos per token-budget unit. Supplier-billed usage and prices remain separate evidence.

To get a signed estimate first, send `POST /v1/quotes/scoped` with the same model and cap, `operation: {"kind":"chat_batch","output":{"format":"json"}}`, and a workload containing `kind: "inference"`, `operation: "chat_batch"`, `units` (the sum above), `results` (row count), and `batch_order_sha256`. Compute the lowercase SHA-256 by concatenating each ID's one-byte length and ASCII bytes in submission order. Include the returned `quote_id` when submitting. A lower cap, changed input under the same idempotency key, or withdrawal of the pinned offer can prevent delivery. No alternate offers are scheduled after submission.

Poll the receipt's `status_url` and read `GET /v1/requests/{id}/result` in the original project and client scope. A delivered group has `result.inference.type: "chat_batch"` and `rows` in submission order. A successful row has `status: "succeeded"`, `text`, and `finish_reason`. Other rows have `status: "failed"` with a bounded `code`, `"canceled"`, or `"expired"`. Group success means TokenCraft verified and retained the result set. Consult each row for the individual outcome and `expires_at` for retention. The gateway allows up to 25 hours to poll accepted grouped work. The supplier's completion window is independent. A lost upstream acknowledgement follows the existing receipt reconciliation path. [OpenAI Batch connector setup](../plugins/providers/inference/openai-batch/README.md)

Use `InferenceInput::ChatBatch` and `InferenceResult::ChatBatch` in Rust, or `InferenceInput` and `InferenceResult` with `type: "chat_batch"` in TypeScript. These use the existing native inference and result client methods.

### Search reviewed public sources

Use `GET /v1/catalog/models/scoped?operation=web_search` and `GET /v1/catalog/models/{model}/offers` to find eligible offers in your project. Choose one exact `offer_id` and send `POST /v1/search` with an `Idempotency-Key`. TokenCraft applies the usual scope, data policy, and budget checks. The console workflow is under **Playground → Retrieval → Web search**.

```json
{
  "model": "reviewed-web-search",
  "offer_id": "exa-reviewed-search",
  "query": "How do researchers archive public data?",
  "max_results": 5,
  "include_domains": ["www.example.org"],
  "max_total_usd_nanos": 10000000
}
```

Queries accept up to 800 UTF-8 bytes of plain language. `max_results` defaults to five and accepts one to ten. `include_domains` and `exclude_domains` each accept up to 16 exact DNS names from the connector's reviewed list. Omitted inclusion begins with that full list. When supplied, inclusion must contain at least one name and cannot overlap exclusions. The connector rejects any filter outside its reviewed list before sending the search. The allowance is one `search_requests` unit. The receipt records the catalog estimate and reservation independently from any confirmed supplier charge. Exa's cost estimate is omitted from recorded supplier charges.

To review a signed estimate first, send `POST /v1/quotes/scoped?pinned_offer_id=<offer_id>` with the same model, any estimate cap and data requirements, `operation: {"kind":"web_search","output":{"format":"json"}}`, and `workload: {"kind":"inference","operation":"web_search","units":1,"results":5}` using the requested result count. Submit the returned `quote_id` to `POST /v1/inference` with the same `pinned_offer_id` and the query options nested in `input` with `type: "web_search"`. No alternate offer is scheduled for this operation.

Both routes return a durable request receipt. Poll its `status_url` and read `GET /v1/requests/{id}/result` with `requests:read` in the original account, project, and client scope. For explicit client attribution, use the same `X-TokenCraft-Client-Ref` on submit and receipt reads and the matching `client_ref` on the scoped quote. The retained `result.inference` has `type: "web_search"` and a `results` array. Each result contains an HTTPS `url`, an optional `title`, and up to three `highlights`. There may be fewer sources than requested because the connector drops invalid, duplicate, or out-of-policy results. Check `expires_at` for retention. Repeat the original submit with the same key and scope to recover its receipt after an interruption.

Use `submitWebSearch` and `webSearchResult` in TypeScript or `submit_web_search` and `web_search_result` in Rust and Python. [Exa connector setup](../plugins/providers/inference/exa-search/README.md)

### Fetch a cached public page

Use `GET /v1/catalog/models/scoped?operation=web_fetch` and `GET /v1/catalog/models/{model}/offers` to find a configured fetch offer in your project. Send one exact public HTTPS page URL with the reviewed offer and an `Idempotency-Key` to `POST /v1/web/fetch`. The URL accepts up to 2,048 UTF-8 bytes. The selected connector permits only its reviewed hostnames. URLs with credentials, an explicit port, queries, fragments, or IP addresses are rejected. The console flow is **Playground → Retrieval → Web fetch**. [OpenRouter Web Fetch](https://openrouter.ai/tool/web-fetch/)

```json
{
  "model": "reviewed-web-fetch",
  "offer_id": "exa-reviewed-fetch",
  "url": "https://www.example.org/guide",
  "max_total_usd_nanos": 10000000
}
```

The route uses one `fetch_requests` unit and the project's usual data policy and spending controls. For a signed estimate, send `POST /v1/quotes/scoped?pinned_offer_id=<offer_id>` with the same model, cap, and data requirements, `operation: {"kind":"web_fetch","output":{"format":"json"}}`, and `workload: {"kind":"inference","operation":"web_fetch","units":1,"results":1}`. Include the returned `quote_id` when submitting. The same operation is available through `POST /v1/inference` using `pinned_offer_id` and `input: {"type":"web_fetch","url":"https://www.example.org/guide"}`.

The endpoint returns a native request receipt. Poll its `status_url`, then read `GET /v1/requests/{id}/result` with `requests:read` under the original account, project, and client. `result.inference` contains `type: "web_fetch"` and a `page` object with `url`, `source: "cached"`, `text`, `truncated`, and optional `title`. Text is limited to 12 KiB of UTF-8 and displayed as plain text. `page: null` means the connector found no usable cached text for the exact URL. Cached content may be stale. Follow the result's `expires_at` and repeat the exact scoped submit and key to recover an admitted receipt after interruptions. [Exa connector setup](../plugins/providers/inference/exa-search/README.md#configure-cached-page-fetch)

Use `submitWebFetch` and `webFetchResult` in TypeScript or `submit_web_fetch` and `web_fetch_result` in Rust and Python.

### Embed text

Use `GET /v1/embeddings/models` to find models visible in your project. Send `POST /v1/embeddings` with one UTF-8 string or an array of one to 64 strings, up to 128 KiB of text in total. Set `dimensions` to request 1–4096 components from a model that supports the size. Omit it to use the upstream's default.

```json
{
  "model": "catalog-embeddings",
  "input": ["A guide to uploads.", "Rotate a project's API key."],
  "dimensions": 2,
  "encoding_format": "float"
}
```

The response lists vectors in input order with zero-based indices. Set `encoding_format` to `base64` for contiguous little-endian float32 values. Use `provider.only` with one provider or `provider.order` to set preferences within project policy. The `X-TokenCraft-Max-Cost-Nanos` header caps the estimate. Configured rates and reservations use the admitted UTF-8 byte count. When the connector reports valid input token counts, `usage.prompt_tokens` and `usage.total_tokens` include the provider evidence, including explicit zero.

Use a bearer key with `requests:submit` and `requests:read`. Send `Idempotency-Key` to recover the original admission and result within the native replay window. If the eight-second result wait expires, `504 inference_pending` includes `Location` and `TokenCraft-Request-Id`. Poll the native receipt or replay the same inference intent and key. The response encoding can change on replay. Use `POST /v1/inference` when you want an immediate queued receipt or a sealed quote.

### Rerank retrieval candidates

Send `POST /v1/rerank` with a project key that can submit and read requests. Use a configured rerank model, a text query, and one to 64 documents. A text document can be a string or an object with a `text` field. `top_n` selects how many documents to return and defaults to the number supplied. The query and document text share a 128 KiB UTF-8 budget.

```json
{
  "model": "catalog-reranker",
  "query": "Which document explains renewing a project key?",
  "documents": ["A guide to uploads.", { "text": "Rotate a project's API key." }],
  "top_n": 1
}
```

With a reviewed image reranker, submit `{"image":{"type":"upload","id":"asset_…"},"text":"Optional caption"}` as a document. Upload each PNG or JPEG through `POST /v1/assets` in the same project and client scope. The gateway accepts up to eight images, at most 2 MiB each and 4 MiB combined, within the selected offer's declared limits. Caption text shares the text budget. Image references must remain active until the provider send is authorized. Use `operation=rerank&features=rerank_images` to discover reviewed image offers, or use **Playground → Retrieval → Rerank** to attach files and review the quote. [OpenRouter multimodal reranking](https://openrouter.ai/docs/guides/evaluate-and-optimize/rag)

Results arrive in descending relevance order. Each item includes its original zero-based `index`, a `relevance_score` between zero and one, and the original document's text or upload reference with its optional caption. An out-of-range provider score returns `502 invalid_rerank_result`. Reservations meter every input position as one document, including each image. Check provider charge evidence on the receipt at `Location`.

Supply an `Idempotency-Key` to recover the original request. If the job is still running when the buffered wait ends, the gateway returns `504 inference_pending` with `TokenCraft-Request-Id` and `Location`. Poll the native receipt and result or replay the same compatible body and key. For a sealed quote or a session-based submission, use `POST /v1/quotes/scoped` followed by `POST /v1/inference`. For image quotes, set `operation.kind: "rerank"`, `operation.features: ["rerank_images"]`, and one `operation.assets` entry with `kind: "reference_image"` for each image document in document order. Set the workload's `units` to the total number of documents and `results` to the requested Top N.

The TypeScript SDK exposes `rerank` for both input forms. The Rust SDK exposes `rerank` for text and `rerank_multimodal` for scoped image documents. Both return the ranking and its native receipt.

## Maintain the reference

In a source checkout, update the handler contract and [re-export OpenAPI](api-contracts.md#review-and-export-a-contract-change) when changing a public wire shape. For a routed operation outside OpenAPI, update its handler-backed entry in `frontend/src/surfaces/marketing/api-source-reference.ts`. Model-request aliases reuse the native schemas in `api-reference-data.ts` in the same directory. Use `api-schema-notes.ts` for narrative and examples that clarify the generated contract.

### Operations with multiple assets

Use separate `operation.assets` entries for each input role. A masked image
edit might specify `source_image` and `mask`; a transition might specify
`first_frame` and `last_frame`. Each entry can reference a scoped upload or an
artifact slot from the same project and client. Quote candidates enforce
declared role counts, verified media types, per-input byte limits, and any
declared image sizes. One operation can stage up to 16 MiB of source bytes.

Use `GET /v1/requests/{id}/artifacts/{slot}/metadata` to read the type, byte length, checksum, and available image dimensions before referencing a result. It uses the same project and client scope as asset-based admission. Warm and retained artifacts use the same reference. A cold object may require storage retrieval before a new request can read it. Expired and removed artifacts are unavailable for new requests.

In private workflows, image steps accept optional `source_image` and `mask`
bindings, and video steps accept `first_frame` and `last_frame` bindings.
Bind each to a private workflow upload or a prior image step. The workflow
capabilities list reports the combinations a configured model accepts.

A private Text step can connect `reference_image`, `reference_audio`,
`reference_video`, and `document` when its model has a compatible text
offer. Connect a workflow upload or a prior step of the matching type.
A step can use one asset per role, up to 384 KiB per asset and 768 KiB in
total. The workflow resolves scoped artifacts server-side, and its child
request uses the same model routing and usage records as other chat requests.

When configured, use **Synthesize speech** and **Transcribe audio** in the
private workflow editor. The speech step takes a prompt and a voice ID
supported by its model and produces a WAV. Connect a speech result, an audio
tool result, or a private workflow audio upload to the transcription step.
Optionally specify a language. The configured transcription offer must
accept the source's media type and byte length, up to 3 MiB. Admission
meters the actual bytes and records the scoped source reference. Both steps
use the workflow's model routing, step spending caps, and request receipts.

### Read text from a private PDF in chat

Upload a digitally generated PDF to `POST /v1/assets` with `Content-Type: application/pdf` and the SHA-256 and length headers for the original bytes. Reference the returned asset ID with the exact account, project, and client scope used for upload.

```json
{
  "type": "asset",
  "asset": {
    "kind": "document",
    "source": { "type": "pdf_text", "id": "asset_01j00000000000000000000000" }
  }
}
```

Place this part in the user message's `content` array for Chat Completions, or in a user item in `input` for Responses. Use `text` parts for ordinary Chat Completions instructions and `input_text` parts for Responses. For a native request, include the same document reference in the scoped quote's `operation.assets` with operation `chat` and feature `text_output`. Give the native workload at least 4,104 input units for the PDF alone and room for additional messages and controls. Submit the returned quote input unchanged.

Local extraction allows one PDF per request, up to 384 KiB, eight pages, and 4,096 UTF-8 bytes of output. TokenCraft prices compatible requests using the same conservative input bound as ordinary chat text. Native quotes reserve the maximum extracted text input. The gateway applies the project's outbound user-text policy to the extracted text. The selected provider receives the extracted text as part of the user message. Content history retains the scoped source reference when input retention is enabled. An accepted replay uses its original receipt, even after the upload expires or is retired.

Use a PDF with a text layer. Unsupported or unreadable documents return `pdf_text_invalid`, PDFs with no text return `pdf_text_empty`, and oversized inputs or output return `pdf_text_limit`. The feature requires operator configuration. The API reports `pdf_text_disabled` when it is off, `pdf_text_unavailable` when the executable or deadline fails, and `pdf_text_busy` with a retry hint when local extraction slots are in use. For a provider that accepts binary PDFs, the existing `upload` source continues to select provider document input. [Configure local PDF extraction](provider-connectors.md#configure-local-pdf-text-extraction) · [OpenRouter PDF processing](https://openrouter.ai/blog/announcements/universal-pdf-support/)

### Read a scanned private PDF with local OCR

For an image-only PDF, upload the same private asset and explicitly set `source.type` to `pdf_ocr` in the document part or native quote. In **Playground → Extraction**, select **Local OCR (scanned PDF)** on the attached PDF. Local OCR recognizes English text with the configured local tools. The gateway sends the recognized user text through the project's normal outbound content policy and sends only text to the model. PDF upload permissions, quote budgeting, retention, and receipt replay follow the text-layer PDF flow.

Use at most one local PDF source per request, whether using OCR or the text layer. OCR accepts unencrypted PDFs up to 384 KiB and four pages, and returns at most 4,096 UTF-8 bytes. It uses the existing local PDF error codes. Poor scans may produce no readable text, and OCR output can lose table layout. TokenCraft runs OCR only for an explicit `pdf_ocr` selection. [Configure local OCR](provider-connectors.md#configure-local-pdf-ocr) · [OpenRouter PDF table extraction](https://openrouter.ai/blog/tutorials/extract-tables-from-pdf-llm/)
