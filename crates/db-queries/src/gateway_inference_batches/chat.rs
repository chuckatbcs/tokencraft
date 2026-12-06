use chrono::{DateTime, Utc};
use ids::{GatewayBatchId, GatewayRequestId};
use serde::Deserialize;
use sqlx::{types::Json, PgExecutor};

use super::{Batch, BatchIntent};
use crate::gateway_requests::RequestScope;

pub async fn begin<'e>(
    exec: impl PgExecutor<'e>,
    input: BatchIntent<'_>,
    custom_ids: &[String],
) -> sqlx::Result<Batch> {
    sqlx::query_as!(
        Batch,
        r#"INSERT INTO gateway_inference_batches
               (id, account_id, project_id, client_ref, actor_id, key_digest, intent_digest,
                item_count, kind, custom_ids)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'chat', $9)
           ON CONFLICT (account_id, project_id, actor_id, key_digest)
               DO UPDATE SET id = gateway_inference_batches.id
           RETURNING id AS "id: GatewayBatchId", intent_digest, item_count, created_at, closed_at"#,
        input.id.as_str(),
        input.scope.account.as_str(),
        input.scope.project.as_str(),
        input.scope.client_ref,
        input.actor,
        input.key_digest,
        input.intent_digest,
        input.item_count,
        custom_ids,
    )
    .fetch_one(exec)
    .await
}

pub struct BatchWithItems {
    pub id: GatewayBatchId,
    pub created_at: DateTime<Utc>,
    pub item_count: i16,
    pub closed_at: Option<DateTime<Utc>>,
    pub items: Json<Vec<ChatBatchItem>>,
    pub evaluation_suite: Option<Json<EvaluationSuiteRef>>,
}

#[derive(Deserialize)]
pub struct EvaluationSuiteRef {
    pub slug: String,
    pub revision: i64,
}

pub async fn bind_evaluation_suite<'e>(
    exec: impl PgExecutor<'e>,
    scope: RequestScope<'_>,
    batch: &GatewayBatchId,
    slug: &str,
    revision: i64,
) -> sqlx::Result<bool> {
    sqlx::query!(
        r#"INSERT INTO gateway_evaluation_batch_bindings
               (batch_id, account_id, project_id, client_key, slug, revision)
           SELECT id, account_id, project_id, coalesce(client_ref, ''), $5, $6
           FROM gateway_inference_batches
           WHERE kind = 'chat' AND (id, account_id, project_id) = ($1, $2, $3)
             AND client_ref IS NOT DISTINCT FROM $4::text"#,
        batch.as_str(), scope.account.as_str(), scope.project.as_str(), scope.client_ref, slug, revision,
    ).execute(exec).await.map(|result| result.rows_affected() == 1)
}

#[derive(Deserialize)]
pub struct ChatBatchItem {
    pub ordinal: i16,
    pub custom_id: String,
    pub request_id: Option<GatewayRequestId>,
    pub status: String,
    pub error_code: Option<String>,
    pub can_cancel: bool,
}

pub async fn history<'e>(
    exec: impl PgExecutor<'e>,
    scope: RequestScope<'_>,
    only: Option<&GatewayBatchId>,
    before: Option<&GatewayBatchId>,
    limit: i64,
) -> sqlx::Result<Vec<BatchWithItems>> {
    sqlx::query_file_as!(
        BatchWithItems,
        "src/gateway_inference_batches/chat_history.sql",
        scope.account.as_str(),
        scope.project.as_str(),
        scope.client_ref,
        only.map(GatewayBatchId::as_str),
        before.map(GatewayBatchId::as_str),
        limit,
    )
    .fetch_all(exec)
    .await
}

pub struct SynthesisSource {
    pub ordinal: i16,
    pub request_id: GatewayRequestId,
    pub model: String,
    pub data_requirements: Option<serde_json::Value>,
    pub payload: Vec<u8>,
    pub expires_at: DateTime<Utc>,
}

pub async fn synthesis_sources<'e>(
    exec: impl PgExecutor<'e>,
    scope: RequestScope<'_>,
    batch: &GatewayBatchId,
    ordinals: &[i16],
) -> sqlx::Result<Vec<SynthesisSource>> {
    sqlx::query_as!(
        SynthesisSource,
        r#"SELECT i.ordinal, r.id AS "request_id: GatewayRequestId",
             coalesce(r.quote->>'resolved_model', r.model) AS "model!",
             nullif(r.quote #> '{routing,data_requirements}', 'null'::jsonb) AS "data_requirements?",
             p.response_payload AS "payload!", p.result_expires_at AS "expires_at!"
           FROM gateway_inference_batches b
           JOIN gateway_inference_batch_items i ON i.batch_id = b.id
           JOIN gateway_requests r ON (r.account_id, r.project_id, r.id) = (b.account_id, b.project_id, i.request_id)
           JOIN gateway_provider_runs p ON p.request_id = r.id
           WHERE (b.account_id, b.project_id, b.id) = ($1, $2, $3)
             AND b.client_ref IS NOT DISTINCT FROM $4::text AND r.client_ref IS NOT DISTINCT FROM b.client_ref
             AND b.kind = 'chat' AND b.closed_at IS NOT NULL AND i.ordinal = ANY($5::smallint[])
             AND r.adapter = 'openai_compatible_chat' AND r.succeeded_at IS NOT NULL
             AND r.content_removed_at IS NULL AND p.result_expires_at > clock_timestamp()
             AND p.response_payload IS NOT NULL
           ORDER BY i.ordinal"#,
        scope.account.as_str(), scope.project.as_str(), batch.as_str(), scope.client_ref, ordinals,
    )
    .fetch_all(exec)
    .await
}
