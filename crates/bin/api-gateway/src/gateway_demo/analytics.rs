use axum::{extract::{Query, State}, http::HeaderMap, Extension, Json};
use chrono::{Days, NaiveDate, Utc};
use db_queries::gateway_requests::UsageClassification;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use crate::{error::{ApiError, ApiResult, GatewayError}, state::AppState};

use super::{
    access::{self, Access, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
    catalog::{valid_identifier, Provider},
    read_capacity::ReadCapacity,
    requests::{validate_app_ref, validate_client_ref},
    usage::{self, GroupBy, ReportWindow, UsageQuery, UsageReport},
};

pub(super) mod saved;

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
#[schema(as = AnalyticsWindow)]
enum Window {
    Fixed { from: NaiveDate, to: NaiveDate },
    Rolling {
        /// Include the current UTC day.
        #[schema(minimum = 1, maximum = 92)]
        days: u16,
    },
}

impl Window {
    fn resolve(&self) -> ApiResult<ReportWindow> {
        match *self {
            Self::Fixed { from, to } => ReportWindow::resolve(Some(from), Some(to)),
            Self::Rolling { days } => {
                let to = Utc::now().date_naive().succ_opt()
                    .ok_or_else(|| ApiError::Internal("could not resolve current UTC date".into()))?;
                let from = to.checked_sub_days(Days::new(u64::from(days)))
                    .ok_or_else(|| ApiError::BadRequest("invalid rolling date range".into()))?;
                ReportWindow::resolve(Some(from), Some(to))
            }
        }
    }
}

#[derive(Clone, Default, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields, default)]
#[schema(as = AnalyticsFilters)]
struct Filters {
    #[serde(skip_serializing_if = "Option::is_none")]
    client_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    app_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    api_key_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    credential_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider: Option<Provider>,
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<String>,
}

#[derive(Clone, Copy, Default, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = AnalyticsMetric)]
enum Metric {
    #[default]
    Requests,
    Outputs,
    Estimates,
    Provider,
    Settlements,
    Fixture,
    InputTokens,
    OutputTokens,
    ReasoningTokens,
    CachedInputTokens,
}

impl Metric {
    const ALL: [Self; 10] = [
        Self::Requests, Self::Outputs, Self::Estimates, Self::Provider, Self::Settlements,
        Self::Fixture, Self::InputTokens, Self::OutputTokens, Self::ReasoningTokens, Self::CachedInputTokens,
    ];
}

#[derive(Clone, Copy, Default, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = AnalyticsChartInterval)]
enum ChartInterval {
    #[default]
    Auto,
    Day,
    Week,
}

#[derive(Clone, Default, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields, default)]
#[schema(as = AnalyticsChart)]
struct Chart {
    metric: Metric,
    interval: ChartInterval,
    compare_previous: bool,
}

#[derive(Clone, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = AnalyticsReportSpec)]
pub(in crate::gateway_demo) struct Spec {
    window: Window,
    #[serde(default)]
    filters: Filters,
    group_by: GroupBy,
    secondary_group_by: Option<GroupBy>,
    #[serde(default)]
    chart: Chart,
}

impl Spec {
    fn validate(&self, access: &Access) -> ApiResult<ReportWindow> {
        let filters = &self.filters;
        validate_client_ref(filters.client_ref.as_deref())?;
        access.for_client(filters.client_ref.as_deref())?;
        validate_app_ref(filters.app_ref.as_deref())?;
        access::validate_key_filters(filters.api_key_ref.as_deref(), filters.credential_id.as_deref())?;
        if filters.model.as_deref().is_some_and(|model| !valid_identifier(model)) {
            return Err(ApiError::BadRequest("invalid model filter".into()));
        }
        if self.secondary_group_by == Some(self.group_by) {
            return Err(ApiError::BadRequest("choose two different usage groups".into()));
        }
        self.window.resolve()
    }

    fn request(self, window: ReportWindow, after: Option<String>, limit: Option<u16>) -> UsageQuery {
        let Filters { client_ref, app_ref, api_key_ref, credential_id, provider, model } = self.filters;
        UsageQuery {
            from: Some(window.from), to: Some(window.to), client_ref, app_ref,
            api_key_ref, credential_id, provider, model, group_by: self.group_by,
            secondary_group_by: self.secondary_group_by, after, limit, ..Default::default()
        }
    }
}

#[derive(Serialize, ToSchema)]
pub(super) struct AnalyticsMetadata {
    dimensions: [GroupBy; 6],
    chart_metrics: [Metric; 10],
    chart_intervals: [ChartInterval; 3],
    max_days: u16,
    max_groups_per_page: u16,
}

#[utoipa::path(
    get, path = "/v1/analytics/meta", operation_id = "getAnalyticsMetadata", tag = "analytics",
    summary = "Discover analytics dimensions and chart settings",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(ScopeQuery),
    responses((status = 200, description = "Supported exact-filter dimensions and chart options.", body = AnalyticsMetadata),
        (status = "default", response = super::RequestErrorResponse))
)]
pub(super) async fn meta(
    State(state): State<AppState>, caller: GatewayCaller, Query(query): Query<ScopeQuery>,
) -> ApiResult<Json<AnalyticsMetadata>> {
    access::resolve(&state, caller, query, Permission::ReadUsage).await?;
    Ok(Json(AnalyticsMetadata {
        dimensions: [GroupBy::Provider, GroupBy::Model, GroupBy::Client, GroupBy::App, GroupBy::ApiKey, GroupBy::Day],
        chart_metrics: Metric::ALL,
        chart_intervals: [ChartInterval::Auto, ChartInterval::Day, ChartInterval::Week],
        max_days: 92, max_groups_per_page: 92,
    }))
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct AnalyticsQuery {
    spec: Spec,
    /// Page cursor from the same filters and resolved window.
    after: Option<String>,
    #[schema(minimum = 1, maximum = 92)]
    limit: Option<u16>,
    /// Include original requests with this live label from one immutable taxonomy revision.
    classification: Option<AnalyticsClassification>,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
struct AnalyticsClassification {
    classifier: String,
    #[schema(minimum = 1)]
    revision: i32,
    dimension: String,
    label: String,
}

impl AnalyticsClassification {
    fn labels(&self) -> ApiResult<serde_json::Value> {
        if self.revision < 1 || [&self.classifier, &self.dimension, &self.label].into_iter()
            .any(|value| !super::classifiers::valid_name(value))
        {
            return Err(ApiError::BadRequest("supply a positive classifier revision and valid classifier, dimension and label identifiers".into()));
        }
        Ok(serde_json::json!({(&self.dimension): &self.label}))
    }
}

#[utoipa::path(
    post, path = "/v1/analytics/query", operation_id = "queryProjectAnalytics", tag = "analytics",
    summary = "Run a scoped usage query from a report specification",
    description = "Uses the same aggregate and cost-provenance rules as Usage. A classification selector also requires requests:read and matches original requests with live labels. To page a rolling query across UTC midnight, reuse the returned dates as a fixed window.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(ScopeQuery),
    request_body = AnalyticsQuery,
    responses((status = 200, description = "Exact Usage totals and a scoped page of one or two grouped dimensions.", body = UsageReport),
        (status = 503, description = "Read capacity is busy.", body = GatewayError,
            headers(("Retry-After" = u8, description = "Seconds to wait before retrying."))),
        (status = "default", response = super::RequestErrorResponse))
)]
pub(super) async fn query(
    State(state): State<AppState>,
    Extension(capacity): Extension<ReadCapacity>,
    caller: GatewayCaller,
    Query(scope): Query<ScopeQuery>,
    headers: HeaderMap,
    Json(body): Json<AnalyticsQuery>,
) -> ApiResult<Json<UsageReport>> {
    let access = access::resolve(&state, caller, scope, Permission::ReadUsage).await?;
    let requires_requests = body.classification.is_some();
    let denied = || ApiError::Forbidden("classification analytics requires requests:read".into());
    if requires_requests && !access.can_read_requests {
        return Err(denied());
    }
    let window = body.spec.validate(&access)?;
    let labels = body.classification.as_ref().map(AnalyticsClassification::labels).transpose()?;
    let classification = body.classification.as_ref().zip(labels.as_ref()).map(|(selection, labels)| UsageClassification {
        classifier: &selection.classifier, revision: selection.revision, labels,
    });
    let query = body.spec.request(window, body.after, body.limit);
    let result = usage::report_for(&state.pool, &capacity, &access, query, classification).await?;
    let current = ReadRecheck { state: &state, headers }.authorize(access.scope(), Permission::ReadUsage).await?;
    if requires_requests && !current.can_read_requests {
        return Err(denied());
    }
    Ok(Json(result.confirm_scope(&current)?))
}
