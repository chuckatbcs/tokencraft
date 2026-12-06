use chrono::{DateTime, Utc};
use serde_json::Value;
use sqlx::{PgConnection, PgExecutor};

pub struct Observation {
    pub sequence: i32,
    pub snapshot: Value,
}

pub struct NewObservation<'a> {
    pub channel: &'a str,
    pub sequence: i32,
    pub previous_sequence: Option<i32>,
    pub snapshot: &'a Value,
    pub changes: Option<&'a Value>,
}

pub struct PageRow {
    pub latest_sequence: i32,
    pub latest_observed_at: DateTime<Utc>,
    pub sequence: Option<i32>,
    pub previous_sequence: Option<i32>,
    pub observed_at: Option<DateTime<Utc>>,
    pub changes: Option<Value>,
}

pub async fn lock(conn: &mut PgConnection, channel: &str) -> sqlx::Result<()> {
    sqlx::query!("SELECT pg_advisory_xact_lock(hashtextextended('catalog-releases/' || $1, 0))", channel)
        .execute(conn).await?;
    Ok(())
}

pub async fn latest(conn: &mut PgConnection, channel: &str) -> sqlx::Result<Option<Observation>> {
    sqlx::query_as!(
        Observation,
        "SELECT sequence, snapshot FROM public.gateway_catalog_releases WHERE channel = $1
         ORDER BY sequence DESC LIMIT 1",
        channel,
    ).fetch_optional(conn).await
}

pub async fn append(conn: &mut PgConnection, row: NewObservation<'_>) -> sqlx::Result<()> {
    sqlx::query!(
        "INSERT INTO public.gateway_catalog_releases (channel, sequence, previous_sequence, snapshot, changes)
         VALUES ($1, $2, $3, $4, $5)",
        row.channel, row.sequence, row.previous_sequence, row.snapshot, row.changes,
    ).execute(conn).await?;
    Ok(())
}

pub async fn page<'e>(
    exec: impl PgExecutor<'e>,
    channel: &str,
    before: Option<i32>,
    limit: i64,
) -> sqlx::Result<Vec<PageRow>> {
    sqlx::query_as!(
        PageRow,
        r#"SELECT head.sequence AS "latest_sequence!", head.observed_at AS "latest_observed_at!",
                  entry.sequence AS "sequence?", entry.previous_sequence AS "previous_sequence?",
                  entry.observed_at AS "observed_at?", entry.changes AS "changes?"
            FROM (
                SELECT sequence, observed_at FROM public.gateway_catalog_releases
                WHERE channel = $1 ORDER BY sequence DESC LIMIT 1
            ) head
            LEFT JOIN LATERAL (
                SELECT sequence, previous_sequence, observed_at, changes FROM public.gateway_catalog_releases
                WHERE channel = $1 AND changes IS NOT NULL AND ($2::integer IS NULL OR sequence < $2)
                ORDER BY sequence DESC LIMIT $3
            ) entry ON true
            ORDER BY entry.sequence DESC"#,
        channel, before, limit,
    ).fetch_all(exec).await
}
