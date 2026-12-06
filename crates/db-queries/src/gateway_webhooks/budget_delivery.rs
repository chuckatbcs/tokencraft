use ids::GatewayWebhookDeliveryId;
use sqlx::PgConnection;

use super::subscriptions::AUTOMATIC_SINK_LIMIT;

/// Enqueue from the immutable alert row while the reservation transaction is open.
pub(crate) async fn enqueue(conn: &mut PgConnection, alert: &str) -> sqlx::Result<()> {
    let ids: Vec<_> = (0..AUTOMATIC_SINK_LIMIT).map(|_| GatewayWebhookDeliveryId::generate().to_string()).collect();
    sqlx::query!(
        r#"WITH sinks AS (
             SELECT s.id AS subscription_id, a.*
             FROM gateway_budget_alerts a JOIN gateway_webhook_subscriptions s
               ON s.account_id = a.account_id AND s.project_id = a.project_id
             WHERE a.id = $1 AND s.format = 'budget' AND s.revoked_at IS NULL
               AND (s.client_ref IS NULL OR (a.scope = 'client' AND s.client_ref = a.subject_ref))
             ORDER BY s.id LIMIT $3
           ), deliveries AS (
             SELECT ($2::text[])[row_number() OVER (ORDER BY subscription_id)::int] AS delivery_id, sinks.*
             FROM sinks
           )
           INSERT INTO gateway_webhook_deliveries
               (id, budget_alert_id, subscription_id, format, event_type, occurred_at, payload)
           SELECT delivery_id, id, subscription_id, 'budget', 'budget.threshold_reached', recorded_at,
               jsonb_build_object(
                   'id', delivery_id, 'type', 'budget.threshold_reached', 'schema_version', 1, 'sequence', 1,
                   'occurred_at', to_char(recorded_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                   'data', jsonb_build_object(
                       'budget_alert_id', id, 'project_id', project_id, 'scope', scope, 'subject_ref', subject_ref,
                       'period', period, 'resets_at', to_char(resets_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
                       'threshold_percent', threshold_percent, 'limit_usd_nanos', limit_usd_nanos::text,
                       'reserved_usd_nanos', reserved_usd_nanos::text
                   )
               )::text
           FROM deliveries
           ON CONFLICT (budget_alert_id, subscription_id) WHERE budget_alert_id IS NOT NULL DO NOTHING"#,
        alert, &ids, AUTOMATIC_SINK_LIMIT,
    )
    .execute(conn)
    .await?;
    Ok(())
}
