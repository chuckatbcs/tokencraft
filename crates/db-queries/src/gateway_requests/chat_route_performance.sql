WITH bounds AS (SELECT statement_timestamp() AS until)
SELECT offer.id AS "offer_id!", stats.samples AS "samples!",
       stats.succeeded AS "succeeded!", stats.unconfirmed AS "unconfirmed!", stats.median_ms,
       0::bigint AS "settled_samples!", NULL::text AS settled_usd_nanos,
       stats.completion_samples, stats.completion_p90_ms, stats.first_output_samples, stats.first_output_p90_ms,
       stats.throughput_samples, stats.throughput_p10, stats.throughput_p50
FROM jsonb_to_recordset($5::jsonb) AS offer (
    id text, provider text, binding_digest text, upstream_model text, applied_output jsonb, service_tier text,
    reasoning_effort text, reasoning_max_tokens text
)
CROSS JOIN bounds w
CROSS JOIN LATERAL (
    SELECT count(*) AS samples, count(sample.succeeded_at) AS succeeded, count(sample.uncertain_at) AS unconfirmed,
           round(percentile_cont(0.5) WITHIN GROUP (ORDER BY timing.completion_ms))::bigint AS median_ms,
           CASE WHEN $9::boolean THEN count(timing.completion_ms) END AS completion_samples,
           round(percentile_cont(0.9) WITHIN GROUP (ORDER BY timing.completion_ms)
               FILTER (WHERE $9))::bigint AS completion_p90_ms,
           CASE WHEN $9 THEN count(timing.first_output_ms) END AS first_output_samples,
           round(percentile_cont(0.9) WITHIN GROUP (ORDER BY timing.first_output_ms)
               FILTER (WHERE $9))::bigint AS first_output_p90_ms,
           CASE WHEN $9 THEN count(speed.tokens_per_second) END AS throughput_samples,
           percentile_cont(0.1) WITHIN GROUP (ORDER BY speed.tokens_per_second) FILTER (WHERE $9) AS throughput_p10,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY speed.tokens_per_second) FILTER (WHERE $9) AS throughput_p50
    FROM (
        SELECT r.id, r.account_id, r.succeeded_at, r.uncertain_at,
               r.provider_submit_started_at AS sent_at, p.stream_started_at AS first_saved_output_at
        FROM gateway_requests r JOIN gateway_provider_runs p ON p.request_id = r.id
        JOIN LATERAL (
            SELECT candidate FROM jsonb_array_elements(
                CASE WHEN jsonb_typeof(r.quote->'candidates') = 'array'
                     THEN r.quote->'candidates' ELSE '[]'::jsonb END
            ) AS candidate
            WHERE candidate->>'offer_id' = offer.id
            LIMIT 1
        ) saved ON true
        WHERE r.account_id = $1 AND r.project_id = $2
          AND coalesce(r.client_ref, '') = coalesce($3::text, '')
          AND r.adapter = 'openai_compatible_chat'
          AND r.provider_submit_started_at IS NOT NULL AND r.provider_submit_started_at >= r.created_at
          AND p.upstream_handle IS NOT NULL AND p.upstream_handle <> ''
          AND (r.succeeded_at IS NOT NULL OR r.uncertain_at IS NOT NULL OR r.failed_at IS NOT NULL)
          AND (r.succeeded_at IS NOT NULL
               OR (r.failed_at IS NOT NULL AND p.error_code = 'provider_required_tool_missing')
               OR (r.uncertain_at IS NOT NULL AND p.error_code = 'provider_stream_interrupted'))
          AND r.created_at >= w.until - $6::integer * interval '24 hours' AND r.created_at < w.until
          AND coalesce(r.succeeded_at, r.failed_at, r.uncertain_at) >= r.provider_submit_started_at
          AND coalesce(r.succeeded_at, r.failed_at, r.uncertain_at) < w.until
          AND jsonb_hash_extended(r.quote #> '{input,workload}', 0) = jsonb_hash_extended($4::jsonb, 0)
          AND r.quote #> '{input,workload}' = $4::jsonb
          AND (CASE WHEN r.quote #>> '{input,operation,kind}' IS NOT NULL THEN jsonb_build_object(
              'kind', r.quote #>> '{input,operation,kind}',
              'features', coalesce(r.quote #> '{input,operation,features}', '[]'::jsonb),
              'asset_roles', coalesce((
                  SELECT jsonb_object_agg(role, amount)
                  FROM (
                      SELECT asset->>'kind' AS role, count(*) AS amount
                      FROM jsonb_array_elements(
                          CASE WHEN jsonb_typeof(r.quote #> '{input,operation,assets}') = 'array'
                               THEN r.quote #> '{input,operation,assets}' ELSE '[]'::jsonb END
                      ) AS asset
                      WHERE asset->>'kind' IS NOT NULL
                      GROUP BY asset->>'kind'
                  ) declared
              ), '{}'::jsonb)
          ) END) IS NOT DISTINCT FROM $8::jsonb
          AND coalesce(p.route_retries->-1->'decision'->>'next_offer_id', r.offer_id) = offer.id
          AND r.provider = offer.provider
          AND p.binding_digest = offer.binding_digest AND p.upstream_model = offer.upstream_model
          AND coalesce(r.quote #>> '{input,service_tier}', 'default') = coalesce(offer.service_tier, 'default')
          AND r.quote #>> '{input,reasoning_effort}' IS NOT DISTINCT FROM offer.reasoning_effort
          AND r.quote #>> '{input,reasoning_max_tokens}' IS NOT DISTINCT FROM offer.reasoning_max_tokens
          AND nullif(saved.candidate->'applied_output', 'null'::jsonb) IS NOT DISTINCT FROM offer.applied_output
        ORDER BY r.created_at DESC, r.sid DESC
        LIMIT $7
    ) sample
    CROSS JOIN LATERAL (
        SELECT extract(epoch FROM sample.succeeded_at - sample.sent_at) * 1000 AS completion_ms,
               CASE WHEN sample.first_saved_output_at BETWEEN sample.sent_at AND sample.succeeded_at
                    THEN extract(epoch FROM sample.first_saved_output_at - sample.sent_at) * 1000 END AS first_output_ms
    ) timing
    -- The compatible chat worker writes this complete provider report after closing the active run.
    -- Reports are optional and this join runs after the per-offer request sample limit.
    LEFT JOIN gateway_usage_observations usage ON $9
        AND usage.account_id = sample.account_id AND usage.request_id = sample.id
        AND usage.attempt_number = 1 AND usage.source = 'local_chat_report'
        AND usage.reported_at >= sample.succeeded_at AND usage.reported_at < w.until
    CROSS JOIN LATERAL (
        SELECT usage.output_tokens * 1000.0 / nullif(timing.completion_ms, 0) AS tokens_per_second
    ) speed
) stats
