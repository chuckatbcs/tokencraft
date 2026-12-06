use chrono::{DateTime, Utc};
use db_queries::gateway_requests::{self, RequestScope};
use ids::GatewayRequestId;
use sqlx::PgConnection;

use super::{graph::{Node, Output}, runner, web_fetch, web_search};
use crate::{
    error::ApiResult,
    gateway_demo::{artifacts::MediaResult, providers::ProviderRuntime, requests::decode_provider_result},
};

pub(super) const MAX_PROJECTION_BYTES: usize = 3_800;

pub(super) async fn read_on(
    connection: &mut PgConnection, runtime: Option<&ProviderRuntime>, scope: RequestScope<'_>, request: &GatewayRequestId,
) -> ApiResult<Option<(MediaResult, DateTime<Utc>)>> {
    let Some(runtime) = runtime else { return Ok(None); };
    let Some(stored) = gateway_requests::provider_result(&mut *connection, scope, request).await?
        .filter(|stored| stored.adapter == "connector_queue") else { return Ok(None); };
    let result = decode_provider_result(runtime, request, &stored.payload)?;
    let current = gateway_requests::provider_result_is_current(connection, scope, request, stored.expires_at).await?;
    Ok(current.then_some((result, stored.expires_at)))
}

pub(super) async fn hydrate_inputs(
    runtime: &runner::Runtime, row: &db_queries::workflows::Run, node: &Node, state: &mut runner::State,
) -> ApiResult<()> {
    let scope = runner::scope(row);
    for step in node.dependencies() {
        let output = state.outputs.get_mut(&step);
        let (request_id, text, fetch) = match output {
            Some(Output::WebSearch { request_id, text }) => (request_id, text, false),
            Some(Output::WebFetch { request_id, text }) => (request_id, text, true),
            _ => continue,
        };
        *text = crate::gateway_demo::read_capacity::result_read(&runtime.pool, async |connection| {
            if fetch {
                Ok(web_fetch::read_on(connection, runtime.providers.as_deref(), scope, request_id).await?
                    .map(|result| result.text))
            } else {
                Ok(web_search::read_on(connection, runtime.providers.as_deref(), scope, request_id).await?
                    .map(|result| result.text))
            }
        }).await?;
    }
    Ok(())
}
