use chrono::{DateTime, Utc};
use ids::{GatewayWebhookSubscriptionId, WorkflowAppId};
use serde::Serialize;
use sqlx::PgExecutor;

use crate::gateway_requests::RequestScope;

pub(crate) const AUTOMATIC_SINK_LIMIT: i64 = 4;

#[derive(Serialize, sqlx::FromRow)]
pub struct Subscription {
    pub id: String,
    pub name: String,
    pub destination_id: String,
    pub client_ref: Option<String>,
    pub workflow_app_id: Option<String>,
    pub format: String,
    pub sampling_basis_points: i32,
    pub signing_version: i32,
    pub signing_rotated_at: Option<DateTime<Utc>>,
    pub created_at: DateTime<Utc>,
    pub revoked_at: Option<DateTime<Utc>>,
}

pub struct NewSubscription<'a> {
    pub id: &'a GatewayWebhookSubscriptionId,
    pub name: &'a str,
    pub destination_id: &'a str,
    pub destination_url: &'a str,
    pub client_ref: Option<&'a str>,
    pub workflow_app_id: Option<&'a WorkflowAppId>,
    pub format: &'a str,
    pub sampling_basis_points: i32,
    pub catalog_publication: Option<(&'a str, i32)>,
}

pub struct SubscriptionCreation {
    pub subscription: Subscription,
    pub created: bool,
}

pub async fn create_subscription(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    scope: RequestScope<'_>,
    subscription: NewSubscription<'_>,
    receipt_digest: Option<&[u8]>,
) -> sqlx::Result<Option<SubscriptionCreation>> {
    let workflow_app = subscription.workflow_app_id.map(WorkflowAppId::as_str);
    if matches!(subscription.format, "otlp" | "budget" | "catalog") {
        // A project lock serializes creation so concurrent requests respect the active sink cap.
        sqlx::query!(
            "SELECT id FROM gateway_projects WHERE account_id = $1 AND id = $2 FOR NO KEY UPDATE",
            scope.account.as_str(), scope.project.as_str(),
        )
        .fetch_one(&mut **tx)
        .await?;
    }
    let inserted = sqlx::query_as(
        "INSERT INTO gateway_webhook_subscriptions
         (id, account_id, project_id, name, destination_id, destination_url, client_ref, workflow_app_id,
          creation_receipt_digest, format, sampling_basis_points, catalog_channel, catalog_cursor)
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $12, $13, $14
         WHERE $10 NOT IN ('otlp', 'budget', 'catalog') OR (
             SELECT count(*) FROM gateway_webhook_subscriptions
             WHERE account_id = $2 AND project_id = $3 AND format = $10 AND revoked_at IS NULL
         ) < $11
         ON CONFLICT DO NOTHING
         RETURNING id, name, destination_id, client_ref, workflow_app_id, signing_version, signing_rotated_at,
                   created_at, revoked_at, format, sampling_basis_points",
    )
    .bind(subscription.id.as_str())
    .bind(scope.account.as_str())
    .bind(scope.project.as_str())
    .bind(subscription.name)
    .bind(subscription.destination_id)
    .bind(subscription.destination_url)
    .bind(subscription.client_ref)
    .bind(workflow_app)
    .bind(receipt_digest)
    .bind(subscription.format)
    .bind(AUTOMATIC_SINK_LIMIT)
    .bind(subscription.sampling_basis_points)
    .bind(subscription.catalog_publication.map(|(channel, _)| channel))
    .bind(subscription.catalog_publication.map(|(_, sequence)| sequence))
    .fetch_optional(&mut **tx)
    .await?;
    if let Some(subscription) = inserted {
        return Ok(Some(SubscriptionCreation { subscription, created: true }));
    }
    let Some(digest) = receipt_digest else { return Ok(None) };
    // Read committed lets this statement see the receipt after a concurrent INSERT commits.
    let existing = sqlx::query_as(
        "SELECT id, name, destination_id, client_ref, workflow_app_id, signing_version,
                signing_rotated_at, created_at, revoked_at, format, sampling_basis_points
         FROM gateway_webhook_subscriptions
         WHERE account_id = $1 AND project_id = $2 AND creation_receipt_digest = $3
           AND name = $4 AND destination_id = $5
           AND client_ref IS NOT DISTINCT FROM $6 AND workflow_app_id IS NOT DISTINCT FROM $7 AND format = $8
           AND sampling_basis_points = $9 AND catalog_channel IS NOT DISTINCT FROM $10
           AND revoked_at IS NULL AND signing_version = 1
           AND created_at > clock_timestamp() - interval '24 hours'
         FOR SHARE",
    )
    .bind(scope.account.as_str())
    .bind(scope.project.as_str())
    .bind(digest)
    .bind(subscription.name)
    .bind(subscription.destination_id)
    .bind(subscription.client_ref)
    .bind(workflow_app)
    .bind(subscription.format)
    .bind(subscription.sampling_basis_points)
    .bind(subscription.catalog_publication.map(|(channel, _)| channel))
    .fetch_optional(&mut **tx)
    .await?;
    Ok(existing.map(|subscription| SubscriptionCreation { subscription, created: false }))
}

pub async fn subscriptions<'e, E: PgExecutor<'e>>(
    exec: E,
    scope: RequestScope<'_>,
    before: Option<&GatewayWebhookSubscriptionId>,
    limit: i64,
) -> sqlx::Result<Vec<Subscription>> {
    sqlx::query_as!(
        Subscription,
        "SELECT id, name, destination_id, client_ref, workflow_app_id, signing_version, signing_rotated_at, created_at, revoked_at, format, sampling_basis_points
         FROM gateway_webhook_subscriptions
         WHERE account_id = $1 AND project_id = $2
           AND ($3::text IS NULL OR (created_at, id) < (
               SELECT cursor.created_at, cursor.id FROM gateway_webhook_subscriptions cursor
               WHERE cursor.account_id = $1 AND cursor.project_id = $2 AND cursor.id = $3))
         ORDER BY created_at DESC, id DESC LIMIT $4",
        scope.account.as_str(), scope.project.as_str(), before.map(GatewayWebhookSubscriptionId::as_str), limit,
    )
    .fetch_all(exec)
    .await
}

pub async fn revoke_subscription<'e, E: PgExecutor<'e>>(
    exec: E,
    scope: RequestScope<'_>,
    subscription: &GatewayWebhookSubscriptionId,
) -> sqlx::Result<bool> {
    let res = sqlx::query!(
        "UPDATE gateway_webhook_subscriptions SET revoked_at = clock_timestamp()
         WHERE id = $1 AND account_id = $2 AND project_id = $3 AND revoked_at IS NULL",
        subscription.as_str(),
        scope.account.as_str(),
        scope.project.as_str(),
    )
    .execute(exec)
    .await?;
    Ok(res.rows_affected() == 1)
}

pub async fn find_subscription<'e, E: PgExecutor<'e>>(
    exec: E,
    scope: RequestScope<'_>,
    subscription: &GatewayWebhookSubscriptionId,
) -> sqlx::Result<Option<Subscription>> {
    sqlx::query_as!(
        Subscription,
        "SELECT id, name, destination_id, client_ref, workflow_app_id, signing_version, signing_rotated_at, created_at, revoked_at, format, sampling_basis_points
         FROM gateway_webhook_subscriptions
         WHERE id = $1 AND account_id = $2 AND project_id = $3",
        subscription.as_str(), scope.account.as_str(), scope.project.as_str(),
    )
    .fetch_optional(exec)
    .await
}

#[derive(Clone, Copy)]
pub struct RotationReceipt<'a> {
    pub expected_version: i32,
    pub digest: &'a str,
}

pub struct SigningRotation {
    pub subscription: Subscription,
    pub changed: bool,
}

pub async fn rotate_subscription(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    scope: RequestScope<'_>,
    subscription: &GatewayWebhookSubscriptionId,
    receipt: Option<RotationReceipt<'_>>,
) -> sqlx::Result<Option<SigningRotation>> {
    let rotated = sqlx::query_as(
        "UPDATE gateway_webhook_subscriptions
         SET signing_version = signing_version + 1, signing_rotated_at = clock_timestamp(),
             rotation_receipt_digest = $5
         WHERE id = $1 AND account_id = $2 AND project_id = $3 AND revoked_at IS NULL
           AND ($4::int IS NULL OR signing_version = $4)
           AND (signing_rotated_at IS NULL OR signing_rotated_at <= clock_timestamp() - interval '24 hours')
         RETURNING id, name, destination_id, client_ref, workflow_app_id, signing_version, signing_rotated_at,
                   created_at, revoked_at, format, sampling_basis_points",
    )
    .bind(subscription.as_str())
    .bind(scope.account.as_str())
    .bind(scope.project.as_str())
    .bind(receipt.map(|value| value.expected_version))
    .bind(receipt.map(|value| value.digest))
    .fetch_optional(&mut **tx)
    .await?;
    if let Some(subscription) = rotated {
        return Ok(Some(SigningRotation { subscription, changed: true }));
    }
    let Some(receipt) = receipt else { return Ok(None) };
    // A second statement sees the committed receipt after a concurrent UPDATE releases its lock.
    let current = sqlx::query_as(
        "SELECT id, name, destination_id, client_ref, workflow_app_id, signing_version, signing_rotated_at,
                created_at, revoked_at, format, sampling_basis_points
         FROM gateway_webhook_subscriptions
         WHERE id = $1 AND account_id = $2 AND project_id = $3 AND revoked_at IS NULL
           AND signing_version - 1 = $4 AND rotation_receipt_digest = $5
           AND signing_rotated_at > clock_timestamp() - interval '24 hours'
         FOR SHARE",
    )
    .bind(subscription.as_str())
    .bind(scope.account.as_str())
    .bind(scope.project.as_str())
    .bind(receipt.expected_version)
    .bind(receipt.digest)
    .fetch_optional(&mut **tx)
    .await?;
    Ok(current.map(|subscription| SigningRotation { subscription, changed: false }))
}

pub async fn authorize_destination<'e, E: PgExecutor<'e>>(
    exec: E,
    scope: RequestScope<'_>,
    subscription: &GatewayWebhookSubscriptionId,
    request_client: Option<&str>,
) -> sqlx::Result<Option<(String, String)>> {
    let row = sqlx::query!(
        "SELECT destination_id, destination_url FROM gateway_webhook_subscriptions
         WHERE id = $1 AND account_id = $2 AND project_id = $3 AND revoked_at IS NULL
           AND workflow_app_id IS NULL AND format = 'event'
           AND ((client_ref IS NULL AND $4::text IS NULL) OR client_ref = $5::text)
         FOR SHARE",
        subscription.as_str(),
        scope.account.as_str(),
        scope.project.as_str(),
        scope.client_ref,
        request_client,
    )
    .fetch_optional(exec)
    .await?;
    Ok(row.map(|row| (row.destination_id, row.destination_url)))
}

pub async fn workflow_app_exists<'e, E: PgExecutor<'e>>(
    exec: E,
    scope: RequestScope<'_>,
    app: &WorkflowAppId,
) -> sqlx::Result<bool> {
    sqlx::query_scalar!(
        r#"SELECT EXISTS (
               SELECT 1 FROM workflow_apps WHERE account_id = $1 AND project_id = $2 AND id = $3
           ) AS "present!""#,
        scope.account.as_str(),
        scope.project.as_str(),
        app.as_str(),
    )
    .fetch_one(exec)
    .await
}

pub async fn active_workflow_subscription<'e, E: PgExecutor<'e>>(
    exec: E,
    scope: crate::workflows::Scope<'_>,
    app: &WorkflowAppId,
) -> sqlx::Result<Option<String>> {
    sqlx::query_scalar!(
        "SELECT id FROM gateway_webhook_subscriptions
         WHERE account_id = $1 AND project_id = $2 AND workflow_app_id = $3 AND revoked_at IS NULL
         FOR SHARE",
        scope.account.as_str(),
        scope.project.as_str(),
        app.as_str(),
    )
    .fetch_optional(exec)
    .await
}
