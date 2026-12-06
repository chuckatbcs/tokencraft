use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::PgConnection;

#[derive(sqlx::FromRow)]
pub struct PendingRelease {
    pub subscription_id: String,
    pub account_id: String,
    pub project_id: String,
    pub cursor: i32,
    pub sequence: i32,
    pub observed_at: DateTime<Utc>,
    pub changes: Option<Value>,
}

/// Locks the sink and picks its next publication, including empty publications.
pub async fn next(
    connection: &mut PgConnection, channel: &str, head: i32, destination_registry: &Value,
) -> sqlx::Result<Option<PendingRelease>> {
    sqlx::query_as(
        "SELECT s.id AS subscription_id, s.account_id, s.project_id, s.catalog_cursor AS cursor,
                r.sequence, r.observed_at, r.changes
         FROM gateway_webhook_subscriptions s
         JOIN LATERAL (
             SELECT sequence, observed_at, changes FROM gateway_catalog_releases
             WHERE channel = s.catalog_channel AND sequence > s.catalog_cursor AND sequence <= $2
             ORDER BY sequence LIMIT 1
         ) r ON true
         WHERE s.format = 'catalog' AND s.catalog_channel = $1 AND s.catalog_cursor < $2
           AND s.revoked_at IS NULL AND ($3::jsonb ->> s.destination_id) = s.destination_url
           AND NOT EXISTS (
               SELECT 1 FROM gateway_webhook_deliveries d
               WHERE d.subscription_id = s.id AND d.catalog_sequence IS NOT NULL AND d.state IN ('pending', 'sending')
           )
         ORDER BY s.catalog_cursor, s.id LIMIT 1 FOR UPDATE OF s SKIP LOCKED",
    ).bind(channel).bind(head).bind(destination_registry).fetch_optional(connection).await
}

pub async fn enqueue(
    connection: &mut PgConnection, release: &PendingRelease, channel: &str, id: &str, payload: &str,
) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO gateway_webhook_deliveries
            (id, subscription_id, format, event_type, catalog_channel, catalog_sequence, occurred_at, payload)
         VALUES ($1, $2, 'catalog', 'catalog.release', $3, $4, $5, $6)",
    ).bind(id).bind(&release.subscription_id).bind(channel).bind(release.sequence)
        .bind(release.observed_at).bind(payload).execute(connection).await?;
    Ok(())
}

pub async fn advance(connection: &mut PgConnection, release: &PendingRelease, channel: &str) -> sqlx::Result<()> {
    sqlx::query(
        "UPDATE gateway_webhook_subscriptions SET catalog_cursor = $1
         WHERE id = $2 AND account_id = $3 AND project_id = $4 AND format = 'catalog'
           AND revoked_at IS NULL AND catalog_channel = $5 AND catalog_cursor = $6
         RETURNING id",
    ).bind(release.sequence).bind(&release.subscription_id).bind(&release.account_id)
        .bind(&release.project_id).bind(channel).bind(release.cursor).fetch_one(connection).await?;
    Ok(())
}
