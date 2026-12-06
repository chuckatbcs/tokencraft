use ids::GatewayRequestId;
use sqlx::PgExecutor;

use super::RequestScope;

#[derive(PartialEq, Eq)]
pub struct PreviewRoute {
    pub client_ref: Option<String>,
    pub binding_digest: String,
    pub handle: Option<String>,
    pub aspect_ratio: Option<String>,
    pub active: bool,
}

pub async fn read<'e>(
    exec: impl PgExecutor<'e>,
    scope: RequestScope<'_>,
    id: &GatewayRequestId,
) -> sqlx::Result<Option<PreviewRoute>> {
    sqlx::query_as!(
        PreviewRoute,
        r#"SELECT r.client_ref, p.binding_digest, p.upstream_handle AS handle,
                  r.quote #>> '{candidates,0,applied_aspect_ratio}' AS "aspect_ratio?",
                  (num_nonnulls(r.succeeded_at, r.failed_at, r.uncertain_at, r.canceled_at, r.content_removed_at) = 0
                    AND (p.poll_deadline IS NULL OR p.poll_deadline > statement_timestamp())) AS "active!"
           FROM gateway_requests r
           JOIN gateway_provider_runs p ON p.request_id = r.id
           WHERE r.id = $1 AND r.account_id = $2 AND r.project_id = $3
             AND ($4::text IS NULL OR r.client_ref = $4)
             AND r.adapter = 'connector_queue'
             AND r.quote #>> '{input,workload,kind}' = 'image'
             AND r.quote #> '{input,operation,features}' ? 'image_previews'"#,
        id.as_str(), scope.account.as_str(), scope.project.as_str(), scope.client_ref,
    )
    .fetch_optional(exec)
    .await
}
