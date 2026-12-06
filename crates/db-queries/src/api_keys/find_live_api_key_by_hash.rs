use sqlx::PgExecutor;

use super::ApiKey;

/// Resolve a presented secret (by its sha256 hex) to a LIVE key — the Bearer front door
/// (auth.md §5). Live includes the account's current key lifetime policy. The hot auth path never
/// writes. A best-effort background stamp and the jobs-derived sweep update `last_used_at`.
pub async fn find_live_api_key_by_hash<'e, E: PgExecutor<'e>>(
  exec: E,
  key_hash: &str,
) -> sqlx::Result<Option<ApiKey>> {
  sqlx::query_as!(
    ApiKey,
    r#"SELECT id AS "id: ids::ApiKeyId", account_id AS "account_id: ids::AccountId",
              created_by_user_id AS "created_by_user_id: ids::UserId",
              title, description, key_prefix,
              created_at, last_used_at, expires_at, revoked_at
       FROM api_keys
       WHERE key_hash = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())
         AND EXISTS (SELECT 1 FROM accounts a WHERE a.id = api_keys.account_id
                     AND a.status = 'active' AND a.deleted_at IS NULL
                     AND public.gateway_key_lifetime_permits(a.gateway_key_lifetime_days, api_keys.created_at, api_keys.expires_at))"#,
    key_hash,
  )
  .fetch_optional(exec)
  .await
}
