WITH bounds AS (
    SELECT $12::timestamptz + n * $15::integer * interval '1 second' AS start,
           least($12::timestamptz + (n + 1) * $15::integer * interval '1 second', $13::timestamptz) AS "end"
    FROM generate_series(0, $14::integer - 1) n
)
SELECT w.start AS "start!", w."end" AS "end!",
       stats.samples AS "samples!", stats.succeeded AS "succeeded!", stats.failed AS "failed!",
       stats.unconfirmed AS "unconfirmed!", (stats.seen > $16::bigint) AS "truncated!",
       stats.completion_samples AS "completion_samples!", stats.completion_p50_ms, stats.completion_p90_ms,
       stats.first_output_samples AS "first_output_samples!", stats.first_output_p50_ms, stats.first_output_p90_ms,
       stats.throughput_samples AS "throughput_samples!", stats.throughput_p10, stats.throughput_p50,
       quality.valid AS "tool_quality_valid!", quality.malformed_arguments AS "tool_quality_malformed_arguments!",
       quality.unknown_tool AS "tool_quality_unknown_tool!", quality.contract_violation AS "tool_quality_contract_violation!",
       (quality.seen > $16::bigint) AS "tool_quality_truncated!"
FROM bounds w
CROSS JOIN LATERAL (
    SELECT count(*) AS seen, count(evidence.outcome) AS samples,
           count(*) FILTER (WHERE evidence.outcome = 'succeeded') AS succeeded,
           count(*) FILTER (WHERE evidence.outcome = 'failed') AS failed,
           count(*) FILTER (WHERE evidence.outcome = 'unconfirmed') AS unconfirmed,
           count(evidence.completion_ms) AS completion_samples,
           round(percentile_cont(0.5) WITHIN GROUP (ORDER BY evidence.completion_ms))::bigint AS completion_p50_ms,
           round(percentile_cont(0.9) WITHIN GROUP (ORDER BY evidence.completion_ms))::bigint AS completion_p90_ms,
           count(evidence.first_output_ms) AS first_output_samples,
           round(percentile_cont(0.5) WITHIN GROUP (ORDER BY evidence.first_output_ms))::bigint AS first_output_p50_ms,
           round(percentile_cont(0.9) WITHIN GROUP (ORDER BY evidence.first_output_ms))::bigint AS first_output_p90_ms,
           count(evidence.tokens_per_second) AS throughput_samples,
           percentile_cont(0.1) WITHIN GROUP (ORDER BY evidence.tokens_per_second) AS throughput_p10,
           percentile_cont(0.5) WITHIN GROUP (ORDER BY evidence.tokens_per_second) AS throughput_p50
    FROM (
        SELECT limited.*, row_number() OVER (ORDER BY limited.created_at DESC, limited.sid DESC) AS position
        FROM (
        SELECT r.id, r.account_id, r.succeeded_at, r.created_at, r.sid,
               p.stream_started_at, clocks.started_at, clocks.outcome
        FROM gateway_requests r
        JOIN gateway_provider_runs p ON p.request_id = r.id
        CROSS JOIN LATERAL (
            SELECT CASE WHEN r.adapter = 'openai_compatible_chat' THEN r.provider_submit_started_at
                        ELSE p.accepted_at END AS started_at,
                   CASE WHEN r.uncertain_at IS NOT NULL THEN 'unconfirmed'
                        WHEN r.failed_at IS NOT NULL THEN 'failed'
                        WHEN r.succeeded_at IS NOT NULL THEN 'succeeded' END AS outcome,
                   coalesce(r.uncertain_at, r.failed_at, r.succeeded_at) AS finished_at
        ) clocks
        WHERE r.account_id = $1 AND r.project_id = $2
          AND ($3::text IS NULL OR r.client_ref = $3)
          AND coalesce(p.route_retries->-1->'decision'->>'next_offer_id', r.offer_id) = $4
          AND r.provider = $5 AND (r.model = $6 OR r.model = $7)
          AND r.adapter = $8 AND p.binding_digest = $9 AND p.upstream_model = $10
          AND coalesce(r.quote #>> '{input,service_tier}', 'default') = $11
          AND r.created_at >= w.start AND r.created_at < w."end"
          AND clocks.started_at >= r.created_at AND clocks.finished_at >= clocks.started_at
          AND clocks.finished_at < $13::timestamptz AND r.canceled_at IS NULL
          AND EXISTS (
              SELECT 1
              FROM jsonb_array_elements(
                  CASE WHEN jsonb_typeof(r.quote->'candidates') = 'array'
                      THEN r.quote->'candidates' ELSE '[]'::jsonb END
              ) AS candidate
              WHERE candidate->>'offer_id' = $4
          )
          AND CASE WHEN r.adapter = 'openai_compatible_chat' THEN
              p.upstream_handle IS NOT NULL AND p.upstream_handle <> ''
              AND (clocks.outcome = 'succeeded'
                   OR (clocks.outcome = 'failed' AND p.error_code = 'provider_required_tool_missing')
                   OR (clocks.outcome = 'unconfirmed' AND p.error_code = 'provider_stream_interrupted'))
              ELSE clocks.outcome IN ('succeeded', 'unconfirmed')
                   OR (clocks.outcome = 'failed' AND p.error_code IN (
                       'provider_generation_failed', 'connector_job_failed', 'provider_artifact_invalid'
                   ))
          END
        ORDER BY r.created_at DESC, r.sid DESC
        LIMIT ($16::bigint + 1)
        ) limited
    ) latest
    CROSS JOIN LATERAL (
        SELECT CASE WHEN latest.position <= $16 THEN latest.outcome END AS outcome,
               CASE WHEN latest.position <= $16 AND latest.outcome = 'succeeded'
               THEN extract(epoch FROM latest.succeeded_at - latest.started_at) * 1000 END AS completion_ms,
               CASE WHEN latest.position <= $16 AND $8 = 'openai_compatible_chat' AND latest.outcome = 'succeeded'
                         AND latest.stream_started_at BETWEEN latest.started_at AND latest.succeeded_at
                    THEN extract(epoch FROM latest.stream_started_at - latest.started_at) * 1000 END AS first_output_ms
    ) timing
    LEFT JOIN gateway_usage_observations usage ON $8 = 'openai_compatible_chat'
        AND usage.account_id = latest.account_id AND usage.request_id = latest.id
        AND usage.attempt_number = 1 AND usage.source = 'local_chat_report'
        AND usage.reported_at >= latest.succeeded_at AND usage.reported_at < $13::timestamptz
    CROSS JOIN LATERAL (
        SELECT timing.outcome, timing.completion_ms, timing.first_output_ms,
               usage.output_tokens * 1000.0 / nullif(timing.completion_ms, 0) AS tokens_per_second
    ) evidence
) stats
CROSS JOIN LATERAL (
    SELECT count(*) AS seen,
           count(*) FILTER (WHERE position <= $16 AND outcome = 'valid') AS valid,
           count(*) FILTER (WHERE position <= $16 AND outcome = 'malformed_arguments') AS malformed_arguments,
           count(*) FILTER (WHERE position <= $16 AND outcome = 'unknown_tool') AS unknown_tool,
           count(*) FILTER (WHERE position <= $16 AND outcome = 'contract_violation') AS contract_violation
    FROM (
        SELECT limited.outcome, row_number() OVER (ORDER BY limited.created_at DESC, limited.sid DESC) AS position
        FROM (
            SELECT p.tool_quality_outcome AS outcome, r.created_at, r.sid
            FROM gateway_requests r JOIN gateway_provider_runs p ON p.request_id = r.id
            WHERE $8 = 'openai_compatible_chat' AND p.tool_quality_outcome IS NOT NULL
              AND r.account_id = $1 AND r.project_id = $2 AND ($3::text IS NULL OR r.client_ref = $3)
              AND coalesce(p.route_retries->-1->'decision'->>'next_offer_id', r.offer_id) = $4
              AND r.provider = $5 AND (r.model = $6 OR r.model = $7)
              AND r.adapter = $8 AND p.binding_digest = $9 AND p.upstream_model = $10
              AND coalesce(r.quote #>> '{input,service_tier}', 'default') = $11
              AND r.created_at >= w.start AND r.created_at < w."end" AND r.canceled_at IS NULL
              AND r.provider_submit_started_at >= r.created_at
              AND coalesce(r.uncertain_at, r.failed_at, r.succeeded_at) >= r.provider_submit_started_at
              AND coalesce(r.uncertain_at, r.failed_at, r.succeeded_at) < $13::timestamptz
            ORDER BY r.created_at DESC, r.sid DESC
            LIMIT ($16::bigint + 1)
        ) limited
    ) observed
) quality
ORDER BY w.start
