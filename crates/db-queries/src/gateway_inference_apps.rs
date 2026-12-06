use chrono::{DateTime, Utc};
use ids::{AccountId, GatewayPrincipalId, GatewayProjectId, SessionId, UserId};
use sqlx::{PgConnection, PgExecutor};

#[derive(sqlx::FromRow)]
pub struct App {
    pub principal_id: GatewayPrincipalId,
    pub account_id: AccountId,
    pub project_id: GatewayProjectId,
    pub name: String,
    pub account_name: String,
    pub project_name: String,
    pub client_ref: Option<String>,
    pub scopes: Vec<String>,
    pub redirect_uri: String,
    pub key_ttl_hours: i16,
    pub created_at: DateTime<Utc>,
    pub revoked_at: Option<DateTime<Utc>>,
}

macro_rules! app_query {
    ($filter:literal) => {
        concat!("SELECT a.principal_id, a.account_id, a.project_id, p.name, project.name AS project_name,
                           coalesce(org.business_name, org.placeholder_business_name) AS account_name,
                           p.client_ref, p.scopes, a.redirect_uri, a.key_ttl_hours, a.created_at, p.revoked_at
                    FROM gateway_inference_apps a
                    JOIN gateway_service_principals p
                      ON (p.account_id, p.project_id, p.id) = (a.account_id, a.project_id, a.principal_id)
                    JOIN gateway_projects project ON (project.account_id, project.id) = (a.account_id, a.project_id)
                    JOIN accounts org ON org.id = a.account_id
                    WHERE ", $filter)
    };
}

pub async fn list<'e>(
    exec: impl PgExecutor<'e>, account: &AccountId, project: &GatewayProjectId, after: Option<&GatewayPrincipalId>, limit: i64,
) -> sqlx::Result<Vec<App>> {
    sqlx::query_as(app_query!("a.account_id = $1 AND a.project_id = $2
        AND ($3::text IS NULL OR a.principal_id > $3) ORDER BY a.principal_id LIMIT $4"))
        .bind(account.as_str()).bind(project.as_str()).bind(after.map(GatewayPrincipalId::as_str)).bind(limit)
        .fetch_all(exec).await
}

pub async fn active_app<'e>(exec: impl PgExecutor<'e>, id: &GatewayPrincipalId, redirect_uri: &str) -> sqlx::Result<Option<App>> {
    sqlx::query_as(app_query!("a.principal_id = $1 AND a.redirect_uri = $2 AND p.revoked_at IS NULL"))
        .bind(id.as_str()).bind(redirect_uri).fetch_optional(exec).await
}

pub async fn registered<'e>(
    exec: impl PgExecutor<'e>, account: &AccountId, project: &GatewayProjectId, id: &GatewayPrincipalId,
) -> sqlx::Result<bool> {
    sqlx::query_scalar!("SELECT EXISTS (SELECT 1 FROM gateway_inference_apps WHERE account_id = $1
                         AND project_id = $2 AND principal_id = $3) AS \"exists!\"",
        account.as_str(), project.as_str(), id.as_str(),
    ).fetch_one(exec).await
}

pub async fn active_count<'e>(exec: impl PgExecutor<'e>, account: &AccountId, project: &GatewayProjectId) -> sqlx::Result<i64> {
    sqlx::query_scalar!(
        r#"SELECT count(*) AS "count!" FROM gateway_inference_apps a
         JOIN gateway_service_principals p
           ON (p.account_id, p.project_id, p.id) = (a.account_id, a.project_id, a.principal_id)
         WHERE a.account_id = $1 AND a.project_id = $2 AND p.revoked_at IS NULL"#,
        account.as_str(), project.as_str(),
    ).fetch_one(exec).await
}

/// The caller holds the exact project's write lock.
pub async fn create<'e>(
    exec: impl PgExecutor<'e>, account: &AccountId, project: &GatewayProjectId, id: &GatewayPrincipalId,
    redirect_uri: &str, ttl_hours: i16,
) -> sqlx::Result<()> {
    sqlx::query!("INSERT INTO gateway_inference_apps (principal_id, account_id, project_id, redirect_uri, key_ttl_hours)
                  VALUES ($1, $2, $3, $4, $5)",
        id.as_str(), account.as_str(), project.as_str(), redirect_uri, ttl_hours,
    ).execute(exec).await?;
    Ok(())
}

#[derive(sqlx::FromRow)]
pub struct Code {
    pub account_id: AccountId,
    pub project_id: GatewayProjectId,
    pub user_id: UserId,
    pub session_id: SessionId,
    pub session_version: i32,
}

pub async fn active_code<'e>(
    exec: impl PgExecutor<'e>, id: &GatewayPrincipalId, code_hash: &str, challenge: &str,
) -> sqlx::Result<Option<Code>> {
    sqlx::query_as("SELECT account_id, project_id, user_id, session_id, session_version FROM gateway_inference_authorizations
                    WHERE code_hash = $1 AND principal_id = $2 AND challenge = $3
                      AND consumed_at IS NULL AND expires_at > clock_timestamp()")
        .bind(code_hash).bind(id.as_str()).bind(challenge).fetch_optional(exec).await
}

pub struct Decision<'a> {
    pub ticket_hash: &'a str,
    pub code_hash: Option<&'a str>,
    pub app: &'a App,
    pub user: &'a UserId,
    pub session: &'a SessionId,
    pub session_version: i32,
    pub challenge: &'a str,
}

/// Serialize decisions under the application project's lock. Keep used tickets until
/// every matching signed browser ticket must have expired.
pub async fn decide(conn: &mut PgConnection, decision: Decision<'_>) -> sqlx::Result<bool> {
    let app = decision.app.principal_id.as_str();
    sqlx::query!("DELETE FROM gateway_inference_authorizations WHERE principal_id = $1
                  AND decided_at <= clock_timestamp() - interval '15 minutes'", app)
        .execute(&mut *conn).await?;
    let decision = sqlx::query!("INSERT INTO gateway_inference_authorizations (
            ticket_hash, code_hash, account_id, project_id, principal_id, user_id, session_id, session_version, challenge
        ) SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9
          WHERE (SELECT count(*) FROM gateway_inference_authorizations WHERE principal_id = $5) < 64
          ON CONFLICT (ticket_hash) DO NOTHING",
        decision.ticket_hash, decision.code_hash, decision.app.account_id.as_str(), decision.app.project_id.as_str(),
        app, decision.user.as_str(), decision.session.as_str(), decision.session_version, decision.challenge,
    ).execute(conn).await?;
    Ok(decision.rows_affected() == 1)
}

pub async fn consume(
    conn: &mut PgConnection, app: &App, code_hash: &str, challenge: &str,
) -> sqlx::Result<bool> {
    let updated = sqlx::query!("UPDATE gateway_inference_authorizations SET consumed_at = clock_timestamp()
         WHERE account_id = $1 AND project_id = $2 AND principal_id = $3 AND code_hash = $4
           AND challenge = $5 AND expires_at > clock_timestamp() AND consumed_at IS NULL",
        app.account_id.as_str(), app.project_id.as_str(), app.principal_id.as_str(), code_hash, challenge,
    ).execute(conn).await?;
    Ok(updated.rows_affected() == 1)
}
