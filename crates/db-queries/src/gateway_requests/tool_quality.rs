use sqlx::PgExecutor;

use super::RequestScope;

pub struct OfferQuality {
    pub offer_id: String,
    pub valid: i64,
    pub malformed_arguments: i64,
    pub unknown_tool: i64,
    pub contract_violation: i64,
}

pub async fn recent<'e>(
    exec: impl PgExecutor<'e>,
    scope: RequestScope<'_>,
    cohort: &str,
    workload: &serde_json::Value,
    offers: &serde_json::Value,
    window_days: i32,
    sample_limit: i64,
) -> sqlx::Result<Vec<OfferQuality>> {
    sqlx::query_as!(
        OfferQuality,
        r#"SELECT offer.id AS "offer_id!", stats.valid AS "valid!",
                   stats.malformed_arguments AS "malformed_arguments!",
                   stats.unknown_tool AS "unknown_tool!", stats.contract_violation AS "contract_violation!"
           FROM jsonb_to_recordset($6::jsonb) AS offer (
               id text, provider text, model text, alternate_model text, binding_digest text,
               upstream_model text, service_tier text, reasoning_effort text, reasoning_max_tokens text, applied_output jsonb
           )
           CROSS JOIN LATERAL (
               SELECT count(*) FILTER (WHERE outcome = 'valid') AS valid,
                      count(*) FILTER (WHERE outcome = 'malformed_arguments') AS malformed_arguments,
                      count(*) FILTER (WHERE outcome = 'unknown_tool') AS unknown_tool,
                      count(*) FILTER (WHERE outcome = 'contract_violation') AS contract_violation
               FROM (
                   SELECT p.tool_quality_outcome AS outcome
                   FROM gateway_requests r JOIN gateway_provider_runs p ON p.request_id = r.id
                   WHERE r.account_id = $1 AND r.project_id = $2
                     AND coalesce(r.client_ref, '') = coalesce($3::text, '')
                     AND p.tool_quality_cohort = $4 AND p.tool_quality_outcome IS NOT NULL
                     AND r.adapter = 'openai_compatible_chat' AND r.provider = offer.provider
                     AND (r.model = offer.model OR r.model = offer.alternate_model)
                     AND p.binding_digest = offer.binding_digest AND p.upstream_model = offer.upstream_model
                     AND coalesce(p.route_retries->-1->'decision'->>'next_offer_id', r.offer_id) = offer.id
                     AND r.provider_submit_started_at >= r.created_at
                     AND coalesce(r.succeeded_at, r.failed_at, r.uncertain_at) >= r.provider_submit_started_at
                     AND coalesce(r.succeeded_at, r.failed_at, r.uncertain_at) < statement_timestamp()
                     AND r.created_at >= statement_timestamp() - $7::integer * interval '24 hours'
                     AND coalesce(r.quote #>> '{input,service_tier}', 'default') = offer.service_tier
                     AND r.quote #>> '{input,reasoning_effort}' IS NOT DISTINCT FROM offer.reasoning_effort
                     AND r.quote #>> '{input,reasoning_max_tokens}' IS NOT DISTINCT FROM offer.reasoning_max_tokens
                     AND jsonb_hash_extended(r.quote #> '{input,workload}', 0) = jsonb_hash_extended($5::jsonb, 0)
                     AND r.quote #> '{input,workload}' = $5::jsonb
                     AND EXISTS (
                       SELECT 1 FROM jsonb_array_elements(
                          CASE WHEN jsonb_typeof(r.quote->'candidates') = 'array'
                               THEN r.quote->'candidates' ELSE '[]'::jsonb END
                       ) AS candidate
                       WHERE candidate->>'offer_id' = offer.id
                         AND nullif(candidate->'applied_output', 'null'::jsonb) IS NOT DISTINCT FROM offer.applied_output
                     )
                   ORDER BY r.created_at DESC, r.sid DESC LIMIT $8
               ) observed
           ) stats"#,
        scope.account.as_str(), scope.project.as_str(), scope.client_ref, cohort, workload, offers, window_days, sample_limit,
    ).fetch_all(exec).await
}
