use ids::{AccountId, GatewayProjectId};
use sqlx::{PgConnection, Result};

#[derive(sqlx::FromRow)]
pub struct ToolDependency {
    pub account_id: AccountId,
    pub project_id: GatewayProjectId,
    pub binding_digest: String,
    pub operation: String,
    pub operation_revision: i64,
    pub runs: i64,
}

#[derive(sqlx::FromRow)]
pub struct GenerationDependency {
    pub account_id: AccountId,
    pub project_id: GatewayProjectId,
    pub model: String,
    pub kind: String,
    pub pinned_offer_id: Option<String>,
    pub search_max_results: Option<i32>,
    pub decision_answer: Option<serde_json::Value>,
    pub rerank_document_count: Option<i32>,
    pub rerank_top_n: Option<i32>,
    pub first_frame: bool,
    pub frame_from_upload: bool,
    pub asset_roles: Vec<String>,
    pub output_options: Option<serde_json::Value>,
    pub aspect_ratio: Option<String>,
    pub duration_seconds: Option<i32>,
    pub resolution: Option<String>,
    pub max_output_tokens: Option<i32>,
    pub prompt_bytes: Option<i32>,
    pub speech_characters: Option<i32>,
    pub transcribes_speech_wav: bool,
    pub system_bytes: Option<i32>,
    pub max_usd_nanos: i64,
    pub runs: i64,
}

async fn has_workflows(conn: &mut PgConnection) -> Result<bool> {
    sqlx::query_scalar("SELECT pg_catalog.to_regclass('public.workflow_runs') IS NOT NULL")
        .fetch_one(conn)
        .await
}

pub async fn tool_dependencies(conn: &mut PgConnection, limit: i64) -> Result<Vec<ToolDependency>> {
    if !has_workflows(conn).await? {
        return Ok(Vec::new());
    }

    sqlx::query_as(
        r#"WITH pinned AS (
             SELECT run.id, run.account_id, run.project_id,
                    node->'tool'->>'binding_revision' AS binding_digest,
                    node->>'model' AS operation, (node->'tool'->>'revision')::bigint AS operation_revision
               FROM public.workflow_runs run
               CROSS JOIN LATERAL jsonb_array_elements(run.graph->'nodes') AS node
              WHERE run.status IN ('queued', 'running', 'reconciling') AND run.deadline > now()
                AND node->>'kind' = 'tool'
           )
           SELECT account_id, project_id, binding_digest, operation, operation_revision,
                  count(DISTINCT id) AS runs
             FROM pinned
            GROUP BY account_id, project_id, binding_digest, operation, operation_revision
            ORDER BY account_id, project_id, binding_digest, operation, operation_revision
            LIMIT $1"#,
    )
    .bind(limit)
    .fetch_all(conn)
    .await
}

pub async fn generation_dependencies(conn: &mut PgConnection, limit: i64) -> Result<Vec<GenerationDependency>> {
    if !has_workflows(conn).await? {
        return Ok(Vec::new());
    }

    sqlx::query_as(
        r#"WITH requirements AS (
             SELECT run.id, run.account_id, run.project_id, node->>'model' AS model, node->>'kind' AS kind,
                    node->>'pinned_offer_id' AS pinned_offer_id,
                    CASE WHEN node->>'kind' = 'web_search'
                         THEN (settings#>>'{max_results,value}')::integer END AS search_max_results,
                    CASE WHEN node->>'kind' = 'decision'
                         THEN nullif(node->'decision_answer', 'null'::jsonb) END AS decision_answer,
                    CASE WHEN node->>'kind' = 'rerank'
                         THEN (SELECT count(*)::integer FROM generate_series(1, 8) candidate(number)
                               WHERE settings ? ('document_' || candidate.number)) END AS rerank_document_count,
                    CASE WHEN node->>'kind' = 'rerank'
                         THEN (settings#>>'{top_n,value}')::integer END AS rerank_top_n,
                    coalesce(settings ? 'first_frame', false) AS first_frame,
                    coalesce(settings#>>'{first_frame,source}' = 'request', false) AS frame_from_upload,
                    ARRAY(
                        SELECT role FROM unnest(ARRAY[
                            'source_image', 'mask', 'first_frame', 'last_frame',
                            'reference_image', 'reference_audio', 'reference_video', 'document'
                        ]) AS role
                        WHERE settings ? role
                    ) AS asset_roles,
                    nullif(node->'output', 'null'::jsonb) AS output_options,
                    CASE WHEN settings#>>'{aspect_ratio,source}' = 'fixed'
                         THEN settings#>>'{aspect_ratio,value}' END AS aspect_ratio,
                    CASE WHEN settings#>>'{duration_seconds,source}' = 'fixed'
                         THEN (settings#>>'{duration_seconds,value}')::integer END AS duration_seconds,
                    CASE WHEN settings#>>'{resolution,source}' = 'fixed'
                         THEN settings#>>'{resolution,value}' END AS resolution,
                    CASE WHEN settings#>>'{max_output_tokens,source}' = 'fixed'
                         THEN (settings#>>'{max_output_tokens,value}')::integer END AS max_output_tokens,
                    CASE WHEN node->>'kind' = 'text' THEN
                        CASE WHEN settings#>>'{prompt,source}' = 'fixed'
                             THEN octet_length(settings#>>'{prompt,value}') ELSE 1 END
                    END AS prompt_bytes,
                    CASE WHEN node->>'kind' = 'speech_synthesis' THEN
                        CASE WHEN settings#>>'{prompt,source}' = 'fixed'
                             THEN char_length(settings#>>'{prompt,value}') ELSE 1 END
                    END AS speech_characters,
                    (node->>'kind' = 'transcription' AND EXISTS (
                        SELECT 1 FROM jsonb_array_elements(run.graph->'nodes') AS source
                        WHERE source->>'kind' = 'speech_synthesis'
                          AND source->>'id' = settings#>>'{reference_audio,step}'
                    )) AS transcribes_speech_wav,
                    CASE WHEN node->>'kind' = 'text' AND settings ? 'system' THEN
                        CASE WHEN settings#>>'{system,source}' = 'fixed'
                             THEN octet_length(settings#>>'{system,value}') ELSE 1 END
                    END AS system_bytes,
                    (node->>'max_usd_nanos')::bigint AS max_usd_nanos
               FROM public.workflow_runs run
               CROSS JOIN LATERAL jsonb_array_elements(run.graph->'nodes') AS node
               CROSS JOIN LATERAL (SELECT node->'settings' AS settings) fields
              WHERE run.status IN ('queued', 'running', 'reconciling') AND run.deadline > now()
                AND node->>'kind' IN ('text', 'image', 'video', 'speech_synthesis', 'transcription', 'web_search', 'web_fetch', 'decision', 'rerank')
           )
           SELECT account_id, project_id, model, kind, pinned_offer_id, search_max_results, decision_answer, rerank_document_count, rerank_top_n, first_frame, frame_from_upload, asset_roles, output_options, aspect_ratio, duration_seconds,
                  resolution, max_output_tokens, prompt_bytes, speech_characters, transcribes_speech_wav, system_bytes, max_usd_nanos, count(DISTINCT id) AS runs
             FROM requirements
            GROUP BY account_id, project_id, model, kind, pinned_offer_id, search_max_results, decision_answer, rerank_document_count, rerank_top_n, first_frame, frame_from_upload, asset_roles, output_options, aspect_ratio, duration_seconds,
                     resolution, max_output_tokens, prompt_bytes, speech_characters, transcribes_speech_wav, system_bytes, max_usd_nanos
            ORDER BY account_id, project_id, model, kind, pinned_offer_id, search_max_results, decision_answer, rerank_document_count, rerank_top_n, first_frame, frame_from_upload, asset_roles, output_options, aspect_ratio, duration_seconds,
                     resolution, max_output_tokens, prompt_bytes, speech_characters, transcribes_speech_wav, system_bytes, max_usd_nanos
            LIMIT $1"#,
    )
    .bind(limit)
    .fetch_all(conn)
    .await
}
