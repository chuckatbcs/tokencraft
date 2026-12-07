//! Versioned taxonomy and source-bound request annotations.

use chrono::{DateTime, Utc};
use ids::{GatewayRequestId, SessionId, UserId};
use serde_json::Value;
use sqlx::{PgConnection, PgExecutor};

use super::{RequestScope, RequestStatus};

#[derive(sqlx::FromRow)]
pub struct Version {
    pub slug: String,
    pub revision: i32,
    pub model: String,
    pub enabled: bool,
    pub max_cost_usd_nanos: i64,
    pub taxonomy: Value,
    pub created_at: DateTime<Utc>,
}

pub async fn versions<'e>(
    exec: impl PgExecutor<'e>, scope: RequestScope<'_>, slug: &str, before_revision: Option<i32>,
) -> sqlx::Result<Vec<Version>> {
    sqlx::query_as(
        "SELECT slug, revision, model, enabled, max_cost_usd_nanos, taxonomy, created_at
         FROM gateway_classifier_versions
         WHERE account_id = $1 AND project_id = $2 AND slug = $3
           AND ($4::int IS NULL OR revision < $4)
         ORDER BY revision DESC LIMIT 100",
    ).bind(scope.account.as_str()).bind(scope.project.as_str()).bind(slug).bind(before_revision).fetch_all(exec).await
}

pub async fn active_versions<'e>(exec: impl PgExecutor<'e>, scope: RequestScope<'_>) -> sqlx::Result<Vec<Version>> {
    sqlx::query_as(
        "SELECT DISTINCT ON (slug) slug, revision, model, enabled, max_cost_usd_nanos, taxonomy, created_at
         FROM gateway_classifier_versions WHERE account_id = $1 AND project_id = $2
         ORDER BY slug, revision DESC LIMIT 32",
    ).bind(scope.account.as_str()).bind(scope.project.as_str()).fetch_all(exec).await
}

pub async fn current<'e>(exec: impl PgExecutor<'e>, scope: RequestScope<'_>, slug: &str) -> sqlx::Result<Option<Version>> {
    sqlx::query_as(
        "SELECT slug, revision, model, enabled, max_cost_usd_nanos, taxonomy, created_at
         FROM gateway_classifier_versions WHERE account_id = $1 AND project_id = $2 AND slug = $3
         ORDER BY revision DESC LIMIT 1",
    ).bind(scope.account.as_str()).bind(scope.project.as_str()).bind(slug).fetch_optional(exec).await
}

pub async fn save_version<'e>(exec: impl PgExecutor<'e>, scope: RequestScope<'_>, version: &Version) -> sqlx::Result<Version> {
    sqlx::query_as(
        "INSERT INTO gateway_classifier_versions (account_id, project_id, slug, revision, model, enabled, max_cost_usd_nanos, taxonomy)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING slug, revision, model, enabled, max_cost_usd_nanos, taxonomy, created_at",
    ).bind(scope.account.as_str()).bind(scope.project.as_str()).bind(&version.slug).bind(version.revision)
        .bind(&version.model).bind(version.enabled).bind(version.max_cost_usd_nanos).bind(&version.taxonomy)
        .fetch_one(exec).await
}

#[derive(sqlx::FromRow)]
pub struct Source {
    pub client_ref: Option<String>,
    pub model: String,
    pub upstream_model: String,
    pub input: Vec<u8>,
    pub admitted_regions: Option<Vec<String>>,
    pub admitted_no_training: bool,
    pub admitted_current_assurance: bool,
    pub eligible: bool,
}

pub async fn source<'e>(
    exec: impl PgExecutor<'e>, scope: RequestScope<'_>, parent: &GatewayRequestId,
) -> sqlx::Result<Option<Source>> {
    sqlx::query_as(
        "SELECT r.client_ref, r.model, p.upstream_model, c.input,
             ARRAY(SELECT jsonb_array_elements_text(coalesce(
                 nullif(r.quote #> '{routing,data_requirements,allowed_regions}', 'null'::jsonb), '[]'::jsonb
             ))) AS admitted_regions,
             coalesce(r.quote #> '{routing,data_requirements,require_no_training}' = 'true'::jsonb, false) AS admitted_no_training,
             coalesce(r.quote #> '{routing,data_requirements,require_current_assurance}' = 'true'::jsonb, false) AS admitted_current_assurance,
             (r.adapter = 'openai_compatible_chat' AND r.succeeded_at IS NOT NULL
                 AND NOT (r.quote ?| ARRAY['decision', 'extraction', 'classification'])) AS eligible
         FROM gateway_requests r JOIN gateway_content_history c ON c.request_id = r.id
         JOIN gateway_provider_runs p ON p.request_id = r.id
         WHERE r.account_id = $1 AND r.project_id = $2 AND r.id = $3
           AND ($4::text IS NULL OR r.client_ref = $4)
           AND r.content_removed_at IS NULL AND c.input IS NOT NULL AND c.archive_at > clock_timestamp()
           AND c.expires_at > clock_timestamp() AND c.purge_requested_at IS NULL",
    ).bind(scope.account.as_str()).bind(scope.project.as_str()).bind(parent.as_str()).bind(scope.client_ref)
        .fetch_optional(exec).await
}

pub struct Consent<'a> {
    pub user: &'a UserId,
    pub session: &'a SessionId,
    pub session_version: i32,
}

pub struct Parent<'a> {
    pub id: &'a GatewayRequestId,
    pub slug: &'a str,
    pub revision: i32,
}

/// Called after the normal request is inserted, under the account admission lock.
pub async fn enroll(
    conn: &mut PgConnection, scope: RequestScope<'_>, request: &GatewayRequestId, parent: Parent<'_>,
    consent: Consent<'_>,
) -> sqlx::Result<bool> {
    let result = sqlx::query(
        "INSERT INTO gateway_classifications
            (account_id, project_id, parent_id, request_id, slug, revision, approving_user_id, approving_session_id, approving_session_version)
         SELECT r.account_id, r.project_id, r.id, $4, v.slug, v.revision, $7, $8, $9
         FROM gateway_requests r JOIN gateway_content_history c ON c.request_id = r.id
         JOIN gateway_requests child ON (child.account_id, child.project_id, child.id) = (r.account_id, r.project_id, $4)
         JOIN gateway_provider_runs p ON p.request_id = r.id
         JOIN gateway_provider_runs cp ON cp.request_id = child.id
         JOIN LATERAL (
             SELECT slug, revision, enabled FROM gateway_classifier_versions
             WHERE (account_id, project_id, slug) = (r.account_id, r.project_id, $5)
             ORDER BY revision DESC LIMIT 1
         ) v ON v.revision = $6 AND v.enabled
         WHERE (r.account_id, r.project_id, r.id) = ($1, $2, $3)
           AND r.adapter = 'openai_compatible_chat' AND r.succeeded_at IS NOT NULL
           AND NOT (r.quote ?| ARRAY['decision', 'extraction', 'classification'])
           AND r.client_ref IS NOT DISTINCT FROM child.client_ref AND r.model <> child.model
           AND p.upstream_model <> cp.upstream_model
           AND r.content_removed_at IS NULL AND c.input IS NOT NULL AND c.archive_at > clock_timestamp()
           AND c.expires_at > clock_timestamp() AND c.purge_requested_at IS NULL
         FOR SHARE OF r, c
         ON CONFLICT DO NOTHING",
    ).bind(scope.account.as_str()).bind(scope.project.as_str()).bind(parent.id.as_str()).bind(request.as_str())
        .bind(parent.slug).bind(parent.revision).bind(consent.user.as_str()).bind(consent.session.as_str())
        .bind(consent.session_version).execute(conn).await?;
    Ok(result.rows_affected() == 1)
}

/// Holding the parent and consent rows fences removal and revocation at the send marker.
pub async fn authorize_dispatch(conn: &mut PgConnection, child: &str) -> sqlx::Result<bool> {
    let allowed = sqlx::query_scalar::<_, bool>(
        "SELECT true FROM gateway_classifications a
         JOIN gateway_requests r ON (r.id, r.account_id, r.project_id) = (a.parent_id, a.account_id, a.project_id)
         JOIN gateway_requests child ON (child.id, child.account_id, child.project_id) = (a.request_id, a.account_id, a.project_id)
         JOIN gateway_content_history c ON c.request_id = r.id
         JOIN gateway_provider_runs p ON p.request_id = r.id
         JOIN gateway_provider_runs cp ON cp.request_id = child.id
         JOIN accounts org ON org.id = a.account_id
         JOIN users u ON u.id = a.approving_user_id AND u.session_version = a.approving_session_version
         JOIN account_members m ON (m.account_id, m.user_id) = (a.account_id, u.id)
         JOIN sessions s ON (s.id, s.user_id) = (a.approving_session_id, u.id)
         JOIN LATERAL (
             SELECT revision, enabled FROM gateway_classifier_versions v
             WHERE (v.account_id, v.project_id, v.slug) = (a.account_id, a.project_id, a.slug)
             ORDER BY revision DESC LIMIT 1
         ) v ON v.revision = a.revision AND v.enabled
         WHERE a.request_id = $1 AND u.deleted_at IS NULL AND org.status = 'active' AND org.deleted_at IS NULL
           AND m.role IN ('owner', 'admin') AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp()
           AND s.impersonator_user_id IS NULL AND r.succeeded_at IS NOT NULL AND r.content_removed_at IS NULL
           AND r.client_ref IS NOT DISTINCT FROM child.client_ref AND r.model <> child.model
           AND p.upstream_model <> cp.upstream_model
           AND c.input IS NOT NULL AND c.archive_at > clock_timestamp() AND c.expires_at > clock_timestamp()
           AND c.purge_requested_at IS NULL
         FOR SHARE OF r, c, org, u, m, s",
    ).bind(child).fetch_optional(conn).await?;
    Ok(allowed.is_some())
}

pub async fn save_labels(conn: &mut PgConnection, request: &str, labels: &Value) -> sqlx::Result<()> {
    sqlx::query(
        "INSERT INTO gateway_classification_labels (request_id, labels, expires_at)
         SELECT a.request_id, $2, c.expires_at FROM gateway_classifications a
         JOIN gateway_requests r ON r.id = a.parent_id
         JOIN gateway_content_history c ON c.request_id = r.id
         WHERE a.request_id = $1 AND r.content_removed_at IS NULL AND c.expires_at > clock_timestamp()
           AND c.purge_requested_at IS NULL
         FOR SHARE OF r, c ON CONFLICT DO NOTHING",
    ).bind(request).bind(labels).execute(conn).await?;
    Ok(())
}

pub async fn remove_labels(conn: &mut PgConnection, ids: &[String]) -> sqlx::Result<()> {
    sqlx::query(
        "DELETE FROM gateway_classification_labels l USING gateway_classifications a
         WHERE l.request_id = a.request_id AND (a.parent_id = ANY($1::text[]) OR a.request_id = ANY($1::text[]))",
    ).bind(ids).execute(conn).await?;
    Ok(())
}

pub async fn expire_labels(conn: &mut PgConnection) -> sqlx::Result<()> {
    sqlx::query(
        "DELETE FROM gateway_classification_labels WHERE request_id IN (
            SELECT request_id FROM gateway_classification_labels WHERE expires_at <= statement_timestamp()
            ORDER BY expires_at, request_id LIMIT 64 FOR UPDATE SKIP LOCKED
         )",
    ).execute(conn).await?;
    Ok(())
}

#[derive(sqlx::FromRow)]
pub struct Annotation {
    pub parent_id: String,
    pub request_id: String,
    pub slug: String,
    pub revision: i32,
    pub model: String,
    pub provider: String,
    pub client_ref: Option<String>,
    pub created_at: DateTime<Utc>,
    pub status: RequestStatus,
    pub error_code: Option<String>,
    pub labels: Option<Value>,
}

pub struct AnnotationFilter<'a> {
    pub parent: Option<&'a str>,
    pub slug: Option<&'a str>,
    pub revision: Option<i32>,
    pub labels: Option<&'a Value>,
    pub before: Option<&'a str>,
    pub limit: i64,
}

pub async fn annotations<'e>(
    exec: impl PgExecutor<'e>, scope: RequestScope<'_>, filter: AnnotationFilter<'_>,
) -> sqlx::Result<Vec<Annotation>> {
    sqlx::query_as(
        "SELECT a.parent_id, a.request_id, a.slug, a.revision, child.model, child.provider, r.client_ref, a.created_at,
              CASE WHEN child.succeeded_at IS NOT NULL THEN 'succeeded'
                   WHEN child.canceled_at IS NOT NULL THEN 'canceled'
                   WHEN child.failed_at IS NOT NULL THEN 'failed'
                   WHEN child.uncertain_at IS NOT NULL THEN 'awaiting_reconciliation'
                   WHEN child.dispatched_at IS NOT NULL THEN 'running' ELSE 'queued' END AS status,
              p.error_code, live.labels
         FROM gateway_classifications a
         JOIN gateway_requests r ON (r.id, r.account_id, r.project_id) = (a.parent_id, a.account_id, a.project_id)
         JOIN gateway_requests child ON (child.id, child.account_id, child.project_id) = (a.request_id, a.account_id, a.project_id)
             AND child.client_ref IS NOT DISTINCT FROM r.client_ref
         JOIN gateway_provider_runs p ON p.request_id = child.id
         LEFT JOIN gateway_classification_labels live ON live.request_id = child.id
             AND live.expires_at > statement_timestamp() AND r.content_removed_at IS NULL AND child.content_removed_at IS NULL
         WHERE a.account_id = $1 AND a.project_id = $2
           AND ($3::text IS NULL OR r.client_ref = $3) AND ($4::text IS NULL OR a.parent_id = $4)
           AND ($5::text IS NULL OR a.slug = $5) AND ($6::int IS NULL OR a.revision = $6)
           AND ($7::jsonb IS NULL OR live.labels @> $7)
           AND ($8::text IS NULL OR (a.created_at, a.request_id) < (
               SELECT cursor.created_at, cursor.request_id
               FROM gateway_classifications cursor
               JOIN gateway_requests parent
                 ON (parent.id, parent.account_id, parent.project_id) = (cursor.parent_id, cursor.account_id, cursor.project_id)
               WHERE (cursor.account_id, cursor.project_id, cursor.request_id) = ($1, $2, $8)
                 AND ($3::text IS NULL OR parent.client_ref = $3)))
         ORDER BY a.created_at DESC, a.request_id DESC LIMIT $9",
    ).bind(scope.account.as_str()).bind(scope.project.as_str()).bind(scope.client_ref).bind(filter.parent)
        .bind(filter.slug).bind(filter.revision).bind(filter.labels).bind(filter.before).bind(filter.limit)
        .fetch_all(exec).await
}
