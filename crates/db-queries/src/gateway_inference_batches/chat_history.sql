WITH batch_page AS MATERIALIZED (
    SELECT b.id, b.account_id, b.project_id, b.client_ref, b.custom_ids,
           b.item_count, b.created_at, b.closed_at
    FROM gateway_inference_batches b
    WHERE b.kind = 'chat' AND b.account_id = $1 AND b.project_id = $2
      AND ($3::text IS NULL OR b.client_ref = $3)
      AND ($4::text IS NULL OR b.id = $4)
      AND ($5::text IS NULL OR (b.created_at, b.id) < (
          SELECT previous.created_at, previous.id FROM gateway_inference_batches previous
          WHERE previous.id = $5 AND previous.kind = 'chat'
            AND previous.account_id = $1 AND previous.project_id = $2
            AND ($3::text IS NULL OR previous.client_ref = $3)
      ))
    ORDER BY b.created_at DESC, b.id DESC
    LIMIT $6
)
SELECT b.id AS "id: GatewayBatchId", b.created_at, b.item_count, b.closed_at,
       rows.items AS "items!: Json<Vec<ChatBatchItem>>",
       CASE WHEN suite.batch_id IS NOT NULL THEN jsonb_build_object('slug', suite.slug, 'revision', suite.revision)
            END AS "evaluation_suite?: Json<EvaluationSuiteRef>"
FROM batch_page b
LEFT JOIN gateway_evaluation_batch_bindings suite ON suite.batch_id = b.id
    AND (suite.account_id, suite.project_id, suite.client_key) = (b.account_id, b.project_id, coalesce(b.client_ref, ''))
    AND b.client_ref IS NOT DISTINCT FROM $3::text
CROSS JOIN LATERAL (
    SELECT jsonb_agg(jsonb_build_object(
               'ordinal', target.sequence - 1,
               'custom_id', target.custom_id,
               'request_id', r.id,
               'status', CASE WHEN i.error_code IS NOT NULL THEN 'failed'
                              WHEN i.request_id IS NULL THEN 'submitting'
                              WHEN r.id IS NULL THEN 'failed'
                              WHEN r.uncertain_at IS NOT NULL THEN 'awaiting_reconciliation'
                              WHEN r.failed_at IS NOT NULL THEN 'failed'
                              WHEN r.canceled_at IS NOT NULL THEN 'canceled'
                              WHEN r.succeeded_at IS NOT NULL THEN 'succeeded'
                              WHEN r.dispatched_at IS NOT NULL THEN 'running'
                              ELSE 'queued' END,
               'error_code', CASE WHEN i.error_code IS NOT NULL THEN i.error_code
                                  WHEN i.request_id IS NOT NULL AND r.id IS NULL THEN 'request_unavailable'
                                  WHEN r.failed_at IS NOT NULL THEN coalesce(p.error_code, 'provider_failed')
                                  WHEN r.uncertain_at IS NOT NULL THEN coalesce(p.error_code, 'provider_outcome_unconfirmed') END,
               'can_cancel', r.id IS NOT NULL AND coalesce(gateway_request_can_cancel(r), false)
           ) ORDER BY target.sequence) AS items
    FROM unnest(b.custom_ids) WITH ORDINALITY AS target(custom_id, sequence)
    LEFT JOIN gateway_inference_batch_items i ON i.batch_id = b.id AND i.ordinal = target.sequence - 1
    LEFT JOIN gateway_requests r ON r.id = i.request_id AND r.project_id = b.project_id
        AND r.account_id = b.account_id AND r.client_ref IS NOT DISTINCT FROM b.client_ref
    LEFT JOIN gateway_provider_runs p ON p.request_id = r.id
) rows
ORDER BY b.created_at DESC, b.id DESC
