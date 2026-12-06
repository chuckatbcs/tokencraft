use std::{collections::BTreeSet, sync::Arc};

use axum::extract::{Path, Query, State};
use axum::http::{header::LOCATION, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use chrono::{DateTime, Utc};
use db_queries::gateway_inference_batches::{self as batches, chat, BatchIntent};
use db_queries::gateway_requests::RequestScope;
use ids::{GatewayBatchId, GatewayRequestId};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::access::{self, Access, GatewayCaller, Permission, ScopeQuery};
use super::catalog::{digest, public_model_id, reserved_model_id, valid_identifier};
use super::catalog_refresh::CatalogStore;
use super::chat::{batch_input, ChatRequest, MAX_COST_NANOS, PROVIDER_HEADER};
use super::handlers::{idempotency_key, single_header};
use super::providers::ProviderRuntime;
use super::routing_policy::PROVIDER_PREFERENCE_HEADER;
use super::webhooks::WebhookConfig;
use super::{
    read_capacity, requests, write_capacity::WriteKind, CLIENT_REF, WEBHOOK_SUBSCRIPTION_ID,
};
use crate::error::{ApiError, ApiResult};
use crate::state::AppState;

const MAX_ITEMS: usize = 32;
const DEFAULT_LIMIT: usize = 20;
const MAX_LIMIT: usize = 50;

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(crate) struct CreateChatBatch {
    #[schema(min_items = 1, max_items = 32)]
    requests: Vec<ChatBatchInput>,
    /// Verify the complete case-major matrix against this saved suite revision.
    evaluation_suite: Option<EvaluationSuiteRef>,
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct EvaluationSuiteRef {
    slug: String,
    revision: i64,
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct ChatBatchInput {
    /// Unique batch label. Use 1–64 ASCII letters, digits, dots, colons, underscores, or hyphens.
    #[schema(min_length = 1, max_length = 64)]
    custom_id: String,
    /// A buffered text chat body with one model alias and optional private receipt metadata. Each body is validated independently.
    #[schema(value_type = ChatRequest)]
    body: batch_input::RowBody,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum ChatBatchStatus {
    Submitting,
    InProgress,
    Completed,
}

#[derive(Default, Serialize, ToSchema)]
struct ChatBatchProgress {
    submitting: u16,
    queued: u16,
    running: u16,
    succeeded: u16,
    failed: u16,
    canceled: u16,
    awaiting_reconciliation: u16,
}

impl ChatBatchProgress {
    fn status(&self, closed: bool) -> ChatBatchStatus {
        if !closed {
            ChatBatchStatus::Submitting
        } else if self.queued + self.running + self.awaiting_reconciliation != 0 {
            ChatBatchStatus::InProgress
        } else {
            ChatBatchStatus::Completed
        }
    }
}

#[derive(Serialize, ToSchema)]
struct ChatBatchItem {
    ordinal: i16,
    custom_id: String,
    #[schema(value_type = Option<String>)]
    request_id: Option<GatewayRequestId>,
    status: String,
    error_code: Option<String>,
    status_url: Option<String>,
    can_cancel: bool,
}

#[derive(Serialize, ToSchema)]
struct ChatBatchSummary {
    #[schema(value_type = String)]
    id: GatewayBatchId,
    created_at: DateTime<Utc>,
    item_count: i16,
    status: ChatBatchStatus,
    status_url: String,
    progress: ChatBatchProgress,
    /// Saved suite revision whose exact prompts were verified at batch admission.
    #[serde(skip_serializing_if = "Option::is_none")]
    evaluation_suite: Option<EvaluationSuiteRef>,
}

#[derive(Serialize, ToSchema)]
pub(crate) struct ChatBatchView {
    #[serde(flatten)]
    summary: ChatBatchSummary,
    items: Vec<ChatBatchItem>,
}

#[derive(Serialize, ToSchema)]
pub(crate) struct ChatBatchPage {
    batches: Vec<ChatBatchSummary>,
    #[schema(value_type = Option<String>)]
    next_cursor: Option<GatewayBatchId>,
}

#[derive(Deserialize, utoipa::IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(crate) struct ChatBatchListQuery {
    account_id: Option<String>,
    project_id: Option<String>,
    /// Continue from the previous page's next_cursor.
    before: Option<String>,
    /// Number of batches to return, default 20 and maximum 50.
    limit: Option<usize>,
}

pub(super) fn require_read(access: &Access) -> ApiResult<()> {
    if !access.can_read_requests {
        return Err(ApiError::Forbidden(
            "chat batches require requests:read".into(),
        ));
    }
    Ok(())
}

pub(super) fn valid_custom_id(id: &str) -> bool {
    (1..=64).contains(&id.len())
        && id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b':' | b'_' | b'-'))
}

/// Admit buffered chat rows for asynchronous execution through the shared request queue.
#[utoipa::path(
    post, path = "/v1/chat/batches", operation_id = "createChatBatch", tag = "chat",
    description = "Use a stable idempotency key to resume interrupted admission. Each admitted row executes and is billed as an ordinary chat request. Project keys require requests:submit and requests:read. A supplied evaluation suite verifies exact prompts in case-major order across the same two to four named models and output limit.",
    request_body = CreateChatBatch,
    params(ScopeQuery,
        ("Idempotency-Key" = String, Header, description = "Stable key for the ordered batch and shared request headers."),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Authorized client reference."),
        ("X-TokenCraft-App-Ref" = Option<String>, Header, description = "Application attribution for every row."),
        ("X-TokenCraft-Max-Cost-Nanos" = Option<i64>, Header, description = "Estimated cost cap for each row, in nano-USD."),
        ("X-TokenCraft-Provider" = Option<String>, Header, description = "Require this TokenCraft provider for each row."),
        ("X-TokenCraft-Preferred-Providers" = Option<String>, Header, description = "Provider preference applied to every row."),
        ("X-TokenCraft-Webhook-Subscription-Id" = Option<String>, Header, description = "Authorized terminal request subscription for every row.")),
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    responses((status = 202, body = ChatBatchView, description = "A new durable batch."),
        (status = 200, body = ChatBatchView, description = "The original batch."),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn create(
    State(state): State<AppState>,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    Extension(providers): Extension<Option<Arc<ProviderRuntime>>>,
    Extension(webhooks): Extension<Option<Arc<WebhookConfig>>>,
    caller: GatewayCaller,
    Query(query): Query<ScopeQuery>,
    headers: HeaderMap,
    Json(body): Json<CreateChatBatch>,
) -> ApiResult<Response> {
    let access = access::resolve(&state, caller, query, Permission::SubmitRequests).await?;
    require_read(&access)?;
    let scope = access.for_client(single_header(&headers, CLIENT_REF)?)?;
    let key = idempotency_key(&headers)?;
    if !requests::valid_idempotency_key(key) || !(1..=MAX_ITEMS).contains(&body.requests.len()) {
        return Err(ApiError::BadRequest(
            "supply a valid idempotency key and between one and 32 batch items".into(),
        ));
    }
    let mut seen = BTreeSet::new();
    if !body
        .requests
        .iter()
        .all(|row| valid_custom_id(&row.custom_id) && seen.insert(&row.custom_id))
    {
        return Err(ApiError::BadRequest(
            "custom_id must be valid and unique within the batch".into(),
        ));
    }
    let runtime = providers
        .as_deref()
        .ok_or_else(|| ApiError::ServiceUnavailable("chat inference is unavailable".into()))?;
    let intent_domain = if body.requests.iter().any(|row| row.body.ambiguous_metadata) {
        "chat_batch_v1_invalid_metadata"
    } else {
        "chat_batch_v1"
    };
    let intent = serde_json::to_vec(&(
        intent_domain,
        scope.client_ref,
        single_header(&headers, requests::APP_REF)?,
        single_header(&headers, WEBHOOK_SUBSCRIPTION_ID)?,
        single_header(&headers, MAX_COST_NANOS)?,
        single_header(&headers, PROVIDER_HEADER)?,
        single_header(&headers, PROVIDER_PREFERENCE_HEADER)?,
        &body.requests,
    ))
    .map_err(|_| ApiError::Internal("could not encode batch intent".into()))?;
    let intent = runtime.payloads.fingerprint(&intent);
    let intent = if let Some(suite) = &body.evaluation_suite {
        let input = serde_json::to_vec(&("chat-batch-evaluation-suite-v1", &intent, suite))
            .map_err(|_| ApiError::Internal("could not encode evaluation binding".into()))?;
        runtime.payloads.fingerprint(&input)
    } else {
        intent
    };
    let proposed = GatewayBatchId::generate();
    let custom_ids = body
        .requests
        .iter()
        .map(|row| row.custom_id.clone())
        .collect::<Vec<_>>();
    let kind = WriteKind::Admission;
    let batch = async {
        let mut admission = kind.begin(&state.pool, scope.account).await?;
        let tx = admission.transaction();
        access.lock_mutation_subject(tx).await?;
        access.lock_submission_authority(tx).await?;
        access.lock_request_read_authority(tx).await?;
        let batch = chat::begin(
            &mut **tx,
            BatchIntent {
                id: &proposed,
                scope,
                actor: &access.actor_id,
                // The separator cannot occur in a connector batch's raw idempotency key.
                key_digest: &digest(&format!("chat_batch_v1\0{key}")),
                intent_digest: &intent,
                item_count: body.requests.len() as i16,
            },
            &custom_ids,
        )
        .await?;
        if batch.intent_digest != intent {
            return Err(ApiError::Conflict(
                "this idempotency key already identifies a different batch".into(),
            ));
        }
        if batch.id == proposed {
            if let Some(suite) = &body.evaluation_suite {
                let prompts = super::evaluation_suites::prompts_for_batch(tx, runtime, scope, &suite.slug, suite.revision).await?;
                verify_evaluation_rows(&body.requests, &prompts)?;
                if !chat::bind_evaluation_suite(&mut **tx, scope, &batch.id, &suite.slug, suite.revision).await? {
                    return Err(ApiError::Internal("could not bind evaluation suite to chat batch".into()));
                }
            }
        }
        admission.commit().await?;
        Ok(batch)
    }
    .await
    .map_err(|error| kind.backpressure(error))?;

    let gateway = BatchAdmission {
        state: &state,
        catalog: &catalog,
        runtime,
        webhooks: webhooks.as_deref(),
        access: &access,
        scope,
        headers: &headers,
    };
    if batch.closed_at.is_none() {
        let driver = GatewayBatchId::generate();
        if batches::claim_batch(&state.pool, &batch.id, &driver).await? {
            let result = gateway.enqueue(&batch.id, &driver, body.requests).await;
            batches::finish_batch_attempt(&state.pool, &batch.id, &driver).await?;
            result?;
        }
    }
    let view = load(&state, scope, &batch.id).await?;
    confirm_read(&state, &headers, scope).await?;
    let location =
        HeaderValue::from_str(&view.summary.status_url).expect("scoped batch IDs are header safe");
    let status = if batch.id == proposed {
        StatusCode::ACCEPTED
    } else {
        StatusCode::OK
    };
    Ok((status, [(LOCATION, location)], Json(view)).into_response())
}

fn verify_evaluation_rows(requests: &[ChatBatchInput], prompts: &[String]) -> ApiResult<()> {
    let invalid = || ApiError::BadRequest("evaluation batch must repeat each saved prompt across the same two to four distinct models and output limit in case order".into());
    let model_count = requests.len().checked_div(prompts.len()).ok_or_else(invalid)?;
    if !(2..=4).contains(&model_count) || model_count * prompts.len() != requests.len() {
        return Err(invalid());
    }
    let (models, max_tokens) = {
        let mut models = Vec::new();
        let mut distinct = BTreeSet::new();
        let (_, _, max_tokens) = requests[0].body.evaluation_fields().ok_or_else(invalid)?;
        if !(1..=64_000).contains(&max_tokens) {
            return Err(invalid());
        }
        for request in &requests[..model_count] {
            let (model, _, _) = request.body.evaluation_fields().ok_or_else(invalid)?;
            if !valid_identifier(model) || reserved_model_id(model) || !distinct.insert(public_model_id(model)) {
                return Err(invalid());
            }
            models.push(model);
        }
        (models, max_tokens)
    };
    for (rows, prompt) in requests.chunks_exact(model_count).zip(prompts) {
        for (request, model) in rows.iter().zip(&models) {
            if request.body.evaluation_fields() != Some((*model, prompt.as_str(), max_tokens)) {
                return Err(invalid());
            }
        }
    }
    Ok(())
}

struct BatchAdmission<'a> {
    state: &'a AppState,
    catalog: &'a CatalogStore,
    runtime: &'a ProviderRuntime,
    webhooks: Option<&'a WebhookConfig>,
    access: &'a Access,
    scope: RequestScope<'a>,
    headers: &'a HeaderMap,
}

impl BatchAdmission<'_> {
    async fn enqueue(
        &self,
        batch: &GatewayBatchId,
        driver: &GatewayBatchId,
        rows: Vec<ChatBatchInput>,
    ) -> ApiResult<()> {
        let pool = &self.state.pool;
        let admitted = batches::list_batch_items(pool, batch)
            .await?
            .into_iter()
            .map(|item| item.ordinal)
            .collect::<BTreeSet<_>>();
        for (index, row) in rows.into_iter().enumerate() {
            let ordinal = index as i16;
            if admitted.contains(&ordinal) {
                continue;
            }
            if !batches::claim_batch(pool, batch, driver).await? {
                return Ok(());
            }
            let (request, error_code) =
                match batch_input::admission(row.body, self.headers, self.scope.client_ref) {
                    Ok((admission, options)) => {
                        let intent = format!("chat_batch_child_v1:{batch}:{index}");
                        let key = self.runtime.payloads.fingerprint(intent.as_bytes());
                        match requests::submit_compatible_chat(
                            pool,
                            self.catalog,
                            self.webhooks,
                            self.runtime,
                            self.access,
                            &key,
                            admission,
                            options,
                        )
                        .await
                        {
                            Ok((accepted, _)) => (Some(accepted.id), None),
                            Err(error)
                                if error.status().is_server_error()
                                    || error.status() == StatusCode::TOO_MANY_REQUESTS
                                    || matches!(
                                        error,
                                        ApiError::QuoteStale | ApiError::ManagedCreditsPaused
                                    ) =>
                            {
                                return Err(error)
                            }
                            Err(error) => (None, Some(error.code())),
                        }
                    }
                    Err(code) => (None, Some(code)),
                };
            if !batches::record_batch_item(
                pool,
                batch,
                driver,
                ordinal,
                request.as_ref(),
                error_code,
            )
            .await?
            {
                return Ok(());
            }
        }
        Ok(())
    }
}

/// List recent chat batch summaries and progress in the authorized project and client scope.
#[utoipa::path(
    get, path = "/v1/chat/batches", operation_id = "listChatBatches", tag = "chat",
    params(ChatBatchListQuery, ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Exact authorized client reference.")),
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    responses((status = 200, body = ChatBatchPage, description = "Page of chat batch summaries."),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(crate) async fn list(
    State(state): State<AppState>,
    caller: GatewayCaller,
    Query(query): Query<ChatBatchListQuery>,
    headers: HeaderMap,
) -> ApiResult<Json<ChatBatchPage>> {
    let scope_query = ScopeQuery {
        account_id: query.account_id,
        project_id: query.project_id,
    };
    let access = access::resolve(&state, caller, scope_query, Permission::ReadRequests).await?;
    let scope = access.for_client(single_header(&headers, CLIENT_REF)?)?;
    let limit = query.limit.unwrap_or(DEFAULT_LIMIT);
    if !(1..=MAX_LIMIT).contains(&limit) {
        return Err(ApiError::BadRequest(
            "limit must be between one and 50".into(),
        ));
    }
    let before = query
        .before
        .as_deref()
        .map(|value| access::parse_id(value, "before"))
        .transpose()?;
    let rows = read_capacity::status_read(&state.pool, async |connection| {
        Ok(chat::history(connection, scope, None, before.as_ref(), (limit + 1) as i64).await?)
    })
    .await?;
    let has_more = rows.len() > limit;
    let batches = rows
        .into_iter()
        .take(limit)
        .map(|row| view(scope, row).summary)
        .collect::<Vec<_>>();
    let next_cursor = has_more.then(|| batches.last().expect("nonzero page limit").id.clone());
    confirm_read(&state, &headers, scope).await?;
    Ok(Json(ChatBatchPage {
        batches,
        next_cursor,
    }))
}

/// Read chat batch progress and individual request receipts.
#[utoipa::path(
    get, path = "/v1/chat/batches/{id}", operation_id = "getChatBatch", tag = "chat",
    params(ScopeQuery, ("id" = String, Path, description = "Chat batch ID."),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Exact authorized client reference.")),
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    responses((status = 200, body = ChatBatchView, description = "Progress and ordered batch rows."),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(crate) async fn detail(
    State(state): State<AppState>,
    caller: GatewayCaller,
    Query(query): Query<ScopeQuery>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Json<ChatBatchView>> {
    let access = access::resolve(&state, caller, query, Permission::ReadRequests).await?;
    let scope = access.for_client(single_header(&headers, CLIENT_REF)?)?;
    let view = load(&state, scope, &access::parse_id(&raw, "batch_id")?).await?;
    confirm_read(&state, &headers, scope).await?;
    Ok(Json(view))
}

/// Cancel rows that still qualify for native request cancellation.
#[utoipa::path(
    post, path = "/v1/chat/batches/{id}/cancel", operation_id = "cancelChatBatch", tag = "chat",
    description = "Cancel as many rows as possible before paid provider submission. Project keys require requests:cancel and requests:read. Repeat this action to recover after an interrupted cancellation.",
    params(ScopeQuery, ("id" = String, Path, description = "Chat batch ID."),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Exact authorized client reference.")),
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    responses((status = 200, body = ChatBatchView, description = "Updated progress and row status."),
        (status = 409, body = crate::error::GatewayError, description = "Batch admission is still in progress."),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(crate) async fn cancel(
    State(state): State<AppState>,
    caller: GatewayCaller,
    Query(query): Query<ScopeQuery>,
    Path(raw): Path<String>,
    headers: HeaderMap,
) -> ApiResult<Json<ChatBatchView>> {
    let access = access::resolve(&state, caller, query, Permission::CancelRequests).await?;
    require_read(&access)?;
    let scope = access.for_client(single_header(&headers, CLIENT_REF)?)?;
    let id = access::parse_id(&raw, "batch_id")?;
    let before = load(&state, scope, &id).await?;
    if matches!(before.summary.status, ChatBatchStatus::Submitting) {
        return Err(ApiError::Conflict(
            "finish batch admission before canceling its rows".into(),
        ));
    }
    for item in before.items.into_iter().filter(|item| item.can_cancel) {
        if let Some(request) = item.request_id {
            match requests::cancel(&state.pool, &access, &request).await {
                Ok(_) | Err(ApiError::Conflict(_) | ApiError::NotFound(_)) => {}
                Err(error) => return Err(error),
            }
        }
    }
    let view = load(&state, scope, &id).await?;
    confirm_read(&state, &headers, scope).await?;
    Ok(Json(view))
}

async fn load(
    state: &AppState,
    scope: RequestScope<'_>,
    id: &GatewayBatchId,
) -> ApiResult<ChatBatchView> {
    let row = read_capacity::status_read(&state.pool, async |connection| {
        chat::history(connection, scope, Some(id), None, 1)
            .await?
            .pop()
            .ok_or_else(|| ApiError::NotFound("chat batch not found".into()))
    })
    .await?;
    Ok(view(scope, row))
}

async fn confirm_read(
    state: &AppState,
    headers: &HeaderMap,
    scope: RequestScope<'_>,
) -> ApiResult<()> {
    access::ReadRecheck {
        state,
        headers: headers.clone(),
    }
    .confirm(scope, Permission::ReadRequests)
    .await
}

fn view(scope: RequestScope<'_>, row: chat::BatchWithItems) -> ChatBatchView {
    let mut progress = ChatBatchProgress::default();
    let scope_query = format!("?account_id={}&project_id={}", scope.account, scope.project);
    let items = row
        .items
        .0
        .into_iter()
        .map(|item| {
            match item.status.as_str() {
                "submitting" => progress.submitting += 1,
                "queued" => progress.queued += 1,
                "running" => progress.running += 1,
                "succeeded" => progress.succeeded += 1,
                "canceled" => progress.canceled += 1,
                "awaiting_reconciliation" => progress.awaiting_reconciliation += 1,
                _ => progress.failed += 1,
            }
            let status_url = item
                .request_id
                .as_ref()
                .map(|id| format!("/v1/requests/{id}{scope_query}"));
            ChatBatchItem {
                ordinal: item.ordinal,
                custom_id: item.custom_id,
                request_id: item.request_id,
                status: item.status,
                error_code: item.error_code,
                status_url,
                can_cancel: item.can_cancel,
            }
        })
        .collect();
    ChatBatchView {
        summary: ChatBatchSummary {
            status_url: format!("/v1/chat/batches/{}{scope_query}", row.id),
            id: row.id,
            created_at: row.created_at,
            item_count: row.item_count,
            status: progress.status(row.closed_at.is_some()),
            progress,
            evaluation_suite: row.evaluation_suite.map(|value| EvaluationSuiteRef { slug: value.0.slug, revision: value.0.revision }),
        },
        items,
    }
}
