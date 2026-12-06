use std::net::IpAddr;

use ids::AccountId;
use sqlx::PgExecutor;

pub struct Policy {
    pub revision: i32,
    pub networks: Vec<String>,
    pub source_allowed: bool,
}

pub async fn get<'e>(
    exec: impl PgExecutor<'e>, account: &AccountId, source: Option<IpAddr>,
) -> sqlx::Result<Option<Policy>> {
    sqlx::query_as!(
        Policy,
        r#"SELECT gateway_key_network_revision AS revision,
                  ARRAY(SELECT network::text FROM unnest(gateway_key_networks) AS network) AS "networks!",
                  (cardinality(gateway_key_networks) = 0
                    OR coalesce($2::text::inet <<= ANY(gateway_key_networks), false)) AS "source_allowed!"
           FROM accounts WHERE id = $1 AND status = 'active' AND deleted_at IS NULL"#,
        account.as_str(), source.map(|ip| ip.to_string()),
    ).fetch_optional(exec).await
}

pub async fn permits<'e>(
    exec: impl PgExecutor<'e>, account: &AccountId, source: Option<IpAddr>,
) -> sqlx::Result<bool> {
    let allowed = sqlx::query_scalar!(
        r#"SELECT (cardinality(gateway_key_networks) = 0
                    OR coalesce($2::text::inet <<= ANY(gateway_key_networks), false)) AS "allowed!"
           FROM accounts WHERE id = $1 AND status = 'active' AND deleted_at IS NULL"#,
        account.as_str(), source.map(|ip| ip.to_string()),
    ).fetch_optional(exec).await?;
    Ok(allowed.unwrap_or(false))
}

pub async fn update<'e>(
    exec: impl PgExecutor<'e>, account: &AccountId, expected: i32, networks: &[String], source: Option<IpAddr>,
) -> sqlx::Result<Option<Policy>> {
    sqlx::query_as!(
        Policy,
        r#"UPDATE accounts SET gateway_key_networks = $3::text[]::cidr[],
                  gateway_key_network_revision = gateway_key_network_revision + 1
           WHERE id = $1 AND gateway_key_network_revision = $2 AND status = 'active' AND deleted_at IS NULL
           RETURNING gateway_key_network_revision AS revision,
                  ARRAY(SELECT network::text FROM unnest(gateway_key_networks) AS network) AS "networks!",
                  (cardinality(gateway_key_networks) = 0
                    OR coalesce($4::text::inet <<= ANY(gateway_key_networks), false)) AS "source_allowed!""#,
        account.as_str(), expected, networks, source.map(|ip| ip.to_string()),
    ).fetch_optional(exec).await
}
