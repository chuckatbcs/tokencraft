use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap};
use axum::Json;
use chrono::{DateTime, Utc};
use db_queries::workflows as db;
use ids::{GatewayProjectId, WorkflowId, WorkflowRunId};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::super::write_capacity::WriteKind;
use super::{graph, management::{self, ConsoleQuery, Project}, runner};
use crate::error::{ApiError, ApiResult};
use crate::middleware::AuthContext;
use crate::state::AppState;

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = WorkflowReviewDecision)]
pub(in crate::gateway_demo) struct Decision {
    approved: bool,
}

#[derive(Serialize, ToSchema)]
#[schema(as = WorkflowReviewDecisionReceipt)]
pub(in crate::gateway_demo) struct RecordedDecision {
    #[schema(min_length = 1, max_length = 48, pattern = "^[a-z][a-z0-9_]{0,47}$")]
    node_id: String,
    requested_at: DateTime<Utc>,
    deadline: DateTime<Utc>,
    approved: bool,
    decided_at: DateTime<Utc>,
}

#[utoipa::path(
    post, path = "/v1/projects/{project}/workflows/{workflow}/runs/{run}/reviews/{node}",
    operation_id = "decideWorkflowRunReview", tag = "workflows",
    security(("session_cookie" = [])),
    params(
        ("project" = String, Path, description = "Project ID."),
        ("workflow" = String, Path, description = "Workflow ID."),
        ("run" = String, Path, description = "Original workflow run ID."),
        ("node" = String, Path, description = "Approval step ID of 1 through 48 lowercase letters, digits and underscores, starting with a letter."),
        ("account_id" = String, Query, description = "Account containing the project."),
    ),
    request_body(content = Decision, description = "Up to 1 KiB. Supply a single Boolean decision from a project administrator's browser session."),
    responses(
        (status = 200, description = "Decision recorded on the original run. Repeating the same choice returns the recorded decision.", body = RecordedDecision),
        (status = 409, description = "The review has closed or a different decision already exists.", body = crate::error::GatewayError),
        (status = "default", response = super::super::RequestErrorResponse),
    ),
)]
pub(in crate::gateway_demo) async fn decide(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap,
    Query(query): Query<ConsoleQuery>,
    Path((project, workflow, run, node)): Path<(GatewayProjectId, WorkflowId, WorkflowRunId, String)>,
    Json(decision): Json<Decision>,
) -> ApiResult<Json<RecordedDecision>> {
    if headers.contains_key(header::AUTHORIZATION) || auth.is_impersonation() {
        return Err(ApiError::Forbidden("workflow review requires a project administrator's own browser session".into()));
    }
    if !graph::identifier(&node) {
        return Err(ApiError::BadRequest("invalid workflow review step ID".into()));
    }
    let project = Project { pool: &state.pool, auth: &auth, query: &query, project: &project };
    project.authorize(true).await?;
    let scope = project.scope(&workflow);
    let lane = WriteKind::ContentMutation;
    async {
        let mut action = lane.begin(&state.pool, scope.account).await?;
        let tx = action.transaction();
        project.lock_subject(tx).await?;
        let outcome = db::decide_review(tx, db::Decide {
            scope, run: &run, node: &node, approved: decision.approved, reviewer: auth.user.id.as_str(),
        }).await?;
        project.lock_write(tx, true).await?;
        match outcome {
            db::DecisionResult::Recorded(review) => {
                let receipt = RecordedDecision {
                    node_id: review.node_id, requested_at: review.requested_at, deadline: review.deadline,
                    approved: review.approved.ok_or_else(runner::unavailable)?,
                    decided_at: review.decided_at.ok_or_else(runner::unavailable)?,
                };
                action.commit().await?;
                Ok(Json(receipt))
            }
            db::DecisionResult::Missing => Err(management::missing()),
            db::DecisionResult::Closed => Err(ApiError::Conflict("the workflow review has closed".into())),
            db::DecisionResult::Conflicting => Err(ApiError::Conflict("the workflow review already has a different decision".into())),
        }
    }.await.map_err(|error| lane.backpressure(error))
}
