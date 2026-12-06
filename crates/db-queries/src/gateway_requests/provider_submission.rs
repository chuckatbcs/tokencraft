use ids::GatewayRequestId;
use sqlx::PgPool;

use super::{provider_runs::finish_provider_run_in, queue_cooldowns, ClaimedProviderRun, RunOutcome};
use crate::{gateway_dispatch_controls, gateway_provider_credentials, gateway_routing_policies};

#[derive(Clone, Copy)]
pub struct DispatchAuthorization<'a> {
    pub organization: i32,
    pub project: i32,
    pub alternate_estimated_usd_nanos: Option<i64>,
    pub credential_model: Option<&'a str>,
}

/// Authorize the outgoing call against the current lease, controls, policies,
/// and pinned key. Policy edits and key revocations take the exclusive account
/// lock. Release all locks before returning permission to call the provider.
pub async fn begin_provider_submission(
    pool: &PgPool,
    run: &ClaimedProviderRun,
    authorization: DispatchAuthorization<'_>,
) -> sqlx::Result<bool> {
    begin(pool, run, authorization, Evidence::Ordinary).await
}

pub async fn begin_classifier_submission(
    pool: &PgPool, run: &ClaimedProviderRun, authorization: DispatchAuthorization<'_>,
) -> sqlx::Result<bool> {
    begin(pool, run, authorization, Evidence::Classifier).await
}

pub async fn begin_response_continuation(
    pool: &PgPool, run: &ClaimedProviderRun, authorization: DispatchAuthorization<'_>, parent: &GatewayRequestId,
) -> sqlx::Result<bool> {
    begin(pool, run, authorization, Evidence::Response(parent)).await
}

pub async fn begin_synthesis_submission(
    pool: &PgPool, run: &ClaimedProviderRun, authorization: DispatchAuthorization<'_>, sources: &[GatewayRequestId],
) -> sqlx::Result<bool> {
    begin(pool, run, authorization, Evidence::Synthesis(sources)).await
}

pub async fn begin_rerank_submission(
    pool: &PgPool, run: &ClaimedProviderRun, authorization: DispatchAuthorization<'_>, uploads: &[String],
) -> sqlx::Result<bool> {
    begin(pool, run, authorization, Evidence::Rerank(uploads)).await
}

enum Evidence<'a> {
    Ordinary,
    Classifier,
    Response(&'a GatewayRequestId),
    Synthesis(&'a [GatewayRequestId]),
    Rerank(&'a [String]),
}

async fn begin(
    pool: &PgPool, run: &ClaimedProviderRun, authorization: DispatchAuthorization<'_>, evidence: Evidence<'_>,
) -> sqlx::Result<bool> {
    let mut tx = pool.begin_with("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    gateway_dispatch_controls::lock_boundary(&mut tx, &run.account_id, true).await?;
    gateway_routing_policies::lock_for_admission(&mut *tx, &run.account_id).await?;
    let active = sqlx::query_scalar::<_, String>(
        "SELECT r.id FROM gateway_requests r JOIN gateway_provider_runs p ON p.request_id = r.id
         WHERE r.id = $1 AND p.lease_until = $2 AND p.lease_until > clock_timestamp()
           AND r.dispatched_at IS NOT NULL AND p.request_payload IS NOT NULL
           AND num_nonnulls(r.succeeded_at, r.canceled_at, r.failed_at, r.uncertain_at) = 0
         FOR UPDATE OF r",
    )
    .bind(&run.request_id)
    .bind(run.lease)
    .fetch_optional(&mut *tx)
    .await?;
    if active.is_none() {
        return Ok(false);
    }
    if run.credential_version.is_some() && !gateway_provider_credentials::allows_dispatch_model(
        &mut tx, run.request_id.as_str(), &run.binding_digest, authorization.credential_model,
    ).await? {
        finish_provider_run_in(&mut tx, &run.request_id, run.lease,
            RunOutcome::Rejected("provider_credential_model_excluded"), Default::default()).await?;
        tx.commit().await?;
        return Ok(false);
    }
    let rejection = match evidence {
        Evidence::Ordinary => None,
        Evidence::Classifier => (!super::classifications::authorize_dispatch(&mut tx, &run.request_id).await?)
            .then_some("classifier_consent_unavailable"),
        Evidence::Response(parent) => {
            use super::response_context::{self, Owner};
            response_context::load(&mut *tx, Owner::AdmittedChild(&run.request_id), parent, false).await?
                .is_none().then_some("provider_response_context_unavailable")
        }
        Evidence::Synthesis(sources) => {
            let ids: Vec<_> = sources.iter().map(|id| id.to_string()).collect();
            let retained = sqlx::query_scalar!(
                r#"SELECT parent.id FROM gateway_requests child
                   JOIN gateway_requests parent ON (parent.account_id, parent.project_id) = (child.account_id, child.project_id)
                     AND parent.client_ref IS NOT DISTINCT FROM child.client_ref
                   JOIN gateway_provider_runs p ON p.request_id = parent.id
                   WHERE child.id = $1 AND parent.id = ANY($2::text[]) AND parent.succeeded_at IS NOT NULL
                     AND parent.content_removed_at IS NULL AND p.response_payload IS NOT NULL
                     AND p.result_expires_at > clock_timestamp()
                   ORDER BY parent.id FOR SHARE OF parent, p"#,
                run.request_id, &ids,
            ).fetch_all(&mut *tx).await?;
            (retained.len() != sources.len()).then_some("provider_synthesis_evidence_unavailable")
        }
        Evidence::Rerank(uploads) => {
            let scope = super::RequestScope {
                account: &run.account_id, project: &run.project_id, client_ref: run.client_ref.as_deref(),
            };
            (!super::assets::lock_active(&mut tx, scope, uploads).await?)
                .then_some("provider_rerank_image_unavailable")
        }
    };
    if let Some(reason) = rejection {
        finish_provider_run_in(&mut tx, &run.request_id, run.lease,
            RunOutcome::Rejected(reason), Default::default()).await?;
        tx.commit().await?;
        return Ok(false);
    }
    if run.adapter == "connector_queue" {
        queue_cooldowns::lock_scope(&mut tx, run, true).await?;
    }
    // A changed policy needs fresh eligibility evaluation outside the locks. A
    // switched offer must also retain the caller's approval through authorization.
    // Keep the send marker ordered even if the database wall clock moves back.
    let decision = sqlx::query_as::<_, (bool, bool, bool, bool)>(
        include_str!("authorize_provider_submission.sql"),
    )
    .bind(&run.request_id)
    .bind(run.lease)
    .bind(authorization.organization)
    .bind(authorization.project)
    .bind(&run.offer_id)
    .bind(authorization.alternate_estimated_usd_nanos)
    .fetch_optional(&mut *tx)
    .await?;
    let rejection = match decision {
        Some((_, _, false, _)) => Some("provider_fallback_offer_unavailable"),
        Some((true, false, true, _)) => Some("provider_credential_unavailable"),
        Some((true, true, true, false)) => Some("managed_credit_hold_unavailable"),
        _ => None,
    };
    if let Some(reason) = rejection {
        finish_provider_run_in(
            &mut tx, &run.request_id, run.lease,
            RunOutcome::Rejected(reason), Default::default(),
        ).await?;
    }
    tx.commit().await?;
    Ok(decision == Some((true, true, true, true)))
}
