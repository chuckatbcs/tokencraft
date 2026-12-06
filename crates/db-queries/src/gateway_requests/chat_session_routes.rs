use sqlx::{PgConnection, PgExecutor};

use super::RequestScope;

pub struct Route {
    pub offer_id: String,
    pub provider: String,
    pub binding_digest: String,
    pub upstream_model: String,
    pub concrete_model: Option<String>,
}

pub async fn get<'e>(
    exec: impl PgExecutor<'e>,
    scope: RequestScope<'_>,
    credential: &str,
    digest: &str,
) -> sqlx::Result<Option<Route>> {
    sqlx::query_as!(
        Route,
        r#"SELECT route.offer_id, route.provider, route.binding_digest, route.upstream_model,
                  receipt.model AS "concrete_model?"
           FROM gateway_chat_session_routes route
           LEFT JOIN gateway_requests receipt ON receipt.id = route.successful_request_id
             AND receipt.account_id = route.account_id AND receipt.project_id = route.project_id
             AND receipt.client_ref IS NOT DISTINCT FROM route.client_ref
             AND receipt.admitting_key_id = route.credential_id AND receipt.succeeded_at = route.succeeded_at
           WHERE (route.account_id, route.project_id, route.credential_id, route.session_digest) = ($1, $2, $3, $4)
             AND route.client_ref IS NOT DISTINCT FROM $5 AND route.expires_at > statement_timestamp()"#,
        scope.account.as_str(), scope.project.as_str(), credential, digest, scope.client_ref,
    )
    .fetch_optional(exec)
    .await
}

pub(super) async fn remember(conn: &mut PgConnection, request: &str) -> sqlx::Result<()> {
    sqlx::query!(
        "INSERT INTO gateway_chat_session_routes AS current
            (account_id, project_id, client_ref, credential_id, session_digest, offer_id,
             provider, binding_digest, upstream_model, succeeded_at, expires_at, successful_request_id)
         SELECT r.account_id, r.project_id, r.client_ref, r.admitting_key_id, p.chat_session_digest,
                coalesce(p.route_retries->-1->'decision'->>'next_offer_id', r.offer_id),
                r.provider, p.binding_digest, p.upstream_model, r.succeeded_at,
                r.succeeded_at + interval '1 hour', r.id
         FROM gateway_requests r JOIN gateway_provider_runs p ON p.request_id = r.id
         WHERE r.id = $1 AND r.adapter = 'openai_compatible_chat' AND r.succeeded_at IS NOT NULL
           AND r.admitting_key_id IS NOT NULL AND p.chat_session_digest IS NOT NULL
         ON CONFLICT (account_id, project_id, session_digest) DO UPDATE SET
             offer_id = excluded.offer_id, provider = excluded.provider, binding_digest = excluded.binding_digest,
             upstream_model = excluded.upstream_model, succeeded_at = excluded.succeeded_at, expires_at = excluded.expires_at,
             successful_request_id = excluded.successful_request_id
         WHERE current.succeeded_at < excluded.succeeded_at",
        request,
    )
    .execute(conn)
    .await?;
    Ok(())
}

pub async fn prune<'e>(exec: impl PgExecutor<'e>) -> sqlx::Result<()> {
    sqlx::query!(
        "DELETE FROM gateway_chat_session_routes r USING (
            SELECT account_id, project_id, session_digest FROM gateway_chat_session_routes
            WHERE expires_at <= statement_timestamp() ORDER BY expires_at LIMIT 512
            FOR UPDATE SKIP LOCKED
         ) expired WHERE (r.account_id, r.project_id, r.session_digest) =
                         (expired.account_id, expired.project_id, expired.session_digest)",
    )
    .execute(exec)
    .await?;
    Ok(())
}
