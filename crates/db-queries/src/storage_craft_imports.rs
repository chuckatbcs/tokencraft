//! Short-lived, single-use Storage Craft picker attempts for browser sessions.

use ids::SessionId;
use sqlx::{PgExecutor, PgPool, Result};

use crate::gateway_requests::RequestScope;

#[derive(sqlx::FromRow)]
pub struct ImportAttempt {
    pub account_id: String,
    pub project_id: String,
    pub client_ref: Option<String>,
    pub sealed_verifier: Vec<u8>,
}

pub async fn save(
    pool: &PgPool,
    session: &SessionId,
    state_digest: &[u8],
    scope: RequestScope<'_>,
    sealed_verifier: &[u8],
) -> Result<()> {
    sqlx::query(
        "DELETE FROM public.storage_craft_asset_imports WHERE session_id IN (
            SELECT session_id FROM public.storage_craft_asset_imports WHERE expires_at <= now() LIMIT 100
         ) AND expires_at <= now()",
    ).execute(pool).await?;
    sqlx::query(
        "INSERT INTO public.storage_craft_asset_imports
           (session_id,state_digest,account_id,project_id,client_ref,sealed_verifier,expires_at)
         VALUES ($1,$2,$3,$4,$5,$6,now()+interval '10 minutes')
         ON CONFLICT (session_id) DO UPDATE SET state_digest=excluded.state_digest,
           account_id=excluded.account_id,project_id=excluded.project_id,client_ref=excluded.client_ref,
           sealed_verifier=excluded.sealed_verifier,expires_at=excluded.expires_at",
    )
    .bind(session.as_str())
    .bind(state_digest)
    .bind(scope.account.as_str())
    .bind(scope.project.as_str())
    .bind(scope.client_ref)
    .bind(sealed_verifier)
    .execute(pool)
    .await?;
    Ok(())
}

pub async fn take<'e>(
    executor: impl PgExecutor<'e>,
    session: &SessionId,
    state_digest: &[u8],
) -> Result<Option<ImportAttempt>> {
    sqlx::query_as(
        "DELETE FROM public.storage_craft_asset_imports
         WHERE session_id=$1 AND state_digest=$2 AND expires_at>now()
         RETURNING account_id,project_id,client_ref,sealed_verifier",
    )
    .bind(session.as_str())
    .bind(state_digest)
    .fetch_optional(executor)
    .await
}
