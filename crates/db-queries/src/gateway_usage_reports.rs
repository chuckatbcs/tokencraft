use chrono::{DateTime, Utc};
use ids::UserId;
use serde_json::Value;
use sqlx::{FromRow, PgConnection, PgExecutor};

use crate::gateway_requests::RequestScope;

#[derive(FromRow)]
pub struct SavedReport {
    pub id: String,
    pub owner_user_id: String,
    pub visibility: String,
    pub label: String,
    pub spec: Option<Value>,
    pub revision: i32,
    pub updated_at: DateTime<Utc>,
    pub retired_at: Option<DateTime<Utc>>,
}

pub async fn lock_project(conn: &mut PgConnection, scope: RequestScope<'_>) -> sqlx::Result<()> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('usage-reports/' || $1, 0))")
        .bind(scope.project.as_str()).execute(conn).await?;
    Ok(())
}

pub async fn list<'e>(
    exec: impl PgExecutor<'e>, scope: RequestScope<'_>, user: &UserId, after: Option<&str>, limit: i64,
) -> sqlx::Result<Vec<SavedReport>> {
    sqlx::query_as(
        "SELECT id, owner_user_id, visibility, label, spec, revision, updated_at, retired_at
         FROM gateway_saved_usage_reports
         WHERE account_id = $1 AND project_id = $2 AND client_ref IS NOT DISTINCT FROM $3
           AND retired_at IS NULL AND (owner_user_id = $4 OR visibility = 'project')
           AND ($5::text IS NULL OR id > $5)
         ORDER BY id LIMIT $6")
        .bind(scope.account.as_str()).bind(scope.project.as_str()).bind(scope.client_ref)
        .bind(user.as_str()).bind(after).bind(limit).fetch_all(exec).await
}

pub async fn get<'e>(
    exec: impl PgExecutor<'e>, scope: RequestScope<'_>, user: &UserId, id: &str,
) -> sqlx::Result<Option<SavedReport>> {
    sqlx::query_as(
        "SELECT id, owner_user_id, visibility, label, spec, revision, updated_at, retired_at
         FROM gateway_saved_usage_reports
         WHERE account_id = $1 AND project_id = $2 AND client_ref IS NOT DISTINCT FROM $3
           AND id = $4 AND (owner_user_id = $5 OR (visibility = 'project' AND retired_at IS NULL))")
        .bind(scope.account.as_str()).bind(scope.project.as_str()).bind(scope.client_ref)
        .bind(id).bind(user.as_str()).fetch_optional(exec).await
}

pub struct WriteReport<'a> {
    pub id: &'a str,
    pub user: &'a UserId,
    pub visibility: &'a str,
    pub label: &'a str,
    pub spec: &'a Value,
    pub expected_revision: i32,
}

pub async fn create<'e>(
    exec: impl PgExecutor<'e>, scope: RequestScope<'_>, input: &WriteReport<'_>,
) -> sqlx::Result<Option<SavedReport>> {
    sqlx::query_as(
        "INSERT INTO gateway_saved_usage_reports
             (account_id, project_id, client_ref, id, owner_user_id, visibility, label, spec, revision)
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, 1
         WHERE (SELECT count(*) FROM gateway_saved_usage_reports
                WHERE account_id = $1 AND project_id = $2 AND owner_user_id = $5 AND retired_at IS NULL) < 32
           AND ($6 <> 'project' OR (SELECT count(*) FROM gateway_saved_usage_reports
                WHERE account_id = $1 AND project_id = $2 AND visibility = 'project' AND retired_at IS NULL) < 96)
         ON CONFLICT DO NOTHING
         RETURNING id, owner_user_id, visibility, label, spec, revision, updated_at, retired_at")
        .bind(scope.account.as_str()).bind(scope.project.as_str()).bind(scope.client_ref)
        .bind(input.id).bind(input.user.as_str()).bind(input.visibility).bind(input.label).bind(input.spec)
        .fetch_optional(exec).await
}

pub async fn update<'e>(
    exec: impl PgExecutor<'e>, scope: RequestScope<'_>, input: &WriteReport<'_>,
) -> sqlx::Result<Option<SavedReport>> {
    sqlx::query_as(
        "UPDATE gateway_saved_usage_reports
         SET visibility = $6, label = $7, spec = $8, revision = revision + 1, updated_at = clock_timestamp()
         WHERE account_id = $1 AND project_id = $2 AND client_ref IS NOT DISTINCT FROM $3
           AND id = $4 AND owner_user_id = $5 AND retired_at IS NULL AND revision = $9
           AND ($6 <> 'project' OR visibility = 'project' OR (SELECT count(*) FROM gateway_saved_usage_reports
                WHERE account_id = $1 AND project_id = $2 AND visibility = 'project' AND retired_at IS NULL) < 96)
         RETURNING id, owner_user_id, visibility, label, spec, revision, updated_at, retired_at")
        .bind(scope.account.as_str()).bind(scope.project.as_str()).bind(scope.client_ref)
        .bind(input.id).bind(input.user.as_str()).bind(input.visibility).bind(input.label)
        .bind(input.spec).bind(input.expected_revision).fetch_optional(exec).await
}

pub async fn retire<'e>(
    exec: impl PgExecutor<'e>, scope: RequestScope<'_>, id: &str, user: &UserId, revision: i32,
) -> sqlx::Result<bool> {
    let result = sqlx::query(
        "UPDATE gateway_saved_usage_reports
         SET label = '', spec = NULL, retired_at = clock_timestamp()
         WHERE account_id = $1 AND project_id = $2 AND client_ref IS NOT DISTINCT FROM $3
           AND id = $4 AND owner_user_id = $5 AND retired_at IS NULL AND revision = $6")
        .bind(scope.account.as_str()).bind(scope.project.as_str()).bind(scope.client_ref)
        .bind(id).bind(user.as_str()).bind(revision).execute(exec).await?;
    Ok(result.rows_affected() == 1)
}
