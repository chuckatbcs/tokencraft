use ids::GatewayRequestId;
use sqlx::{PgExecutor, Postgres, Transaction};

use super::RequestScope;

pub const MAX_PREVIOUS_TURNS: usize = 7;

pub enum Owner<'a> {
    Admission { scope: RequestScope<'a>, actor: &'a str, credential: Option<&'a str> },
    AdmittedChild(&'a str),
}

#[derive(sqlx::FromRow)]
pub struct RetainedTurn {
    pub request_id: String,
    pub parent_request_id: Option<String>,
    pub depth: i32,
    pub input_payload: Option<Vec<u8>>,
    pub result_payload: Option<Vec<u8>>,
}

pub async fn insert(
    tx: &mut Transaction<'_, Postgres>,
    id: &GatewayRequestId,
    parent: Option<&GatewayRequestId>,
    payload: &[u8],
) -> sqlx::Result<()> {
    sqlx::query!("INSERT INTO gateway_response_context (request_id, parent_request_id, input_payload)
                 VALUES ($1, $2, $3)", id.as_str(), parent.map(GatewayRequestId::as_str), payload)
        .execute(&mut **tx).await?;
    Ok(())
}

/// Load a complete, same-owner chain of successful retained text turns.
/// Lock the requests in stable order before authorizing use, as redaction does.
pub async fn load<'e>(
    exec: impl PgExecutor<'e>,
    owner: Owner<'_>,
    parent: &GatewayRequestId,
    include_payloads: bool,
) -> sqlx::Result<Option<Vec<RetainedTurn>>> {
    let (account, project, client, actor, credential, child) = match owner {
        Owner::Admission { scope, actor, credential } =>
            (Some(scope.account.as_str()), Some(scope.project.as_str()), scope.client_ref, Some(actor), credential, None),
        Owner::AdmittedChild(child) => (None, None, None, None, None, Some(child)),
    };
    let rows = sqlx::query_as::<_, RetainedTurn>(include_str!("response_context.sql"))
        .bind(parent.as_str()).bind(account).bind(project).bind(client).bind(actor)
        .bind(credential).bind(child).bind(include_payloads).bind(MAX_PREVIOUS_TURNS as i32)
        .fetch_all(exec).await?;
    let complete = rows.first().is_some_and(|first| first.parent_request_id.is_none())
        && rows.last().is_some_and(|last| last.request_id == parent.as_str()
            && last.depth == 0 && rows[0].depth as usize + 1 == rows.len())
        && rows.len() <= MAX_PREVIOUS_TURNS;
    Ok(complete.then_some(rows))
}

pub(super) async fn prune(tx: &mut Transaction<'_, Postgres>) -> sqlx::Result<()> {
    sqlx::query!(
        "WITH expired AS (
            SELECT t.request_id FROM gateway_response_context t
            JOIN gateway_requests r ON r.id = t.request_id
            WHERE t.expires_at <= statement_timestamp()
            ORDER BY t.expires_at, t.request_id LIMIT 64 FOR UPDATE OF r SKIP LOCKED
         )
         DELETE FROM gateway_response_context AS t USING expired WHERE t.request_id = expired.request_id",
    )
    .execute(&mut **tx).await?;
    Ok(())
}
