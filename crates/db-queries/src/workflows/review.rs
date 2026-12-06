use chrono::{DateTime, Utc};
use ids::WorkflowRunId;
use sqlx::{PgExecutor, Postgres, Transaction};

use super::Scope;

#[derive(serde::Serialize)]
pub struct Review {
    pub node_id: String,
    pub requested_at: DateTime<Utc>,
    pub deadline: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub approved: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decided_at: Option<DateTime<Utc>>,
}

/// Move the next queue time to the existing deadline, where the claim predicates exclude it.
pub async fn park_review<'e>(
    exec: impl PgExecutor<'e>, id: &WorkflowRunId, lease: i64, node: &str,
) -> sqlx::Result<()> {
    sqlx::query!(
        r#"WITH parked AS (
            UPDATE workflow_runs
            SET status = 'running', next_at = deadline, lease = lease + 1,
                revision = revision + 1, updated_at = clock_timestamp()
            WHERE id = $1 AND lease = $2 AND status IN ('queued', 'running', 'reconciling')
              AND next_at > clock_timestamp() AND deadline > clock_timestamp()
            RETURNING id, revision
        )
        INSERT INTO workflow_run_review_requests (run_id, node_id, run_revision)
        SELECT id, $3, revision FROM parked"#,
        id.as_str(), lease, node,
    ).execute(exec).await.map(|_| ())
}

pub async fn review_value<'e>(
    exec: impl PgExecutor<'e>, id: &WorkflowRunId, node: &str,
) -> sqlx::Result<Option<bool>> {
    sqlx::query_scalar!(
        "SELECT approved FROM workflow_run_review_decisions WHERE run_id = $1 AND node_id = $2",
        id.as_str(), node,
    ).fetch_optional(exec).await
}

pub async fn read_reviews<'e>(
    exec: impl PgExecutor<'e>, id: &WorkflowRunId, revision: i64, deadline: DateTime<Utc>,
) -> sqlx::Result<Vec<Review>> {
    sqlx::query_as!(Review,
        r#"SELECT r.node_id, r.requested_at, $3::timestamptz AS "deadline!",
                  d.approved AS "approved?", d.decided_at AS "decided_at?"
           FROM workflow_run_review_requests r
           LEFT JOIN workflow_run_review_decisions d
             ON d.run_id = r.run_id AND d.node_id = r.node_id AND d.run_revision <= $2
           WHERE r.run_id = $1 AND r.run_revision <= $2
           ORDER BY r.requested_at, r.node_id"#,
        id.as_str(), revision, deadline,
    ).fetch_all(exec).await
}

pub struct Decide<'a> {
    pub scope: Scope<'a>,
    pub run: &'a WorkflowRunId,
    pub node: &'a str,
    pub approved: bool,
    pub reviewer: &'a str,
}

pub enum DecisionResult {
    Recorded(Review),
    Missing,
    Closed,
    Conflicting,
}

/// Serialize against other reviewers, cancellation, and expiry using the original run row.
pub async fn decide_review(
    tx: &mut Transaction<'_, Postgres>, args: Decide<'_>,
) -> sqlx::Result<DecisionResult> {
    let run = sqlx::query!(
        r#"SELECT revision, deadline, (status = 'running' AND next_at = deadline) AS "parked!"
           FROM workflow_runs WHERE id = $1 AND account_id = $2 AND project_id = $3 AND workflow_id = $4
           FOR UPDATE"#,
        args.run.as_str(), args.scope.account.as_str(), args.scope.project.as_str(), args.scope.workflow.as_str(),
    ).fetch_optional(&mut **tx).await?;
    let Some(run) = run else { return Ok(DecisionResult::Missing); };
    let review = sqlx::query!(
        r#"SELECT r.requested_at, d.approved AS "approved?", d.decided_at AS "decided_at?"
           FROM workflow_run_review_requests r
           LEFT JOIN workflow_run_review_decisions d USING (run_id, node_id)
           WHERE r.run_id = $1 AND r.node_id = $2"#,
        args.run.as_str(), args.node,
    ).fetch_optional(&mut **tx).await?;
    let Some(review) = review else { return Ok(DecisionResult::Missing); };
    let decided_at = if let Some(previous) = review.approved {
        if previous != args.approved {
            return Ok(DecisionResult::Conflicting);
        }
        review.decided_at
    } else {
        if !run.parked {
            return Ok(DecisionResult::Closed);
        }
        let revision = sqlx::query_scalar!(
            r#"UPDATE workflow_runs SET next_at = clock_timestamp(),
                   revision = revision + 1, updated_at = clock_timestamp()
               WHERE id = $1 AND revision = $2 AND deadline > clock_timestamp()
               RETURNING revision"#,
            args.run.as_str(), run.revision,
        ).fetch_optional(&mut **tx).await?;
        let Some(revision) = revision else { return Ok(DecisionResult::Closed); };
        Some(sqlx::query_scalar!(
            r#"INSERT INTO workflow_run_review_decisions (run_id, node_id, run_revision, approved, reviewed_by)
               VALUES ($1, $2, $3, $4, $5) RETURNING decided_at"#,
            args.run.as_str(), args.node, revision, args.approved, args.reviewer,
        ).fetch_one(&mut **tx).await?)
    };
    Ok(DecisionResult::Recorded(Review {
        node_id: args.node.to_owned(), requested_at: review.requested_at,
        deadline: run.deadline, approved: Some(args.approved), decided_at,
    }))
}
