use axum::{
    extract::{Query, State},
    http::{header::AUTHORIZATION, HeaderMap},
    Extension, Json,
};
use chrono::{DateTime, Datelike, Days, Months, Utc};
use db_queries::{
    gateway_projects::{self, ProjectFilter, credential_budget::Credential},
    gateway_requests::{report_credential_usage, RequestScope},
};
use ids::{AccountId, ApiKeyId, GatewayPrincipalId, GatewayProjectId, GatewayProjectKeyId};
use serde::{Deserialize, Serialize};

use super::{
    access::{GatewayCaller, Permission, parse_id},
    credential_budgets::{self, BudgetDetails},
    read_capacity::{scope_read, ReadCapacity},
    usage::{ReportWindow, UsageMetrics},
};
use crate::{
    error::{ApiError, ApiResult},
    middleware::Caller,
    state::AppState,
};

#[derive(Clone, Copy, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
enum KeyKind {
    Account,
    Project,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct NoKeySelectors {}

#[derive(Serialize, utoipa::ToSchema)]
pub(super) struct CurrentKey {
    data: CurrentKeyData,
}

#[derive(Serialize, utoipa::ToSchema)]
struct CurrentKeyData {
    kind: KeyKind,
    credential_id: String,
    /// Stable service principal reference, or the credential ID for an account key.
    api_key_ref: String,
    #[schema(value_type = String)]
    account_id: AccountId,
    /// The bound project or the account's existing default project.
    #[schema(required = true, value_type = Option<String>)]
    project_id: Option<GatewayProjectId>,
    #[schema(required = true, value_type = Option<String>)]
    principal_id: Option<GatewayPrincipalId>,
    label: String,
    #[schema(required = true)]
    client_ref: Option<String>,
    scopes: Vec<String>,
    created_at: DateTime<Utc>,
    #[schema(required = true)]
    expires_at: Option<DateTime<Utc>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    monthly_usage: Option<KeyMonthUsage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    usage_windows: Option<KeyUsageWindows>,
    #[serde(skip_serializing_if = "Option::is_none")]
    budget: Option<BudgetDetails>,
}

#[derive(Serialize, utoipa::ToSchema)]
struct KeyMonthUsage {
    window: ReportWindow,
    as_of: DateTime<Utc>,
    currency: &'static str,
    totals: UsageMetrics,
}

#[derive(Serialize, utoipa::ToSchema)]
struct KeyUsageWindows {
    /// All windows use this one PostgreSQL observation time.
    as_of: DateTime<Utc>,
    currency: &'static str,
    daily: KeyPeriodUsage,
    weekly: KeyPeriodUsage,
    monthly: KeyPeriodUsage,
    lifetime: KeyPeriodUsage,
}

#[derive(Serialize, utoipa::ToSchema)]
struct KeyPeriodUsage {
    /// Inclusive start and exclusive end UTC dates. Lifetime has no calendar bounds.
    #[schema(required = true)]
    window: Option<ReportWindow>,
    totals: UsageMetrics,
    /// Recorded funding modes. Only present if a request has explicit funding evidence.
    #[serde(skip_serializing_if = "Option::is_none")]
    funding: Option<KeyFundingSummary>,
}

#[derive(Deserialize, Serialize, utoipa::ToSchema)]
struct KeyFundingSummary {
    #[serde(skip_serializing_if = "Option::is_none")]
    managed_credits: Option<KeyFundingUsage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    provider_account: Option<KeyFundingUsage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unclassified: Option<KeyFundingUsage>,
}

#[derive(Deserialize, Serialize, utoipa::ToSchema)]
struct KeyFundingUsage {
    requests: i64,
    /// Exact sum of stored estimates for these requests in USD nanodollars.
    estimated_usd_nanos: String,
}

#[utoipa::path(
    get, path = "/v1/key", operation_id = "getCurrentApiKey", tag = "api-keys",
    summary = "Inspect the authenticated API key",
    description = "Returns public-safe metadata and any configured budget for the authenticated key. Daily, weekly, monthly, and lifetime exact-credential usage and budget reservation totals require usage:read. This endpoint is private and cannot be cached.",
    security(("project_api_key" = []), ("api_key" = [])),
    responses(
        (status = 200, description = "Current API key metadata and, when authorized, usage totals.", body = CurrentKey),
        (status = 401, description = "An active API key is required.", body = crate::error::GatewayError),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn get(
    State(state): State<AppState>,
    Extension(capacity): Extension<ReadCapacity>,
    Query(_selectors): Query<NoKeySelectors>,
    headers: HeaderMap,
) -> ApiResult<Json<CurrentKey>> {
    let unavailable = || ApiError::Unauthorized("an active API key is required".into());
    if !headers.contains_key(AUTHORIZATION) && !headers.contains_key("x-api-key") {
        return Err(unavailable());
    }
    let key = metadata(&state, &headers).await?;
    let budget = key.budget(&state.pool, &capacity).await?;
    let usage = match key.usage_scope() {
        Some(scope) => Some(
            usage_windows(&state.pool, &capacity, scope, &key.credential_id).await?,
        ),
        None => None,
    };
    let mut current = metadata(&state, &headers).await?;
    if current.account_id != key.account_id
        || current.project_id != key.project_id
        || current.client_ref != key.client_ref
        || current.scopes != key.scopes
        || current.credential_id != key.credential_id
        || current.kind != key.kind
        || current.api_key_ref != key.api_key_ref
    {
        return Err(unavailable());
    }
    if let Some(usage) = usage.as_ref() {
        current.monthly_usage = Some(KeyMonthUsage {
            window: usage.monthly.window.clone().ok_or_else(invalid_usage)?,
            as_of: usage.as_of,
            currency: usage.currency,
            totals: usage.monthly.totals.clone(),
        });
    }
    current.usage_windows = usage;
    current.budget = budget;
    Ok(Json(CurrentKey { data: current }))
}

impl CurrentKeyData {
    async fn budget(&self, pool: &db::PgPool, reads: &ReadCapacity) -> ApiResult<Option<BudgetDetails>> {
        let include_usage = self.scopes.iter().any(|value| value == Permission::ReadUsage.as_str());
        match self.kind {
            KeyKind::Project => {
                let id = parse_id::<GatewayProjectKeyId>(&self.credential_id, "credential_id")?;
                let project = self.project_id.as_ref().ok_or_else(|| ApiError::Internal("missing key project".into()))?;
                credential_budgets::current(pool, reads, &self.account_id, Some(project), Credential::Project(project, &id), include_usage).await
            }
            KeyKind::Account => {
                let id = parse_id::<ApiKeyId>(&self.credential_id, "credential_id")?;
                credential_budgets::current(pool, reads, &self.account_id, self.project_id.as_ref(), Credential::Account(&id), include_usage).await
            }
        }
    }

    fn usage_scope(&self) -> Option<RequestScope<'_>> {
        if !self
            .scopes
            .iter()
            .any(|scope| scope == Permission::ReadUsage.as_str())
        {
            return None;
        }
        Some(RequestScope {
            account: &self.account_id,
            project: self.project_id.as_ref()?,
            client_ref: self.client_ref.as_deref(),
        })
    }
}

async fn metadata(state: &AppState, headers: &HeaderMap) -> ApiResult<CurrentKeyData> {
    match GatewayCaller::authenticate(headers, state).await? {
        GatewayCaller::Project(key) => Ok(CurrentKeyData {
            kind: KeyKind::Project,
            credential_id: key.key_id.as_str().to_owned(),
            api_key_ref: key.principal_id.as_str().to_owned(),
            account_id: key.account_id,
            project_id: Some(key.project_id),
            principal_id: Some(key.principal_id),
            label: key.label,
            client_ref: key.client_ref,
            scopes: key.scopes,
            created_at: key.created_at,
            expires_at: Some(key.expires_at),
            monthly_usage: None,
            usage_windows: None,
            budget: None,
        }),
        GatewayCaller::Account(Caller::ApiKey(key)) => {
            // Key introspection observes an existing default without provisioning a project.
            let project_id = scope_read(&state.pool, async |connection| {
                let filter = ProjectFilter {
                    default_only: true,
                    ..Default::default()
                };
                Ok(
                    gateway_projects::list_projects(connection, &key.account_id, filter)
                        .await?
                        .pop()
                        .map(|project| project.id),
                )
            })
            .await?;
            let scopes = [
                Permission::CancelRequests,
                Permission::ReadRequests,
                Permission::SubmitRequests,
                Permission::ReadUsage,
            ]
            .map(|scope| scope.as_str().to_owned())
            .to_vec();
            Ok(CurrentKeyData {
                kind: KeyKind::Account,
                credential_id: key.id.as_str().to_owned(),
                api_key_ref: key.id.as_str().to_owned(),
                account_id: key.account_id,
                project_id,
                principal_id: None,
                label: key.title,
                client_ref: None,
                scopes,
                created_at: key.created_at,
                expires_at: key.expires_at,
                monthly_usage: None,
                usage_windows: None,
                budget: None,
            })
        }
        GatewayCaller::Account(Caller::Session(_)) => Err(ApiError::Unauthorized(
            "an active API key is required".into(),
        )),
    }
}

async fn usage_windows(
    pool: &db::PgPool,
    capacity: &ReadCapacity,
    scope: RequestScope<'_>,
    credential_id: &str,
) -> ApiResult<KeyUsageWindows> {
    let mut rows = capacity
        .usage(pool, async |connection| {
            report_credential_usage(connection, scope, credential_id).await
        })
        .await?
        .into_iter();
    let as_of = rows
        .next()
        // The ordinary grand total provides the timestamp even when no receipts matched.
        .filter(|row| row.is_total)
        .ok_or_else(invalid_usage)?
        .observed_at;
    let today = as_of.date_naive();
    let week = today.checked_sub_days(Days::new(today.weekday().num_days_from_monday().into())).ok_or_else(invalid_usage)?;
    let month = today.with_day(1).ok_or_else(invalid_usage)?;
    let period = |window| KeyPeriodUsage { window, totals: UsageMetrics::empty(), funding: None };
    let mut result = KeyUsageWindows {
        as_of, currency: "USD",
        daily: period(Some(ReportWindow { from: today, to: today.succ_opt().ok_or_else(invalid_usage)? })),
        weekly: period(Some(ReportWindow { from: week, to: week.checked_add_days(Days::new(7)).ok_or_else(invalid_usage)? })),
        monthly: period(Some(ReportWindow { from: month, to: month.checked_add_months(Months::new(1)).ok_or_else(invalid_usage)? })),
        lifetime: period(None),
    };
    for mut row in rows {
        let window = match row.group_key.as_deref() {
            Some("daily") => &mut result.daily,
            Some("weekly") => &mut result.weekly,
            Some("monthly") => &mut result.monthly,
            Some("lifetime") => &mut result.lifetime,
            _ => return Err(invalid_usage()),
        };
        window.funding = row.funding.take().map(serde_json::from_value).transpose().map_err(|_| invalid_usage())?;
        window.totals = row.into();
    }
    Ok(result)
}

fn invalid_usage() -> ApiError {
    ApiError::Internal("could not read all credential usage windows".into())
}
