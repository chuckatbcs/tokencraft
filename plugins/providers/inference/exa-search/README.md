# Exa Search connector

This queued connector runs bounded public-source searches on an exact TokenCraft offer. It sends plain-language queries to Exa's indexed `lite` search with moderation and highlights enabled. Configure a reviewed allowlist of public DNS names. The connector sends only the selected allowlist and returns HTTPS citations whose host exactly matches it. [Exa Search API](https://exa.ai/docs/reference/search)

## Configure

Use Node.js 22. Create a `web_search` offer with JSON output using the [search binding](bindings.example.json). Set `inference` pricing with `search_requests` units, one request per job and your reviewed rate. Declare processing regions, retention, training, and assurance only where verified for the actual service.

| Variable | Purpose |
| --- | --- |
| `TOKENCRAFT_CONNECTOR_TOKEN_EXA_SEARCH` | Connector service credential shared with the gateway binding |
| `EXA_API_KEY` | Exa credential kept in the connector process |
| `TOKENCRAFT_EXA_SEARCH_STATE` | Persistent private directory, owned by the connector process |
| `TOKENCRAFT_EXA_SEARCH_STATE_KEY` | Stable 32-byte encryption key encoded as 64 hex characters |
| `TOKENCRAFT_EXA_SEARCH_DOMAINS` | Comma-separated exact lowercase public DNS names, up to 32 |
| `TOKENCRAFT_EXA_SEARCH_ALIAS` | Connector alias matching the offer's `upstream_model`, default `exa-lite` |
| `PORT` | Loopback connector port, default `4027` |
| `TOKENCRAFT_EXA_SEARCH_API_ORIGIN` | Leave unset to use `https://api.exa.ai`. An HTTP loopback origin is available for tests. |

Run `npm start` in this directory. Validate the merged catalog and binding set with `api-gateway catalog check-bindings --catalog ./catalog.json` using your normal connector environment. Upgrade the API, dispatch workers, and connector before publishing search offers. Configure project eligibility and any required data policy before exposing them. [Binding preflight](../../../../docs/provider-connectors.md#check-catalog-bindings)

Use one active connector process per state directory and preserve that directory and encryption key across restarts. Connector results are encrypted and expire after 20 minutes. The connector retains small outcome records for receipt reconciliation. If acknowledgement is ambiguous, check the existing TokenCraft receipt and reconcile before creating a new one. Use `npm test` for loopback-only checks covering the destination and duplicate-send fences.

[TokenCraft Web Search API](../../../../docs/api-schema.md#search-reviewed-public-sources)

## Configure cached page fetch

Create a separate `web_fetch` offer with JSON output using the [fetch binding](fetch.bindings.example.json). Set `inference` pricing with `fetch_requests` units, one request per job and your reviewed rate. Start a separate connector instance with `TOKENCRAFT_EXA_OPERATION=web_fetch`. Configure `TOKENCRAFT_EXA_FETCH_STATE`, `TOKENCRAFT_EXA_FETCH_STATE_KEY`, and `TOKENCRAFT_EXA_FETCH_DOMAINS` for that instance, using a distinct persistent journal and the reviewed public hostname list. Set `TOKENCRAFT_CONNECTOR_TOKEN_EXA_FETCH` in the binding and connector. The model alias defaults to `exa-contents`, the port to `4028`, and `EXA_API_KEY` stays in the connector. `TOKENCRAFT_EXA_FETCH_API_ORIGIN` permits a loopback fixture and defaults to `https://api.exa.ai`.

The connector sends exactly one URL to Exa `/contents` in cache-only mode and returns only text for the requested URL. It requires a matching cached status and result URL. The fixed supplier connection rejects redirects and requests only the selected page's text. The gateway applies the fetch offer's scoped routing, retention, and budget controls. Deploy updated gateway APIs and workers and check the reviewed binding before publishing the offer. [Exa Contents API](https://exa.ai/docs/reference/get-contents) · [TokenCraft Web Fetch API](../../../../docs/api-schema.md#fetch-a-cached-public-page)
