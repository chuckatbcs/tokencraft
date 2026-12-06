use sqlx::PgExecutor;

use super::RequestScope;

pub struct CacheUsageSample {
    pub offer_id: String,
    pub input_tokens: i32,
    pub cached_tokens: i32,
    pub written_tokens: i32,
    pub output_tokens: i32,
}

pub async fn recent<'e>(
    exec: impl PgExecutor<'e>, scope: RequestScope<'_>, workload: &serde_json::Value,
    operation: Option<&serde_json::Value>, offers: &serde_json::Value, days: i32, limit: i64,
) -> sqlx::Result<Vec<CacheUsageSample>> {
    sqlx::query_as!(CacheUsageSample,
        r#"SELECT offer.id AS "offer_id!", report.input_tokens AS "input_tokens!",
                  report.cached_input_tokens AS "cached_tokens!", report.cache_write_input_tokens AS "written_tokens!",
                  report.output_tokens AS "output_tokens!"
           FROM jsonb_to_recordset($6::jsonb) AS offer (
               id text, provider text, model text, binding_digest text, upstream_model text, service_tier text,
               reasoning_effort text, reasoning_max_tokens text, cache_rates jsonb, applied_output jsonb,
               list_estimate text, exposure_estimate text
           )
           CROSS JOIN LATERAL (
               SELECT r.id, r.succeeded_at FROM gateway_requests r
               JOIN gateway_provider_runs p ON p.request_id = r.id
               WHERE r.account_id = $1 AND r.project_id = $2 AND coalesce(r.client_ref, '') = coalesce($3::text, '')
                 AND r.adapter = 'openai_compatible_chat' AND r.model = offer.model AND r.provider = offer.provider
                 AND r.provider_credential_version IS NULL AND r.content_removed_at IS NULL
                 AND r.provider_submit_started_at >= r.created_at AND r.succeeded_at >= r.provider_submit_started_at
                 AND r.succeeded_at < statement_timestamp() AND p.upstream_handle IS NOT NULL AND p.upstream_handle <> ''
                 AND r.created_at >= statement_timestamp() - $7::integer * interval '24 hours'
                 AND p.binding_digest = offer.binding_digest AND p.upstream_model = offer.upstream_model
                 AND coalesce(p.route_retries->-1->'decision'->>'next_offer_id', r.offer_id) = offer.id
                 AND coalesce(r.quote #>> '{input,service_tier}', 'default') = offer.service_tier
                 AND r.quote #>> '{input,reasoning_effort}' IS NOT DISTINCT FROM offer.reasoning_effort
                 AND r.quote #>> '{input,reasoning_max_tokens}' IS NOT DISTINCT FROM offer.reasoning_max_tokens
                 AND jsonb_hash_extended(r.quote #> '{input,workload}', 0) = jsonb_hash_extended($4::jsonb, 0)
                 AND r.quote #> '{input,workload}' = $4
                 AND nullif(r.quote #> '{input,operation}', 'null'::jsonb) IS NOT DISTINCT FROM $5::jsonb
                 AND EXISTS (
                     SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.quote->'candidates') = 'array'
                         THEN r.quote->'candidates' ELSE '[]'::jsonb END) AS candidate
                     WHERE candidate->>'offer_id' = offer.id AND candidate->'prompt_cache_rates' = offer.cache_rates
                       AND nullif(candidate->'applied_output', 'null'::jsonb) IS NOT DISTINCT FROM offer.applied_output
                       AND CASE WHEN r.quote #>> '{provider_routing,sort}' = 'effective_cost'
                                THEN candidate->>'estimated_usd_nanos' = offer.exposure_estimate
                                ELSE candidate->>'estimated_usd_nanos' = offer.list_estimate END
                 )
               ORDER BY r.created_at DESC, r.sid DESC LIMIT $8
           ) sample
           JOIN gateway_usage_observations report
             ON report.account_id = $1 AND report.request_id = sample.id AND report.attempt_number = 1
            AND report.source = 'local_chat_report' AND report.reported_at >= sample.succeeded_at
            AND report.reported_at < statement_timestamp()
           WHERE report.input_tokens > 0 AND report.output_tokens IS NOT NULL
             AND report.cached_input_tokens IS NOT NULL AND report.cache_write_input_tokens IS NOT NULL"#,
        scope.account.as_str(), scope.project.as_str(), scope.client_ref, workload, operation, offers, days, limit,
    ).fetch_all(exec).await
}
