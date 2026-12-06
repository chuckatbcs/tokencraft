use ids::{AccountId, GatewayPrincipalId, GatewayProjectId, GatewayProjectKeyId};
use sqlx::PgExecutor;

use super::KeyRow;

pub async fn list_keys<'e, E: PgExecutor<'e>>(
    exec: E,
    account: &AccountId,
    project: &GatewayProjectId,
) -> sqlx::Result<Vec<KeyRow>> {
    sqlx::query_as!(
        KeyRow,
        r#"SELECT k.id AS "id: GatewayProjectKeyId", k.principal_id AS "principal_id: GatewayPrincipalId",
                  k.key_prefix, k.expires_at, k.revoked_at, k.workload_binding,
                  NOT public.gateway_key_lifetime_permits(a.gateway_key_lifetime_days, k.created_at, k.expires_at)
                    AS "lifetime_policy_blocked!"
           FROM gateway_project_keys k JOIN accounts a ON a.id = k.account_id
           WHERE k.account_id = $1 AND k.project_id = $2
             AND (k.workload_binding IS NULL OR k.expires_at > now())
           ORDER BY k.created_at, k.id"#,
        account.as_str(), project.as_str(),
    ).fetch_all(exec).await
}
