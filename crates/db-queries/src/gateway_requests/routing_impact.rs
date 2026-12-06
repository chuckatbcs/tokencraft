use chrono::{DateTime, Utc};
use ids::GatewayRequestId;
use sqlx::{PgExecutor, Postgres, QueryBuilder};

use super::{RequestScope, list_requests::push_scope};

#[derive(sqlx::FromRow)]
pub struct ImpactSample {
    pub id: GatewayRequestId,
    pub created_at: DateTime<Utc>,
    pub client_ref: Option<String>,
    pub actor_id: String,
    pub admitting_key_id: Option<String>,
    pub model: String,
    pub quote: serde_json::Value,
}

/// Reads only the admitted workload snapshot and attribution needed to compare policy.
pub async fn recent_samples<'e>(
    executor: impl PgExecutor<'e>,
    scope: RequestScope<'_>,
    from: DateTime<Utc>,
    to: DateTime<Utc>,
    count: i64,
) -> sqlx::Result<Vec<ImpactSample>> {
    let mut query = QueryBuilder::<Postgres>::new(
        "SELECT r.id, r.created_at, r.client_ref, r.actor_id, r.admitting_key_id, r.model, r.quote
         FROM gateway_requests r WHERE ",
    );
    push_scope(&mut query, scope, false);
    query.push(" AND r.created_at >= ").push_bind(from)
        .push(" AND r.created_at < ").push_bind(to)
        .push(" AND r.adapter <> 'mock' ORDER BY r.created_at DESC, r.sid DESC LIMIT ")
        .push_bind(count);
    query.build_query_as().fetch_all(executor).await
}
