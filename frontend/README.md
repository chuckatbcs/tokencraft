# TokenCraft web console

Start the gateway and synthetic connector with the [local setup](../docs/setup.md).

## Run locally

From `frontend/`, run the development server.

```sh
npm ci --ignore-scripts
npm run dev -- --host 127.0.0.1 --port 3000 --strictPort
```

Open `http://localhost:3000`. The default gateway is `http://localhost:4000`. Set `VITE_API_BASE_URL` to use a different gateway. A plain `npm run build` produces a console that sends API requests to its own origin. See the [ingress setup](../docs/deployment.md#run-behind-an-https-ingress).

Set `VITE_TOKENCRAFT_PACKAGED=true` for a native launcher build, `VITE_TOKENCRAFT_FIXTURES=true` to use fixture data, or `VITE_TOKENCRAFT_LEGAL_DRAFTS=true` to review the draft policies.

## Design system

Pages are built from the tokens and component kit described in the [design system](design-system.md).

Use the organization and project selectors at the top of the workspace to change scope. On desktop, collapse the sidebar to give tables and editors more room. On phones, open the menu beside the organization selector. Requests puts its secondary destinations under **More views** on narrow screens.

Open **User settings → Security** to manage sign-in, verified email, passwords, and sessions. Use **Connected providers** to manage provider keys for a personal project.

## Browser tests

Run the browser tests against the production console build. They use fixture responses to cover sign-in and recovery, request history, and workspace navigation.

```sh
npm run build
npx playwright install --only-shell chromium
npm run test:browser
```

## Shared example prompts

Use the exact prompt and settings from the [image suite](content/benchmark-suites/image-1.json) or the [video, mesh, and world suites](src/lib/model-examples.ts). Confirm the request, model, provider, and output before publishing approved media. Create a new suite revision when a prompt or comparison setting changes.

Publish media under `/cdn/benchmarks/{suite}/{scenario}/{model}/`, then serve the model's result array as `application/json` at `/cdn/benchmarks/{suite}/{model}/results.json`. For a local deployment, put both under `public/cdn/benchmarks/`. The Examples tab reads the index without a frontend rebuild. To bundle a result instead, add its record as a JSON file under `content/benchmarks/`.

```json
[
  {
    "suite": "image-1",
    "scenario": "product-label",
    "model": "google_nano_banana_2",
    "prompt": "Replace with the exact product-label prompt from the image suite",
    "effective_settings": {
      "task": "text_to_image",
      "reference_count": 0,
      "output_count": 1,
      "width": 1024,
      "height": 1024,
      "tuning": "provider_default"
    },
    "request_id": "REQUEST_ID_FROM_THE_TRACE",
    "provider": "PROVIDER_FROM_THE_TRACE",
    "artifact": "benchmarks/image-1/product-label/google_nano_banana_2/output.png"
  }
]
```

Each scenario needs a single record with the matching model, prompt, settings, and artifact path. Images and videos must match the suite dimensions. Videos must be within 0.15 seconds of the suite duration. The comparison's placeholder video is [MDN's CC0 flower clip](https://interactive-examples.mdn.mozilla.net/media/cc0-videos/flower.mp4).

## Prompt Gallery (curated per-model examples)

Add a Markdown file under `content/gallery/{model}/` using the [existing entries](content/gallery) as examples. Include the prompt, task, parameters, optional reference media, CDN asset key, and generation job ID when available. The file body describes how the result was made. The [gallery loader](src/lib/gallery.ts) reads the entries at build time and resolves asset keys under `/cdn/`.

## Ranking fixtures

Catalog usage figures and rankings use deterministic fixture data. See the [catalog statistics](src/lib/model-stats.ts) and [rankings data](src/lib/rankings.ts).

Open **Usage → Saved reports** to keep a personal or project-shared chart and breakdown. Save fixed dates or preserve a rolling UTC period. Use **Copy report link** to share a project report with its readers.

Open **Usage → Compare previous period → Investigate change drivers** to rank increases and decreases using the active filters and their preceding UTC window. Group by model, selected provider, client, or application. Switch between accepted requests, quoted USD estimates, and recorded provider-reported USD without reloading the report. New and dropped groups reflect request presence. Earlier provider amounts may change when additional reports arrive. Open either period’s matching requests when you have request history access. If the report cannot finish reading both complete windows, narrow the filters or choose shorter dates.

**Usage → Project rankings** reads the selected project’s Usage report. It ranks models by requests, reported tokens, separate USD cost bases, or mean successful completion time. The catalog modality filter selects models with the matching declared capability, and each model total covers all of its accepted requests in the window. Exact model and daily trend links open request history when the reader has permission.

## API and usage

Open **Usage → Provider performance** or follow an endpoint history link from a scoped catalog offer or a request’s execution path. Choose a model, select up to four endpoints, and compare measurements in an exact UTC bucket. The chart keeps send-to-completion and acceptance-to-completion clocks separate. Counts and percentiles use the selected project’s eligible sampled requests, and client-bound viewers see their own scope. Gaps indicate unavailable measurements.

**Download performance CSV** exports each bucket for all selected endpoints after their reports load. The rows include the exact window bounds, clock, sample counts, and sampling cap. Missing measurements appear as empty values.

Organization owners and admins can open **Projects → Management keys** to issue expiring credentials for scripts that inspect or manage inference keys. Bind a management key to one client reference or leave it unattributed. Write access has an explicit set of permissions the script can delegate to inference keys. Copy the token when it is issued.

The searchable reference at `/docs/api` uses the [gateway OpenAPI contract](../contracts/openapi.json). For quote, submission, receipt recovery, and results, see the [API walkthrough](../docs/api-schema.md).

Organization owners and admins can open **Usage → Budget Watch** to see estimated reservations, remaining budget, and the next UTC reset for the selected project and its organization. Apply an exact client reference in **More filters** to see that client’s budget alongside them. Budget Watch marks reservations at 80% and 100% of each configured cap. Usage date, provider, and model filters do not change the monthly reservation totals.

**Requests → Comparisons → Media comparison** lets project readers compare up to four completed image, video, or audio receipts in the current browser tab. Choose from recent runs or enter a request receipt ID. Sort by end-to-end time or one cost basis at a time. Use **Check retained prompts** to compare exact input text when it is available. The browser remembers only the selected receipt IDs for the tab. Media previews use the gateway’s verified artifacts and retention checks.

Select two to four retained image receipts and choose **Start blind review** to rank one verified image per receipt in shuffled order. Give images the same rank to record a tie. Reveal shows each image’s model, provider, request link, and recorded receipt-level timing and cost. You can download a JSON scorecard with ranks and provenance while the retained images remain authorized. The scorecard contains no prompts, image data, URLs, or checksums.

Expand **Budget alert history** to see the first recorded threshold crossings in each budget window and the reserved amount at the time. The history includes organization and project budgets, plus applicable client and service principal budgets.

Open **Projects → Routing → Delivery** to create a **Budget alert webhook** for a registered event destination. Set an optional client reference to forward just that client’s alert events. Retry and signing-key controls are available in the same delivery section.

In desktop **Requests → History**, open **Columns** to show provider token counts, charges, result observation times, or attribution on the table. Column choices are saved in the current browser for your project and access scope. Open a request to compare its recorded and current routing evidence.

In **Requests → History**, choose **Compare receipts** and select two requests with the same client attribution, including across pages. You can also paste two request IDs in **Requests → Comparisons → Compare receipts**. The comparison shows recorded model and offer changes, provider attempts, token counts, and timing, with B minus A deltas for comparable measurements. Estimated, provider-reported, and supplier-settled costs appear on separate rows. Provider-window deltas require a recorded send and completion on both requests, a single attempt per request, and matching adapter types. Share the link with someone who can read both receipts. The link carries organization, project, and receipt IDs, and the view reads receipt metadata and traces without opening retained content.

In **Requests → Diagnostics → Router activity**, choose Auto Code or Zero-rated and a UTC window to see observed route shares, outcomes, and costs by model and provider. Select a populated day to drill into its breakdown, and follow a receipt to inspect how its route was chosen.

In **Requests → Jobs & exports → Chat batches**, choose **Provider batch** to review ordered prompts, an eligible model, and a signed estimate under a dollar cap. One TokenCraft receipt tracks the supplier batch. Reopen it by request ID to see ordered row outcomes or download retained results as JSON Lines. An interrupted submission can reuse the original idempotency key. After reloading the tab, recovery looks up the receipt without resending the prompts.

In **Playground → Build tools → Retrieval**, choose a project embedding or reranking model, review a scoped quote, and submit against that estimate. Reopen the request from its receipt to inspect or export retained results. Embedding results also support local cosine comparison against a reference vector.

In **Playground → Build tools → Audio**, choose a voice to synthesize speech or upload a private recording for transcription. Review the scoped provider estimate under a per-job dollar cap before submitting. Transcription models can offer segment and word timestamps. The receipt opens the retained transcript or a verified WAV preview and download.

In **Playground → Build tools → Background Responses**, review the prompt, output limit, and estimated cost cap before submitting a durable text job. Follow its status, open its native receipt, cancel while the gateway still permits it, or recover the same job after an interrupted admission.

In **Playground → Compare & evaluate → Compare models**, use **Panel Review** to select complete retained answers, add a rubric, and review the evidence and capped estimate before sending a typed decision to a separate judge model.

In **Playground → Compare & evaluate → Evaluations**, grade the retained outputs to compare pass rates against average reported cost or median completion time for the same suite. The chart includes models with a grade and a measurement for every case. The case table shows the underlying receipts, including failed requests and unavailable grades.

Open **Saved suites** to reuse approved evaluation cases. Enter a client reference before opening a client-specific suite. Organization administrators can save the current editor as a new suite or append a revision to a loaded suite. Load an exact revision and review it before running. A batch submitted from an unchanged saved revision carries the gateway-verified suite reference, and its evaluation report includes that revision. Expected answers are used to grade retained results in the browser. Only prompts are sent to the selected models.

Use **Playground → Build tools → Extraction** to select a structured-output model, define typed fields, and submit text or a scoped image or PDF supported by that model. The receipt shows the validated values and cost evidence and supports JSON export while the result is retained.

After uploading a PDF in Extraction, choose **Local PDF text** to use the gateway’s configured extractor and send the extracted text to a structured-output model. Choose **Provider PDF** to send the document to an offer that declares PDF support. The same private upload can be used for either choice. [Local PDF limits and configuration](../docs/api-schema.md#read-text-from-a-private-pdf-in-chat)

## Audit activity

Organization owners and admins can review organization and member activity under **Manage → Organization → Audit log**. Open **User settings → My activity** to see your personal audit trail.

Service and request logs are available through the [private Operations collector](../deploy/monitoring/README.md#search-service-and-request-logs).

### Signed-in appearance

Choose **Edit account appearance** in the color menu to change the Craft ID artwork, colors or mode. Signed-in setup, dashboard and admin pages check again when shown and periodically while visible. **On this device** overrides mode for this browser. Select **Follow account** to clear it. The public landing keeps its own blue palette.
