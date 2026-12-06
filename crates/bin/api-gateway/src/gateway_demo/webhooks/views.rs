use chrono::{DateTime, Utc};
use db_queries::gateway_webhooks::{Delivery, DeliveryAttempt, Subscription};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Clone, Copy, Default, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum WebhookFormat {
    #[default]
    Event,
    Otlp,
    Budget,
    Catalog,
}

impl WebhookFormat {
    pub(super) fn as_str(self) -> &'static str {
        match self { Self::Event => "event", Self::Otlp => "otlp", Self::Budget => "budget", Self::Catalog => "catalog" }
    }

    fn from_record(value: &str) -> Option<Self> {
        match value {
            "otlp" => Some(Self::Otlp),
            "budget" => Some(Self::Budget),
            "catalog" => Some(Self::Catalog),
            _ => None,
        }
    }
}

#[derive(Serialize, ToSchema)]
pub(in crate::gateway_demo) struct WebhookSubscription {
    pub(super) id: String,
    name: String,
    destination_id: String,
    #[schema(required = true)]
    client_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    workflow_app_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    format: Option<WebhookFormat>,
    /// Portion of matching sessions or requests eligible for automatic OTLP delivery, in basis points.
    #[schema(minimum = 0, maximum = 10000)]
    #[serde(skip_serializing_if = "Option::is_none")]
    sampling_basis_points: Option<i32>,
    pub(super) signing_version: i32,
    #[schema(required = true)]
    signing_rotated_at: Option<DateTime<Utc>>,
    created_at: DateTime<Utc>,
    #[schema(required = true)]
    revoked_at: Option<DateTime<Utc>>,
}

impl From<Subscription> for WebhookSubscription {
    fn from(row: Subscription) -> Self {
        Self {
            id: row.id,
            name: row.name,
            destination_id: row.destination_id,
            client_ref: row.client_ref,
            workflow_app_id: row.workflow_app_id,
            format: WebhookFormat::from_record(&row.format),
            sampling_basis_points: (row.format == "otlp").then_some(row.sampling_basis_points),
            signing_version: row.signing_version,
            signing_rotated_at: row.signing_rotated_at,
            created_at: row.created_at,
            revoked_at: row.revoked_at,
        }
    }
}

#[derive(Serialize, ToSchema)]
pub(in crate::gateway_demo) struct WebhookDelivery {
    pub(super) id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    workflow_run_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    budget_alert_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    catalog_sequence: Option<i32>,
    subscription_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    format: Option<WebhookFormat>,
    event_type: String,
    /// True only for a synthetic test without a request, workflow or alert subject.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    synthetic: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    requested_signing_version: Option<i32>,
    /// One of pending, sending, delivered, or dead.
    state: String,
    occurred_at: DateTime<Utc>,
    /// Delivery-specific retry time or active lease deadline.
    available_at: DateTime<Utc>,
    /// End of an active receiver delay affecting this pending delivery.
    #[schema(required = true)]
    receiver_available_after: Option<DateTime<Utc>>,
    /// Earliest eligible attempt for a pending delivery, including receiver delay and the retry window.
    #[schema(required = true)]
    next_attempt_at: Option<DateTime<Utc>>,
    #[schema(required = true)]
    finished_at: Option<DateTime<Utc>>,
    attempt_count: i32,
    /// Supply this version when requesting a retry with a receipt.
    redrive_version: i32,
    #[schema(required = true)]
    last_error: Option<String>,
}

impl From<Delivery> for WebhookDelivery {
    fn from(row: Delivery) -> Self {
        Self {
            id: row.id,
            request_id: row.request_id,
            workflow_run_id: row.workflow_run_id,
            budget_alert_id: row.budget_alert_id,
            catalog_sequence: row.catalog_sequence,
            subscription_id: row.subscription_id,
            format: WebhookFormat::from_record(&row.format),
            event_type: row.event_type,
            synthetic: row.synthetic,
            requested_signing_version: row.requested_signing_version,
            state: row.state,
            occurred_at: row.occurred_at,
            available_at: row.available_at,
            receiver_available_after: row.receiver_available_after,
            next_attempt_at: row.next_attempt_at,
            finished_at: row.finished_at,
            attempt_count: row.attempt_count,
            redrive_version: row.redrive_version,
            last_error: row.last_error,
        }
    }
}

#[derive(Serialize, ToSchema)]
pub(super) struct WebhookDeliveryAttempt {
    number: i32,
    started_at: DateTime<Utc>,
    #[schema(required = true)]
    finished_at: Option<DateTime<Utc>>,
    #[schema(required = true)]
    outcome: Option<String>,
    #[schema(required = true)]
    http_status: Option<i16>,
    /// Version of the signature generated for this HTTP attempt, when recorded.
    #[serde(skip_serializing_if = "Option::is_none")]
    signing_version: Option<i32>,
    /// True if the attempt also included the previous signature during key overlap.
    #[serde(skip_serializing_if = "Option::is_none")]
    signed_with_previous: Option<bool>,
}

impl From<DeliveryAttempt> for WebhookDeliveryAttempt {
    fn from(row: DeliveryAttempt) -> Self {
        Self {
            number: row.number,
            started_at: row.started_at,
            finished_at: row.finished_at,
            outcome: row.outcome,
            http_status: row.http_status,
            signing_version: row.signing_version,
            signed_with_previous: row.signed_with_previous,
        }
    }
}
