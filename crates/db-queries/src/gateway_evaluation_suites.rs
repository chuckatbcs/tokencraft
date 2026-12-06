use chrono::{DateTime, Utc};
use sqlx::{Executor, Postgres};

use crate::gateway_requests::RequestScope;

pub struct SuiteSummary {
    pub slug: String,
    pub revision: i64,
    pub case_count: i16,
    pub created_at: DateTime<Utc>,
}

pub struct SuiteVersion {
    pub slug: String,
    pub revision: i64,
    pub case_count: i16,
    pub created_at: DateTime<Utc>,
    pub sealed_cases: Vec<u8>,
}

pub async fn list<'e, E>(
    executor: E, scope: RequestScope<'_>, after: Option<&str>, limit: i64,
) -> sqlx::Result<Vec<SuiteSummary>>
where
    E: Executor<'e, Database = Postgres>,
{
    sqlx::query_as!(
        SuiteSummary,
        r#"SELECT v.slug, v.revision, v.case_count, v.created_at
           FROM (
               SELECT slug FROM gateway_evaluation_suite_versions
               WHERE account_id = $1 AND project_id = $2 AND client_key = $3
                 AND revision = 1 AND ($4::text IS NULL OR slug > $4)
               ORDER BY slug LIMIT $5
           ) s
           CROSS JOIN LATERAL (
               SELECT slug, revision, case_count, created_at FROM gateway_evaluation_suite_versions
               WHERE account_id = $1 AND project_id = $2 AND client_key = $3 AND slug = s.slug
               ORDER BY revision DESC LIMIT 1
           ) v
           ORDER BY v.slug"#,
        scope.account.as_str(), scope.project.as_str(), scope.client_ref.unwrap_or(""), after, limit,
    )
    .fetch_all(executor)
    .await
}

pub async fn versions<'e, E>(
    executor: E, scope: RequestScope<'_>, slug: &str, before: Option<i64>, limit: i64,
) -> sqlx::Result<Vec<SuiteSummary>>
where
    E: Executor<'e, Database = Postgres>,
{
    sqlx::query_as!(
        SuiteSummary,
        r#"SELECT slug, revision, case_count, created_at
           FROM gateway_evaluation_suite_versions
           WHERE account_id = $1 AND project_id = $2 AND client_key = $3 AND slug = $4
             AND ($5::bigint IS NULL OR revision < $5)
           ORDER BY revision DESC LIMIT $6"#,
        scope.account.as_str(), scope.project.as_str(), scope.client_ref.unwrap_or(""), slug, before, limit,
    )
    .fetch_all(executor)
    .await
}

pub async fn get<'e, E>(
    executor: E, scope: RequestScope<'_>, slug: &str, revision: Option<i64>,
) -> sqlx::Result<Option<SuiteVersion>>
where
    E: Executor<'e, Database = Postgres>,
{
    sqlx::query_as!(
        SuiteVersion,
        r#"SELECT slug, revision, case_count, created_at, sealed_cases
           FROM gateway_evaluation_suite_versions
           WHERE account_id = $1 AND project_id = $2 AND client_key = $3 AND slug = $4
             AND ($5::bigint IS NULL OR revision = $5)
           ORDER BY revision DESC LIMIT 1"#,
        scope.account.as_str(), scope.project.as_str(), scope.client_ref.unwrap_or(""), slug, revision,
    )
    .fetch_optional(executor)
    .await
}

pub struct AppendSuite<'a> {
    pub slug: &'a str,
    pub expected_revision: i64,
    pub case_count: i16,
    pub sealed_cases: &'a [u8],
    pub created_by: &'a str,
}

pub async fn append<'e, E>(
    executor: E, scope: RequestScope<'_>, suite: AppendSuite<'_>,
) -> sqlx::Result<Option<SuiteSummary>>
where
    E: Executor<'e, Database = Postgres>,
{
    sqlx::query_as!(
        SuiteSummary,
        r#"INSERT INTO gateway_evaluation_suite_versions
               (account_id, project_id, client_key, slug, revision, case_count, sealed_cases, created_by)
           SELECT $1, $2, $3, $4, $5::bigint + 1, $6, $7, $8
           WHERE COALESCE((
               SELECT max(revision) FROM gateway_evaluation_suite_versions
               WHERE account_id = $1 AND project_id = $2 AND client_key = $3 AND slug = $4
           ), 0) = $5
           ON CONFLICT DO NOTHING
           RETURNING slug, revision, case_count, created_at"#,
        scope.account.as_str(), scope.project.as_str(), scope.client_ref.unwrap_or(""), suite.slug,
        suite.expected_revision, suite.case_count, suite.sealed_cases, suite.created_by,
    )
    .fetch_optional(executor)
    .await
}
