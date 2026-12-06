use std::sync::Arc;

use axum::{extract::{Path, Query, State}, Extension, Json};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{DateTime, Utc};
use db_queries::gateway_projects::ProjectAccess;
use ids::AccountId;
use ring::hmac;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{error::{ApiError, ApiResult, GatewayError}, middleware::AuthContext, state::AppState};

use super::{
    access,
    catalog_refresh::CatalogStore,
    projects::{self, OrganizationQuery},
    quote_seals::QuoteSeals,
    routing_policy::PromotionChange,
    routing_settings::{self, current},
    RequestErrorResponse,
};

const REVIEW_PREFIX: &str = "rpr_";
const REVIEW_TTL_SECONDS: i64 = 300;

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct PolicyPromotionPreviewInput {
    source_project_id: String,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct PolicyPromotionInput {
    source_project_id: String,
    #[schema(minimum = 1)]
    expected_source_revision: i32,
    #[schema(minimum = 0)]
    expected_target_revision: i32,
    review_token: String,
}

#[derive(Serialize, ToSchema)]
struct PromotionProjectState {
    project_id: String,
    name: String,
    revision: i32,
}

#[derive(Serialize, ToSchema)]
pub(super) struct PolicyPromotionPreview {
    source: PromotionProjectState,
    target: PromotionProjectState,
    changes: Vec<PromotionChange>,
    /// A short-lived proof of these changes. Null when the reusable settings already match.
    #[schema(required = true)]
    review_token: Option<String>,
    #[schema(required = true)]
    expires_at: Option<DateTime<Utc>>,
}

#[derive(Serialize, ToSchema)]
pub(super) struct PolicyPromotionResult {
    project_id: String,
    revision: i32,
    changes: Vec<PromotionChange>,
}

struct PromotionScope {
    account: AccountId,
    source: ProjectAccess,
    target: ProjectAccess,
}

impl PromotionScope {
    async fn authorize(
        state: &AppState, auth: &AuthContext, query: &OrganizationQuery, source: &str, target: &str,
    ) -> ApiResult<Self> {
        let (account, target) = projects::managed_project(state, auth, query, target).await?;
        let (_, source) = projects::managed_project(state, auth, query, source).await?;
        if source.id == target.id {
            return Err(ApiError::BadRequest("choose a source project other than the target".into()));
        }
        Ok(Self { account, source, target })
    }

    fn binding(
        &self, auth: &AuthContext, source_revision: i32, target_revision: i32, changes: &[PromotionChange],
    ) -> ApiResult<Vec<u8>> {
        serde_json::to_vec(&(
            self.account.as_str(), self.source.id.as_str(), self.target.id.as_str(),
            auth.user.id.as_str(), auth.session_id.as_str(), source_revision, target_revision, changes,
        )).map_err(|_| ApiError::Internal("could not encode routing policy review".into()))
    }
}

#[utoipa::path(
    post, path = "/v1/projects/{target}/routing-policy/promotion/preview",
    operation_id = "previewProjectRoutingPromotion", tag = "native",
    security(("session_cookie" = [])), request_body = PolicyPromotionPreviewInput,
    params(("target" = String, Path, description = "Target project ID."), ("account_id" = String, Query)),
    responses(
        (status = 200, description = "Current source and target revisions and the reusable settings that would change.", body = PolicyPromotionPreview),
        (status = 404, description = "A project is unavailable in this organization.", body = GatewayError),
        (status = 409, description = "Save a routing policy in the source project first.", body = GatewayError),
        (status = "default", response = RequestErrorResponse),
    ),
)]
pub(super) async fn preview(
    State(state): State<AppState>,
    auth: AuthContext,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    Extension(seals): Extension<Arc<QuoteSeals>>,
    Query(query): Query<OrganizationQuery>,
    Path(target): Path<String>,
    Json(input): Json<PolicyPromotionPreviewInput>,
) -> ApiResult<Json<PolicyPromotionPreview>> {
    let scope = PromotionScope::authorize(&state, &auth, &query, &input.source_project_id, &target).await?;
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY").await?;
    let source = current(&mut *tx, &scope.account, Some(&scope.source.id)).await?;
    let target = current(&mut *tx, &scope.account, Some(&scope.target.id)).await?;
    tx.commit().await?;
    access::recheck_browser_account_admin(&state.pool, &auth, &scope.account).await?;
    if source.revision == 0 {
        return Err(ApiError::Conflict("save a routing policy in the source project first".into()));
    }
    let (_, changes) = target.policy.promote_preferences(&source.policy, &catalog.current())?;
    let (review_token, expires_at) = if changes.is_empty() {
        (None, None)
    } else {
        let expires = Utc::now().timestamp() + REVIEW_TTL_SECONDS;
        let binding = scope.binding(&auth, source.revision, target.revision, &changes)?;
        let token = issue_review(&seals.routing_promotion_key(), expires, &binding);
        (Some(token), DateTime::from_timestamp(expires, 0))
    };
    let describe = |project: ProjectAccess, revision| PromotionProjectState {
        project_id: project.id.to_string(), name: project.name, revision,
    };
    Ok(Json(PolicyPromotionPreview {
        source: describe(scope.source, source.revision), target: describe(scope.target, target.revision),
        changes, review_token, expires_at,
    }))
}

#[utoipa::path(
    put, path = "/v1/projects/{target}/routing-policy/promotion",
    operation_id = "applyProjectRoutingPromotion", tag = "native",
    security(("session_cookie" = [])), request_body = PolicyPromotionInput,
    params(("target" = String, Path, description = "Target project ID."), ("account_id" = String, Query)),
    responses(
        (status = 200, description = "The reviewed settings were saved as a new target project revision.", body = PolicyPromotionResult),
        (status = 404, description = "A project is unavailable in this organization.", body = GatewayError),
        (status = 409, description = "A project revision changed or the promotion review is unavailable.", body = GatewayError),
        (status = "default", response = RequestErrorResponse),
    ),
)]
pub(super) async fn apply(
    State(state): State<AppState>,
    auth: AuthContext,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    Extension(seals): Extension<Arc<QuoteSeals>>,
    Query(query): Query<OrganizationQuery>,
    Path(target): Path<String>,
    Json(input): Json<PolicyPromotionInput>,
) -> ApiResult<Json<PolicyPromotionResult>> {
    let scope = PromotionScope::authorize(&state, &auth, &query, &input.source_project_id, &target).await?;
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    access::lock_browser_account_write(&mut tx, &auth, &scope.account).await?;
    access::lock_browser_account_admin(&mut tx, &auth, &scope.account).await?;
    let source = current(&mut *tx, &scope.account, Some(&scope.source.id)).await?;
    let target = current(&mut *tx, &scope.account, Some(&scope.target.id)).await?;
    if source.revision != input.expected_source_revision {
        return Err(ApiError::Conflict("the source routing policy changed; review the promotion again".into()));
    }
    if target.revision != input.expected_target_revision {
        return Err(ApiError::Conflict("the target routing policy changed; review the promotion again".into()));
    }
    let (policy, changes) = target.policy.promote_preferences(&source.policy, &catalog.current())?;
    let binding = scope.binding(&auth, source.revision, target.revision, &changes)?;
    if source.revision == 0 || changes.is_empty() || !valid_review(
        &seals.routing_promotion_key(), &input.review_token, Utc::now().timestamp(), &binding,
    ) {
        return Err(ApiError::Conflict("the promotion review expired or changed; review the promotion again".into()));
    }
    let next = target.next(policy)?;
    routing_settings::save_revision(&mut tx, &auth, &scope.account, Some(&scope.target.id), &next, None).await?;
    tx.commit().await?;
    Ok(Json(PolicyPromotionResult { project_id: scope.target.id.to_string(), revision: next.revision, changes }))
}

fn issue_review(key: &hmac::Key, expires: i64, binding: &[u8]) -> String {
    let proof = expires.to_be_bytes();
    let mut token = [0; 40];
    token[..8].copy_from_slice(&proof);
    token[8..].copy_from_slice(hmac::sign(key, &[&proof, binding].concat()).as_ref());
    format!("{REVIEW_PREFIX}{}", URL_SAFE_NO_PAD.encode(token))
}

fn valid_review(key: &hmac::Key, token: &str, now: i64, binding: &[u8]) -> bool {
    let Some(encoded) = token.strip_prefix(REVIEW_PREFIX).filter(|value| value.len() == 54) else { return false };
    let Some(bytes) = URL_SAFE_NO_PAD.decode(encoded).ok().and_then(|decoded| <[u8; 40]>::try_from(decoded).ok()) else { return false };
    let (proof, tag) = bytes.split_at(8);
    let expires = i64::from_be_bytes(proof.try_into().expect("eight-byte expiration"));
    now < expires && hmac::verify(key, &[proof, binding].concat(), tag).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn review_binds_the_exact_diff_and_expires() {
        let key = QuoteSeals::new("fixture-only secret").routing_promotion_key();
        let token = issue_review(&key, 1_000, b"scope and diff");
        assert!(valid_review(&key, &token, 999, b"scope and diff"));
        assert!(!valid_review(&key, &token, 1_000, b"scope and diff"));
        assert!(!valid_review(&key, &token, 999, b"other scope and diff"));
        assert!(!valid_review(&key, &format!("{token}x"), 999, b"scope and diff"));
    }
}
