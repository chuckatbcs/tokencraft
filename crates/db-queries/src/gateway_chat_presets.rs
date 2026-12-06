use chrono::{DateTime, Utc};
use ids::UserId;
use sqlx::PgExecutor;

use crate::gateway_requests::RequestScope;

pub struct PresetVersion {
    pub slug: String,
    pub revision: i64,
    pub model: String,
    pub fallback_models: Vec<String>,
    pub provider_routing: Option<serde_json::Value>,
    pub system_message: Option<String>,
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    pub created_at: DateTime<Utc>,
}

pub struct NewVersion<'a> {
    pub slug: &'a str,
    pub expected_revision: i64,
    pub model: &'a str,
    pub fallback_models: &'a [String],
    pub provider_routing: Option<&'a serde_json::Value>,
    pub system_message: Option<&'a str>,
    pub temperature: Option<f64>,
    pub top_p: Option<f64>,
    /// Canonical user or preset-management credential ID.
    pub created_by: &'a str,
}

pub async fn get<'e>(
    exec: impl PgExecutor<'e>,
    scope: RequestScope<'_>,
    slug: &str,
    revision: Option<i64>,
) -> sqlx::Result<Option<PresetVersion>> {
    if scope.client_ref.is_some() {
        return Ok(None);
    }
    sqlx::query_as!(
        PresetVersion,
        r#"SELECT slug, revision, COALESCE(routed_model, model) AS "model!", fallback_models, provider_routing,
                  system_message, temperature, top_p, created_at
         FROM gateway_chat_preset_versions
         WHERE account_id = $1 AND project_id = $2 AND slug = $3
           AND ($4::bigint IS NULL OR revision = $4)
         ORDER BY revision DESC LIMIT 1"#,
        scope.account.as_str(),
        scope.project.as_str(),
        slug,
        revision,
    )
    .fetch_optional(exec)
    .await
}

pub async fn list<'e>(
    exec: impl PgExecutor<'e>,
    scope: RequestScope<'_>,
    after: Option<&str>,
    limit: i64,
) -> sqlx::Result<Vec<PresetVersion>> {
    if scope.client_ref.is_some() {
        return Ok(Vec::new());
    }
    sqlx::query_as!(
        PresetVersion,
        r#"SELECT latest.slug AS "slug!", latest.revision AS "revision!", COALESCE(latest.routed_model, latest.model) AS "model!",
                  latest.fallback_models AS "fallback_models!", latest.provider_routing,
                  latest.system_message, latest.temperature, latest.top_p, latest.created_at AS "created_at!"
           FROM (
               SELECT slug FROM gateway_chat_preset_versions
               WHERE account_id = $1 AND project_id = $2 AND revision = 1 AND slug > $3
               ORDER BY slug LIMIT $4
           ) presets
           CROSS JOIN LATERAL (
               SELECT slug, revision, model, routed_model, fallback_models, provider_routing, system_message, temperature, top_p, created_at
               FROM gateway_chat_preset_versions v
               WHERE v.account_id = $1 AND v.project_id = $2 AND v.slug = presets.slug
               ORDER BY revision DESC LIMIT 1
           ) latest
           ORDER BY latest.slug"#,
        scope.account.as_str(), scope.project.as_str(), after.unwrap_or(""), limit,
    )
    .fetch_all(exec)
    .await
}

pub async fn versions<'e>(
    exec: impl PgExecutor<'e>,
    scope: RequestScope<'_>,
    slug: &str,
    before: Option<i64>,
    limit: i64,
) -> sqlx::Result<Vec<PresetVersion>> {
    if scope.client_ref.is_some() {
        return Ok(Vec::new());
    }
    sqlx::query_as!(
        PresetVersion,
        r#"SELECT slug, revision, COALESCE(routed_model, model) AS "model!", fallback_models, provider_routing,
                  system_message, temperature, top_p, created_at
         FROM gateway_chat_preset_versions
         WHERE account_id = $1 AND project_id = $2 AND slug = $3
           AND ($4::bigint IS NULL OR revision < $4)
         ORDER BY revision DESC LIMIT $5"#,
        scope.account.as_str(),
        scope.project.as_str(),
        slug,
        before,
        limit,
    )
    .fetch_all(exec)
    .await
}

/// Compare with the latest version and insert its successor in a single statement. Concurrent
/// updates with the same expected revision compete for the same new primary key.
pub async fn append<'e>(
    exec: impl PgExecutor<'e>,
    scope: RequestScope<'_>,
    input: NewVersion<'_>,
) -> sqlx::Result<Option<PresetVersion>> {
    if scope.client_ref.is_some() {
        return Ok(None);
    }
    let routed = input.provider_routing.is_some() || !input.fallback_models.is_empty();
    let legacy_model = if routed { "" } else { input.model };
    // Older running replicas reject the placeholder model during chat admission.
    sqlx::query_as!(
        PresetVersion,
        r#"INSERT INTO gateway_chat_preset_versions
            (account_id, project_id, slug, revision, model, routed_model, fallback_models, provider_routing, system_message, temperature, top_p, created_by)
         SELECT $1, $2, $3, $4::bigint + 1, $5, $6, $7, $8, $9, $10, $11, $12
         WHERE $4 = 0 OR $4 = (
             SELECT max(revision) FROM gateway_chat_preset_versions
             WHERE account_id = $1 AND project_id = $2 AND slug = $3
         )
         ON CONFLICT (account_id, project_id, slug, revision) DO NOTHING
         RETURNING slug, revision, COALESCE(routed_model, model) AS "model!", fallback_models, provider_routing,
                   system_message, temperature, top_p, created_at"#,
        scope.account.as_str(), scope.project.as_str(), input.slug, input.expected_revision,
        legacy_model, routed.then_some(input.model), input.fallback_models, input.provider_routing,
        input.system_message, input.temperature, input.top_p, input.created_by,
    )
    .fetch_optional(exec)
    .await
}

/// Copy stored configuration columns so restore preserves older encodings as well as defaults.
pub async fn restore<'e>(
    exec: impl PgExecutor<'e>, scope: RequestScope<'_>, slug: &str,
    expected_revision: i64, source_revision: i64, author: &UserId,
) -> sqlx::Result<Option<PresetVersion>> {
    if scope.client_ref.is_some() {
        return Ok(None);
    }
    sqlx::query_as!(
        PresetVersion,
        r#"INSERT INTO gateway_chat_preset_versions
            (account_id, project_id, slug, revision, model, routed_model, fallback_models, provider_routing,
             system_message, temperature, top_p, created_by)
           SELECT source.account_id, source.project_id, source.slug, $4::bigint + 1,
                  source.model, source.routed_model, source.fallback_models, source.provider_routing,
                  source.system_message, source.temperature, source.top_p, $6
           FROM gateway_chat_preset_versions source
           WHERE (source.account_id, source.project_id, source.slug, source.revision) = ($1, $2, $3, $5)
             AND source.revision < $4
             AND $4 = (SELECT max(revision) FROM gateway_chat_preset_versions
                       WHERE account_id = $1 AND project_id = $2 AND slug = $3)
           ON CONFLICT (account_id, project_id, slug, revision) DO NOTHING
           RETURNING slug, revision, COALESCE(routed_model, model) AS "model!", fallback_models, provider_routing,
                     system_message, temperature, top_p, created_at"#,
        scope.account.as_str(), scope.project.as_str(), slug, expected_revision, source_revision, author.as_str(),
    ).fetch_optional(exec).await
}

/// A restore is committed with its audit row. Both default timestamps use the same transaction
/// clock, letting exact replay find the provenance through the existing account/time index.
pub async fn restored<'e>(
    exec: impl PgExecutor<'e>, scope: RequestScope<'_>, slug: &str,
    revision: i64, source_revision: i64, author: &UserId,
) -> sqlx::Result<Option<PresetVersion>> {
    if scope.client_ref.is_some() {
        return Ok(None);
    }
    sqlx::query_as!(
        PresetVersion,
        r#"SELECT v.slug, v.revision, COALESCE(v.routed_model, v.model) AS "model!", v.fallback_models, v.provider_routing,
                  v.system_message, v.temperature, v.top_p, v.created_at
           FROM gateway_chat_preset_versions v
           WHERE (v.account_id, v.project_id, v.slug, v.revision) = ($1, $2, $3, $4) AND v.created_by = $6
             AND EXISTS (SELECT 1 FROM account_audit_logs a
                 WHERE a.account_id = v.account_id AND a.created_at = v.created_at AND a.actor_user_id = $6
                   AND a.event = 'gateway_chat_preset_restored'
                   AND a.target_type = 'gateway_chat_preset' AND a.target_id = v.slug
                   AND a.data @> jsonb_build_object('project_id', v.project_id, 'revision', v.revision,
                                                    'restored_from_revision', $5::bigint))"#,
        scope.account.as_str(), scope.project.as_str(), slug, revision, source_revision, author.as_str(),
    ).fetch_optional(exec).await
}
