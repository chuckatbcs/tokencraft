use chrono::{DateTime, Utc};
use ids::{AccountId, GatewayManagementKeyId, GatewayPrincipalId, GatewayProjectId, GatewayProjectKeyId, UserId};
use sqlx::{PgConnection, PgExecutor};

#[derive(sqlx::FromRow)]
pub struct ManagementKey {
    pub id: GatewayManagementKeyId,
    pub name: String,
    pub access: String,
    pub purpose: String,
    pub client_ref: Option<String>,
    pub allowed_scopes: Vec<String>,
    pub key_prefix: String,
    pub created_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    pub revoked_at: Option<DateTime<Utc>>,
}

#[derive(sqlx::FromRow)]
pub struct Authority {
    #[sqlx(flatten)]
    pub key: ManagementKey,
    pub account_id: AccountId,
    pub project_id: GatewayProjectId,
    pub last_used_at: Option<DateTime<Utc>>,
}

pub async fn authenticate<'e>(exec: impl PgExecutor<'e>, hash: &str, presets_hash: &str) -> sqlx::Result<Option<Authority>> {
    sqlx::query_as(
        "SELECT m.id, m.name, m.access, m.purpose, m.client_ref, m.allowed_scopes, m.key_prefix, m.created_at,
                m.expires_at, m.revoked_at, m.account_id, m.project_id, m.last_used_at
         FROM gateway_management_keys m JOIN accounts a ON a.id = m.account_id
         WHERE ((m.key_hash = $1 AND m.purpose = 'inference_credentials')
            OR (m.key_hash = $2 AND m.purpose = 'chat_presets'))
           AND m.revoked_at IS NULL AND m.expires_at > clock_timestamp()
           AND a.status = 'active' AND a.deleted_at IS NULL
           AND public.gateway_key_lifetime_permits(a.gateway_key_lifetime_days, m.created_at, m.expires_at)",
    ).bind(hash).bind(presets_hash).fetch_optional(exec).await
}

/// Coalesce successful operations and skip a row held by another writer.
pub async fn observe_use(
    conn: &mut PgConnection, account: &AccountId, project: &GatewayProjectId, id: &GatewayManagementKeyId,
) -> sqlx::Result<()> {
    sqlx::query(
        "WITH due AS (
            SELECT m.id FROM gateway_management_keys m JOIN accounts a ON a.id = m.account_id
            WHERE (m.account_id, m.project_id, m.id) = ($1, $2, $3) AND m.revoked_at IS NULL
              AND m.expires_at > clock_timestamp()
              AND (m.last_used_at IS NULL OR m.last_used_at <= clock_timestamp() - interval '10 minutes')
              AND a.status = 'active' AND a.deleted_at IS NULL
              AND public.gateway_key_lifetime_permits(a.gateway_key_lifetime_days, m.created_at, m.expires_at)
            FOR NO KEY UPDATE OF m SKIP LOCKED
         )
         UPDATE gateway_management_keys k SET last_used_at = clock_timestamp()
         FROM due WHERE k.id = due.id",
    )
    .bind(account.as_str()).bind(project.as_str()).bind(id.as_str())
    .execute(conn).await?;
    Ok(())
}

/// Fence revocation and serialize metadata-only issuance replays for one credential.
pub async fn lock_authority(conn: &mut PgConnection, authority: &Authority) -> sqlx::Result<bool> {
    sqlx::query_scalar::<_, bool>(
        "SELECT true FROM gateway_management_keys m JOIN accounts a ON a.id = m.account_id
         WHERE (m.account_id, m.project_id, m.id) = ($1, $2, $3)
           AND m.purpose = $4
           AND m.revoked_at IS NULL AND m.expires_at > clock_timestamp()
           AND a.status = 'active' AND a.deleted_at IS NULL
           AND public.gateway_key_lifetime_permits(a.gateway_key_lifetime_days, m.created_at, m.expires_at)
         FOR UPDATE OF m FOR SHARE OF a",
    ).bind(authority.account_id.as_str()).bind(authority.project_id.as_str()).bind(authority.key.id.as_str()).bind(&authority.key.purpose)
        .fetch_optional(conn).await.map(|value| value.is_some())
}

pub async fn list<'e>(
    exec: impl PgExecutor<'e>, account: &AccountId, project: &GatewayProjectId,
    before: Option<&GatewayManagementKeyId>, exact: Option<&GatewayManagementKeyId>, limit: i64,
) -> sqlx::Result<Vec<ManagementKey>> {
    sqlx::query_as(
        "SELECT id, name, access, purpose, client_ref, allowed_scopes, key_prefix, created_at, expires_at, revoked_at
         FROM gateway_management_keys WHERE account_id = $1 AND project_id = $2
           AND ($3::text IS NULL OR (created_at, id) < (
               SELECT cursor.created_at, cursor.id FROM gateway_management_keys cursor
               WHERE cursor.account_id = $1 AND cursor.project_id = $2 AND cursor.id = $3))
           AND ($4::text IS NULL OR id = $4)
         ORDER BY created_at DESC, id DESC LIMIT $5",
    ).bind(account.as_str()).bind(project.as_str()).bind(before.map(GatewayManagementKeyId::as_str))
        .bind(exact.map(GatewayManagementKeyId::as_str)).bind(limit)
        .fetch_all(exec).await
}

#[derive(sqlx::FromRow)]
pub struct BrowserReceipt {
    #[sqlx(flatten)]
    pub key: ManagementKey,
    pub intent_digest: String,
}

pub async fn browser_receipt<'e>(
    exec: impl PgExecutor<'e>, account: &AccountId, project: &GatewayProjectId, user: &UserId, key: &str,
) -> sqlx::Result<Option<BrowserReceipt>> {
    sqlx::query_as(
        "SELECT id, name, access, purpose, client_ref, allowed_scopes, key_prefix, created_at, expires_at, revoked_at, intent_digest
         FROM gateway_management_keys WHERE (account_id, project_id, created_by_user_id, idempotency_digest) = ($1, $2, $3, $4)",
    ).bind(account.as_str()).bind(project.as_str()).bind(user.as_str()).bind(key).fetch_optional(exec).await
}

pub struct NewManagementKey<'a> {
    pub id: &'a GatewayManagementKeyId,
    pub account: &'a AccountId,
    pub project: &'a GatewayProjectId,
    pub user: &'a UserId,
    pub name: &'a str,
    pub access: &'a str,
    pub purpose: &'a str,
    pub client_ref: Option<&'a str>,
    pub scopes: &'a [String],
    pub prefix: &'a str,
    pub hash: &'a str,
    pub maximum_days: i32,
    pub idempotency: &'a str,
    pub intent: &'a str,
}

pub async fn issue(conn: &mut PgConnection, input: NewManagementKey<'_>) -> sqlx::Result<ManagementKey> {
    sqlx::query_as(
        "WITH issued AS (SELECT clock_timestamp() AS time)
         INSERT INTO gateway_management_keys (id, account_id, project_id, name, access, client_ref, allowed_scopes,
            key_prefix, key_hash, created_by_user_id, idempotency_digest, intent_digest, created_at, expires_at, purpose)
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, time, time + make_interval(days => $13), $14 FROM issued
         RETURNING id, name, access, purpose, client_ref, allowed_scopes, key_prefix, created_at, expires_at, revoked_at",
    ).bind(input.id.as_str()).bind(input.account.as_str()).bind(input.project.as_str()).bind(input.name).bind(input.access)
        .bind(input.client_ref).bind(input.scopes).bind(input.prefix).bind(input.hash).bind(input.user.as_str())
        .bind(input.idempotency).bind(input.intent).bind(input.maximum_days).bind(input.purpose).fetch_one(conn).await
}

pub async fn revoke(
    conn: &mut PgConnection, account: &AccountId, project: &GatewayProjectId, id: &GatewayManagementKeyId,
) -> sqlx::Result<Option<bool>> {
    let changed = sqlx::query(
        "UPDATE gateway_management_keys SET revoked_at = clock_timestamp()
         WHERE (account_id, project_id, id) = ($1, $2, $3) AND revoked_at IS NULL",
    ).bind(account.as_str()).bind(project.as_str()).bind(id.as_str()).execute(&mut *conn).await?;
    if changed.rows_affected() == 1 { return Ok(Some(true)); }
    sqlx::query_scalar("SELECT false FROM gateway_management_keys WHERE (account_id, project_id, id) = ($1, $2, $3)")
        .bind(account.as_str()).bind(project.as_str()).bind(id.as_str()).fetch_optional(conn).await
}

#[derive(sqlx::FromRow)]
pub struct ManagedCredential {
    pub id: GatewayProjectKeyId,
    pub principal_id: GatewayPrincipalId,
    pub name: String,
    pub scopes: Vec<String>,
    pub client_ref: Option<String>,
    pub key_prefix: String,
    pub created_at: DateTime<Utc>,
    pub expires_at: DateTime<Utc>,
    pub revoked_at: Option<DateTime<Utc>>,
}

pub async fn inventory<'e>(
    exec: impl PgExecutor<'e>, authority: &Authority, before: Option<&GatewayProjectKeyId>, limit: i64,
) -> sqlx::Result<Vec<ManagedCredential>> {
    sqlx::query_as(
        "SELECT k.id, k.principal_id, p.name, p.scopes, p.client_ref, k.key_prefix, k.created_at,
                k.expires_at, least(k.revoked_at, p.revoked_at) AS revoked_at
         FROM gateway_project_keys k JOIN gateway_service_principals p
           ON (p.id, p.account_id, p.project_id) = (k.principal_id, k.account_id, k.project_id)
         WHERE (k.account_id, k.project_id) = ($1, $2) AND p.client_ref IS NOT DISTINCT FROM $3::text
           AND k.workload_binding IS NULL
           AND ($4::text IS NULL OR (k.created_at, k.id COLLATE \"C\") < (
               SELECT cursor.created_at, cursor.id COLLATE \"C\" FROM gateway_project_keys cursor
               JOIN gateway_service_principals principal
                 ON (principal.id, principal.account_id, principal.project_id) =
                    (cursor.principal_id, cursor.account_id, cursor.project_id)
               WHERE (cursor.account_id, cursor.project_id, cursor.id) = ($1, $2, $4)
                 AND cursor.workload_binding IS NULL AND principal.client_ref IS NOT DISTINCT FROM $3::text))
         ORDER BY k.created_at DESC, k.id COLLATE \"C\" DESC LIMIT $5",
    ).bind(authority.account_id.as_str()).bind(authority.project_id.as_str()).bind(authority.key.client_ref.as_deref())
        .bind(before.map(GatewayProjectKeyId::as_str)).bind(limit).fetch_all(exec).await
}

pub async fn writable_target(
    conn: &mut PgConnection, authority: &Authority, key: &GatewayProjectKeyId,
) -> sqlx::Result<Option<ManagedCredential>> {
    sqlx::query_as(
        "SELECT k.id, k.principal_id, p.name, p.scopes, p.client_ref, k.key_prefix, k.created_at, k.expires_at, k.revoked_at
         FROM gateway_project_keys k JOIN gateway_service_principals p
           ON (p.id, p.account_id, p.project_id) = (k.principal_id, k.account_id, k.project_id)
         JOIN gateway_projects project ON (project.account_id, project.id) = (k.account_id, k.project_id)
         WHERE (k.account_id, k.project_id, k.id) = ($1, $2, $3)
           AND p.client_ref IS NOT DISTINCT FROM $4::text AND p.scopes <@ $5::text[]
           AND k.workload_binding IS NULL AND p.revoked_at IS NULL AND p.id IS DISTINCT FROM project.attached_principal_id
           AND NOT EXISTS (SELECT 1 FROM gateway_project_keys workload WHERE workload.principal_id = p.id
               AND (workload.account_id, workload.project_id) = (p.account_id, p.project_id)
               AND workload.workload_binding IS NOT NULL)
         FOR UPDATE OF k, p",
    ).bind(authority.account_id.as_str()).bind(authority.project_id.as_str()).bind(key.as_str())
        .bind(authority.key.client_ref.as_deref()).bind(&authority.key.allowed_scopes).fetch_optional(conn).await
}

#[derive(sqlx::FromRow)]
pub struct CredentialReceipt {
    #[sqlx(flatten)]
    pub key: ManagedCredential,
    pub intent_digest: String,
}

pub async fn credential_receipt(
    conn: &mut PgConnection, authority: &Authority, key_digest: &str,
) -> sqlx::Result<Option<CredentialReceipt>> {
    sqlx::query_as(
        "SELECT k.id, k.principal_id, p.name, p.scopes, p.client_ref, k.key_prefix, k.created_at, k.expires_at,
                least(k.revoked_at, p.revoked_at) AS revoked_at,
                r.intent_digest
         FROM gateway_management_key_receipts r JOIN gateway_project_keys k
           ON (k.account_id, k.project_id, k.id) = (r.account_id, r.project_id, r.issued_key_id)
         JOIN gateway_service_principals p ON (p.account_id, p.project_id, p.id) = (k.account_id, k.project_id, k.principal_id)
         WHERE (r.account_id, r.project_id, r.management_key_id, r.idempotency_digest) = ($1, $2, $3, $4)
           AND p.client_ref IS NOT DISTINCT FROM $5::text",
    ).bind(authority.account_id.as_str()).bind(authority.project_id.as_str()).bind(authority.key.id.as_str())
        .bind(key_digest).bind(authority.key.client_ref.as_deref()).fetch_optional(conn).await
}

pub async fn save_credential_receipt(
    conn: &mut PgConnection, authority: &Authority, key_digest: &str, intent_digest: &str, issued: &GatewayProjectKeyId,
) -> sqlx::Result<ManagedCredential> {
    sqlx::query_as(
        "WITH receipt AS (
           INSERT INTO gateway_management_key_receipts (account_id, project_id, management_key_id,
               idempotency_digest, intent_digest, issued_key_id)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING account_id, project_id, issued_key_id
         ) SELECT k.id, k.principal_id, p.name, p.scopes, p.client_ref, k.key_prefix, k.created_at, k.expires_at, k.revoked_at
         FROM receipt r JOIN gateway_project_keys k ON (k.account_id, k.project_id, k.id) = (r.account_id, r.project_id, r.issued_key_id)
         JOIN gateway_service_principals p ON (p.account_id, p.project_id, p.id) = (k.account_id, k.project_id, k.principal_id)",
    ).bind(authority.account_id.as_str()).bind(authority.project_id.as_str()).bind(authority.key.id.as_str())
        .bind(key_digest).bind(intent_digest).bind(issued.as_str()).fetch_one(conn).await
}
