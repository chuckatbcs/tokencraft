use chrono::{DateTime, Utc};
use ids::UserId;
use serde_json::Value;
use sqlx::{PgConnection, PgExecutor};

use crate::gateway_requests::RequestScope;

pub struct Watch {
    pub revision: i32,
    pub added_models: bool,
    pub alias_promotions: bool,
    pub read_through: Option<i32>,
}

pub struct WatchScope<'a> {
    pub project: RequestScope<'a>,
    pub user: &'a UserId,
    pub channel: &'a str,
}

pub async fn get<'e>(exec: impl PgExecutor<'e>, scope: &WatchScope<'_>) -> sqlx::Result<Option<Watch>> {
    sqlx::query_as!(
        Watch,
        "SELECT revision, added_models, alias_promotions, read_through FROM gateway_catalog_watches
         WHERE account_id = $1 AND project_id = $2 AND user_id = $3 AND channel = $4",
        scope.project.account.as_str(), scope.project.project.as_str(), scope.user.as_str(), scope.channel,
    )
    .fetch_optional(exec).await
}

pub async fn update(conn: &mut PgConnection, scope: &WatchScope<'_>, write: &Watch) -> sqlx::Result<Option<Watch>> {
    if write.revision == 0 {
        sqlx::query_as!(
            Watch,
            "INSERT INTO gateway_catalog_watches (account_id, project_id, user_id, channel, added_models, alias_promotions, read_through)
             VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING
             RETURNING revision, added_models, alias_promotions, read_through",
            scope.project.account.as_str(), scope.project.project.as_str(), scope.user.as_str(), scope.channel,
            write.added_models, write.alias_promotions, write.read_through,
        ).fetch_optional(conn).await
    } else {
        sqlx::query_as!(
            Watch,
            "UPDATE gateway_catalog_watches
             SET revision = revision + 1, added_models = $5, alias_promotions = $6,
                 read_through = greatest(read_through, $7::integer), updated_at = clock_timestamp()
             WHERE account_id = $1 AND project_id = $2 AND user_id = $3 AND channel = $4 AND revision = $8
             RETURNING revision, added_models, alias_promotions, read_through",
            scope.project.account.as_str(), scope.project.project.as_str(), scope.user.as_str(), scope.channel,
            write.added_models, write.alias_promotions, write.read_through, write.revision,
        ).fetch_optional(conn).await
    }
}

pub struct Publication {
    pub snapshot: Value,
    pub observed_at: DateTime<Utc>,
    pub previous_sequence: Option<i32>,
}

pub async fn publication<'e>(exec: impl PgExecutor<'e>, channel: &str, sequence: i32) -> sqlx::Result<Option<Publication>> {
    sqlx::query_as!(
        Publication,
        "SELECT snapshot, observed_at, previous_sequence FROM gateway_catalog_releases WHERE channel = $1 AND sequence = $2",
        channel, sequence,
    )
    .fetch_optional(exec).await
}

pub struct Release {
    pub sequence: i32,
    pub previous_sequence: i32,
    pub observed_at: DateTime<Utc>,
    pub changes: Value,
}

pub async fn page<'e>(
    exec: impl PgExecutor<'e>, channel: &str, through: i32, before: Option<i32>, limit: i64,
) -> sqlx::Result<Vec<Release>> {
    sqlx::query_as!(
        Release,
        r#"SELECT sequence, previous_sequence AS "previous_sequence!", observed_at, changes AS "changes!"
           FROM gateway_catalog_releases
           WHERE channel = $1 AND sequence <= $2 AND ($3::integer IS NULL OR sequence < $3)
             AND changes IS NOT NULL
           ORDER BY sequence DESC LIMIT $4"#,
        channel, through, before, limit,
    )
    .fetch_all(exec).await
}
