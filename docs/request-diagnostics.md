# Request diagnostics

Use the durable ID returned by any request endpoint. A project key needs `requests:read` for the request's project and client.

| Endpoint | Evidence |
| --- | --- |
| `GET /v1/requests/{id}/trace` | Summary, recorded steps, logs, and the served provider and compute path |
| `GET /v1/requests/{id}/trace/baseline` | Median queue, elapsed, and publication times with the exact sample IDs |
| `GET /v1/requests/{id}/trace/otlp` | Redacted OpenTelemetry timing in OTLP/HTTP JSON |

The baseline uses earlier requests that succeeded before admission. It compares the same project, client, app, model, workload, API profile, and served route from the previous seven days. The newest 50 matching requests by admission time contribute to the medians. Each timing reports the number with usable timestamps.

For example, use the original receipt ID with a project key.

```sh
curl -fsS -H "Authorization: Bearer $TOKENCRAFT_API_KEY" \
  "http://localhost:4000/v1/requests/$TOKENCRAFT_REQUEST_ID/trace"
```

The [Rust SDK](../sdk/rust/README.md#inspect-a-request) and [TypeScript SDK](../sdk/typescript/README.md) expose all three reads. Provider IDs come from the configured catalog, including custom connectors.

For buffered and streaming chat, `evidence.routing.downstream` records a valid provider name reported by the upstream. The admitted offer and gateway attempts remain available in the same routing evidence.

When available, `evidence.routing_decision` reports `duration_us` with source `gateway_admission_monotonic`. This measures the catalog, policy, offer availability, quote, ranking, and final selection work performed during the accepted admission. Native requests measure the gateway’s re-evaluation when admitting the signed quote. Time spent on an earlier quote call, obtaining the admission lock, checking signatures, reserving budget, waiting in the gateway queue, or executing upstream is outside the measurement. Replays retain the original observation, and older receipts without a measurement omit the field.

Both SDKs check that returned request status, events, and trace evidence refer to the requested ID. If a response names a different request, the SDK reports `invalid_response` with the requested ID and stops polling.

Compute attempt steps include the worker's binding SHA-256 and, when configured, the reviewed deployment manifest SHA-256. An exact match reported by the serving endpoint is recorded separately from the configured digest. A conflicting response adds a mismatch marker. The attempt identifies the target selected for that dispatch and the request status records whether it completed. [Compute preflight](../plugins/providers/compute/README.md#run-live-preflight)

## Link a caller trace

Send your application's active span in the `traceparent` header on submission. Use `SubmitOptions.traceparent` in TypeScript or `client.clone().with_submit_traceparent(traceparent)?` in Rust. Both SDKs validate the header before sending it and reuse it for retries of that submission. [W3C Trace Context](https://www.w3.org/TR/trace-context/#traceparent-header)

TokenCraft assigns its own execution trace ID and records the caller's trace and span IDs in the request's `correlation` field. The root span in the OTLP export links to the caller span. For a replay, the original link remains attached to the durable request.

Use `GET /v1/requests?trace_id=<trace-id>` to find requests by either execution or caller trace ID. The regular project and client permissions apply.

## Browse generated results

In **Requests → Library**, browse successful generations for the selected project in **Grid** or **List** view. Both views show thumbnails for retained PNG, JPEG, and WebP artifacts that pass verification. Each result shows its model, provider, and request ID, alongside applied output settings, token counts, cost with its source, and application or client attribution when recorded.

Open a result to see the full output, download its files, or jump to its request. The history entry stays visible when its output expires or is removed. The Library offers retrieval for available archived outputs when [request content retention](chat-history.md) is configured.

## Find requests with warnings

Add `diagnostic=warnings` to `GET /v1/requests` for requests with an unconfirmed outcome, a provider availability retry, a compute dispatch warning, or an expired lease among the latest 50 webhook delivery attempts. Use `diagnostic=failed_or_warning` to also include failed requests. Other filters still apply, including client, date, and status. The response echoes the applied diagnostic. Keep the same filters when following `next_after`.

The Requests console uses the same server-side filter. Use `client.list({ diagnostic: "warnings" })` in TypeScript or `client.list_diagnostic(filters, RequestDiagnostic::Warnings)` in Rust.

Use **Requests → History** to see request volume by UTC admission day and current lifecycle status. The chart counts the full date window under the active history filters. With no date filter, the chart covers the current UTC day and the six preceding days. Select a bar to filter the history to that day and keep the other filters.

Programmatic clients can read `GET /v1/requests/histogram` with the same authorization and filters as `GET /v1/requests`. Set both `from` (inclusive) and `to` (exclusive) for a window of 1–92 UTC days. The response includes zero-count days. Omit the page cursor.

The cost column shows the supplier settlement when available, followed by the provider or fixture report, then the quote. Open a request to see each cost stage and any difference between the estimate and settlement. A recorded zero is shown as zero. Use the model, attribution, and caller trace links on the request to find related receipts in the same project.

Use **Saved views** to name and reopen a set of history filters, including the selected warning or status view. The browser keeps up to 12 views per user and project scope on the current device. Applying a view reads the history with the current session’s permissions.

The waterfall links queue, provider window, and artifact publication timings to their recorded steps. The provider window runs from gateway dispatch to recorded completion or outcome and can include connector polling. Open **Timing baseline** to compare with earlier matching requests and follow their receipts. Each metric shows its own sample count. Follow **Endpoint history** in the execution path when the trace records an exact catalog model and offer. In **Event log**, search recorded event codes, messages, components, and step names or filter by severity. Select an event’s step to inspect the evidence and copy a link to that exact step. Use **Output** to reach provider usage and reveal any retained result through the existing content controls.

**Routing decision** opens the recorded route step. Its measured duration is shown alongside the lifecycle intervals and stays separate from their timeline.

Use **Routing preview** to compare the saved quote with a fresh quote under the current catalog and policies. The comparison shows changes to offer eligibility, estimated cost, and provider priority.

In **Usage**, select **Compare previous period** to compare counts and recorded costs with the preceding UTC date range of the same length. The comparison carries over the active filters. Authorized request readers can open the matching receipts for either period.

In **Requests → Library**, browse successful generations for the selected project. Open a result to preview it, download its files, or jump to its request. The Library also offers retrieval for archived outputs when [request content retention](chat-history.md) is configured.

Use **Requests → Generation jobs** to inspect jobs across the selected organization.

In Requests, the **Provider data handling** panel shows the admitted offer's saved provider, declared processing regions and retention, and recorded input types. Use the waterfall’s execution path to see the provider attempts and any downstream provider reported after dispatch.

The fal and Kinovi connectors look up the same job once more when an artifact's signed URL declares an elapsed expiry. If that lookup still yields an expired link or the link is unavailable, the connector returns HTTP 410 with `{"error":"provider_artifact_expired"}`. The waterfall records the fixed code and the request enters reconciliation. Eligible project administrators can recheck the original job through Requests.

## Follow a request into a connector

The gateway sends its execution trace ID and the span ID of the root in its OTLP export to the configured provider endpoint in a W3C `traceparent` header. Submit, recovery lookup, status polling, artifact downloads, and compatible chat calls use the same parent across worker restarts and compute failover. The gateway keeps caller trace headers and baggage out of provider requests.

On the private Operations console, open **Requests**, find the request ID, and select **Explore logs** to align recorded request milestones with the matching logs from each configured service instance. Open **Logs** directly for a service-wide search. [Configure the Operations log explorer](../deploy/monitoring/README.md#search-service-and-request-logs).

Enable `TOKENCRAFT_PLUGIN_TRACE_LOGS=true` on the fal, Kinovi, or OpenRouter plugin. Find its JSON logs by the execution `trace_id` and match `parent_span_id` to the downloaded OTLP root. Keep these logs in your operator log store. The scoped OTLP download contains gateway evidence.

[Inference plugin setup](../plugins/providers/inference/README.md#correlate-plugin-logs) · [W3C Trace Context](https://www.w3.org/TR/trace-context/#traceparent-header)

## Send traces to a collector

A project administrator can subscribe to an operator-configured OTLP/HTTP JSON destination. TokenCraft enqueues a trace when a project request first reaches a durable success, failure, or cancellation. A subscription can cover the whole project or an exact `client_ref`. Terminal events before subscription creation remain in request history.

Set **Trace sampling (%)** in **Projects → Routing → Delivery** when creating a trace subscription. The default is 100%. At 0%, the subscription receives synthetic verification tests only. TokenCraft makes a stable selection per subscription using the recorded chat session, the caller's trace ID when there is no chat session, or the individual request receipt when there is neither. Selection also includes the request's account, project, and client. A recorded chat session follows the same actor and credential scope as Requests → Sessions. Matching requests in one session therefore share a decision for this subscription. Different subscriptions can select different sessions.

The collector receives the request and trace IDs, caller trace link when known, and redacted lifecycle spans and event codes. The body contains timing and status metadata. TokenCraft stores the serialized body before transmission so retries and redrives can reuse the same bytes and `webhook-id`. The receiver uses the subscription secret to verify `webhook-signature` over the raw request body, then uses `webhook-id` to deduplicate. [Manage project webhooks](api-contracts.md#manage-project-webhooks) · [Configure destinations](deployment.md#run-behind-an-https-ingress)

Choose **Send synthetic test** on an OTLP subscription to check the collector without using a request. The test arrives as one span named `tokencraft.webhook.test` with `tokencraft.synthetic=true`. Open the test delivery to see the signing version, response code, and retries. [Verify a delivery destination](api-contracts.md#verify-a-delivery-destination)
