use chrono::{DateTime, NaiveDate, Utc};
use ids::GatewayRequestId;
use sqlx::{PgConnection, PgExecutor};

use crate::gateway_requests::RequestScope;

pub const SHARDS: u8 = 8;
const DAYS_BEFORE_TODAY: i32 = 91;

#[derive(Clone, Copy)]
pub enum Reuse {
    Hit,
    Coalesced,
}

pub async fn record(
    conn: &mut PgConnection,
    scope: RequestScope<'_>,
    request: &GatewayRequestId,
    credential_id: &str,
    actor_id: &str,
    shard: i16,
    outcome: Reuse,
) -> sqlx::Result<()> {
    sqlx::query!(
        "INSERT INTO gateway_response_cache_activity AS summary
           (account_id, project_id, day, credential_id, actor_id, client_ref, app_ref, provider, model, shard, hits, coalesced)
         SELECT r.account_id, r.project_id, (statement_timestamp() AT TIME ZONE 'UTC')::date,
                $4, $5, coalesce(r.client_ref, ''), coalesce(r.app_ref, ''), r.provider, r.model, $7, $8, $9
         FROM gateway_requests r
         WHERE r.account_id = $1 AND r.project_id = $2 AND r.id = $3 AND r.admitting_key_id = $4 AND r.actor_id = $5
           AND r.client_ref IS NOT DISTINCT FROM $6 AND r.succeeded_at IS NOT NULL AND r.content_removed_at IS NULL
         ON CONFLICT (account_id, project_id, day, credential_id, client_ref, app_ref, provider, model, shard)
         DO UPDATE SET hits = summary.hits + excluded.hits, coalesced = summary.coalesced + excluded.coalesced
         WHERE summary.actor_id = excluded.actor_id",
        scope.account.as_str(), scope.project.as_str(), request.as_str(), credential_id, actor_id, scope.client_ref, shard,
        i64::from(matches!(outcome, Reuse::Hit)), i64::from(matches!(outcome, Reuse::Coalesced)),
    )
    .execute(conn)
    .await?;
    Ok(())
}

pub struct Filter<'a> {
    pub from: NaiveDate,
    pub to: NaiveDate,
    pub app_ref: Option<&'a str>,
    pub actor_id: Option<&'a str>,
    pub credential_id: Option<&'a str>,
    pub model: Option<&'a str>,
    pub alternate_model: Option<&'a str>,
    pub provider: Option<&'a str>,
}

pub struct Totals {
    pub observed_at: DateTime<Utc>,
    pub available_from: DateTime<Utc>,
    pub hits: i64,
    pub coalesced: i64,
}

pub async fn totals(
    conn: &mut PgConnection,
    scope: RequestScope<'_>,
    filter: Filter<'_>,
) -> sqlx::Result<Totals> {
    sqlx::query_as!(
        Totals,
        r#"WITH observation AS (
              SELECT statement_timestamp() AS observed_at,
                greatest(installed_on, (((statement_timestamp() AT TIME ZONE 'UTC')::date - $11::integer)::timestamp AT TIME ZONE 'UTC')) AS available_from
              FROM _sqlx_migrations WHERE version = 176 AND success
            )
            SELECT observation.observed_at AS "observed_at!", observation.available_from AS "available_from!",
                   totals.hits AS "hits!", totals.coalesced AS "coalesced!"
            FROM observation
            CROSS JOIN LATERAL (
                SELECT coalesce(sum(hits), 0)::bigint AS hits, coalesce(sum(coalesced), 0)::bigint AS coalesced
                FROM gateway_response_cache_activity a
                WHERE a.account_id = $1 AND a.project_id = $2
                  AND a.day >= greatest($3, (observation.available_from AT TIME ZONE 'UTC')::date) AND a.day < $4
                  AND ($5::text IS NULL OR a.client_ref = $5) AND ($6::text IS NULL OR a.app_ref = $6)
                  AND ($7::text IS NULL OR a.actor_id = $7) AND ($8::text IS NULL OR a.credential_id = $8)
                  AND ($9::text IS NULL OR a.provider = $9) AND ($10::text IS NULL OR a.model IN ($10, $12::text))
            ) totals"#,
        scope.account.as_str(), scope.project.as_str(), filter.from, filter.to,
        scope.client_ref, filter.app_ref, filter.actor_id, filter.credential_id, filter.provider, filter.model,
        DAYS_BEFORE_TODAY, filter.alternate_model,
    )
    .fetch_one(conn)
    .await
}

/// Prune a bounded batch and skip expired rows already claimed by another worker.
pub async fn prune<'e>(exec: impl PgExecutor<'e>) -> sqlx::Result<()> {
    sqlx::query!(
        "WITH expired AS MATERIALIZED (
            SELECT ctid FROM gateway_response_cache_activity
            WHERE day < (statement_timestamp() AT TIME ZONE 'UTC')::date - $1::integer
            ORDER BY day LIMIT 500 FOR UPDATE SKIP LOCKED
         )
         DELETE FROM gateway_response_cache_activity a USING expired WHERE a.ctid = expired.ctid",
        DAYS_BEFORE_TODAY,
    )
    .execute(exec)
    .await?;
    Ok(())
}
