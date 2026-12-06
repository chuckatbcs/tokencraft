use ids::GatewayProjectKeyId;
use sqlx::PgConnection;

use super::{CredentialScope, NewProjectKey, find_credential};

const ACTIVE_LIMIT: i64 = 128;

pub enum Exchange {
    Granted(CredentialScope),
    Unavailable,
    AtCapacity,
}

/// Called within an exchange transaction. Serialize creation and replay per service principal.
pub async fn exchange(
    conn: &mut PgConnection,
    key: NewProjectKey<'_>,
    binding: &str,
) -> sqlx::Result<Exchange> {
    let account = key.account.as_str();
    let project = key.project.as_str();
    let principal = key.principal.as_str();
    let locked = sqlx::query_scalar!(
        "SELECT p.id FROM gateway_service_principals p JOIN accounts a ON a.id = p.account_id
         WHERE p.account_id = $1 AND p.project_id = $2 AND p.id = $3 AND p.revoked_at IS NULL
           AND a.status = 'active' AND a.deleted_at IS NULL
           AND $4::timestamptz > statement_timestamp()
         FOR UPDATE OF p",
        account, project, principal, key.expires_at,
    ).fetch_optional(&mut *conn).await?;
    if locked.is_none() {
        return Ok(Exchange::Unavailable);
    }

    // Requests retain their credential ID independently. The credential itself cannot be
    // reissued after expiration because that is also the assertion's fixed exchange deadline.
    sqlx::query!(
        "DELETE FROM gateway_project_keys WHERE account_id = $1 AND project_id = $2
           AND principal_id = $3 AND workload_binding IS NOT NULL AND expires_at <= now()",
        account, project, principal,
    ).execute(&mut *conn).await?;

    let existing = sqlx::query_scalar!(
        r#"SELECT id AS "id: GatewayProjectKeyId" FROM gateway_project_keys
           WHERE account_id = $1 AND project_id = $2 AND principal_id = $3
             AND workload_binding = $4 AND key_hash = $5"#,
        account, project, principal, binding, key.hash,
    ).fetch_optional(&mut *conn).await?;
    let id: GatewayProjectKeyId = if let Some(id) = existing {
        id
    } else {
        let count = sqlx::query_scalar!(
            r#"SELECT count(*) AS "count!" FROM gateway_project_keys
               WHERE account_id = $1 AND project_id = $2 AND principal_id = $3
                 AND workload_binding IS NOT NULL AND expires_at > now()"#,
            account, project, principal,
        ).fetch_one(&mut *conn).await?;
        if count >= ACTIVE_LIMIT {
            return Ok(Exchange::AtCapacity);
        }
        sqlx::query!(
            "INSERT INTO gateway_project_keys
                (id, account_id, project_id, principal_id, key_prefix, key_hash, expires_at, workload_binding)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
            key.id.as_str(), account, project, principal, key.prefix, key.hash, key.expires_at, binding,
        ).execute(&mut *conn).await?;
        key.id.clone()
    };

    Ok(find_credential(conn, key.hash).await?
        .filter(|credential| credential.key_id == id)
        .map_or(Exchange::Unavailable, Exchange::Granted))
}
