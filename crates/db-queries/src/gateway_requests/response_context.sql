WITH RECURSIVE owner AS (
    SELECT $2::text AS account_id, $3::text AS project_id, $4::text AS client_ref,
           $5::text AS actor_id, $6::text AS credential
    WHERE $7::text IS NULL
    UNION ALL
    SELECT r.account_id, r.project_id, r.client_ref, r.actor_id, r.admitting_key_id
    FROM gateway_requests r WHERE r.id = $7
), ancestors AS (
    SELECT t.request_id, t.parent_request_id, 0 AS depth
    FROM gateway_response_context t WHERE t.request_id = $1
    UNION ALL
    SELECT t.request_id, t.parent_request_id, a.depth + 1
    FROM ancestors a JOIN gateway_response_context t ON t.request_id = a.parent_request_id
    WHERE a.depth < $9::integer
), retained AS MATERIALIZED (
    SELECT a.request_id, a.parent_request_id, a.depth,
           CASE WHEN $8::boolean THEN t.input_payload END AS input_payload,
           CASE WHEN $8::boolean THEN p.response_payload END AS result_payload
    FROM ancestors a JOIN gateway_requests r ON r.id = a.request_id
    JOIN gateway_response_context t ON t.request_id = r.id
    JOIN gateway_provider_runs p ON p.request_id = r.id
    JOIN owner o ON o.account_id = r.account_id AND o.project_id = r.project_id AND o.actor_id = r.actor_id
      AND o.client_ref IS NOT DISTINCT FROM r.client_ref AND o.credential IS NOT DISTINCT FROM r.admitting_key_id
    WHERE r.succeeded_at IS NOT NULL AND r.content_removed_at IS NULL
      AND t.expires_at > clock_timestamp() AND p.result_expires_at > clock_timestamp()
      AND p.finish_reason = 'stop' AND octet_length(p.response_payload) BETWEEN 1 AND 32768
    ORDER BY r.sid FOR SHARE OF r
)
SELECT * FROM retained ORDER BY depth DESC
