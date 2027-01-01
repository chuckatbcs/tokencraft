# Run TokenCraft with your providers

The headless gateway owns project keys, catalog offers and quotes, routing, budgets, idempotency, durable request state, artifacts, usage, and outbound webhooks. Operators configure a catalog and choose the services that execute its offers. A connector owns the upstream API, model mapping, provider credentials, quota behavior, and translation to TokenCraft’s protocol.

## Attach an implementation

Start with the [provider directory](../plugins/providers/README.md) for fal, Kinovi, and OpenRouter, or choose a maintained plugin from the [compute catalog](../plugins/providers/compute/README.md).

Start with the [Rust example](setup.md) to exercise a complete request before configuring an upstream.

Use the [mapping guide](provider-mapping.md) to draft translations from provider docs, preview both directions, and apply a reviewed mapping inside your connector.

1. Implement the HTTP interface below, or run an OpenAI-compatible chat endpoint. The connector can run from its own repository, deploy independently, and translate to one or more upstream services.
2. Put offers in a file named by `TOKENCRAFT_CORE_CATALOG`. Copy the [image catalog](../examples/connector/catalog.json) and change the model, offer ID, pricing, and capabilities. Choose a lowercase provider ID, such as `my-provider`. Use `adapter: "connector_queue"`, a `local_binding` name, and the connector’s `upstream_model` alias. One provider can have several offers. Routing policies and dispatch controls use the configured provider ID.
3. Set `TOKENCRAFT_CONNECTORS` to a file like the [example binding registry](../examples/connector/bindings.json). Set each referenced `TOKENCRAFT_CONNECTOR_TOKEN_…` environment variable on the gateway and configure its matching bearer token on the connector. Use a per-binding service token. Keep the provider’s own API key in the connector’s deployment.
4. Apply the migrations with `admin-cli migrate`, then start `api-gateway` with the catalog and the same persistent `TOKENCRAFT_DEMO_PAYLOAD_KEY` across all API and worker replicas. Set a persistent session secret for the API role. For separate processes, set `TOKENCRAFT_PROCESS_ROLE` to `api` or `worker` and use matching catalog and binding configuration.

The development profile uses a loopback PostgreSQL connection and HTTP listener. Follow the [hosted deployment guide](deployment.md#run-behind-an-https-ingress) to run the same catalog and connector protocol with verified PostgreSQL TLS and a private listener behind HTTPS ingress. A connector origin may be HTTPS, or HTTP on a literal loopback IP for local sidecars. Domains, paths, and headers supplied by tenants never select that origin.

For text, configure an `openai_compatible_chat` offer and `TOKENCRAFT_LOCAL_CHAT_BINDINGS`. The gateway uses the existing OpenAI-compatible JSON and SSE transport. A separate service can translate requests to any upstream chat API and inject its own credentials. For a local binding, use `{"version":1,"bindings":[{"name":"chat","endpoint":"http://127.0.0.1:4022/v1/chat/completions","key_env":"TOKENCRAFT_LOCAL_CHAT_KEY_CHAT"}]}` and set the matching catalog offer’s `local_binding` to `chat`. Core chat uses token usage and operator-configured rates.

For a PNG-producing image offer, declare `output.backgrounds` with `transparent`, `opaque`, or both when the bound model supports those modes. The queued connector receives `output.background` as a typed setting. Upgrade gateway APIs, workers, and the connector before advertising the capability. TokenCraft verifies alpha values after decoding the PNG, and an artifact that violates the requested mode fails publication. Frame, audio, and text workloads have no background setting. [Image request format](api-schema.md#generate-and-edit-images)

Traced requests carry a gateway-generated `traceparent` header on queue operations and compatible chat calls. Authenticate the gateway with the service bearer token before using its trace context. A connector can attach local diagnostics to that parent. Keep the context at the connector boundary when calling a vendor. [Request diagnostics](request-diagnostics.md#follow-a-request-into-a-connector)

## Curate your own catalog

Your gateway loads the offers in your local `catalog.json`, including fully custom models. It can start and route entirely from that file and its bindings. Keep it in operator-controlled storage and review changes before deployment. You can add ArtCraft presets later using the same file as the import base.

ArtCraft can publish its plugin-backed model capabilities and supplier list prices to a public static registry. Your gateway's active offers, local model names, project access, and quote rates come from your deployment catalog and reviewed rate feed. Importing a preset requires a local binding and explicit local rates. You can operate the gateway offline from the ArtCraft registry, including when you run only custom models.

To run a custom image model, copy the [image catalog](../examples/connector/catalog.json) and set the local `model`, offer `id`, `provider`, and `local_binding`. Set `upstream_model` to the alias your connector accepts. Specify your aspect ratios and price in USD nanodollars per image. Several offers can use the same local model ID when they fulfill the same workload and you want TokenCraft to compare them.

For a model intended for one organization, give it a dedicated connection and add that connection to `connection_access` in the catalog. Replace the example account and project values with those returned by your gateway.

```json
{
  "connection_access": {
    "studio/connector_queue/studio-images": {
      "account": "YOUR_ACCOUNT_ID",
      "projects": ["YOUR_PROJECT_ID"]
    }
  }
}
```

The key joins the offer's provider, adapter, and binding name with slashes. The connection and all its offers are scoped to that account. Set `projects` to `null` to share the connection account-wide. Without a `connection_access` entry, the gateway exposes the offer in its public catalog. Check scoped discovery with a project key before using the model in a client. [Project model discovery](#find-models-within-a-project) · [Binding preflight](#check-catalog-bindings)

## Publish reviewed model benchmarks

Add `benchmark_snapshot` to the version 1 gateway catalog alongside `offers`. It shares the catalog’s review and 64 KiB file limit. Omit the field to publish no benchmark data. The following setting is a valid empty version 1 snapshot.

```json
{"benchmark_snapshot": {"version": 1, "series": []}}
```

Use a separate series for each publisher, task, metric, and measurement protocol that can be compared directly. Assign it a catalog-style `id` and record the `source`, `task`, `metric`, and `as_of` date in YYYY-MM-DD UTC. Source and metric labels take up to 96 UTF-8 bytes, and the task takes up to 160. Set `unit` to `score`, `percent`, `ratio`, `count`, `seconds`, `milliseconds`, or `tokens_per_second`. Set `direction` to `higher_is_better` or `lower_is_better` and define the inclusive range with `minimum` and `maximum`, with the minimum strictly below the maximum. A percent stays within 0–100, a ratio within 0–1, and other units have a magnitude limit of one billion. Only the general `score` unit permits negative values. Each value must be finite and in range. The optional `citation_url` is a reviewed HTTPS link without credentials and takes up to 1,024 bytes.

Each `scores` entry has a concrete catalog `model` ID and numeric `value`. Use each model at most once per series. Release aliases inherit the evidence for the exact model they currently resolve to. The catalog accepts up to 32 series and 512 scores, allows only dates through today, and rejects scores tied to missing models. Remove the affected rows when retiring a concrete model. Publish only operator-reviewed measurements with a clear source and evaluation task. The gateway performs no fetch or benchmark execution.

Upgrade catalog-reading API and worker binaries before adding the snapshot. Use `api-gateway catalog review --base catalog.json --candidate catalog.next.json` to inspect additions and verify the snapshot before rollout. Tenant provider edits export offer patches and preserve the reviewed benchmark snapshot when the operator applies them. [Read benchmark evidence](api-schema.md#compare-model-benchmarks) [OpenRouter benchmark API](https://openrouter.ai/docs/api/api-reference/benchmarks/list-benchmarks)

## Configure chat service tiers

Give each capacity tier its own `openai_compatible_chat` offer, binding, and token rates. Use the same public `model` for offers that serve the same model and give them distinct offer IDs. Set `service_tier` to `default`, `flex`, `priority`, or `ultrafast`. Existing offers without this field use `default`. All offers on a chat binding must use the same tier.

```json
{
  "id": "support-chat-flex",
  "provider": "self_hosted",
  "model": "support-chat",
  "adapter": "openai_compatible_chat",
  "local_binding": "support-flex",
  "upstream_model": "support-chat-v2",
  "service_tier": "flex",
  "pricing": {
    "kind": "text",
    "usd_nanos_per_1000_input_tokens": 100000,
    "usd_nanos_per_1000_output_tokens": 300000
  }
}
```

Point `support-flex` at the actual fleet or upstream service that fulfills the advertised tier. TokenCraft selects the configured binding and prices the workload with that offer's rates. Catalog bindings carry the service tier across approved fallbacks. Keep each tier on its intended binding through the request replay window. After a relabel, a worker rejects an earlier queued request whose admitted tier differs from the current catalog. Upgrade the API and workers before publishing a catalog with tier declarations. [Select a service tier](api-schema.md#select-a-service-tier)

## Configure chat reasoning efforts

Add the following property to an `openai_compatible_chat` catalog offer after verifying the bound upstream model accepts the listed values in its Chat Completions `reasoning_effort` parameter.

```json
{
  "reasoning": { "supported_efforts": ["low", "medium", "high"] }
}
```

List a nonempty set from `none`, `minimal`, `low`, `medium`, `high`, and `xhigh`. Include `none` only when the upstream model supports that explicit value. Each selected offer uses its configured rates and receives the requested effort unchanged with the admitted `max_completion_tokens` limit. Requests with no selected effort use the standard chat transport fields. Providers can report reasoning tokens in `completion_tokens_details.reasoning_tokens` as part of their completion token count. [Control reasoning effort](api-schema.md#control-reasoning-effort)

## Configure native reasoning token budgets

For a Gemini model and an OpenAI-compatible binding that accept a native thinking budget, declare the exact supported positive range on that individual catalog offer.

```json
{
  "reasoning": {
    "budget": {"dialect":"gemini_openai","min_tokens":128,"max_tokens":24576}
  }
}
```

Verify the configured model and endpoint accept that range before publishing it. Some Gemini models accept thinking levels instead of token budgets. The `gemini_openai` dialect sends the exact caller budget as `extra_body.google.thinking_config.thinking_budget`, sets `include_thoughts` to false, and sends the admitted total through `max_tokens`. `supported_efforts` may coexist with the budget when the upstream model also accepts effort. TokenCraft records valid reported token counts and keeps hidden reasoning out of results and traces. Publish budget declarations after upgrading API replicas and dispatch workers. [Gemini OpenAI compatibility](https://ai.google.dev/gemini-api/docs/openai#thinking) · [Gemini thinking models](https://ai.google.dev/gemini-api/docs/thinking) · [Set a reasoning token budget](api-schema.md#set-a-reasoning-token-budget)

Complete the coordinated migration 0160 cutover before publishing declarations. Keep declared effort support available while queued requests drain. A worker rejects a queued request when its saved effort is no longer supported by the active route. [Database cutover](deployment.md#cut-over-without-schema-overlap)

## Promote a model release alias

Add `model_aliases` to the version 1 catalog alongside `offers`. Each entry maps a stable request name to the `model` value on one or more reviewed offers for a concrete release.

```json
{
  "model_aliases": {
    "support-chat-latest": "support-chat-2026-12"
  }
}
```

Use catalog identifiers for the alias and target. A catalog can define up to 64 distinct aliases. Alias names must be different from concrete model names and reserved names such as `auto`. Each target must name a configured concrete model. The target's offers supply capabilities, prices, and project visibility.

To promote a release, add and check its offers and bindings, change the alias target, then roll the reviewed catalog to your API and worker replicas. The catalog revision changes with the mapping. Keep older concrete offers and bindings while their admitted requests drain. Use the concrete model name in clients that need to pin a release.

New requests use the promoted target. A replay with the original scope, idempotency key, and request intent resumes the existing receipt and its recorded version. Scoped quotes bind the release visible at quote time. Re-quote stale unsubmitted requests after promotion.

### Schedule model retirement

Upgrade the API and workers together before adding `model_retirements` to the reviewed version 1 catalog. Publish the same catalog to both process roles ahead of the cutoff.

```json
{
  "model_retirements": [
    {"model": "chat-2026-04", "retire_at": "2027-01-15T00:00:00Z", "replacement_model": "chat-2026-11"}
  ]
}
```

Each entry names a distinct concrete model already backed by a catalog offer and supplies an RFC 3339 timestamp. TokenCraft normalizes timestamps to UTC. An optional replacement must be a different concrete offer-backed model. If it also has a retirement, its deadline must be later. Promote any stable aliases explicitly if clients should use a different target. A replacement is a recommendation and never changes routing.

The gateway uses its UTC clock when it evaluates new quotes and provider submissions. Offers for the retired model and its remaining aliases leave discovery at the cutoff. Provider work already accepted continues through its existing status and reconciliation paths. Keep the retirement declaration and the model's offers and bindings while you want the schedule visible and earlier work to finish. To remove the old offer entirely, wait for accepted jobs to drain and remove obsolete aliases and the matching retirement entry in the same reviewed publication. Use [public catalog release history](#publish-public-catalog-release-history) for the later removal event.

### Publish public catalog release history

Apply migration 0167 and [reapply the runtime grants](deployment.md#roll-out-compatible-database-changes) before enabling history. Upgrade the API and workers before adding `public_release` to a catalog they load. Add the following field to a reviewed catalog that already defines its offers and, optionally, model aliases.

```json
{
  "public_release": {
    "channel": "main-catalog",
    "sequence": 1
  }
}
```

Keep the channel name stable across API replicas for that catalog. Give independent catalogs different channels and leave ordinary test catalogs unmarked. Increment the positive sequence for each publication. Before rollout, run `api-gateway catalog check-bindings --catalog ./catalog.next.json` with the matching binding configuration. If the catalog uses a reviewed rate feed, rebase it against the new catalog revision as part of the rollout.

Ready API replicas observe the catalog asynchronously. The first observed sequence establishes the baseline. Later sequences compare against the last observation. During a rolling deploy, older replicas retain their normal routing behavior and the recorded feed continues forward. Use a higher sequence for a deliberate rollback. Reusing the latest sequence with different public models or aliases leaves the published feed intact and produces a gateway warning.

Only model identifiers and exact alias transitions from the public catalog are recorded. Changes to prices and restricted connections do not publish model events. If an intermediate sequence never reaches a ready API, the feed compares the next observation with the latest preceding one. Operators can verify the recorded sequence on the Model releases page or with `GET /v1/catalog/releases`. [Read the public release feed](api-schema.md#read-public-catalog-releases)

## Configure zero-rated chat offers

On a compatible chat offer with text output, set `zero_rated: true` and set both text token rates to `0`. Use a direct operator-managed binding. Tenant-key, consumer-funded, compute-stack, and mock bindings are outside this router. Configure an explicit offer for each upstream route you intend to include.

The gateway reserves `zero-rated` as a virtual model name. Rename any existing concrete model or release alias that uses that name before upgrading.

TokenCraft uses its reviewed rates to estimate and reserve zero nano-USD. Review supplier terms before enabling an offer. Supplier-reported costs remain separate and may be nonzero. Published feed rates must remain current for an offer to stay eligible. The worker rechecks the offer and verified binding before sending any admitted request.

Upgrade API and worker binaries before publishing `zero_rated` in the catalog. Validate with `api-gateway catalog check-bindings`, then roll the catalog to API and worker processes together. [Zero-rated chat API](api-schema.md#route-chat-with-zero-catalog-rates)

## Configure Auto Code chat offers

Add `"coding_priority": 10` to a compatible chat offer with text pricing and text output after reviewing that binding for coding requests. Use an integer from 1 through 100. Lower values express a stronger preference. Review each provider binding separately when several offers serve the same model. Removing the field withdraws the offer from Auto Code.

To support an optional coding score floor, mark a reviewed `benchmark_snapshot` series with `"coding_quality": true`. Use `unit: "percent"`, `direction: "higher_is_better"`, a 0–100 scale, an HTTPS citation, and scores with up to two decimal places for exact catalog models. Scores qualify for routing for 90 days from their recorded UTC observation date. Other benchmark series remain available for comparison. Upgrade the API and all workers before publishing this marker or admitting requests with a benchmark floor.

The gateway reserves `auto-code` as a virtual model name. Rename any existing concrete model or release alias using that name before upgrading. Use a concrete model to pin a release or supply a model chain.

Upgrade API and worker binaries before publishing `coding_priority`. Validate the catalog with `api-gateway catalog check-bindings` and roll it to API and worker processes together. Before sending queued work, the worker checks the offer’s current declaration, binding, and price against the admitted estimate. Withdrawing the declaration or raising the estimate can stop a queued request before provider acceptance. [Auto Code chat API](api-schema.md#route-coding-requests-within-an-estimate-cap)

## Declare provider prompt cache key support

After verifying the exact upstream Chat Completions binding accepts `prompt_cache_key`, add `"prompt_cache_key"` to its explicit chat capability’s `features` list. Keep its other verified input and output declarations. A plain-text offer can use this capability.

```json
{
  "kind": "chat",
  "features": ["text_output", "prompt_cache_key"],
  "output": {"formats": ["json"]}
}
```

This declaration is accepted only on `openai_compatible_chat` offers. The outbound request carries a scoped opaque key and uses the provider’s normal retention settings. Run `api-gateway catalog check-bindings` and deploy updated API and worker binaries before publishing the capability. Review each fallback binding separately and preserve the declaration while queued grouped requests drain. [Compatible prompt cache grouping](api-schema.md#group-compatible-requests-for-provider-prompt-caching)

## Record prompt-cache rates

After reviewing the supplier's billing terms for an exact compatible chat offer, add `prompt_cache_rates` alongside its `pricing`. Record the uncached input rate and one or both cache-specific rates in nano-USD per 1,000 tokens.

```json
{
  "prompt_cache_rates": {
    "usd_nanos_per_1000_input_tokens": 10000,
    "usd_nanos_per_1000_cached_input_tokens": 2000,
    "usd_nanos_per_1000_cache_write_tokens": 15000
  }
}
```

The read rate can be at most the uncached rate. The write rate can equal or exceed the uncached rate. Declare a write premium only when the connector reports write tokens as a subset of all input tokens and the reviewed tariff applies to those writes. Quotes snapshot the rate review when its uncached rate matches the effective offer rate. Review the cache rates again when the underlying supplier price changes. [Cache-cost evidence](api-schema.md#estimate-the-cost-effect-of-provider-prompt-caching)

## Declare advanced chat sampling

For a reviewed `openai_compatible_chat` binding, add the verified controls to the explicit chat capability's `features`. Available declarations are `frequency_penalty`, `presence_penalty`, and `seed`. Declare each per offer after verifying that the upstream honors the requested values, including explicit zero. List every supported control together with the offer's existing features. TokenCraft excludes offers missing any requested control at admission and when evaluating fallbacks. Upgrade API and worker binaries before publishing the new declarations. Validate the catalog with `api-gateway catalog check-bindings`, and keep the declarations on both API and worker catalogs while queued requests drain. [Chat sampling API](api-schema.md#set-advanced-chat-sampling)

## Declare token log probability support

Add `logprobs` to the explicit chat capability's `features` on a reviewed `openai_compatible_chat` offer that returns OpenAI-shaped `choices[].logprobs.content` for generated text. Add `top_logprobs` alongside it only after verifying the binding honors the alternative-count setting. Verify buffered and streaming behavior on the exact upstream model and binding, including the model name in the response. Upgrade API and worker binaries before publishing the capabilities and use `api-gateway catalog check-bindings` to validate the catalog. [Token log probabilities API](api-schema.md#return-token-log-probabilities)

## Declare chat token limits

Add `chat_limits` to an offer with text pricing when its binding has a documented context or completion limit. For example, an offer can include the following fields.

```json
{
  "chat_limits": {
    "context_length": 32768,
    "max_completion_tokens": 4096
  }
}
```

Declare either limit or both. Use positive integers and keep the completion limit at or below the total context length when both are declared. Leave out `chat_limits` when neither supplier limit is known. Limits apply to the individual offer, so bindings for the same model can publish different values.

Quote and admission compare the input budget plus the requested completion budget to `context_length`. They also compare the requested completion budget to `max_completion_tokens` on its own. Compatible requests use TokenCraft’s conservative input bound, including text, message overhead, tool definitions, output schemas, and supported media. Native quotes use the supplied text workload bounds. The gateway preserves the submitted input and completion budget.

Check the declared limits in the project offer catalog and the results of a scoped quote. Upgrade API and worker binaries to a release that supports `chat_limits` before publishing a catalog with the new fields. Review the config with `api-gateway catalog check-bindings` and roll it to API and worker processes together. Before sending queued work, the worker uses the current offer’s limits and the recorded workload. Tightening limits can prevent a previously admitted request from reaching a provider. [Project model discovery](#find-models-within-a-project)

## Declare chat quantization

Add a single operator-reviewed `quantization` to a direct `openai_compatible_chat` offer when the exact binding and upstream model have a documented execution precision. Supported values are `int4`, `int8`, `fp4`, `mxfp4`, `nvfp4`, `fp6`, `fp8`, `mxfp8`, `fp16`, `bf16`, and `fp32`. Omit the field when the execution precision is unknown. Multiple offers declaring a precision for the same binding and upstream model must agree.

Run `api-gateway catalog check-bindings` against the reviewed catalog and rollout bundle. Upgrade API and worker binaries before publishing the field. The binding preflight requires a direct endpoint. Pools that select dynamically among compute targets require separate direct offers to publish quantization. Catalog declarations are operator evidence about the upstream deployment. On a filtered request, the gateway verifies the current declaration and exact binding before sending the stored input. [Compatible chat routing controls](api-schema.md#route-a-compatible-chat-request)

## Prepare offers from the ArtCraft catalog

Use the [version 1 JSON snapshot in Core](../catalog/artcraft-v1.json) or download `/catalog/artcraft-v1.json` from the built console. Choose the reference offers you want and prepare a selection file. Copy the snapshot's revision and use the names of your local connector bindings. The sample rates here illustrate operator pricing.

```json
{
  "version": 1,
  "reference_revision": "2026-11-26T09:38:37Z",
  "offers": [
    {
      "reference": "fal_sample",
      "binding": "my-fal",
      "rates": { "usd_nanos_per_image": 30000000 }
    },
    {
      "reference": "openrouter_gpt_41_mini",
      "binding": "my-openrouter",
      "model": "studio_chat",
      "rates": {
        "usd_nanos_per_1000_input_tokens": 400000,
        "usd_nanos_per_1000_output_tokens": 1600000
      }
    }
  ]
}
```

```sh
api-gateway catalog prepare --reference artcraft-v1.json --selection selection.json \
  --base catalog.json > catalog.next.json
```

Omit `--base` to create a new catalog. The command writes the validated catalog to stdout. Choose a separate output path and point `TOKENCRAFT_CORE_CATALOG` at the reviewed file when ready. Use an optional `reference_sha256` field to pin the exact bytes of the saved snapshot. Use `id` and `model` to choose local names. Give each new offer a distinct local ID. Each ArtCraft revision label identifies one exact snapshot across the catalog's retained and imported offers. Publish changed snapshot bytes under a fresh revision before importing them.

Set explicit USD nanodollar rates in the gateway's billing units. Image offers use `usd_nanos_per_image`, video and audio use `usd_nanos_per_second`, 3D uses `usd_nanos_per_mesh`, and chat uses both rates per 1,000 tokens. Supplier list prices stay in the reference snapshot with their original terms. A supplier may charge per megapixel, per generation, or in credits. Use an operator rate that accounts for the actual provider contract.

The prepared file includes each selected plugin's upstream model and supported capabilities. Supply the separate queue or chat binding named in the selection when deploying. Configure the OpenRouter plugin's model allowlist for the upstream model. The import command runs against local files and requires neither the database nor provider access.

Use the plugin's binding example to add each selected alias to your queue or chat registry. Review the endpoints and the environment variable names used for credentials. Check the merged files before starting the gateway. [Binding preflight](#check-catalog-bindings) · [Profile setup](setup.md#start-with-a-reviewed-catalog)

Imported offers include an `artcraft_reference` with the original offer ID, catalog revision, and snapshot SHA-256. When import verifies a signature, it also records the publisher key's SHA-256. The native quote includes this record on the candidate, and the admitted request retains it even if the gateway catalog later changes. This identifies the source preset. The estimate uses your configured rate or a reviewed rate feed, whose source and validity window appear separately as `rate_evidence`.

### Declare upstream training use

Review the operator configuration and terms for the exact upstream binding, including any downstream aggregator. Add `"training_use": "not_allowed"` inside the offer’s `data_handling` object only when inputs and outputs are both excluded from model training across the full route. Use `"allowed"` when the declaration permits training. Leave it omitted when the evidence is unknown. Region and retention declarations are independent fields, and a training-use declaration can stand on its own.

Upgrade API and worker binaries before publishing catalog declarations or enabling no-training policies. Older workers reject routing policies or admitted dispatch requirements containing the unknown field and stop before sending request data. Validate the candidate catalog with `api-gateway catalog check-bindings`, publish it across API and worker replicas, and verify the scoped provider directory before turning on the requirement. [Provider data handling API](api-schema.md#provider-data-handling)

### Declare upstream retention purpose

Review the purpose and duration of positive retention for the exact binding and its full upstream path. For example, the following declaration records a five-minute retention bound for abuse prevention and explicitly excludes training.

```json
{
  "retention_seconds": 300,
  "retention_purpose": "abuse_prevention_only",
  "training_use": "not_allowed"
}
```

An abuse-prevention-only declaration requires both a positive duration and explicit training exclusion. Use `"general_purpose"` with a positive duration when reviewed retention includes other uses. Declare zero retention with `"retention_seconds": 0` and omit `retention_purpose`. Positive retention with an omitted purpose remains unknown. Review training use independently for zero-retention offers.

Upgrade API and worker replicas before publishing these declarations or enabling the purpose requirement. Check bindings and confirm that the expected declarations appear in the scoped provider directory. Changing these declarations changes routing eligibility. The provider's actual collection and retention controls remain its responsibility. [Provider data handling API](api-schema.md#provider-data-handling)

### Record dated provider assurance

For an exact offer, record the fields the operator reviewed across the full configured upstream path in `data_handling.assurance`. List one or more existing declarations using `processing_regions`, `retention`, and `training`. A retention review covers the duration and any declared retention purpose. The source link can point to the applicable provider documentation or a review record intended for everyone with access to the offer. The gateway stores the reference without making a network request.

```json
{
  "processing_regions": ["eu-west"],
  "retention_seconds": 0,
  "training_use": "not_allowed",
  "assurance": {
    "reviewed_on": "2026-12-04",
    "expires_on": "2027-03-04",
    "reviewed_fields": ["processing_regions", "retention", "training"],
    "evidence_url": "https://provider.example.test/reviews/inference-data-handling"
  }
}
```

Use UTC calendar dates. The review starts on `reviewed_on` and expires at the start of `expires_on`, at most 366 days later. Use an HTTPS DNS URL without credentials, an explicit port, a query, or a fragment. Set `withdrawn: true` or remove the review if its evidence no longer supports the declaration. Review the offer again when its binding, data policy, or downstream path changes.

Upgrade APIs and workers before publishing assurance records or enabling a current-assurance requirement. Check the candidate catalog with `api-gateway catalog check-bindings` and verify the scoped provider directory after publication. The gate uses the offer record visible to the dispatching worker, so publish withdrawals to every active replica. Existing receipts preserve the original evidence and enforce fresh data policy on a new send. [Provider data handling API](api-schema.md#provider-data-handling) · [OpenRouter provider assurance practices](https://openrouter.ai/blog/announcements/data-processing-incidents-on-inference-providers/)

### Configure local PDF text extraction

Install a maintained Poppler `pdftotext` from your deployment's trusted system packages. Set `TOKENCRAFT_PDFTOTEXT_PATH` to its absolute executable path on each API or combined gateway that handles chat admission. Leave the setting unset to keep extraction off. Deploy the API and workers together before using the new `pdf_text` source in requests.

The gateway invokes the executable directly with the PDF on standard input and reads bounded UTF-8 text from standard output. It discards converter diagnostics, clears the child environment, limits each process to two concurrent conversions, and gives each conversion four seconds. The operator-selected executable must implement Poppler's text, page selection, and form-feed output convention. For isolated deployments, this path can point to the operator's approved sandbox launcher for that same executable. A successful extraction uses the existing private chat admission and provider dispatch policy. It requires only a text-capable offer. [Private PDF request format](api-schema.md#read-text-from-a-private-pdf-in-chat) · [Poppler pdftotext manual](https://manpages.debian.org/trixie/poppler-utils/pdftotext.1.en.html)

### Configure local PDF OCR

Install maintained Poppler utilities, Tesseract, and its English language data from trusted packages. Set `TOKENCRAFT_PDF_OCR_PDFINFO_PATH`, `TOKENCRAFT_PDF_OCR_PDFTOCAIRO_PATH`, and `TOKENCRAFT_PDF_OCR_TESSERACT_PATH` together to absolute executable paths. If the installed Tesseract needs an explicit language data path, set `TOKENCRAFT_PDF_OCR_TESSDATA_DIR` to the absolute directory containing `eng.traineddata`. Leave these settings unset to disable OCR. Deploy compatible API and worker binaries before accepting `pdf_ocr` requests.

The gateway checks page count with `pdfinfo`, rasterizes one grayscale page at a time with `pdftocairo`, and reads English UTF-8 text from Tesseract. It passes the input and intermediate page images only through local pipes, discards stderr, clears the child environment, and uses one OCR slot per API process. The entire job has a ten-second deadline. A page is bounded to 1,600 pixels per edge and a 3 MiB raster. Use the deployment's normal process isolation for untrusted file parsers. The gateway accepts the same CLI conventions from approved sandbox launchers. [Poppler rasterizer](https://manpages.debian.org/testing/poppler-utils/pdftocairo.1.en.html) · [Tesseract CLI](https://tesseract-ocr.github.io/tessdoc/Command-Line-Usage) · [Private OCR request format](api-schema.md#read-a-scanned-private-pdf-with-local-ocr)

### Check catalog bindings

Run the binding preflight with the reviewed candidate and the same binding files and service credential environment you plan to deploy. Set only the file variables that apply to your catalog.

```sh
TOKENCRAFT_CONNECTORS=./connector-bindings.json \
TOKENCRAFT_LOCAL_CHAT_BINDINGS=./chat-bindings.json \
  api-gateway catalog check-bindings --catalog ./catalog.next.json
```

The command uses the gateway's catalog and binding loaders. It checks that every queue and chat offer resolves to a configured binding, validates service credential formats and endpoint rules, and checks compute placement against offer policy. It exits nonzero on invalid configuration. The JSON report gives the binding-pinned catalog revision before rate feeds apply, local offer assignments, and whether each binding uses tenant keys. It omits endpoint URLs and credential values. The preflight accesses local configuration only. Submit a test request to confirm provider connectivity. Use the rollout check to protect outstanding work. [Connector rollout](deployment.md#check-a-connector-rollout)

### Review model authors and families

Add optional model metadata at the root of a reviewed version 1 catalog. Use the concrete catalog model ID as the key.

```json
{
  "model_metadata": {
    "studio-chat-2026": { "author": "studio-labs", "family": "studio-text" }
  }
}
```

Use lowercase identifiers of 1 to 64 letters, digits, and single hyphen separators. Include either declaration or both after review. The gateway derives release-alias metadata from its current concrete target. Keep this map with your reviewed base catalog when applying a provider preview patch. Upgrade API and workers before publishing the new catalog fields, then run `api-gateway catalog check-bindings` with the same catalog and binding configuration. [Model metadata filters](api-schema.md#discover-models-by-author-and-family)

### Find models within a project

`GET /v1/catalog/models` lists public model IDs and capabilities. `GET /v1/catalog/models/scoped` adds the custom offers shared with the caller's project and groups capabilities after applying its provider allowlists and connection exclusions. Sessions supply `account_id` and optionally `project_id`. Project API keys use their own scope and require `requests:submit`. The scoped response is private and cannot be stored by a cache.

Use `GET /v1/catalog/models/scoped` to populate an application's model picker, then `POST /v1/quotes/scoped` to validate a specific workload, check connector availability, and compare current rates. Public model reviews are available for models in the public catalog.

The public and scoped model lists and `GET /v1/models` support `q` for case-insensitive alias search, `provider` for an exact provider ID, and `operation` for a named capability such as `text_to_image`. Use comma-separated `input_modalities` and `features` to require all listed inputs and features together. Use `output_modalities` to match any listed output. Inputs include `text`, `image`, `audio`, `video`, and `file`. Outputs include `text`, `image`, `audio`, `video`, `mesh`, `embeddings`, and `rerank`. For example, `GET /v1/catalog/models/scoped?operation=chat&input_modalities=text,image&output_modalities=text&features=tool_calls` requires the requested combination on a single visible offer and operation. By default, the compatible list returns every project-visible model in model ID order.

Use `context` and `min_completion_tokens` to require declared chat capacity on the same offer. `supported_parameters` accepts comma-separated declarations such as `tools`, `response_format`, and `reasoning_effort`. A matching offer satisfies the entire filter combination. Add `sort=context-high-to-low` to rank by the largest declared context among matching offers. Models without context evidence sort last, and model ID breaks ties. Use `limit` from 1 to 1000 and `offset` to page over the filtered model rows. Paginated results include `total_count`.

The compatible response includes the modalities and operations found across matching offers. Each entry in `chat_offers` includes its provider, offer ID, service tier, and any declared chat limits and parameters. Top-level token limits appear when all matching compatible chat offers declare the same value. The top-level parameter list contains their shared declared parameters. Follow `links.offers` for the scoped offer catalog and pricing.

The `quantizations` query accepts a comma-separated list of allowed precisions. It matches only declared compatible chat offers and composes with the other filters on the same offer.

Read `GET /v1/catalog/models/{model}/offers` with the same project credentials to inspect the offers behind an alias. In the project Playground, open **Provider offers** below the model picker. Inspect declared data handling, operation limits, configured unit rates, and rate validity. Fixture execution and consumer funding requirements are marked separately. A scoped quote evaluates workload constraints and live availability.

Use a shared local model ID for equivalent offers when you want TokenCraft to compare providers. For example, a local five-second video model can have separate fal and Kinovi offers. Each offer keeps its own upstream model, binding, capabilities, and price. The scoped quote includes the estimates and the selected offer. By default it selects the lowest priced eligible offer. Request and account preferences can change the order within the project's limits. [Routing policy](deployment.md#routing-policy-precedence)

Compare starts image requests with an aspect ratio from the model's scoped catalog and video requests with the selected preset's ratio. Choose a catalog suggestion or type a custom ratio. Ratio matching uses the project policy by default, and the quote shows the applied ratio for each eligible offer.

If one project key serves several customers, include the same opaque `client_ref` when quoting and submitting. Filter subsequent request and usage reads by that reference. Issue a client-pinned key when a caller should only be able to read or submit for one client. [Request diagnostics](request-diagnostics.md)

### Adopt a new preset revision

Use the existing local offer ID, its recorded `artcraft_reference.sha256`, and the new snapshot's revision and SHA-256 in the selection file.

```json
{
  "version": 1,
  "reference_revision": "2026-11-26T23:00:00Z",
  "reference_sha256": "REPLACE_WITH_NEW_SNAPSHOT_SHA256",
  "offers": [
    {
      "id": "studio_image_fal",
      "reference": "fal_sample",
      "update_from_sha256": "REPLACE_WITH_INSTALLED_SNAPSHOT_SHA256"
    }
  ]
}
```

```sh
api-gateway catalog prepare --base catalog.json --selection update.json \
  --bundle artcraft.next.bundle.json --public-key artcraft-public.der > catalog.next.json
```

The resulting offer retains its local IDs, bindings, rates, configured capabilities, and data policy. The new preset must cover those capabilities on the same provider, adapter, and upstream model. Any contract change requires an operator to review the local configuration before adoption. A selection containing only updates can be reapplied safely. A previously verified import requires a verified update. To rotate the signing key, pin the new fingerprint in `reference_public_key_sha256` and supply the matching trusted key.

### Compare catalogs before deployment

```sh
api-gateway catalog review --base catalog.json --candidate catalog.next.json
```

The version 1 JSON report includes both normalized catalog file revisions and the exact before and after values. Change paths use local offer IDs. A price change may appear at `["offers", "studio_image_fal", "pricing", "usd_nanos_per_image"]`. Each value uses the gateway's configured billing units. An added or removed entry appears at its offer path with one side present.

For a deployment that only adopts ArtCraft presets, add `--require-preset-only`. The command succeeds for an unchanged catalog or changes to the revision, checksum, and signer of an existing preset. It exits with an error when the candidate also changes a local offer, price, binding, or shared setting. Use `catalog prepare` first to verify the chosen snapshot and compatibility.

If you deploy a rate feed, use `catalog rebase-rate-feed` to prepare the matching candidate feed from the current one. [Rate feed deployment](deployment.md#carry-reviewed-rates-into-a-preset-update)

### Verify a signed ArtCraft catalog

Get the publisher's Ed25519 public key through a channel you already trust. Use its SubjectPublicKeyInfo DER file with a downloaded catalog and detached signature.

```sh
api-gateway catalog verify-reference --reference artcraft-v1.json \
  --signature artcraft-v1.signature.json --public-key artcraft-public.der
```

The report includes `reference_revision`, `reference_sha256`, and `public_key_sha256`. To verify on every import, pass the same `--signature` and `--public-key` arguments to `catalog prepare`. Set `reference_public_key_sha256` in the selection file to require that exact verified key. Keep `reference_revision` and, when you need to pin exact bytes, `reference_sha256` in the selection. Retain the catalog, signature, and verification report with the reviewed operator change.

### Sign a reference catalog for publication

Keep the reference snapshot in [Core's catalog directory](../catalog/artcraft-v1.json). Review supplier prices and billing terms before releasing a new revision. Check the snapshot against the versioned catalog examples from the provider plugin releases you plan to support. The check uses the same catalog parser as the gateway and matches each preset by provider, adapter, upstream model, and capabilities. It also validates the public price fields. The JSON report records the exact snapshot and plugin catalog hashes. An offer can have an empty rate list when pricing is unconfirmed.

```sh
api-gateway catalog check-reference --reference artcraft-v1.json \
  --plugin-catalog fal.catalog.json \
  --plugin-catalog kinovi.catalog.json \
  --plugin-catalog openrouter.catalog.json
```

Use a dedicated Ed25519 signing key on the publisher's trusted machine. OpenSSL can produce the unencrypted PKCS#8 DER key and its corresponding public file.

```sh
umask 077
openssl genpkey -algorithm ED25519 -outform DER -out catalog-signing.der
openssl pkey -inform DER -in catalog-signing.der -pubout -outform DER -out artcraft-public.der
api-gateway catalog sign-reference --reference artcraft-v1.json \
  --plugin-catalog fal.catalog.json \
  --plugin-catalog kinovi.catalog.json \
  --plugin-catalog openrouter.catalog.json \
  --private-key catalog-signing.der > artcraft-v1.signature.json
```

Including the plugin catalogs repeats the publication checks on the bytes being signed. Keep the report with the release. The check reads local files. Verify provider pricing and test each plugin separately before signing.

Publish the exact catalog bytes and matching signature together. Use the catalog SHA-256 in each immutable release path and retain earlier pairs for pinned consumers. Distribute the trusted public key separately from the download pair and keep the private key on the signing machine. Consumers updating a pinned key must obtain and verify the new key through their trusted channel.

The version 1 signature file stores the Ed25519 signature in hexadecimal. The signed message is the ASCII string `TokenCraft ArtCraft reference catalog v1`, one newline byte, then the unmodified JSON bytes. `public_key_sha256` hashes the DER public key file. The signed reference identifies the published offer definitions. The operator still chooses its local bindings and routing prices. [Ed25519 key encoding](https://www.rfc-editor.org/rfc/rfc8410.html)

### Distribute a pinned catalog bundle

Stage a reviewed snapshot and its detached signature in the local directory you plan to serve at `/releases/`. Supply the versioned catalog examples for the provider plugins you intend to support. Staging verifies the signature and checks the public pricing fields and plugin coverage before writing any files.

```sh
api-gateway catalog stage-reference --reference artcraft-v1.json \
  --signature artcraft-v1.signature.json --public-key artcraft-public.der \
  --plugin-catalog fal.catalog.json --plugin-catalog kinovi.catalog.json \
  --plugin-catalog openrouter.catalog.json \
  --directory releases
```

The JSON report includes `catalog_path` for the public JSON at `<reference_sha256>/catalog.json`, `release_path` for the signed bundle at `<reference_sha256>/<public_key_sha256>.json`, and `current_path` for discovery at `current/<public_key_sha256>.json`. The report's `plugin_coverage` gives the exact plugin catalog hash that backs each published offer. The command updates the current bundle after checking both immutable files. Keep earlier immutable files available for pinned consumers.

Use a new revision label whenever the snapshot bytes change. Staging records each label's checksum in the registry's `revisions/` directory and rejects conflicts before it changes the current bundle. Keep that directory with your staging files. On the first run against an earlier staging directory, the command checks the existing immutable catalogs for conflicts before recording the index. The same snapshot can be staged again or signed by a rotated publisher key.

Publish the immutable files before updating current paths on the static host. Serve the JSON without authentication and configure current bundle paths to revalidate on fetch. Each signing key has its own current bundle. Clients that need signature verification can fetch the bundle using their trusted key.

A reference snapshot supports up to 4,096 offers and 4 MiB of JSON. Signed transport bundles support up to 6 MiB. An operator can use a large reference to select a few entries. The active gateway file supports up to 64 offers and 64 KiB, including any custom entries the operator retains.

Fetch the registry's current snapshot with the publisher key you already trust. Review the verified revision and checksum before selecting the offers to adopt. For a registry using a private certificate authority, pass its root PEM with `--ca`.

```sh
api-gateway catalog fetch-reference --registry https://catalog.example.com/releases/ \
  --current --public-key artcraft-public.der > artcraft.bundle.json
api-gateway catalog verify-reference --bundle artcraft.bundle.json --public-key artcraft-public.der
```

Use the verified checksum to fetch the same immutable revision again. Put that revision and checksum in your selection file.

```sh
api-gateway catalog fetch-reference --registry https://catalog.example.com/releases/ \
  --sha256 "$REFERENCE_SHA256" --public-key artcraft-public.der > artcraft.bundle.json
api-gateway catalog prepare --bundle artcraft.bundle.json --public-key artcraft-public.der \
  --selection selection.json --base catalog.json > catalog.next.json
```

Both fetch modes verify the signature with the supplied key. The pinned mode also checks the requested snapshot hash. `prepare` verifies the saved bundle again and honors the selection's revision and key pins. The `reference_base64` field preserves the signed JSON byte for byte. Use `pack-reference` to produce an individual bundle for offline distribution.

CI rehearses this flow with a temporary publisher key and a loopback HTTPS registry. Run the same check from the repository root with `python3 -B scripts/smoke_reference_catalog.py target/debug/api-gateway`. It verifies plugin coverage, pinned access to an older release, and preset updates that preserve the operator's local offers, bindings, and prices.

### Update the reference snapshot

Use the file at `catalog_path` in the checked release staging directory as the browser download. If you only have the bundle, recover the same bytes with the trusted publisher key and the immutable bundle path from `stage-reference`.

```sh
api-gateway catalog verify-reference --bundle "$IMMUTABLE_BUNDLE" \
  --public-key artcraft-public.der --emit-catalog > artcraft-v1.next.json
```

Use the verified JSON as the release's `catalog/artcraft-v1.json`. The console build serves that file byte for byte at `/catalog/artcraft-v1.json`. CI checks the catalog's plugin coverage and compares it with the console build's output. Publication checks reject extra catalog, offer, and billing fields. The signed bundle and the browser download share one revision and checksum. Use the gateway's quote API to compare active offers and rates for a specific workload.

## Apply a provider review bundle

A gateway administrator can use **Dashboard → Providers** to prepare a plugin or custom connection and choose all or selected projects. For a custom connection, enter a **Provider ID** to group its offers, dispatch settings, requests, and usage under a stable identifier. Use 1–64 lowercase letters, digits, underscores, or hyphens, starting with a letter. Leave the field blank to use `self_hosted`. The console exports a patch with the changed offers and the initial organization and project access. Apply the bundle against the reviewed catalog file.

```sh
api-gateway catalog apply-provider-patch \
  --base /path/to/current-catalog.json \
  --bundle /path/to/provider-change.json > /path/to/candidate-catalog.json
```

The command verifies the base and proposed file revisions and writes the merged catalog to stdout. Set up the matching connector binding and its environment secret before deploying the candidate. Scoped quotes include connections shared with the project. Submit-authorized callers can also list project-visible model and provider IDs with `GET /v1/catalog/models/scoped`. The Compare page uses that list for request-level provider priority. Organization admins can review sharing in the provider inventory. A project can exclude a shared connection under **Project Settings → Provider exclusions**. Both provider allowlists continue to apply.

## Accept organization and project keys for chat

Use a separate direct chat binding for tenant-supplied keys. Set `tenant_keys: true` and supply a `revision` in the binding registry. Use an independent service bearer token of at least 32 characters in the variable named by `key_env`. The token authenticates TokenCraft to the connector. Use a loopback address for a same-host sidecar or an HTTPS endpoint on the private network for a remote connector.

```json
{
  "version": 1,
  "bindings": [{
    "name": "openrouter-tenant",
    "endpoint": "http://127.0.0.1:4022/v1/chat/completions",
    "key_env": "TOKENCRAFT_LOCAL_CHAT_KEY_OPENROUTER",
    "tenant_keys": true,
    "revision": "v1"
  }]
}
```

Set the catalog offer’s `local_binding` to that name. Generate a separate key with `openssl rand -hex 32` and set `TOKENCRAFT_PROVIDER_CREDENTIAL_KEY` on the API and workers. Back it up alongside the database. The gateway encrypts provider credentials and exposes only metadata. Use `GET /v1/provider-credentials/{binding}?account_id=…` as an organization admin. Add `project_id=…` to inspect or edit one project. The same path accepts `PUT` with `{"expected_version":0,"key":"<upstream key>"}` for a first key. Send the latest version on subsequent writes. Revoke a version with `DELETE /v1/provider-credentials/{binding}/{version}` and the same query.

Organizations manage credentials for the connections visible to their account. A project can add a key or view an inherited default while the connection is shared and enabled for that project. An administrator can still revoke a previously stored version in its original scope after the connection's access changes.

In the console, expand **Provider credentials** under **Providers** for an organization default, or open **Project Settings → Provider exclusions** for a project override. Choose the binding and credential scope. Enter a key to save or rotate it. The panel shows key versions and states and asks for confirmation before revocation.

Use **Model access on save** to constrain the new credential version to exact catalog model IDs for that binding. The project can inherit the organization credential and its list. An explicit project key has its own model access. Each criterion applies after alias resolution, so moving an alias cannot take the credential to a different model outside its list.

The provider credential PUT accepts an optional `allowed_models` array of one to 64 distinct, concrete model IDs. Omitting it on save preserves the current or inherited allowance. Send `null` to explicitly allow all models for the binding. To inherit the organization default, send `"inherit": true` and omit the model list. Credential version reads expose this metadata to authorized administrators without returning the key.

A request keeps its admitted credential version. Before a send, the worker requires the model to be permitted by both that version and the current policy on the same credential slot. If a newer version restricts a model, already accepted jobs can still reconcile with the original key. Alternate routing checks the credential for the proposed offer before sending. Selected scoped quotes may report `provider_credential_model_excluded` for an offer whose key excludes the model.

Pause admissions and stop earlier API and worker releases before migrating to schema 187. Older gateway builds cannot enforce these restrictions. Upgrade every participant before enabling restricted versions. The vault authenticates version model metadata with the encrypted key, so earlier vault readers cannot decrypt restricted versions.

The organization key is the default for projects. A project override takes precedence. Choose **Use organization default** in the console or send `{"expected_version":2,"inherit":true}` through the API to return a project to its active organization key. A revoked override makes the offer unavailable until an organization admin saves another key or selects inheritance. Scoped quotes exclude unavailable bindings.

Each admitted request pins its credential scope, version, and binding identity. Rotation keeps the old key available to jobs already pinned to it, then clears its ciphertext once those jobs reach a terminal state. Revocation clears the ciphertext immediately and prevents dispatch from acquiring the key. Quiesce unfinished work before changing the binding identity. The worker sends the pinned upstream key in `X-TokenCraft-Upstream-Key` only to the configured connector. The connector must authenticate the service bearer first, omit the header from logs, and forward the key solely to its upstream API using that API’s authentication scheme.

## Accept organization and project keys for queued media

For the personal Settings and Playground experience, opt a deployed tenant-key binding into [consumer BYOK](consumer-provider-connections.md#enable-personal-byok-on-a-provider-binding).

Set `"tenant_keys": true` on a new queue binding in `TOKENCRAFT_CONNECTORS` and give it an independent service bearer token of at least 32 characters. Use the same credential vault key, admin API, and **Providers → Provider credentials** settings as for chat. Give tenant chat and media bindings distinct names. Administrators can inspect or revoke an earlier media credential after detaching its binding by passing `adapter=connector_queue` in the credential request query.

TokenCraft sends the pinned key on submission, polling, and artifact requests. The connector saves a per-job key tag and compares it on later calls. Keep the key header out of proxy and connector logs. Authenticate upstream API requests with the key. The connector fetches outputs from reviewed artifact URLs. The completion notification and the request-to-handle lookup authenticate with their own grants.

Rotation keeps the original key available for a scheduled submission retry, polling, artifact downloads, and a permitted recheck. New requests use the active key. Revoking the pinned version before dispatch blocks submission, including a scheduled retry after a confirmed throttle. The gateway checks the pinned key before each poll and each artifact download. A call already authorized may finish. If another call needs a revoked key, the gateway stops and records an uncertain outcome, retaining the original job handle and any observed charge. Rolling an existing queue binding to tenant keys changes its identity. Preserve the previous instance and binding in drain mode until their jobs finish.

## Rotate a connector service token

The fal, Kinovi, and OpenRouter plugins can accept an old and new gateway token during a rollout. Start the plugin with its normal service token variable set to the new token. On the plugin, set `TOKENCRAFT_PREVIOUS_SERVICE_TOKEN` to the old token and `TOKENCRAFT_PREVIOUS_SERVICE_TOKEN_EXPIRES_AT` to a UTC deadline, for example `2026-11-25T21:30:00Z`.

Roll the API and workers with the new value in the environment variable already named by the binding. Keep the name, origin, revision, and mode of the binding stable. Requests already admitted retain their binding identity and pinned provider credential. After all gateway processes use the new token, remove the two overlap variables from the plugin. The plugin also rejects the old service token automatically at the deadline.

## Queued media protocol, version 1

Each request authenticates with `Authorization: Bearer <binding token>`. JSON replies use HTTP 200 and `Content-Type: application/json`. The gateway bounds response size and time, and uses no HTTP redirect, proxy, or automatic transport retry. The following paths are relative to the operator-configured origin.

### Submit

`POST /v1/jobs` carries an `Idempotency-Key` equal to `request_id`.

```json
{
  "version": 1,
  "request_id": "req_example",
  "model": "example-image",
  "input": {
    "kind": "image",
    "prompt": "A colored square",
    "count": 2,
    "aspect_ratio": "1:1"
  }
}
```

| Input kind | Additional input fields | Artifact type |
| --- | --- | --- |
| `image` | `count` from 1 to 8, `aspect_ratio` | PNG |
| `image_edit` | `count` from 1 to 4, `aspect_ratio`, and `source_image` with `media_type: "image/png"` and `data_base64` | PNG |
| `video` | `duration_seconds`, `aspect_ratio`, `resolution` such as `720p` | MP4 |
| `audio` | `duration_seconds`, `format: "wav"` | PCM WAV |
| `mesh` | `format: "glb"` | GLB with embedded geometry |
| `inference` | `operation` containing a typed speech, transcription, embeddings, reranking, or chat batch request | PCM WAV or JSON |

Declare inference pricing as `{"kind":"inference","operation":"embeddings","unit":"text_bytes","usd_nanos_per_unit":100,"max_units":65536}` and add an explicit operation capability. Speech synthesis uses `characters`, transcription uses `audio_bytes`, and reranking uses `documents`. Declare the output format as `wav` for speech and `json` for the other operations. A transcription offer also declares its supported `reference_audio` types and size limit.

The connector receives `input.operation` with a `type` field. Speech synthesis includes `text` and `voice`. For transcription, the gateway replaces the scoped asset reference with `audio: {"media_type":"audio/wav","data_base64":"…"}` and forwards the optional `language`. Embeddings include `input` and optional `dimensions`. Reranking includes `query`, `documents`, and the resolved `top_n`.

To enable image reranking, set `accepts_rerank_images: true` on a managed connector binding with `receipt_lookup: true`. The offer's `rerank` capability must declare `features: ["rerank_images"]`, JSON output, and a `reference_image` input with reviewed `image/png` or `image/jpeg` types, `min_count: 0`, `max_count` up to eight, and `max_bytes` up to 2 MiB per image. Choose a per-document rate that covers every supported document shape. Configure the connector to handle up to 4 MiB of decoded images in a request.

The gateway reads and verifies active uploads again in the receipt's scope before send. Text documents use strings. Each image document arrives as `{"image":{"media_type":"image/png","data_base64":"…"},"text":"Optional caption"}` in its original position. The connector returns only original indices and scores. The `rerank` [primitive registry](../crates/core/provider-mapping/schemas/v1.json) describes the connector wire after the gateway resolves upload references. Upgrade the API and workers before enabling image reranking on a reviewed binding.

A supplier-native chat batch uses `{"kind":"inference","operation":"chat_batch","unit":"token_budget",...}` pricing and a `chat_batch` capability with `json` output. The connector receives one `input.operation` with `type: "chat_batch"` and ordered `rows` holding `custom_id`, `prompt`, and `max_output_tokens`. Return a single accepted job handle and deliver one slot-0 JSON result with `type: "chat_batch"` and ordered per-row outcomes after supplier completion. The gateway verifies the exact ordered IDs against the admitted workload. Keep the durable connector journal and uncertain-send recovery keyed by the gateway request ID. Deploy matching gateway and worker versions before publishing the new capability. [Native batch inputs and results](api-schema.md#submit-a-provider-native-chat-batch)

Declare `speech_voices: ["your-reviewed-voice"]` on a `speech_synthesis` capability only after confirming those exact voice IDs on the connector. This allowlist accepts 1–32 distinct case-sensitive identifiers under the same validation as the `voice` input. TokenCraft filters offers by the reviewed list in quotes with `operation.speech_voice`, in admission and fallback, and again before the worker sends audio work. Omission keeps the existing connector-defined behavior. Keep tenant-specific voices on connections whose catalog access is restricted to the intended projects. The discovery endpoints expose reviewed IDs to anyone who can submit to that offer. [Audio APIs](api-schema.md#synthesize-speech-and-transcribe-audio)

On a transcription capability, `transcription_language_hints` optionally names up to 32 distinct, provider-documented values for `language`. This is discovery metadata and does not impose an extra admission constraint. Declare input MIME types and byte limits as usual. Audio discovery derives the compatible formats and the effective byte limit from the offer's declared constraints and connector byte pricing limit. Deploy matching gateway and worker binaries before publishing either new declaration, then run the [binding preflight](#check-catalog-bindings).

Use slot 0 for inference results. For speech, reply with PCM WAV. For the other operations, reply with up to 4 MiB of `application/json` and include the corresponding `type` and `text`, `embeddings`, or `ranking` field. The gateway verifies the response against the admitted input and stores it as the request result. [Connector inference API](api-schema.md#submit-connector-inference)

On a reviewed connector-queue transcription offer, declare `transcription_segment_timestamps`, `transcription_word_timestamps`, or both in the transcription capability's `features`. Keep the `reference_audio` input constraint and `json` output format. Deploy compatible gateway and worker binaries before publishing these features, then run the [binding preflight](#check-catalog-bindings). Declare only granularities the exact upstream endpoint supports.

The gateway forwards `input.operation.timestamp_granularities` only for verbose requests. Translate that array to the upstream's timestamp controls. Normalize the JSON artifact to `type: "transcription"`, `text`, the requested `segments` and/or `words` arrays, and optional provider-reported `language` and `duration`. Each segment has `start`, `end`, and `text`. Each word has `start`, `end`, and `word`. Keep reported seconds and text unchanged. Supply the requested arrays even for silence. Omit metadata the upstream did not report.

Time ranges are ordered by start time, may overlap or share a start, and must satisfy `0 ≤ start ≤ end ≤ 86400`. If supplied, duration uses the same bounds and permits up to 50 ms of rounding difference at the final boundary. Language is a short ASCII label such as `en-US` or `english`. The gateway accepts up to 1,024 segments and 4,096 words. Segment text is limited to 4,096 UTF-8 bytes and each word to 256 bytes, with at most 128 KiB across all timestamp entries and a separate 128 KiB transcript text limit. The connector must normalize its output to this contract before delivery. Accepted provider work yielding a missing or invalid requested array fails with `provider_artifact_invalid` under the existing result and charge lifecycle.

An embeddings result can include `"usage":{"prompt_tokens":8,"total_tokens":8}` when the upstream reports its token consumption. Both fields use equal nonnegative integer counts because embeddings consume input tokens. Deploy the updated gateway workers before enabling this optional field on connectors. TokenCraft keeps verified token observations on the receipt and prices the job using the offer's declared text-byte rates. [Compatible embeddings](api-schema.md#embed-text)

The gateway sends the aspect ratio applied by the quote. A video resolution is the short edge, from 240 to 2160 pixels. The gateway derives the long edge from the ratio, rounds down to an even pixel count, and caps it at 4096. Results must match the selected workload and pass the gateway’s format and size checks.

The managed Fal `wan/v2.6/text-to-video` adapter can accept a request seed with `accepts_video_seed: true` on the binding and `output.seed: true` on the reviewed offer capability. The connector forwards `input.output.seed` as the upstream integer when supplied, preserving zero. When a slot-0 MP4 read requests `X-TokenCraft-Video-Seed: 1`, the connector can return the reported seed in the same response header. Include the header only when the provider explicitly reports a valid unsigned 32-bit integer for the completed job. The gateway records it with the validated result. [Fal Wan 2.6 setup](../plugins/providers/inference/fal/README.md#enable-wan-26-video-seeds)

The reviewed Fal Recraft vector binding takes `input.kind: "image"` with `input.output.format: "svg"` and publishes one `image/svg+xml` result at slot 0. It forwards the prompt, an explicit width and height, and the enabled supplier safety checker to the vector endpoint. The gateway checks the type, bounds, aspect ratio, and allowed XML content before publishing the same bytes under private attachment headers. Use a separately reviewed offer rate and deploy the updated connector, API, and workers before publishing the offer. [Editable SVG API](api-schema.md#generate-editable-svg)

For managed GPT Image JPEG and WebP, set `accepts_jpeg_webp: true` on the connector binding and declare each format on the text-to-image offer. Use `output.compression_formats` to declare the formats for which that offer accepts the optional `input.output.output_compression` integer. Pass it to the supplier exactly when present and keep the final MIME type as `image/jpeg` or `image/webp`. Output is limited to a single still image up to 2 MiB. Keep preview support limited to PNG. The slot-0 usage header negotiation also applies to verified JPEG and WebP artifacts. [JPEG and WebP API](api-schema.md#generate-jpeg-or-webp)

A managed GPT Image 2.6 GIF offer uses a dedicated `accepts_animated_gif` binding with receipt lookup and a single-output `text_to_image` capability. Declare `output.formats: ["gif"]`, exact `output.dimensions`, and `output.animation` limits. The connector translates the requested width and height to `size`, and sends `frame_count` and `frame_duration_ms` in one buffered request. Return the original animation at slot 0 as `image/gif`. The same optional usage header is available after verification. [GIF setup](../plugins/providers/inference/openai-images/README.md#enable-animated-gifs)

An image edit requires `image_edit: true` on its image offer and `accepts_image_edits: true` on its queue binding. The source limit is 2 MiB before base64, and the prompt limit is 4,000 UTF-8 bytes before JSON encoding. Allow for both encodings and the job metadata when limiting the connector request body. Use a new binding name when enabling this capability so already accepted requests keep their pinned connector identity. Keep the source bytes out of plugin logs and retained job records. [Image edit admission](api-schema.md#quote-and-submit-a-source-image-edit)

For the managed GPT Image edit adapter, publish a dedicated `image_edit` capability with one required PNG `source_image`, an optional single PNG `mask`, one PNG output, and the exact reviewed dimensions corresponding to its aspect ratios. Use receipt lookup and polling on the binding. The worker rechecks active edit capability, source and mask geometry, and zero-alpha pixels in the mask before sending. The bundled connector forwards the original staged bytes as multipart parts and reports usage only from the matching final `image_edit.completed` event. Masked fallback stays within the reviewed GPT Image mask convention when using this adapter. [GPT Image operator setup](../plugins/providers/inference/openai-images/README.md#enable-private-gpt-image-editing)


An offer can declare typed `capabilities` for each operation it supports. Legacy catalog entries retain their text, image, video, audio, or mesh defaults. For an asset-based operation, declare the accepted input role, media types, count and byte limits. An `image_to_video` offer requires a queue binding with `accepts_workflow_frames: true`. Image and video connector inputs can include resolved `output` settings. Declare quality, dimensions, or style only for image and video offers whose adapters apply those settings. Audio, mesh, chat, and queued inference capabilities accept their delivery format and reject these other declarations when the catalog loads. See the fal example catalog for a first-frame binding with declared video styles. [Scoped asset inputs](api-schema.md#quote-with-a-private-input-asset)

For live partial images, declare `image_previews` on a PNG text-to-image capability without input roles, and set `accepts_image_previews: true` on its managed queue binding. The gateway adds `input.preview: true` only to opted-in, single-image jobs. The connector can respond to authenticated `GET /v1/jobs/{handle}/preview?after=0` with its latest `image/png` frame and one-based `X-TokenCraft-Preview-Sequence` from 1 through 2, or return `204` when there is no newer frame. Serve at most 2 MiB per PNG and keep its aspect ratio consistent with the admitted request. An invalid frame does not alter the final result path. Stop serving frames after completion or their short live retention window, and deliver the final PNG in the normal slot 0 response. Deploy matching gateway and worker binaries before publishing the capability. [Image preview API](api-schema.md#read-live-image-previews)

An image connector may return provider-reported token usage on the final slot 0 PNG, JPEG or WebP when its artifact request includes `X-TokenCraft-Image-Usage: 1`. Return a single `X-TokenCraft-Image-Usage` response header with a JSON object under 512 bytes. Include the provider's exact nonnegative integer `input_tokens`, `output_tokens`, and `total_tokens`, with the total equal to input plus output and at most 10,000,000. Include verified optional input text and image subtotals under `input_tokens_details`. Each subtotal must be at most the input count, and together they must sum to the input count if both are supplied. Omit invalid totals or invalid subtotals. Keep the same observation available across artifact retrieval retries. The gateway stores it only with a verified successful image result, separately from retained media and without inferring charges. Older workers can retrieve existing PNG jobs because the opt-in uses an artifact header and leaves status JSON unchanged.

For the bundled Fal image edit and image-to-video upstream models, the catalog requires one PNG of at most 2 MiB per input role supported by the selected model. Masked editing requires a 1024×1024 source and mask. Two-frame video requires both a first and last frame. Queue connectors that accept JPEG or other typed assets can declare those inputs on their own offers.

Echo the request ID and return one outcome.

```json
{
  "version": 1,
  "request_id": "req_example",
  "outcome": {"status": "accepted", "handle": "job_connector_123"}
}
```

- `accepted` requires a stable handle of 1–128 ASCII letters, digits, underscores or hyphens. Assign a distinct handle to each request within the binding and persist the mapping before replying. Identical replay returns the same handle. If another request already owns a returned handle, the new request enters reconciliation without polling that handle or submitting another job.
- `rejected` means the connector definitively declined the request and no upstream work was accepted.
- `unavailable` means the connector can prove no upstream work was accepted. It may supply `retry_after_ms` up to 60,000 for one bounded retry. An optional `Retry-After` header on this response extends the route cooldown up to 60 seconds. Without `retry_after_ms`, the header controls cooldown only. Gateways that support the earlier two-second limit decline longer retries, so upgrade workers before relying on extended delays.
- `uncertain` means the request may have been accepted. Timeouts, malformed replies, and non-protocol HTTP errors also leave the request awaiting reconciliation without a fresh submission.

When a connector reports `unavailable`, the gateway commits the model's cooldown for that project and binding together with the retry or terminal failure. Workers defer new claims in the same scope while PostgreSQL saves that outcome. Other projects and models can continue. The delay starts when the database can save the outcome. The retry keeps the admitted offer and estimated price. If a completion notification was already recorded, the gateway verifies the original receipt before proceeding. Run the updated workers throughout the cell to coordinate concurrent writes and claims.

Before authorizing a supplier submission, workers recheck organization dispatch controls and connector cooldowns. A job claimed before a pause or cooldown returns to the queue with its original receipt and payload. A submission already authorized can finish, and accepted jobs continue polling and recovering their results.

The fal and Kinovi plugins close unused supplier response bodies promptly when an upstream response fails. For a supplier `429`, they persist the delay from a valid `Retry-After` in seconds or as an HTTP date. A missing or invalid hint uses a two-second delay. A matching replay after that delay can make the one permitted supplier retry. A delay beyond 60 seconds produces a bounded route cooldown without retrying the submission. A second throttle also propagates its cooldown. A retry without a conclusive outcome remains in reconciliation. A fresh quote during a recorded cooldown can select another eligible offer.

### Observe and fetch

- `GET /v1/jobs/{handle}` returns `{"version":1,"handle":"job_connector_123","status":"succeeded"}`. Valid statuses are `queued`, `running`, `succeeded`, and `failed`. Return the same handle in every successful reply and use `failed` only for a definitive terminal failure.
- When polling includes `X-TokenCraft-Provider-Charge: 1`, a `succeeded` response may include `"provider_charge":{"unit":"credit","quantity":"2.17"}` for a confirmed task charge. Use a lowercase unit of up to 32 characters, beginning with a letter and containing letters, digits, or underscores. Quantities are nonnegative decimal strings with up to 15 integer and nine fractional digits. Omit the field for unknown charges, reservations, and legacy callers. An invalid charge is ignored while processing the status.
- After observing success, the worker reads zero-based slots at `GET /v1/jobs/{handle}/artifacts/{slot}`. Return HTTP 200 and the raw file with its exact content type. Image slots use `image/png` with a 2 MiB limit per output. The other media use one slot and an 8 MiB limit. Every output passes content validation before publication. Connector responses contain no fetch URLs. Keep artifacts available for the normal polling window and any permitted recheck.

The gateway records completion and the first valid charge before artifact retrieval. A successful artifact response with an invalid media type, size, or content fails with `provider_artifact_invalid`. Validation uses the shape selected by routing, including any allowed aspect ratio adjustment. The gateway publishes no files for the failed request and retains the observed charge. Reliability and settled-cost ranking count this outcome and definitive connector job failures for matching route history. Return an unavailable status until the artifact is ready to be served in full.

Unavailable artifacts, interrupted transfers, and failed storage publication retry from the same handle with delays of about 2, 4, 8, 16, and then up to 30 seconds. PostgreSQL keeps the completion and retry schedule across worker restarts. After recording completion, the worker can retrieve artifacts during a status outage. It still polls for the first valid charge on retrieval retries until that charge is stored. The polling deadline still applies. An eligible operator recheck starts a fresh retry schedule. The charge appears on the request, in usage grouped by provider and unit, and in scoped exports. Jobs keep their original binding digest across API and worker restarts. To roll a connector origin or revision, introduce a new named binding, repoint the catalog, and keep the older entry with `drain_only: true` and its original name, origin, and revision until outstanding jobs and rechecks have drained. Use the [drain check](deployment.md#check-a-connector-rollout) before retiring the old entry.

For HTTP `429` and `503` on status, artifact, or receipt lookup reads, the gateway honors a positive `Retry-After` in seconds or as an HTTP date, up to 60 seconds. The fal and Kinovi plugins forward valid hints from supplier reads as bounded seconds. The gateway waits at least the normal retry delay and keeps the schedule in PostgreSQL. Completion notifications cannot shorten that delay. Other jobs continue, and the existing polling and receipt lookup deadlines still apply. If a saved status or artifact delay extends past the polling deadline, an operator recheck waits for the remainder before contacting the connector.

## Recover a lost submission receipt

Set `"receipt_lookup": true` on a queue binding when the connector can read its durable request-to-handle mapping. Implement `GET /v1/jobs/by-request/{request_id}` with the binding service bearer credential. Return `{"version":1,"request_id":"req_example","handle":"job_connector_123"}` for a known accepted job, or `404` when the mapping is unavailable. Return the same handle that the original submission would acknowledge. Serve the lookup directly from connector state, using only the service credential. The subsequent status and artifact reads use the existing pinned credential checks.

For managed fal bindings, the cost worker opts in to the supplier billing ID with `X-TokenCraft-Billing-Receipt: 1` on that lookup. The bundled fal connector adds `provider_request_id` from its persisted supplier receipt. The ordinary connector handle continues to drive polling and artifacts. Billing requires the saved connector handle to agree with the verified lookup. [Supplier cost reconciliation](cost-reconciliation.md)


The gateway checks the original binding when the submission response is lost, the returned handle is already assigned, or the worker lease expires before recording acceptance. It verifies the echoed request ID and claims the handle before resuming polls. Missing or invalid lookups retry for up to 15 minutes from dispatch. An unresolved job stays available for reconciliation.

The fal and Kinovi example bindings enable receipt lookup. Upgrade the connector and gateway binaries before adding the field to an existing configuration. Adding it preserves the binding identity, so the worker can recover eligible jobs already dispatched to that binding.

## Refuse an older cell and list jobs

A gateway with a configured cell sends `X-TokenCraft-Cell` and `X-TokenCraft-Cell-Epoch` on every submission. Store the highest epoch for each cell beside the job records and return `409` for a lower one. Check it before saving the submit intent and again before calling the supplier. If the second check fails, record that nothing was sent so that the current cell can use the request ID.

Recovery calls `GET /v1/jobs?since=1798581195000&after=req_example` with the same headers. Raise the stored epoch first, then return jobs created since that Unix time in milliseconds, ordered by request ID.

```json
{
  "version": 1,
  "cell_id": "studio",
  "epoch": 2,
  "jobs": [
    {"request_id": "req_example", "state": "accepted", "model": "fal-ai/flux/dev", "created_at_ms": 1798581195000}
  ],
  "next": "req_example"
}
```

Use `accepted` for a job with a handle, `unresolved` when the supplier may have received it, and `not_sent` when it did not. Return `next` only when more jobs remain. Include jobs with no recorded creation time. The bundled fal, Kinovi, OpenAI Images, OpenAI Batch, Exa, Diffusers, and media connectors implement both parts. [Recover a cell on a standby](deployment.md#recover-a-cell-on-a-standby)

## Supplier billing evidence contract

For new and updated adapters, declare billing capability by binding and operation. Support the evidence the supplier exposes through execution responses, terminal stream events, verified callbacks, receipt lookups, metered quantities, or aggregate billing reports. Declare unavailable evidence explicitly. Preserve both the connector handle and the supplier billing ID when they differ. Use the original attempt and paying account for lookups and carry the source, native units, exact amount, and report or event reference through normalization.

The gateway validates scope and authority, reconciles and deduplicates evidence, and controls settlement. If billing is missing, use the declared lookup capability or label the catalog-derived cost as an estimate. Manual rate verification clears the scoped catalog advisory and retains the estimate label. Dispatch limits are evaluated independently.

For a managed queue binding, set `billing_evidence.inline` and/or `billing_evidence.lookup` in its registry entry. With inline enabled, the gateway sends `X-TokenCraft-Billing-Evidence: 1` on job status reads. Include an optional `billing_evidence` object in the normal status reply. Include it on failed jobs if billing occurred. With lookup enabled, implement an authenticated `GET /v1/jobs/{handle}/billing` returning `{ "version": 1, "handle": "connector_handle", "billing_evidence": { ... } }`. Return 404 while evidence is unavailable. The original binding and handle govern that lookup. Enabling either capability changes the binding identity, so retain the original revision for outstanding work during a rollout.

A charge observation contains the supplier billing receipt, endpoint, stable evidence identifier and time. Amounts use exact integer nano-USD decimal strings.

```json
{
  "supplier_request_id": "supplier_job_17",
  "endpoint_id": "supplier/model",
  "evidence_id": "supplier_charge_17",
  "observed_at": "2026-11-29T20:00:00Z",
  "measurement": { "kind": "charge", "amount_usd_nanos": "80000000", "finality": "final" }
}
```

Use `provisional` until the supplier treats the amount as final. Other measurement kinds preserve `native_charge` units and quantities, `usage` meter arrays, and `aggregate` start, end and amount at the original managed binding scope. Those evidence types remain distinct in the staff trace. Omit the optional field when the supplier reports no evidence. Managed OpenAI-compatible chat bindings can explicitly enable `reports_billed_usd` for a trusted `usage.cost` field. The gateway treats a completed stream's terminal usage as authoritative when the binding opts in. The bundled managed fal source still supports direct Billing Events lookup. [Reconciliation and verification](cost-reconciliation.md)

## Send completion notifications

Set `completion_webhooks: true` on a new connector binding to enable completion hints and receipt lookup. The gateway adds an optional `completion` object to `POST /v1/jobs` for that binding. Persist it with the stable request-to-handle mapping before replying.

```json
{
  "path": "/v1/connector-jobs/req_example/completion",
  "token": "<request-bound token>"
}
```

When the job reaches a terminal status, post `{"version":1}` to that path on your operator-configured gateway origin. Supply `Authorization: Bearer <token>` and `Content-Type: application/json`. Use HTTPS except for local fixtures. Keep the token in the connector and out of logs. The gateway returns `204` for an authenticated notification or replay. In case of an interrupted response, retry the same notification. When relaying an upstream webhook, verify it in the connector before notifying the gateway.

The notification carries an availability hint and can wake a poll before completion is recorded. The worker reads authoritative status and artifacts from the pinned connector. Once the gateway has recorded completion, it keeps the publication retry schedule. The request trace records callback receipt and verified handle recovery separately. Recovered jobs produce the usual terminal customer webhook. Enabling or disabling completion webhooks changes the binding identity. Roll to a new named binding and retain the old entry with `drain_only: true` while its requests drain.

An authenticated callback received before the gateway authorizes a retry can suspend that retry and recover the original job by request ID. Preserve the same `Idempotency-Key` mapping at the connector across retries and timeouts. A callback can also arrive after the next call has already been authorized.

Run the receipt recovery smoke against locally built gateway and admin binaries with PostgreSQL tools on `PATH`.

```sh
python3 -B scripts/smoke_connector_recovery.py target/debug/api-gateway target/debug/admin-cli
```

## Operate a binding

Keep model capabilities and prices in the gateway catalog up to date. Each connector can release independently. Draining and migration are covered in [Deployment](deployment.md).

### Refresh the ArtCraft model inventory

For operator review, generate a local inventory from ArtCraft's live image, video,
audio, 3D mesh, and splat discovery routes. The JSON records observed supplier
rate tiers, ArtCraft estimates, their request settings, and upstream sources.

Keep the supplier map and generated inventory in [private operator storage](deployment.md#manage-private-hosted-catalogs).
Review the map against the pinned ArtCraft backend's generation dispatchers before changing it.
It contains `artcraft_backend_revision` and a `models` object keyed by model ID. Each entry names its
`provider` and an optional `endpoint`. Set `HOSTED_CATALOG_DIR` to the private checkout's `catalog/` directory, then run
Python 3.12 or newer from a TokenCraft checkout. Write the inventory to a private
working directory outside `catalog/`, which contains only the two profiles and supplier map.

```sh
mkdir -p -m 700 "${HOSTED_CATALOG_DIR:?}/../.work"
python3 -B scripts/refresh_artcraft_models.py \
  --suppliers "$HOSTED_CATALOG_DIR/artcraft-suppliers.json" \
  --output "$HOSTED_CATALOG_DIR/../.work/artcraft-models.json"
```

The refresh reads public listings and sends estimation requests. It never
submits generation jobs. A listing change requires a review of the provider map.
A supplier rate may be unavailable or use a provider-specific billing unit.
The inventory records its source revision. Treat observed prices as evidence for review.
Use only verified, undiscounted list rates for supplier estimates. Leave an estimate
unset if only promotional pricing is available. Only the reviewed deployment profiles
control active gateway offers and quote rates.
