# API contracts

Use the [OpenAPI 3.1 snapshot](../contracts/openapi.json) for HTTP clients and the [connector primitive registry](../crates/core/provider-mapping/schemas/v1.json) for provider mappings. A running gateway serves these contracts at `GET /openapi.json` and `GET /v1/schemas/primitives`. The OpenAPI catalog operations distinguish public offers and model quotes from project-scoped quotes.

Open `/docs/api` in the console for individual operation pages. The [API schema walkthrough](api-schema.md) explains the shared conventions from quote through delivery.

The hosted console publishes its release contract at `/openapi.json` and `/docs/openapi.json`. Both URLs serve the same checked-in snapshot used by the reference. Fetch `/openapi.json` from the gateway origin to inspect the contract from the running server.

The [hosted release check](deployment.md#run-behind-an-https-ingress) compares all three contract URLs and confirms that the console's `/v1/` proxy reaches a protected route from the release. A passing readiness probe alone establishes service readiness. Contract and routing checks establish release alignment.

## Public discovery and quote responses

`GET /v1/catalog/offers` returns `PublicOffer` rows with stable offer IDs, gateway provider IDs, model aliases, a boolean `fixture` indicator, capabilities and customer quote prices. Public identifiers can identify a vendor. Choose them accordingly. The gateway applies the existing cell, account visibility and retirement checks before returning a row. An active rate feed can include per-offer deadlines in `rate_valid_until`.

Connector bindings, adapter names, upstream model paths, import provenance, assurance evidence, mock latency and routing priorities belong to configuration. Public clients should use `fixture` for simulation labels and capabilities for workload selection. Upgrade clients that require `adapter` before this gateway rollout. Older gateways can omit `fixture`. The Rust and TypeScript SDKs model that case as an unknown value.

`POST /v1/quotes` returns a public estimate. Both candidates and alternatives can include a `rate_valid_until` timestamp. They omit the supplier source and imported preset reference. The quote ID and normalized input still identify the original intent. Use `POST /v1/catalog/quotes` for a model-only estimate. Authorized scoped quotes, configuration, receipts and diagnostics keep their existing access controls and evidence.

## Entity IDs

TokenCraft issues [Craft IDs](https://github.com/storytold/craft-conventions/blob/main/craft_id.md) for entity keys and API resource IDs. New IDs such as `user_01jgfjjz3vfvjc7v0b9vhvkzbp` use the ULID binary layout with 48 bits of Unix milliseconds and 80 cryptographically random bits encoded in lowercase Crockford Base32.

Store each ID as a variable-length, case-sensitive string and pass it back verbatim. Use documented timestamps for chronology and the supplied cursors for pagination. Previously issued IDs retain their original text and resolve through the same API routes. Shared identity provider subjects, storage object locators, and credential tokens have their own formats.

### TokenCraft ID prefixes

All newly issued prefixes below use the same lowercase Crockford ULID body, with no cluster code. The [Rust types](https://github.com/storytold/tokencraft/blob/main/crates/core/ids/src/lib.rs) and [PostgreSQL defaults](https://github.com/storytold/tokencraft/blob/main/crates/db/migrations/0205_crockford_entity_ids.sql) map them to individual resources. The [latest default changes](https://github.com/storytold/tokencraft/blob/main/crates/db/migrations/0209_craft_entity_ids.sql) cover users and legacy webhook tables.

| Resources | Prefixes |
| --- | --- |
| Accounts and identity | `acct_`, `user_`, `sso_`, `ssodisc_`, `mem_`, `inv_`, `sess_`, `enduser_`, `avatar_`, `uaf_`, `emailchg_`, `emailver_`, `pwreset_`, `legal_` |
| Keys and delegation | `key_`, `pkey_`, `mkey_`, `mcpgrant_`, `svc_`, `idem_` |
| Projects, requests, and data | `proj_`, `req_`, `dsp_`, `batch_`, `asset_`, `arc_`, `ans_`, `report_`, `evt_`, `exp_` |
| Workflows and job execution | `wf_`, `wfa_`, `wfk_`, `wfr_`, `wfu_`, `job_`, `jevt_`, `slice_`, `file_`, `out_`, `ingest_`, `task_` |
| Billing | `cust_`, `pm_`, `txn_`, `refill_`, `limit_`, `sevt_`, `bevt_`, `invoice_`, `topup_`, `bal_` |
| Webhooks, mail, and logs | `whs_` (gateway subscription), `whd_` (gateway delivery), `webhook_secret_`, `hook_delivery_`, `iwh_`, `mail_`, `rlog_`, `pcall_`, `uaudit_`, `aaudit_`, `impaudit_` |
| Rollups and labels | `roll_`, `rolla_`, `rollc_`, `rolll_`, `sum_`, `cl_` |

The legacy local user prefix `usr_` stays reserved and remains valid on existing TokenCraft users. The shared Craft ID mapping still uses its existing UUID encoding. Existing webhook secrets and legacy webhook deliveries keep their historical `whs_` and `whd_` values.

## Organization access

Organization-scoped sessions, account and project API keys, workflow app keys, delegated MCP credentials, and invitations require an active organization. Suspended, closed, and soft-deleted organizations deny new access. Workers can finish requests and workflow runs admitted before the change. User identity routes remain available for signing in and managing sessions.

Account API keys use the organization's default project. The key list shows a coarse last-used timestamp. The gateway can defer that write when the database is busy, and the jobs sweeper also updates the timestamp from recorded activity.

New account API keys start with `tokencraft_api_`. Previously issued `foundation_api_` keys continue to authenticate with their original secrets.

On routes that accept keys or a browser session, send a single explicit credential header. Project keys use `Authorization: Bearer`. Account keys also support `X-API-Key` and their documented Authorization formats. A supplied key header must contain a valid key for that route. Requests using a browser session alone omit both key headers and supply one session cookie.

Accept an invitation with a session for the addressed email. Send the short code or magic-link token as `{"invitation":"…"}` to `POST /v1/invitations/{id}/accept`. A session whose email is already verified can post without a body. The same address check applies when redeeming an invitation during signup. Issue an invitation to the new address if the recipient uses a different email for TokenCraft.

Email verification links apply to the address active when the link was requested. An address change clears verification and expires outstanding links. Request a fresh link after changing your email. When you request another link, use the most recently issued one.

Password-reset links stop working when the email or password changes, including after another reset succeeds. A successful reset ends every existing session when `logout_other_sessions` is true.

Email and password changes, login-method changes, and device revocations recheck the acting session inside the write transaction. If the session ends while the change is waiting to write, the request returns `401` without applying the change.

Password sign-in and signup for an existing user recheck the verified identity before issuing a session. SSO sign-in rechecks the connected provider identity. Existing-user signup commits invitation redemption and session creation together.

Concurrent signup requests can resolve to the same user after verifying the saved password or the linked SSO subject. Each user can connect one identity per provider. An identity already connected to another user returns `409`.

During a rolling upgrade, a single pending sign-in from the previous gateway can still finish with its original browser binding. If several older sign-in tabs are pending, start a fresh sign-in. Established sessions are unaffected.

On a fresh visit to the hosted homepage, the console can send `{"action":"resume"}` to `POST /v1/auth/craft/start`. This uses a five-minute, browser-bound `prompt=none` check. Only an existing linked account can reach the dashboard this way. Guests and unlinked visitors return to the public page. An existing session, pending flow or local sign-out blocks the check. The action takes no other fields.

The hosted console starts sign-in through `POST /v1/auth/craft/start` on the console origin. Ordinary sign-in reuses an active Craft ID browser session. Use `reauthenticate: true` to switch accounts. TokenCraft requests a fresh sign-in after local logout and when proving account ownership. Use `intent: "register"` to open registration and `return_to` to preserve a same-origin destination. The browser binding and single-use callback expire together after the interval returned by Craft Auth, up to 15 minutes for ordinary sign-in and five minutes for registration and linking.

For shared sessions outside impersonation, `GET /v1/auth/me` returns the configured issuer’s `account_manager_url` even before a profile is available. For a signed-in account with a shared profile, `GET /v1/auth/me` includes optional `craft_profile` with `handle`, `display_name` and `picture`. A null picture clears the current photo. The console uses the account settings link for edits. Local accounts, impersonation and sessions without a profile retain the existing editor. This presentation data never selects an account or grants access.

The console may receive an optional `appearance` on `GET /v1/auth/me` for a verified Craft ID browser session. It contains `artwork_style` (fold or blueprint), two nullable hex colors (`primary_color`, `secondary_color`) and a nullable `mode` (light, dark or system). A prior service, local login or impersonation can omit the field. Only this UI lookup requests the preference. Device overrides remain local and account edits happen in Crafting Hub. Marketing retains its own palette and artwork.

For a shared Craft ID session, `GET /v1/auth/me` returns `shared_language` and `preferred_locale`. When `shared_language` is true, the console can use a same-origin `POST /v1/auth/craft/language` with `{"preferred_locale":"fr"}`. Supported values are `en`, `es`, `fr`, `de` and `pt-BR`. Send `null` to use each device's language. A successful request returns `204`. Other apps read the preference on their next Craft ID session check. Local and impersonated sessions cannot change the Craft ID preference.

Existing users can prove their TokenCraft password or an attached Google or GitHub account, authenticate again with Craft ID, and confirm at `/v1/auth/craft/confirm`. The provider actions `connect_google` and `connect_github` use the corresponding `/v1/auth/craft/{provider}/callback`. The gateway verifies the browser-bound PKCE flow and resolves the existing provider subject. Google also requires a signed nonce and `auth_time` within five minutes.

The gateway sets `__Host-tokencraft-shared`, an opaque HttpOnly cookie. Protected requests check the session through Craft Auth and load current TokenCraft permissions. Logout revokes the shared product session and its local binding. [Production configuration](deployment.md#craft-id-in-production)

Verification and recovery each allow five link issuances per user per rolling hour, with a 60-second cooldown for the same verification address or recovery identity. An authenticated verification request at the limit returns `429` with `Retry-After`. Password-reset requests give the same `200` response whether a link was issued, delivery was suppressed, or the address is unknown. Suppressed requests leave previously issued links usable until their normal expiry or revocation.

## Poll request traces

To poll `GET /v1/requests/{id}/trace`, send the `ETag` from the previous response as `If-None-Match` with the same request and scope. An authorized `304` lets the client keep its trace evidence. Use the new `TokenCraft-Trace-Observed-At` timestamp to advance the clock for any open intervals. When evidence changes, the gateway returns `200` with the new snapshot. Responses remain private and non-storable.

## Exchange an OIDC workload assertion

An operator can bind a CI job or workload identity to an existing project service principal. Set `TOKENCRAFT_WORKLOAD_TRUST` to a version 1 JSON registry on every API replica after migration `0161`. Put public verification keys from the issuer in `issuers[].jwks`. Use HTTPS issuer identifiers and signing keys with distinct `kid` values in `RS256` or `ES256` format. Publish updated public keys to each API replica and restart those replicas when the issuer rotates its signing keys.

Each entry in `bindings` uses an `id`, a registry `issuer` ID, the exact `audience` and `subject` expected in the assertion, and the target `account_id`, `project_id`, and `principal_id`. Assign a dedicated audience from the identity provider for each trust boundary. Optional `required_claims` adds exact string matches such as a repository ID. The assertion needs a valid signature, `iat`, and `exp`. `max_token_age_seconds` defaults to 600 and accepts 30 through 900. The exchanged token expires at the earlier of the assertion's expiry or its issuance time plus this maximum age.

The example below builds a registry from the operator's public JWKS file and selected principal IDs. Set `TC_WORKLOAD_ISSUER`, `TC_WORKLOAD_AUDIENCE`, `TC_WORKLOAD_SUBJECT`, `TC_ACCOUNT_ID`, `TC_PROJECT_ID`, and `TC_PRINCIPAL_ID` to their corresponding values.

```sh
jq -n --slurpfile jwks "$TC_WORKLOAD_PUBLIC_JWKS" \
  --arg issuer "$TC_WORKLOAD_ISSUER" --arg audience "$TC_WORKLOAD_AUDIENCE" --arg subject "$TC_WORKLOAD_SUBJECT" \
  --arg account "$TC_ACCOUNT_ID" --arg project "$TC_PROJECT_ID" --arg principal "$TC_PRINCIPAL_ID" \
  '{version:1,issuers:[{id:"ci",issuer:$issuer,jwks:$jwks[0]}],
    bindings:[{id:"ci-build",issuer:"ci",audience:$audience,subject:$subject,
               account_id:$account,project_id:$project,principal_id:$principal}]}' > "$TOKENCRAFT_WORKLOAD_TRUST"
```

Call `POST /v1/auth/workload-exchange` with JSON `{"binding":"ci-build","subject_token":"<signed assertion>"}`. Use the returned `access_token` as `Authorization: Bearer` on project APIs. The response includes `expires_at`, `expires_in`, and the scoped principal and credential IDs. Retrying the same assertion returns its existing active credential without extending its expiry. The credential uses the principal's scopes, client reference, and budget. **Projects → API keys** lists active workload tokens under the principal's token history, where an administrator can revoke an individual token or the principal. Exchange credentials are limited to 128 per principal until they expire.

## Manage project chat presets

Use `/v1/projects/{project}/presets` to store reusable chat configuration. An organization administrator creates a preset with a browser session and `account_id`. Read access requires `requests:read` through a project session or bearer key with access to the project. Access requires a credential without a client binding. Account API keys use the organization's default project.

Send `POST` with a `slug` and a `config` object. A config contains a TokenCraft `model` alias and can include `system_message`, `temperature`, and `top_p`. The slug uses 1–48 lowercase letters or digits with single hyphens between groups. A system message can contain up to 4096 UTF-8 bytes. Save shared instructions in this field and keep credentials in your secret store.

For routed presets, add `fallback_models` with up to three additional distinct concrete model aliases in attempt order. Add `provider` with any of `only`, `ignore`, `order`, `sort`, `quantizations`, or `max_price`. Provider lists accept up to 32 distinct catalog IDs. `order` and `sort` are mutually exclusive. The supported sorts are `price`, `latency`, `throughput`, and `balanced`. **Projects → Presets → Provider routing** accepts allowed quantizations and prompt and completion rate ceilings in USD per million tokens. The gateway applies these preferences to the full model chain under current project routing and eligibility rules. If a revision saves `provider`, requests using that revision must omit the compatibility provider object and legacy provider selection headers.

During a rolling upgrade, an older gateway replica rejects a run that references a routed revision. Complete the gateway upgrade before relying on routed presets in callers.

Use `GET /v1/projects/{project}/presets/{slug}` to read the latest revision. Provide `expected_revision` and the full replacement `config` with `PUT` to append a new revision. A stale revision returns `409`.

In **Projects → Chat presets → Revision history**, choose **Restore as current**, review the earlier configuration, and explicitly publish it as a new revision. The direct organization administrator session calls `POST /v1/projects/{project}/presets/{slug}/versions/{revision}/restore?account_id={account}` with `{"expected_revision": 3}` using the current revision it reviewed. The source revision must be earlier. The gateway copies the exact saved configuration, publishes the next revision, and audits the actor and source revision. The unpinned alias resolves to the restored configuration after publication. Pinned aliases continue to resolve to their own immutable revisions, and normal model availability, routing policies, and request limits apply when they are used.

Successful publication returns `201` with `preset`, `restored_from_revision`, and `current_revision`. If the response is lost, repeat the same path and `expected_revision` as the same administrator to recover the original `preset` with `200`. A later edit can make `current_revision` newer than the restored `preset.revision`. An unrelated concurrent change returns `409`. Read current and review before making a new restore attempt.

Each preset response includes `slug`, `revision`, `config`, and `created_at`. `GET /v1/projects/{project}/presets` lists up to 25 current revisions by slug. Send `next_after` as `after` to continue. `GET /v1/projects/{project}/presets/{slug}/versions` lists up to 25 revisions, newest first. Send `next_before` as `before` to continue. Use the same account and project for each page.

## Inspect provider data handling

Open **Providers → Provider data handling** to compare the offers visible in the active project. Each provider summary reflects the displayed offers. Expand a provider to review the declared region set, retention bound, and execution lane for each exact offer. Model offer details link to the same scoped view. Unknown values indicate a missing catalog declaration. Mixed offer declarations appear as **Varies**. The directory currently shows **Unknown** for training policies.

Use `GET /v1/catalog/providers/scoped?account_id={account}&project_id={project}` with an authorized project session or key with `requests:submit`. The response includes the effective scope, catalog revision, policy requirements, and visible offer IDs. Offers inherit the scoped catalog's sharing, connection, provider, and principal rules. Each offer's `data_policy` evaluates the configured region and retention requirements. Use a scoped quote to check a workload's eligibility and current availability.

The data-handling declarations describe the configured upstream offer path, including downstream aggregators. TokenCraft's own [content retention settings](chat-history.md) apply separately.

## Connect an inference app with PKCE

The project **Inference apps** settings let an organization owner or administrator register a fixed application without issuing a credential. The registration specifies its exact callback, client reference, project permissions, and key lifetime. A callback must use canonical HTTPS with a path, or an exact HTTP URL using the literal `127.0.0.1` or `[::1]` address and a registered port. Query strings, fragments, and user information are rejected. Register a CLI callback with a fixed port and have the CLI bind that port before opening the browser.

Use `POST /v1/projects/{project}/inference-apps?account_id={account}` with the administrator's browser session:

```json
{"name":"Studio Runner","redirect_uri":"https://app.example/oauth/callback","client_ref":"studio:primary","scopes":["requests:submit","requests:read"],"key_ttl_hours":24}
```

The registration returns a public `client_id`. A key lifetime is required and can range from 1 to 720 hours. The submit scope is required. Requests stay within the selected project and any fixed client reference, and its routing and spend guardrails apply.

1. Generate a fresh random PKCE `code_verifier` and an independent random `state`. Keep them in the app until the callback. Compute `code_challenge` as the unpadded base64url encoding of the verifier's SHA-256 digest.
2. Open the gateway's `/inference/oauth/authorize` in a browser with `response_type=code`, the `client_id`, registered `redirect_uri`, `code_challenge_method=S256`, `code_challenge`, and `state`. The signed-in administrator reviews the fixed permissions, project, client, callback, and key lifetime.
3. Accept a browser form POST at the exact registered callback. Validate the returned `state` and `iss` against the app's pending request and the expected gateway origin. The POST carries either `code` or `error=access_denied`. Configure the callback to accept an `application/x-www-form-urlencoded` POST and keep its body out of logs.
4. From the application's backend or CLI, exchange the code within five minutes with a JSON POST to the gateway's `/v1/auth/inference/token`. Send `grant_type` with value `authorization_code`, `client_id`, `redirect_uri`, `code`, and `code_verifier`. The `access_token` is a project API key returned once with its `key_id`, `expires_in`, and `expires_at`. Store it in the app's secret store and send it as a bearer token on inference requests.

Exchange rechecks the original session and current administrator role. A missing response after exchange requires fresh consent. The app starts with an unattached service principal. Project credential administrators and delegated management keys with the matching client and permissions can rotate or revoke its ordinary project keys. Those credentials use the authorized rotation path's expiration rules. Use `DELETE /v1/projects/{project}/inference-apps/{client_id}?account_id={account}` to revoke the registration and every credential for its principal, including rotations. The revoked principal cannot issue more keys or become attached. [Gateway configuration](deployment.md#enable-inference-app-authorization)

## Limit one inference credential's estimated spend

In **Projects → API keys**, set a **Token budget** when issuing a key or open **Token history and revocation → Token spending limit** for an active token. The amount applies to the exact bearer credential. The existing **Spending limit** at the principal level applies across its tokens. Organization, project, client, principal, and token caps each apply to new admissions.

An organization owner or administrator can read or set the cap using `GET` or `PUT /v1/projects/{project}/keys/{key}/budget?account_id={account}`. For a legacy account key, use `/v1/accounts/{account_id}/api_keys/{key_id}/budget`. The cap applies to that key's gateway inference in the account's default project. Other inputs or client tags on an unbound key share its allowance.

Use the current `revision` as `expected_revision` in a budget update. For example, `{"expected_revision":0,"limit_usd_nanos":5000000000,"period":"daily"}` sets a $5 daily cap. Supported periods are `daily`, `weekly`, `monthly`, and `lifetime`. Calendar resets are at midnight UTC on the next day, Monday, or the first of the month. Lifetime caps have a null `resets_at`. A null amount clears the cap, a zero amount blocks positive reservations, and omitting the period preserves the schedule.

To configure the first project token atomically at issuance, include `"budget":{"limit_usd_nanos":5000000000,"period":"daily"}` when creating the service principal. A scoped management writer can send the same optional field to `POST /v1/management/inference-keys`. Include it unchanged on an issuance retry with the same idempotency key. **Rotate token** copies the selected token's cap and period to the replacement. Use `source_key_id` when posting to `/v1/projects/{project}/service-principals/{principal}/keys` for the same behavior. Management API rotations also copy their source token's policy. The replacement has a fresh balance and a distinct identity. **Issue another token** creates an independent sibling.

`GET /v1/key` includes the authenticated key's configured `budget`. Exact decimal `reserved_usd_nanos` and `remaining_usd_nanos` require `usage:read`. Accounting follows recorded credential attribution, including approved fallback reservations. A new request above its allowance returns `409 credential_budget_exceeded`. Tightening the cap affects new admissions. Eligible cancellations release their reservation, and an authorized replay returns the stored receipt without another reservation. [Migration and rollout](deployment.md#cut-over-without-schema-overlap)

## Limit a service principal's estimated spend

In the console, open **Projects → API keys** and expand **Spending limit** for the key’s service principal.

With an organization owner or administrator session, call `GET /v1/projects/{project}/service-principals/{principal}/budget?account_id={account}`. It returns the principal ID, current `revision`, `limit_usd_nanos`, exact decimal `reserved_usd_nanos`, `period`, and the next UTC `resets_at` timestamp. Set a $5 weekly estimated budget with `PUT` on the same path and `{"expected_revision":0,"limit_usd_nanos":5000000000,"period":"weekly"}`. Use the revision from the read for subsequent changes. Omit `period` to preserve the current schedule. A `null` amount clears the cap and `0` denies positive reservations. A stale revision returns `409 conflict`.

Budgets cover every token issued to the principal and include requests already admitted in the selected period. Daily windows start at midnight UTC, weekly windows start each Monday at midnight UTC, and monthly windows start on the first. A lifetime budget includes the principal's full reservation history and returns `null` for `resets_at`. New inference requests reserve their estimated USD cost, including approved fallback capacity and in-flight work. A request canceled before dispatch can release its reservation. Admission checks the principal cap alongside organization, project, and client caps. An exceeded monthly limit returns `409 monthly_budget_exceeded`. Other principal limits return `409 principal_budget_exceeded`. An authorized retry of an accepted request returns its original receipt without a new reservation.

Use the coordinated schema cutover for migration `0159`. The API and workers must enforce the selected period before accepting new admissions. [Schema rollout procedure](deployment.md#roll-out-compatible-database-changes)

## Limit a client's estimated spend

In **Projects → Routing**, expand **Per-client spending**. One exact client reference can have daily, weekly, monthly, and lifetime caps in the same project. All configured caps apply across the project's keys. An organization owner or administrator can use `GET /v1/projects/{project}/client-budgets/{client_ref}?account_id={account}`, then `PUT` to the same path with the returned `expected_revision`. The required `limit_usd_nanos` field still configures the monthly cap. Add `daily_limit_usd_nanos`, `weekly_limit_usd_nanos`, or `lifetime_limit_usd_nanos` to configure those caps in the same update. Omitted additional fields keep their values. A null amount clears its cap, and zero blocks positive reservations.

The top-level `reserved_usd_nanos` and `resets_at` still describe the UTC month. The `periods` array shows exact decimal reservations and reset times for the configured daily, weekly, and lifetime caps. Daily and weekly windows reset at midnight UTC, with weeks starting Monday. Lifetime reservations have no reset. Budget Watch shows the same windows when an exact client filter is applied. A nonmonthly client denial returns `409 client_budget_exceeded`.

The limits include native requests, authorized workflow application and customer attribution, and approved fallback estimates. Daily and weekly windows count workflow children when admitted and include outstanding workflow reservations until the work consumes or releases them. Monthly workflow reservations stay in the original admission month. Canceling work before dispatch and replaying an admitted receipt use the same reservation rules across periods.

## Limit organization and project spend

Open **Routing and access → Spending limits** at the organization or project level. Set daily, weekly, monthly, or lifetime estimated reservation caps in USD. All configured windows apply at admission. The organization totals include all of its projects, and each project can set narrower limits. The console shows each active window in **Usage → Budget Watch**. [OpenRouter workspace controls](https://openrouter.ai/docs/guides/features/workspaces/overview)

Read `GET /v1/routing-policy?account_id={account}` as an organization owner or administrator. Add `project_id={project}` to select a project. Write to the same route using `PUT`, the current `expected_revision`, and the full `policy` body. The monthly limit still uses `monthly_estimated_budget_usd_nanos`. Set `"periodic_estimated_budgets_usd_nanos":{"daily":1000000000,"weekly":5000000000,"lifetime":100000000000}` to add other windows. Omit the object to preserve its current caps. Sending the object replaces all its limits, and an empty object clears them. Values are integer nano-USD from zero through one quadrillion. Zero is a valid cap.

`monthly_budget` describes the configured monthly window. `budget_windows` lists configured daily, weekly, and lifetime windows with exact decimal reservations and UTC reset times. Weeks start Monday and the lifetime value has a null reset. Requests that exceed an organization or project daily, weekly, or lifetime cap return `409 scope_budget_exceeded`. Monthly caps retain `409 monthly_budget_exceeded`. Retrying an accepted request with its original idempotency key recovers the receipt without repeating reservation.

Daily and weekly totals count workflow child requests when admitted. Outstanding workflow reservations continue to count across resets until transferred to a child or released. Monthly workflow reservations retain their original month. Cancellation before dispatch releases eligible reservations. The same thresholds record alerts for positive limits in each window. Upgrade the gateway and workers through migration `0192` before configuring the new caps. [Schema rollout procedure](deployment.md#roll-out-compatible-database-changes)

## Read budget alert history

Expand **Budget alert history** under **Usage → Budget Watch** to see which positive reservation limits reached 80% or 100%. Each alert records the first successful admission observed at or above that threshold in its budget window, together with the reserved amount and cap at that time. An admission can reach both thresholds. Replays, later cancellations, and cap changes leave earlier alerts intact. A new UTC window can record its own alerts. A shared lifetime budget records each threshold once.

An organization owner or administrator can call `GET /v1/usage/budget-alerts?account_id={account}&project_id={project}`. The page includes organization alerts and the selected project's project, client, and principal alerts. A direct administrator session also sees exact-key alerts for that project. Omit `project_id` to read organization alerts only. Read older alerts by copying `next_before` to the `before` parameter with the same scope. Alert amounts refer to estimated reservations. They remain visible when the current Budget Watch values change.

From **Credential inventory**, open **Budget alerts** on an organization API key or project inference key. The same direct administrator session can add `credential_id={key}` to the history API to read only that key, including alerts recorded before rotation or revocation. Supply its exact `project_id` for project inference keys. For an organization key, omit `project_id` to include its alerts from the default project in effect at each admission. Each exact row has `scope: "credential"`, the exact key ID in `subject_ref`, `budget_revision`, and `credential_client_ref` for a client-bound key. A positive reservation can record 80% and 100% once per cap revision and UTC window. Rejected requests, replays and a zero cap do not generate new alerts. History starts with successful admissions after the schema 200 cutover. Exact-key alerts stay in the private console and history API.

Apply migration `0162` and reapply runtime grants before upgrading the gateway and workers. The new table starts empty. Thresholds are recorded as successful admissions are checked by upgraded processes. [Schema rollout procedure](deployment.md#roll-out-compatible-database-changes)

## Promote project routing preferences

In a target project's **Routing and access** settings, choose **Promote routing preferences**, select a source project, and review the before-and-after values. Promotion transfers project aspect ratio tolerance defaults, media output defaults, route ranking, chat provider ranking, model quality and usage floors, and the routing advisor preference. Use the corresponding settings for provider access, offer overrides, spending limits, capacity, privacy, credentials, grants, and organization policy.

As an organization administrator with a browser session, post `{ "source_project_id": "proj_…" }` to `/v1/projects/{target}/routing-policy/promotion/preview?account_id=…`. The source must be a different project in the same organization with a saved project policy. The response includes the two project revisions and a list of changes. Matching settings return an empty list and a null review token. A review with changes includes a single-session token valid for five minutes.

To apply the reviewed changes, put `source_project_id`, `expected_source_revision`, `expected_target_revision`, and `review_token` at `/v1/projects/{target}/routing-policy/promotion?account_id=…`. The operation validates the reviewed values and saves one new revision and audit entry in the target. A changed source or target revision returns `409`, and a new preview is required. After an interrupted apply, review again to see which changes still need to be saved.

## Set a service principal's routing guardrail

In **Projects → API keys**, expand **Routing guardrail** for a service principal. The panel shows the concrete models and providers whose current offers satisfy the organization, project, and principal policies.

With an organization owner or administrator session, read `GET /v1/projects/{project}/service-principals/{principal}/guardrail?account_id={account}`. Use its project routing `revision` to save changes with `PUT` on the same path. A stale revision returns `409 conflict`.

```json
{
  "expected_revision": 4,
  "guardrail": {
    "allowed_models": ["studio_text_chat"],
    "allowed_providers": ["self_hosted"],
    "data_requirements": {"allowed_regions": ["us-east"], "max_retention_seconds": 0}
  }
}
```

Model allowlists use concrete public catalog IDs. A request made through a moving alias must satisfy the allowlist at its resolved target. Omit a field to inherit that restriction from the parent policies. An empty model or provider array blocks every route for that principal. Send `"guardrail": {}` to remove the principal's additional restrictions.

Every credential issued to the principal shares its guardrail, including workload identity tokens. The gateway applies the rule to scoped catalog discovery, quotes, admission, and provider fallback. Before sending a queued request, the worker checks the current guardrail along with the request's admitted data restrictions. An authorized retry retains its original receipt. Changes appear in the organization audit log with the service principal as the target. Upgrade the API and worker processes together before saving guardrails for the first time.

## Manage saved Usage reports

Saved reports require a dashboard session with Usage access. List them at `GET /v1/analytics/reports` in the active account and project. Follow `next_after` with `after` to page. Open a report at `GET /v1/analytics/reports/{id}`. Each report stores configuration and a revision. The underlying observations always come from authorized Usage reads.

To create a report, encode a ULID in lowercase Crockford Base32 and prepend `report_`. Send `PUT /v1/analytics/reports/{id}` with `expected_revision: 0`, a label, a specification, and `visibility: "private"` or `"project"`. The API also accepts the existing 32-digit hexadecimal form. Project sharing requires an unbound client scope, and project readers can copy a shared report. The creator can edit or remove it. Supply the current revision when saving or deleting. Retrying the same write with its original ID and revision recovers the committed result while that revision is current. A stale change returns `409`. Removal clears the saved configuration and reserves the retired ID.

Apply migration `0165` and reapply runtime database grants before deploying the API for saved reports. [Schema rollout procedure](deployment.md#roll-out-compatible-database-changes)

## Manage project webhooks

Rotate using `POST /v1/projects/{project}/webhooks/{subscription}/rotations?account_id=…` with an administrator session, a fresh random `Idempotency-Key` of 32 to 128 allowed characters, and JSON `{"expected_signing_version":1}` using the current version. If the response is lost, the same administrator can repeat that exact request to recover the new signing key during the original 24-hour overlap. Normal subscription reads return metadata. Save the returned key in the receiver's secret store. The console keeps the rotation intent in the current browser tab while recovery is available.


When the operator configures webhook destinations, organization owners and administrators use their session cookie and the `account_id` query parameter to manage subscriptions and inspect deliveries. List the project's destination IDs, then create a subscription using one of those IDs. Request subscriptions accept an optional `client_ref`. To receive [workflow events](workflows.md#receive-terminal-events), supply `workflow_app_id` instead and omit `client_ref`. Save the signing secret from creation or rotation in the receiver's secret store. [Webhook deployment](deployment.md#run-behind-an-https-ingress)

Use `POST /v1/projects/{project}/webhooks/creations?account_id=…` with a fresh random `Idempotency-Key` of 32 to 128 allowed characters for recoverable creation. If the response is interrupted, the same administrator can send the original key and input for up to 24 hours to receive the same subscription and signing secret while it is active at signing version 1. A changed input, expired receipt, rotation, or revocation returns a conflict. The console keeps the creation intent in the current browser tab until the user dismisses the secret.

The subscription and delivery lists return up to 50 items. Send the returned `next_before` value as `before` until it is null. The detail operation includes the latest 50 delivery attempts. Redrive a failed delivery while its subscription is active to queue the original event again. A project API key can attach an allowed subscription to a request using `delivery.webhook_subscription_id` on `POST /v1/requests`.

Retrieve one subscription with `GET /v1/projects/{project}/webhooks/{subscription}?account_id={account}`. This administrator read returns the same metadata as the list, including the client reference and revocation status. A **Try in comparison** link uses that metadata to apply the subscription's client scope on both the quote and the submission. Ordinary Compare requests without an entered client reference remain unattributed.

List OTLP destination IDs with `GET /v1/projects/{project}/trace-destinations?account_id={account}`. Create an automatic trace subscription through the same creation endpoint using its destination ID and `format: "otlp"`. Set `client_ref` to scope delivery to one client. Each project can have four active trace subscriptions, and each destination and client pair can have one active subscription. Trace deliveries appear in the normal delivery list with `format: "otlp"` and use the same rotation, retry, redrive, and revocation operations. [Trace delivery](request-diagnostics.md#send-traces-to-a-collector)

For OTLP creation, `sampling_basis_points` accepts an integer from `0` through `10000`. Omit it to deliver all matching traces. List and detail responses include the effective value for OTLP subscriptions. The rate is fixed for the subscription and must match on creation replay. Disable the subscription and create a new one to change its rate. The replacement has its own sampling selection. Skipped requests produce no delivery row. Synthetic tests, already enqueued delivery retries and redrives, budget alerts, and explicitly attached webhooks continue on their own delivery paths.

In **Projects → Routing → Delivery**, choose **Budget alert webhook** to forward new project, client, and service principal budget alerts to a registered event destination. The creation API accepts `format: "budget"`. Use `client_ref` to receive only that client's budget alerts. Each project can have four active budget subscriptions, with one per destination and client pair. Organization thresholds appear in Budget Watch. Existing alert history stays available after subscription changes.

Signed `budget.threshold_reached` events include `data.budget_alert_id`, `project_id`, `scope`, `subject_ref`, `period`, `resets_at`, `threshold_percent`, and the exact decimal strings `reserved_usd_nanos` and `limit_usd_nanos`. Deduplicate repeated delivery using the event ID. The same alert has a distinct event ID for each subscription. The worker keeps the same signed body through retries and redrive. Project and client events can use any configured period. Upgrade receivers to the current SDK verifier before configuring daily, weekly, or lifetime caps. [Rust verifier](../sdk/rust/README.md#verify-budget-alerts) · [TypeScript verifier](../sdk/typescript/README.md#verify-budget-alerts)

Apply migration `0163` and upgrade API and delivery workers before activating budget subscriptions. The migration adds indexes to the webhook tables. Allow time for those index builds on installations with a large delivery history. [Schema rollout procedure](deployment.md#roll-out-compatible-database-changes)

Delivery records identify their subject with `request_id`, `workflow_run_id`, or `budget_alert_id` when present. App subscriptions receive terminal events for the assigned app.

### Verify a delivery destination

Use **Send synthetic test** in **Projects → Routing → Delivery**. An organization administrator can also send `POST /v1/projects/{project}/webhooks/{subscription}/tests?account_id=…` with a browser session, a fresh random `Idempotency-Key` of 32 to 128 allowed characters, and JSON `{"expected_signing_version":1}` using the subscription's current version. The gateway returns `202` and `{ "delivery_id": "whd_…" }` for a newly queued test. Repeat the same key and version as the same administrator to recover that ID with `200`. Use a fresh key for a new test. The route accepts one test per subscription and six per project per minute. A rate-limited request returns `429` with `Retry-After`.

The worker uses the subscription's registered destination and signing secret. Event and budget destinations receive `type: "webhook.test"` with `data: { "synthetic": true }`. OTLP destinations receive one `tokencraft.webhook.test` span with the `tokencraft.synthetic` attribute set to true. Test payloads contain no request, workflow, budget alert, or client data. Retries reuse the same body and `webhook-id`. A changed signing version or revoked subscription closes a test before the next attempt. An attempt already leased may finish. Synthetic deliveries use automatic retries and require a fresh test to start another delivery cycle.

Test rows include `synthetic: true` and `requested_signing_version`. Delivery details show `signing_version` and `signed_with_previous` when the worker generated the HTTP signature. An HTTP response, receiver timeout, and network failure have distinct attempt records. A `2xx` means the receiver acknowledged the HTTP request. Confirm signature verification in the receiver. [Rust verifiers](../sdk/rust/README.md#verify-synthetic-delivery-tests) · [TypeScript verifiers](../sdk/typescript/README.md#verify-synthetic-delivery-tests) · [Worker rollout](deployment.md#cut-over-without-schema-overlap)

Pending deliveries report `next_attempt_at` as the earliest time the worker may try again. A null value indicates that the delivery has no eligible attempt in its retry window. During a shared pause for the receiver, `receiver_available_after` shows when that pause ends. The existing `available_at` field holds the delivery's own retry time or active lease deadline. Request traces show the effective schedule on the webhook step.

Native request events carry `data.request_id`, `data.project_id`, a status matching the event type, and `data.fetch_url` in the form `/v1/requests/{id}`. The event ID uses the same suffix as the request ID. New events include `data.client_ref` when the admitted request has a client reference. This applies to successful, failed, and canceled requests. Use the optional signed field to route events for a shared receiver. Unattributed requests omit it. Retry and redrive keep the original event ID and body, including deliveries created before this field was available.

## Inspect a workflow run

The gateway console uses the saved run graph for the timeline. A project developer or administrator can request that timeline by adding `include_execution=true` and `account_id` to the run status URL with a session cookie. Application keys continue to receive the published workflow status contract.

The timeline includes the original step names and any retained child request IDs, statuses, providers, and timestamps. The step status describes the workflow. The request status describes the child inference request. When run content expires, the timeline continues to link to retained requests. Tool details and output content follow their existing retention settings.

From a child request trace, open its workflow run to return to the saved timeline. Scoped console links include the project, workflow, and run IDs so they can be reopened directly. With a project session, `GET /v1/projects/{project}/workflow-activity/parents/{request}?account_id={account}` returns the parent metadata or `null` for a standalone request.

## Attribute published workflow usage to a client

Send an optional top-level `client_ref` with the published workflow's `inputs`. For example, send `{"inputs":{},"client_ref":"studio-customer-42"}` for a workflow without required inputs. Use a stable opaque identifier. The run status echoes a supplied reference, and child requests use it in normal request history and usage filters. An invocation without it keeps the app ID as the child request reference.

A signed terminal webhook includes the same reference in `data.client_ref`, so a shared app receiver can route notifications to the associated customer. Runs submitted without a reference omit the field. Existing webhook deliveries retain their original payload.

An app key can submit for multiple customers. The application budget still covers all of that app's runs. A configured client budget also covers the tagged customer's runs and native requests. The idempotency key stays scoped to the app and workflow. Reusing it with a different client reference for the same invocation returns HTTP 409.

## Review and export a contract change

Start the [local gateway](setup.md#backend) from the same source you plan to release. Generate the two documents from it.

```sh
bash scripts/export_contracts.sh ./contract-preview
diff -u contracts/openapi.json ./contract-preview/openapi.json
diff -u crates/core/provider-mapping/schemas/v1.json ./contract-preview/connector-primitives.json
```

After reviewing an intentional OpenAPI change, update `contracts/openapi.json` with the generated file. Make primitive changes in the source registry. Review compatibility for changes to required inputs, status codes, permissions, or response fields before releasing the corresponding SDKs.

CI compares both served documents with their source snapshots and reports any differences in the job log. The `tokencraft-contracts` artifact contains the generated documents from the exact gateway that the workflow started. Download that artifact from the run associated with a release.
