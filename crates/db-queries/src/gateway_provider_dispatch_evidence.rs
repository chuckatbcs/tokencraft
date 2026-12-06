use chrono::{DateTime, Utc};
use ids::{AccountId, GatewayProjectId, GatewayRequestId};
use sqlx::{PgConnection, Postgres, QueryBuilder};

pub struct Filter<'a> {
    pub account: &'a AccountId,
    pub project: Option<&'a GatewayProjectId>,
    pub client_ref: Option<&'a str>,
    pub provider: &'a str,
    pub offer_id: Option<&'a str>,
    pub model: Option<&'a str>,
    pub from: DateTime<Utc>,
    pub to: DateTime<Utc>,
    pub before: Option<(DateTime<Utc>, &'a str)>,
    pub limit: i64,
}

#[derive(sqlx::FromRow)]
pub struct Dispatch {
    pub id: String,
    pub project_id: GatewayProjectId,
    pub request_id: GatewayRequestId,
    pub client_ref: Option<String>,
    pub provider: String,
    pub offer_id: String,
    pub model: String,
    pub authorized_at: DateTime<Utc>,
}

pub async fn coverage_started_at(connection: &mut PgConnection) -> sqlx::Result<DateTime<Utc>> {
    sqlx::query_scalar("SELECT installed_on FROM _sqlx_migrations WHERE version = 188 AND success")
        .fetch_one(connection)
        .await
}

pub async fn list(connection: &mut PgConnection, filter: Filter<'_>) -> sqlx::Result<Vec<Dispatch>> {
    let mut query = QueryBuilder::<Postgres>::new(
        "SELECT id, project_id, request_id, client_ref, provider, offer_id, model, authorized_at
         FROM gateway_provider_dispatch_evidence WHERE account_id = ",
    );
    query.push_bind(filter.account.as_str())
        .push(" AND provider = ").push_bind(filter.provider)
        .push(" AND authorized_at >= ").push_bind(filter.from)
        .push(" AND authorized_at < ").push_bind(filter.to);
    if let Some(project) = filter.project {
        query.push(" AND project_id = ").push_bind(project.as_str());
    }
    if let Some(client_ref) = filter.client_ref {
        query.push(" AND client_ref = ").push_bind(client_ref);
    }
    if let Some(offer) = filter.offer_id {
        query.push(" AND offer_id = ").push_bind(offer);
    }
    if let Some(model) = filter.model {
        query.push(" AND model = ").push_bind(model);
    }
    if let Some((time, id)) = filter.before {
        query.push(" AND (authorized_at, id) < (").push_bind(time).push(", ").push_bind(id).push(")");
    }
    query.push(" ORDER BY authorized_at DESC, id DESC LIMIT ").push_bind(filter.limit);
    query.build_query_as().fetch_all(connection).await
}
