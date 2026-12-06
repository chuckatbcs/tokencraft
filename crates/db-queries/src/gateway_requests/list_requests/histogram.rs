use chrono::NaiveDate;
use sqlx::{PgExecutor, Postgres, QueryBuilder};

use super::{
    CostState, RequestFilter, RequestScope, ATTEMPT, STATUS, push_cost_evidence,
    push_filters, push_key_filters, push_scope,
};

#[derive(sqlx::FromRow)]
pub struct RequestHistogramDay {
    pub day: NaiveDate,
    pub succeeded: i64,
    pub failed: i64,
    pub canceled: i64,
    pub queued: i64,
    pub running: i64,
    pub awaiting_reconciliation: i64,
}

/// Count the entire bounded request cohort without materializing request details.
pub async fn request_histogram<'e>(
    exec: impl PgExecutor<'e>,
    scope: RequestScope<'_>,
    filter: RequestFilter<'_>,
) -> sqlx::Result<Vec<RequestHistogramDay>> {
    if filter.after.is_some() || !matches!((filter.from, filter.to), (Some(from), Some(to))
        if (1..=92).contains(&(to - from).num_days()))
    {
        return Err(sqlx::Error::Protocol("request histogram requires a bounded UTC window".into()));
    }
    let cost_filter = filter.cost_state.filter(|cost| *cost != CostState::SupplierSettled);
    let mut query = QueryBuilder::<Postgres>::new(
        "SELECT (r.created_at AT TIME ZONE 'UTC')::date AS day,
           count(*) FILTER (WHERE lifecycle.status = 'succeeded') AS succeeded,
           count(*) FILTER (WHERE lifecycle.status = 'failed') AS failed,
           count(*) FILTER (WHERE lifecycle.status = 'canceled') AS canceled,
           count(*) FILTER (WHERE lifecycle.status = 'queued') AS queued,
           count(*) FILTER (WHERE lifecycle.status = 'running') AS running,
           count(*) FILTER (WHERE lifecycle.status = 'awaiting_reconciliation') AS awaiting_reconciliation
         FROM gateway_requests r",
    );
    query.push(ATTEMPT);
    if cost_filter.is_none() {
        query.push(" AND r.adapter = 'mock'");
    }
    query.push(STATUS);
    if let Some(cost_filter) = cost_filter {
        push_cost_evidence(&mut query, Some(cost_filter));
    }
    query.push(" WHERE ");
    push_scope(&mut query, scope, false);
    push_key_filters(&mut query, filter.api_key_ref, filter.credential_id);
    push_filters(&mut query, filter, true);
    query.push(" GROUP BY 1 ORDER BY 1");
    query.build_query_as().fetch_all(exec).await
}
