use ids::GatewayRequestId;
use sqlx::PgExecutor;

use super::RequestScope;

#[derive(sqlx::FromRow)]
pub struct InlineRouting {
    pub service_tier: Option<String>,
    pub automatic_model: bool,
    pub model_chain: bool,
    pub policy_recorded: bool,
    pub principal_guardrail: bool,
    pub credential_guardrail: bool,
    pub data_requirements: bool,
    pub estimate_cap: bool,
    pub requested_sort: Option<String>,
    pub performance_sort_applied: Option<bool>,
    pub context_messages_dropped: Option<String>,
    pub offer_switches: i64,
    pub same_offer_retries: i64,
    pub response_healing: Option<String>,
}

/// Read the bounded, non-identifying projection of a compatible chat receipt.
pub async fn read<'e>(
    exec: impl PgExecutor<'e>, scope: RequestScope<'_>, id: &GatewayRequestId,
) -> sqlx::Result<Option<InlineRouting>> {
    sqlx::query_as(
        "SELECT r.quote #>> '{input,service_tier}' AS service_tier,
                coalesce(r.quote #>> '{input,model}' IN ('zero-rated', 'auto-code'), false) AS automatic_model,
                r.quote ? 'model_order' AS model_chain,
                jsonb_typeof(r.quote->'routing') IS NOT DISTINCT FROM 'object' AS policy_recorded,
                coalesce(r.quote #>> '{routing,principal_guardrail}' = 'true', false) AS principal_guardrail,
                coalesce(r.quote #>> '{routing,credential_guardrail}' = 'true', false) AS credential_guardrail,
                jsonb_typeof(r.quote #> '{routing,data_requirements}') IS NOT DISTINCT FROM 'object' AS data_requirements,
                jsonb_typeof(r.quote #> '{routing,cost_cap}') IS NOT DISTINCT FROM 'object' AS estimate_cap,
                r.quote #>> '{provider_routing,sort}' AS requested_sort,
                CASE r.quote #>> '{performance_window,applied}' WHEN 'true' THEN true WHEN 'false' THEN false END
                    AS performance_sort_applied,
                r.quote #>> '{context_compression,messages_dropped}' AS context_messages_dropped,
                retries.offer_switches, retries.same_offer_retries, p.response_healing
         FROM gateway_requests r
         LEFT JOIN gateway_provider_runs p ON p.request_id = r.id
         CROSS JOIN LATERAL (
           SELECT count(*) FILTER (WHERE step->>'kind' = 'offer_fallback') AS offer_switches,
                  count(*) FILTER (WHERE step->>'kind' IS DISTINCT FROM 'offer_fallback') AS same_offer_retries
           FROM jsonb_array_elements(coalesce(p.route_retries, '[]'::jsonb)) step
         ) retries
         WHERE r.id = $1 AND r.account_id = $2 AND r.project_id = $3
           AND ($4::text IS NULL OR r.client_ref = $4)
           AND r.adapter = 'openai_compatible_chat'",
    )
    .bind(id.as_str())
    .bind(scope.account.as_str())
    .bind(scope.project.as_str())
    .bind(scope.client_ref)
    .fetch_optional(exec)
    .await
}
