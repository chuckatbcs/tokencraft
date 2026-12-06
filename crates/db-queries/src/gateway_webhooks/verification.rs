use chrono::{DateTime, Utc};
use ids::{GatewayWebhookDeliveryId, GatewayWebhookSubscriptionId};
use sqlx::PgConnection;

use crate::gateway_requests::RequestScope;

pub struct VerificationReceipt {
    pub id: String,
    pub signing_version: i32,
}

pub async fn receipt(
    conn: &mut PgConnection,
    scope: RequestScope<'_>,
    subscription: &GatewayWebhookSubscriptionId,
    digest: &[u8],
) -> sqlx::Result<Option<VerificationReceipt>> {
    sqlx::query_as!(
        VerificationReceipt,
        "SELECT d.id, d.test_signing_version AS \"signing_version!\"
         FROM gateway_webhook_deliveries d
         JOIN gateway_webhook_subscriptions s ON s.id = d.subscription_id
            AND s.project_id = d.project_id AND s.format = d.format
         WHERE s.account_id = $1 AND s.project_id = $2 AND s.id = $3
           AND d.is_test AND d.test_receipt_digest = $4",
        scope.account.as_str(), scope.project.as_str(), subscription.as_str(), digest,
    )
    .fetch_optional(conn)
    .await
}

pub struct VerificationDestination {
    pub destination_id: String,
    pub destination_url: String,
    pub format: String,
    pub signing_version: i32,
    pub revoked_at: Option<DateTime<Utc>>,
}

pub async fn lock_destination(
    conn: &mut PgConnection,
    scope: RequestScope<'_>,
    subscription: &GatewayWebhookSubscriptionId,
) -> sqlx::Result<Option<VerificationDestination>> {
    sqlx::query_as!(
        VerificationDestination,
        "SELECT destination_id, destination_url, format, signing_version, revoked_at
         FROM gateway_webhook_subscriptions WHERE account_id = $1 AND project_id = $2 AND id = $3 FOR SHARE",
        scope.account.as_str(), scope.project.as_str(), subscription.as_str(),
    )
    .fetch_optional(conn)
    .await
}

/// Called with the project write lock held, serializing tests across subscriptions.
pub async fn admitted_at(
    conn: &mut PgConnection,
    scope: RequestScope<'_>,
    subscription: &GatewayWebhookSubscriptionId,
) -> sqlx::Result<Option<DateTime<Utc>>> {
    sqlx::query_scalar!(
        "SELECT CASE WHEN count(*) < 6 AND count(*) FILTER (WHERE subscription_id = $2) = 0
                THEN statement_timestamp() END AS \"admitted_at?\"
         FROM gateway_webhook_deliveries
         WHERE project_id = $1 AND is_test AND occurred_at > statement_timestamp() - interval '1 minute'",
        scope.project.as_str(), subscription.as_str(),
    )
    .fetch_one(conn)
    .await
}

pub struct VerificationTest<'a> {
    pub id: &'a GatewayWebhookDeliveryId,
    pub subscription: &'a GatewayWebhookSubscriptionId,
    pub occurred_at: DateTime<Utc>,
    pub payload: &'a str,
    pub receipt_digest: &'a [u8],
    pub signing_version: i32,
}

pub async fn enqueue(
    conn: &mut PgConnection,
    scope: RequestScope<'_>,
    test: VerificationTest<'_>,
) -> sqlx::Result<()> {
    let result = sqlx::query!(
        "INSERT INTO gateway_webhook_deliveries
            (id, subscription_id, format, event_type, occurred_at, payload, is_test, test_receipt_digest, test_signing_version)
         SELECT $4, id, format, 'webhook.test', $5, $6, true, $7, $8
         FROM gateway_webhook_subscriptions
         WHERE account_id = $1 AND project_id = $2 AND id = $3 AND revoked_at IS NULL AND signing_version = $8",
        scope.account.as_str(), scope.project.as_str(), test.subscription.as_str(), test.id.as_str(),
        test.occurred_at, test.payload, test.receipt_digest, test.signing_version,
    )
    .execute(conn)
    .await?;
    if result.rows_affected() != 1 {
        return Err(sqlx::Error::RowNotFound);
    }
    Ok(())
}
