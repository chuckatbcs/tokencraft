use super::{RunSummary, Scope};
use ids::WorkflowRunId;

pub async fn list_runs<'e, E: sqlx::PgExecutor<'e>>(
    exec: E,
    scope: Scope<'_>,
) -> sqlx::Result<Vec<RunSummary>> {
    sqlx::query_as!(RunSummary,
        r#"SELECT run.id AS "id: WorkflowRunId", CASE
                WHEN run.status = 'running' AND run.next_at = run.deadline AND EXISTS (
                    SELECT 1 FROM workflow_run_review_requests r
                    WHERE r.run_id = run.id AND NOT EXISTS (
                        SELECT 1 FROM workflow_run_review_decisions d WHERE d.run_id = r.run_id AND d.node_id = r.node_id
                    )
                ) THEN 'awaiting_review' ELSE run.status END AS "status!",
                run.version, run.draft_revision, run.created_at
           FROM workflow_runs run
           WHERE run.account_id = $1 AND run.project_id = $2 AND run.workflow_id = $3
           ORDER BY run.created_at DESC, run.id LIMIT 50"#,
        scope.account.as_str(), scope.project.as_str(), scope.workflow.as_str()
    )
    .fetch_all(exec)
    .await
}
