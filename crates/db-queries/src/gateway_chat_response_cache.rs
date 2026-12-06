use sqlx::{PgConnection, PgExecutor};

use crate::gateway_requests::RequestScope;

// The cache deadline limits reuse. A brief additional reservation guard lets
// concurrent callers share an admission nonce even if the write has yet to commit.
const ADMISSION_HANDOFF_SECONDS: i32 = 10;

#[derive(Clone, Copy)]
pub struct CacheKey<'a> {
    pub scope: RequestScope<'a>,
    pub credential_id: &'a str,
    pub bucket: i16,
}

pub struct Entry {
    pub fingerprint: String,
    pub nonce: String,
    pub live: bool,
    pub reservation_open: bool,
    pub pending: bool,
    pub ready: bool,
}

pub struct Reservation<'a> {
    pub actor_id: &'a str,
    pub app_ref: Option<&'a str>,
    pub fingerprint: &'a str,
    pub nonce: &'a str,
    pub admission_digest: &'a str,
    pub catalog_revision: &'a str,
    pub organization_revision: i32,
    pub project_revision: i32,
    pub ttl_seconds: u16,
}

pub async fn lock(connection: &mut PgConnection, key: CacheKey<'_>) -> sqlx::Result<()> {
    sqlx::query!(
        "SELECT pg_advisory_xact_lock(hashtextextended('gateway_chat_response_cache:' ||
            jsonb_build_array($1::text, $2::text, $3::text, $4::smallint)::text, 0))",
        key.scope.account.as_str(),
        key.scope.project.as_str(),
        key.credential_id,
        key.bucket,
    )
    .execute(connection)
    .await?;
    Ok(())
}

pub async fn get<'e>(exec: impl PgExecutor<'e>, key: CacheKey<'_>) -> sqlx::Result<Option<Entry>> {
    sqlx::query_as!(Entry,
        r#"SELECT c.fingerprint, c.nonce,
             (c.expires_at > statement_timestamp()) AS "live!",
             (r.id IS NULL AND c.expires_at + make_interval(secs => $5::integer) > statement_timestamp()) AS "reservation_open!",
             (r.id IS NOT NULL AND r.succeeded_at IS NULL AND r.failed_at IS NULL
                AND r.canceled_at IS NULL) AS "pending!",
             (r.succeeded_at IS NOT NULL AND r.content_removed_at IS NULL
                AND p.response_payload IS NOT NULL AND coalesce(p.result_expires_at > statement_timestamp(), false)
                AND coalesce(r.quote->>'catalog_revision' = c.catalog_revision, false)
                AND coalesce(r.quote#>>'{routing,organization_revision}', '0') = c.organization_revision::text
                AND coalesce(r.quote#>>'{routing,project_revision}', '0') = c.project_revision::text
                AND c.organization_revision = coalesce((SELECT max(revision) FROM gateway_routing_policies
                       WHERE account_id = c.account_id AND project_id IS NULL), 0)
                AND c.project_revision = coalesce((SELECT max(revision) FROM gateway_routing_policies
                       WHERE account_id = c.account_id AND project_id = c.project_id), 0)) AS "ready!"
           FROM gateway_chat_response_cache c
           LEFT JOIN gateway_requests r ON (r.account_id, r.project_id, r.actor_id, r.idempotency_digest)
                     = (c.account_id, c.project_id, c.actor_id, c.admission_digest)
                     AND r.admitting_key_id = c.credential_id AND r.client_ref IS NOT DISTINCT FROM c.client_ref
                     AND r.app_ref IS NOT DISTINCT FROM c.app_ref
           LEFT JOIN gateway_provider_runs p ON p.request_id = r.id
           WHERE (c.account_id, c.project_id, c.credential_id, c.bucket) = ($1, $2, $3, $4)"#,
        key.scope.account.as_str(), key.scope.project.as_str(), key.credential_id, key.bucket, ADMISSION_HANDOFF_SECONDS,
    ).fetch_optional(exec).await
}

pub async fn reserve<'e>(
    exec: impl PgExecutor<'e>,
    key: CacheKey<'_>,
    input: Reservation<'_>,
) -> sqlx::Result<()> {
    sqlx::query!(
        "INSERT INTO gateway_chat_response_cache (account_id, project_id, credential_id, bucket,
            actor_id, client_ref, app_ref, fingerprint, nonce, admission_digest, catalog_revision,
            organization_revision, project_revision, expires_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13,
                 statement_timestamp() + make_interval(secs => $14::integer))
         ON CONFLICT (account_id, project_id, credential_id, bucket) DO UPDATE SET
           actor_id = excluded.actor_id, client_ref = excluded.client_ref, app_ref = excluded.app_ref,
           fingerprint = excluded.fingerprint, nonce = excluded.nonce, admission_digest = excluded.admission_digest,
           catalog_revision = excluded.catalog_revision, organization_revision = excluded.organization_revision,
           project_revision = excluded.project_revision, expires_at = excluded.expires_at",
        key.scope.account.as_str(), key.scope.project.as_str(), key.credential_id, key.bucket,
        input.actor_id, key.scope.client_ref, input.app_ref, input.fingerprint, input.nonce,
        input.admission_digest, input.catalog_revision, input.organization_revision, input.project_revision,
        i32::from(input.ttl_seconds),
    ).execute(exec).await?;
    Ok(())
}

pub async fn expire<'e>(
    exec: impl PgExecutor<'e>,
    key: CacheKey<'_>,
    nonce: &str,
) -> sqlx::Result<()> {
    sqlx::query!(
        "UPDATE gateway_chat_response_cache SET expires_at = least(expires_at, statement_timestamp())
         WHERE (account_id, project_id, credential_id, bucket, nonce) = ($1, $2, $3, $4, $5)",
        key.scope.account.as_str(), key.scope.project.as_str(), key.credential_id, key.bucket, nonce,
    ).execute(exec).await?;
    Ok(())
}

/// Prune a small batch on cache writes. Preserve pending and unconfirmed durable receipts.
pub async fn prune<'e>(exec: impl PgExecutor<'e>) -> sqlx::Result<()> {
    sqlx::query!(
        "WITH expired AS MATERIALIZED (
            SELECT c.account_id, c.project_id, c.credential_id, c.bucket
            FROM gateway_chat_response_cache c
            WHERE c.expires_at <= statement_timestamp() - make_interval(secs => $1::integer)
              AND NOT EXISTS (
                SELECT 1 FROM gateway_requests r WHERE (r.account_id, r.project_id, r.actor_id, r.idempotency_digest)
                    = (c.account_id, c.project_id, c.actor_id, c.admission_digest)
                  AND r.succeeded_at IS NULL AND r.failed_at IS NULL AND r.canceled_at IS NULL
              )
            ORDER BY c.expires_at LIMIT 16 FOR UPDATE SKIP LOCKED
        ) DELETE FROM gateway_chat_response_cache c USING expired e
          WHERE (c.account_id, c.project_id, c.credential_id, c.bucket) = (e.account_id, e.project_id, e.credential_id, e.bucket)",
        ADMISSION_HANDOFF_SECONDS,
    ).execute(exec).await?;
    Ok(())
}
