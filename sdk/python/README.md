# TokenCraft Python SDK

Use TokenCraft from Python 3.11 or newer. The synchronous client uses the Python standard library and has no runtime dependencies.

## Install from a checkout

```sh
python -m venv .venv
. .venv/bin/activate
python -m pip install ./sdk/python
```

The distribution is `tokencraft-sdk` and the import is `tokencraft`. Pass your gateway origin and a TokenCraft **project bearer key**. For client isolation, use a credential bound to that client. Each method uses the scope authorized by the gateway for that key. Use HTTPS for network deployments. The client also accepts HTTP for local development.

## Chat Completions and Responses

```python
import os
from uuid import uuid4

from tokencraft import ChatInput, TokenCraftClient

client = TokenCraftClient(os.environ["TOKENCRAFT_BASE_URL"], os.environ["TOKENCRAFT_API_KEY"])
chat: ChatInput = {
    "model": os.environ["TOKENCRAFT_CHAT_MODEL"],
    "messages": [{"role": "user", "content": "Explain why the sky is blue in one sentence."}],
    "max_completion_tokens": 96,
}
# Persist the key and body before submitting if you need to recover this call.
key = uuid4().hex
completion = client.chat_completion(chat, idempotency_key=key, max_cost_nanos=10_000_000)
print(completion.value["choices"][0]["message"]["content"])
print(completion.receipt.request_id)

response = client.create_response({"model": chat["model"], "input": "Give me one example."})
print(response.value["output"])
```

Use a model available to your project. `models(operation="chat")` and `model_offers(model)` read your scoped catalog. Compatible inference requires `requests:submit` and `requests:read`. `max_cost_nanos` is an estimated USD nanos cap checked by TokenCraft. Buffered results include the native request receipt. The Responses object has its own `resp_…` identifier.

To filter offers by declared processing and retention requirements, use `models(region="us-east", zdr=True, sort="pricing-low-to-high")` with a region ID from your catalog. `zdr=True` requires declared zero upstream retention and `zdr=False` requires declared positive retention. Price-sorted results can include `chat_price["data_handling"]` from the same offer that supplies both token rates.

Open a stream with `with` so normal completion, exceptions, and early exits close the connection.

```python
with client.stream_chat_completion(chat, idempotency_key=uuid4().hex) as stream:
    print(stream.receipt.request_id)
    for chunk in stream:
        for choice in chunk["choices"]:
            print(choice["delta"].get("content", ""), end="", flush=True)

with client.stream_response({"model": chat["model"], "input": "Say hello."}) as stream:
    for event in stream:
        if event["type"] == "response.output_text.delta":
            print(event["delta"], end="", flush=True)
```

A Chat Completions stream requires the gateway’s `[DONE]` marker. A Responses stream yields the completed or incomplete terminal event. An in-band error or missing terminal event raises `TokenCraftError` with the receipt if headers were received. Closing a stream ends local delivery. Use `status` to inspect the admitted request.

## Provider-native chat batches

Discover a scoped batch model with `models(operation="chat_batch")` and provide an estimated USD cap for the whole batch. The provider handles the ordered requests as one job.

```python
from tokencraft import ProviderChatBatchRow

rows: list[ProviderChatBatchRow] = [
    {"custom_id": "title-1", "prompt": "Suggest one short title for a recipe guide.", "max_output_tokens": 32},
]
batch = client.submit_provider_chat_batch(
    os.environ["TOKENCRAFT_BATCH_MODEL"], rows, idempotency_key=uuid4().hex, max_cost_nanos=10_000_000,
)
status = client.wait(batch.request_id, timeout=30 * 60, poll_interval=15)
if status["status"] == "succeeded":
    print(client.result(batch.request_id)["result"]["inference"])
```

Reuse the same key and ordered rows for admission replay. An optional `quote_id` binds the submission to a reviewed signed quote. Keep the receipt to continue checking the same group after a local wait times out.

## Run model regressions in CI

Use `python -m tokencraft.evaluation` to run the same deterministic text checks as Playground Evaluations. Supply a UTF-8 JSON case file up to 64 KiB with 1–8 cases and choose 2–4 distinct concrete project model IDs. The gateway runs one compatible Chat batch in case order, with the selected models in the order given. Keep the reviewed case file private if it contains sensitive prompts or expected answers.

```json
[
  {"name":"Arithmetic","prompt":"Return only the sum of 8 and 13.","check":{"exact":"21"}},
  {"name":"Classification","prompt":"Return JSON with category set to the animal class of a salmon.","check":{"pointer":"/category","equals":"fish"}}
]
```

`exact` trims surrounding whitespace. `contains` checks for a case-sensitive substring. A JSON Pointer check compares a scalar at the given path, using normal `~0` and `~1` escapes. The empty pointer checks the whole JSON value. Prompts go to the selected providers. Expected answers, output text, and case names stay out of the plan, gateway batch metadata, and CI report.

```sh
python -m tokencraft.evaluation plan --cases cases.json --plan evaluation-plan.json \
  --account "$TOKENCRAFT_ACCOUNT_ID" --project "$TOKENCRAFT_PROJECT_ID" \
  --client "$TOKENCRAFT_CLIENT_REF" --model "$MODEL_A" --model "$MODEL_B" \
  --max-tokens 256 --max-cost-nanos 1000000 --max-total-cost-nanos 4000000

python -m tokencraft.evaluation submit --cases cases.json --plan evaluation-plan.json \
  --approve "$APPROVAL_SHA256"

python -m tokencraft.evaluation grade --cases cases.json --plan evaluation-plan.json \
  --batch "$BATCH_ID" --wait-seconds 120 --max-p90-ms 15000 \
  --max-reported-cost-nanos 4000000 > evaluation-report.json
```

Plan creation is offline. Review the case file, scope, model list, and both integer nano-USD estimate caps. The per-row cap multiplied by the request count must fit the total cap. Pass the printed `approval_sha256` as `APPROVAL_SHA256` after review. Set `TOKENCRAFT_GATEWAY` and `TOKENCRAFT_API_KEY` in the execution environment. Use a project key with `requests:submit` and `requests:read` to submit, or `requests:read` to grade. Omit `--client` only for an unattributed run with an unbound project key.

Keep the plan and batch ID. If submission is interrupted, rerun `submit` with the unchanged plan and approval to replay its original key. It rechecks current scope and model eligibility. An accepted batch may still be running, so rerun `grade` for the same ID while retained results are available. The report includes case ordinals, scoped receipt IDs, deterministic outcomes, and available gateway timing and provider-reported cost.

By default, grading requires every check to pass. Pass `--baseline previous-report.json` to fail when a previously passing case regresses for a matching model. Use `--reference-model MODEL` to compare every current model against a specified model in that baseline, or include `--require-pass` to enforce absolute success as well. A baseline must have complete grades and match the exact case file digest, scope, and output token limit. Case ordinals match even if the model list is reordered.

`--max-p90-ms` gates each model's nearest-rank p90 of gateway end-to-end receipt timings, including queue time. `--max-reported-cost-nanos` gates total observed provider cost across the batch. Both gates require complete measurements and preserve observed zero. The reviewed estimate caps apply at admission. Reported cost is a separate evidence stream.

| Exit | Result |
| --- | --- |
| 0 | Plan saved, batch accepted, or grading gates passed |
| 1 | A deterministic check, baseline regression, or performance gate failed |
| 2 | Pending batch, unavailable output or required evidence, authorization, or gateway error |
| 3 | Invalid arguments, plan, approval, suite, or baseline |

The CLI uses deterministic output checks against retained results from the project. [Ori Eval announcement](https://openrouter.ai/blog/announcements/ori-eval/) · [OpenRouter regression testing guide](https://openrouter.ai/blog/tutorials/ai-agent-regression-testing-after-a-prompt-or-model-change/)

## Background Responses

Use an explicit idempotency key to enqueue a compatible response and retrieve its retained output later. To recover an uncertain admission, call `recover_receipt` with the original key and credential. The native receipt ID and the compatible response ID share the same suffix. Replay returns the original IDs.

```python
job = client.submit_background_response(
    {"model": chat["model"], "input": "Give me three examples."},
    idempotency_key=uuid4().hex,
    max_cost_nanos=10_000_000,
)
client.wait(job.receipt.request_id)
response = client.background_response(job.value["id"])
if response.get("result_status") == "available":
    print(response["output"])
```

The background status includes the native `request_status` and the current result availability. Use `cancel_background_response` with `requests:cancel` before the paid provider send. Background execution uses buffered output and project retention. Client-bound project credentials also constrain admission, recovery, and cancellation to their authorized client.

## Router activity

Use `router_activity` to read observed admissions through `auto-code` or `zero-rated` with `requests:read`. Supply both `from_date` and `to_date` for a UTC window up to 31 days. The start day is inclusive and the end day is exclusive. With both omitted, the gateway returns its most recent seven UTC days. An optional `client_ref` narrows the authorized scope.

```python
from datetime import date

report = client.router_activity("auto-code", from_date=date(2026, 12, 1), to_date=date(2026, 12, 7))
for row in report["buckets"]:
    print(row["day"], row["model"], row["provider"], row["latest_request_id"])
    print(row["estimated_usd_nanos"], row["provider_reported_usd_nanos"])
```

Amounts remain exact nano-USD strings. An observed zero is `"0"`. A missing provider-reported amount is `None`. Each row includes the count of requests with provider cost evidence.

## Quote, submit, and retrieve a private result

Start the [synthetic image fixture](../../docs/quickstart.md#start-the-fixture). In a second terminal at the checkout root, provision a fixture key and run the image example.

```sh
export TOKENCRAFT_BASE_URL=http://localhost:4000
export TOKENCRAFT_API_KEY="$(bash examples/connector/quickstart.sh --key-only)"
export TOKENCRAFT_REQUEST_KEY="python-$(openssl rand -hex 16)"
export TOKENCRAFT_OUTPUT_DIR="$(mktemp -d)"
python sdk/python/examples/first_image.py
```

The example calls `quote` for a signed, expiring estimate, submits the normalized quoted input, verifies explicitly replayed and recovered receipts, waits for the terminal status, and writes a checksum-verified PNG. To pin a route, pass `pinned_offer_id` to `quote`. `submit` carries the returned pin and normalized input into the durable request. Cost estimates and lifecycle state are available in `status`. Call `cancel` with a key that has `requests:cancel` to cancel eligible work.

Use `upload_asset(data, content_type="image/png")` for supported private generation inputs up to 16 MiB. It sends and verifies SHA-256, length, content type, and the scoped asset receipt. Read its metadata with `asset_metadata(asset["id"])` and use its ID in the supported operation's asset reference. Call `retain_asset(asset["id"])` to keep the same input for 30 days from first retention. `download_artifact(request_id, artifact)` takes the saved output reference from a native result and verifies its size and SHA-256 before returning bytes. Use `location="archived"` for an artifact available through the retained-content endpoint. Downloads support up to 8 MiB for the gateway's PNG, MP4, WAV, and binary glTF artifact formats.

For local PDF text extraction, upload with `content_type="application/pdf"`. Use `PdfTextPart` for an asset part with `kind="document"` and `source={"type": "pdf_text", "id": asset["id"]}` inside a user message. The gateway invokes its configured local extractor and sends the resulting text to the chosen model. [Private PDF request format](../../docs/api-schema.md#read-text-from-a-private-pdf-in-chat)

For a scanned PDF, use `PdfOcrPart` with `source={"type": "pdf_ocr", "id": asset["id"]}`. This selects the operator-configured local OCR flow. [Scanned PDF request format](../../docs/api-schema.md#read-a-scanned-private-pdf-with-local-ocr)

Call `client.model_retirements()` to read the project’s scheduled cutoffs and visible replacement recommendations. [Model retirement schedules](../../docs/api-schema.md#read-model-retirement-schedules)

Call `client.model_retirement_impact(model, period="7d", client_ref=client_ref)` for recent exact-model activity. The impact read requires catalog visibility and request-read access.

Call `client.models(model_authors=["studio-labs"], arch="studio-text")` for reviewed model author and family filters. The scoped response includes `model_metadata` only for visible concrete models and aliases to those models. [Model metadata filters](../../docs/api-schema.md#discover-models-by-author-and-family)

## Timeouts and recovery

The constructor's `timeout` is a socket timeout in seconds. `wait` uses a monotonic polling deadline, conditional status requests, and the gateway's retry hints. It returns the terminal state, including `awaiting_reconciliation`. A socket timeout or interrupted stream can leave an accepted request running.

For uncertain admission, keep the original idempotency key and intent and call `recover_receipt(idempotency_key=key)` using the same credential. A missing receipt is an HTTP 404 `TokenCraftError`. Its `receipt_checked_at` records when the gateway checked under the admission lock, when available. You can then choose to replay the same intent according to the [gateway recovery contract](../../docs/quickstart.md#recover-a-request). The SDK makes one attempt for mutations and reports redirects as HTTP errors. HTTP and stream errors expose the gateway's code and message and include its receipt, parameter, or retry hint when available.

The package types cover the methods and common fields documented here. The client passes through additional JSON fields of these routes, including provider-specific data returned by the gateway.

## Run the tests

```sh
cd sdk/python
PYTHONPATH=src python -B -m unittest discover -s tests -v
```
