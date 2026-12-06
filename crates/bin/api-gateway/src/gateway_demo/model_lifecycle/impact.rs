use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    Extension, Json,
};
use chrono::{DateTime, Days, NaiveDate, NaiveTime, Utc};
use db_queries::gateway_requests::model_retirement_impact;
use ids::{AccountId, GatewayProjectId};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use super::{CatalogStore, ModelRetirement};
use crate::{
    error::{ApiError, ApiResult},
    gateway_demo::{
        access::{self, Access, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
        catalog::{alternate_model_id, valid_identifier},
        chat::CLIENT_REF,
        handlers::single_header,
        read_capacity::{scope_read, ReadCapacity},
        routing_policy::Policies,
    },
    state::AppState,
};

const REQUEST_LIMIT: i64 = 50_000;

#[derive(Clone, Copy, Default, Deserialize, Serialize, ToSchema)]
#[schema(as = ModelRetirementImpactRange)]
pub(in crate::gateway_demo) enum Range {
    #[serde(rename = "7d")]
    Week,
    #[default]
    #[serde(rename = "30d")]
    Month,
}

impl Range {
    fn days(self) -> u64 {
        match self {
            Self::Week => 7,
            Self::Month => 30,
        }
    }
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(in crate::gateway_demo) struct ImpactQuery {
    account_id: Option<String>,
    project_id: Option<String>,
    /// Current UTC day and prior days. Defaults to 30d.
    range: Option<Range>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = ModelRetirementImpact)]
pub(in crate::gateway_demo) struct Impact {
    #[schema(value_type = String)]
    account_id: AccountId,
    #[schema(value_type = String)]
    project_id: GatewayProjectId,
    client_ref: Option<String>,
    catalog_revision: String,
    retirement: ModelRetirement,
    range: Range,
    /// First UTC date in the window, inclusive.
    from: NaiveDate,
    /// First UTC date after the window. The current day is partial through as_of.
    to: NaiveDate,
    as_of: DateTime<Utc>,
    /// Matching admissions, or a lower bound when truncated is true.
    requests: i64,
    /// Latest matching admission within the window.
    last_admitted_at: Option<DateTime<Utc>>,
    /// Observed current-route send authorizations. Absent when truncated.
    send_authorized_requests: Option<i64>,
    /// Most recent current-route send authorization within the window.
    last_send_authorized_at: Option<DateTime<Utc>>,
    /// The query reached its observation limit.
    truncated: bool,
}

#[utoipa::path(
    get, path = "/v1/catalog/retirements/scoped/{model}/impact", operation_id = "getProjectModelRetirementImpact", tag = "catalog",
    description = "Read bounded request activity for a reviewed retiring release. Requires requests:submit for catalog visibility and requests:read for receipt evidence. Uses the recorded current or final concrete model; resolves no historical aliases against the current catalog.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(("model" = String, Path, description = "Exact retiring concrete model ID."),
        ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Exact authorized client filter."), ImpactQuery),
    responses(
        (status = 200, description = "Current retirement notice and matching recent project admissions.", body = Impact),
        (status = 404, description = "The retirement notice is unavailable in the selected scope.", body = crate::error::GatewayError),
        (status = "default", response = crate::gateway_demo::RequestErrorResponse),
    ),
)]
pub(in crate::gateway_demo) async fn report(
    State(state): State<AppState>,
    Extension(store): Extension<Arc<CatalogStore>>,
    Extension(capacity): Extension<ReadCapacity>,
    caller: GatewayCaller,
    Path(model): Path<String>,
    Query(query): Query<ImpactQuery>,
    headers: HeaderMap,
) -> ApiResult<Json<Impact>> {
    if !valid_identifier(&model) {
        return Err(ApiError::BadRequest("invalid retiring model".into()));
    }
    let access = access::resolve(&state, caller, ScopeQuery {
        account_id: query.account_id, project_id: query.project_id,
    }, Permission::SubmitRequests).await?;
    require_history(&access)?;
    let scope = access.for_client(single_header(&headers, CLIENT_REF)?)?;
    let range = query.range.unwrap_or_default();
    let catalog = store.current();
    let policies = scope_read(&state.pool, async |connection| Policies::load_for(connection, scope, &access).await).await?;
    let as_of = Utc::now();
    let schedule = catalog.retirement_schedule(Some((&policies, scope)), as_of);
    let retirement = schedule.retirements.into_iter().find(|row| row.model == model)
        .ok_or_else(|| ApiError::NotFound("model retirement is unavailable in this project".into()))?;
    let today = as_of.date_naive();
    let from = today.checked_sub_days(Days::new(range.days() - 1))
        .ok_or_else(|| ApiError::Internal("invalid retirement impact clock".into()))?;
    let to = today.succ_opt().ok_or_else(|| ApiError::Internal("invalid retirement impact clock".into()))?;
    let activity = capacity.usage(&state.pool, async |connection| {
        model_retirement_impact::recent(connection, scope, &model, alternate_model_id(&model),
            from.and_time(NaiveTime::MIN).and_utc(), as_of, REQUEST_LIMIT + 1).await
    }).await?;
    let current = ReadRecheck { state: &state, headers: headers.clone() }
        .authorize(scope, Permission::SubmitRequests).await?;
    current.confirm_read_scope(scope)?;
    require_history(&current)?;
    let truncated = activity.requests > REQUEST_LIMIT;
    Ok(Json(Impact {
        account_id: scope.account.clone(), project_id: scope.project.clone(), client_ref: scope.client_ref.map(str::to_owned),
        catalog_revision: schedule.catalog_revision, retirement, range, from, to, as_of,
        requests: activity.requests.min(REQUEST_LIMIT), last_admitted_at: activity.last_admitted_at,
        send_authorized_requests: (!truncated).then_some(activity.send_authorized_requests),
        last_send_authorized_at: activity.last_send_authorized_at.filter(|_| !truncated),
        truncated,
    }))
}

fn require_history(access: &Access) -> ApiResult<()> {
    if access.can_read_requests {
        Ok(())
    } else {
        Err(ApiError::Forbidden("model retirement impact requires requests:read".into()))
    }
}
