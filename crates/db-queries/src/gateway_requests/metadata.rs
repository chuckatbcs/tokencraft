use chrono::{DateTime, Utc};
use ids::GatewayRequestId;
use sqlx::{PgExecutor, Postgres, Transaction};

use super::RequestScope;

pub async fn insert(
    tx: &mut Transaction<'_, Postgres>,
    id: &GatewayRequestId,
    payload: &[u8],
) -> sqlx::Result<()> {
    sqlx::query!(
        "INSERT INTO gateway_request_metadata (request_id, payload) VALUES ($1, $2)",
        id.as_str(), payload,
    )
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub struct RetainedMetadata {
    pub payload: Vec<u8>,
    pub expires_at: DateTime<Utc>,
}

pub async fn read<'e>(
    exec: impl PgExecutor<'e>,
    scope: RequestScope<'_>,
    id: &GatewayRequestId,
) -> sqlx::Result<Option<RetainedMetadata>> {
    sqlx::query_as!(
        RetainedMetadata,
        "SELECT m.payload, m.expires_at
         FROM gateway_request_metadata m JOIN gateway_requests r ON r.id = m.request_id
         WHERE m.request_id = $1 AND r.account_id = $2 AND r.project_id = $3
           AND ($4::text IS NULL OR r.client_ref = $4)
           AND r.content_removed_at IS NULL AND m.expires_at > clock_timestamp()",
        id.as_str(), scope.account.as_str(), scope.project.as_str(), scope.client_ref,
    )
    .fetch_optional(exec)
    .await
}

pub(super) async fn prune(tx: &mut Transaction<'_, Postgres>) -> sqlx::Result<()> {
    // Match the request-first ordering used for content redaction. The runtime
    // can remove encrypted labels but has no authority to update their values.
    sqlx::query!(
        "WITH expired AS (
            SELECT m.request_id FROM gateway_request_metadata m
            JOIN gateway_requests r ON r.id = m.request_id
            WHERE m.expires_at <= statement_timestamp()
            ORDER BY m.expires_at, m.request_id LIMIT 64 FOR UPDATE OF r SKIP LOCKED
         )
         DELETE FROM gateway_request_metadata AS m USING expired WHERE m.request_id = expired.request_id",
    )
    .execute(&mut **tx)
    .await?;
    Ok(())
}
