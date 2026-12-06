use std::sync::Arc;

use axum::{
    extract::{Query, State},
    http::HeaderMap,
    Extension, Json,
};
use db_queries::{
    gateway_requests::{
        active_requests::{self, ActiveRequests},
        monthly_budget::{self, MonthlyBudget},
        RequestScope,
    },
    gateway_projects::principal_budget::BudgetPeriod,
    gateway_routing_policies as storage,
};
use enums::{AuditEvent, MemberRole};
use ids::{AccountId, GatewayPrincipalId, GatewayProjectId, GatewayProjectKeyId};
use serde::{Deserialize, Serialize};

use super::{
    access::{self, Access, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
    availability::{AvailabilityInput, RouteAvailability},
    catalog::{public_model_id, ModelQuote},
    catalog_refresh::CatalogStore,
    projects::{self, OrganizationQuery},
    providers::ProviderRuntime,
    quote::{Quote, QuoteInput, QuoteTarget},
    quote_seals::QuoteSeals,
    read_capacity::ReadCapacity,
    route_performance,
    routing_policy::{Policies, Policy, Revision},
};
use crate::{
    authz::require_account_role,
    error::{ApiError, ApiResult},
    middleware::AuthContext,
    state::AppState,
};

#[derive(Deserialize, utoipa::IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub struct QuoteScopeQuery {
    /// Account ID for session callers. A bearer key already carries its account.
    account_id: Option<String>,
    /// Project ID. Sessions without this value use their account's default project.
    project_id: Option<String>,
    /// Client reference for this quote. Use the same reference when submitting.
    client_ref: Option<String>,
    /// Exact gateway offer to quote for this model.
    pinned_offer_id: Option<String>,
}

impl QuoteScopeQuery {
    async fn resolve(&self, state: &AppState, caller: GatewayCaller) -> ApiResult<Access> {
        let scope = ScopeQuery {
            account_id: self.account_id.clone(),
            project_id: self.project_id.clone(),
        };
        access::resolve(state, caller, scope, Permission::SubmitRequests).await
    }
}

#[utoipa::path(
    post, path = "/v1/quotes/scoped", operation_id = "quoteProjectRequest", tag = "native",
    summary = "Quote within a project",
    description = "Applies project and organization routing policy. A project key requires requests:submit. The signed quote expires after five minutes or sooner if a candidate rate expires. No provider work is started.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(QuoteScopeQuery),
    request_body = QuoteInput,
    responses(
        (status = 200, description = "Project quote and routing evidence.", body = Quote),
        (status = 503, description = "Routing evidence is busy. Retry the same quote.", body = crate::error::GatewayError,
            headers(("Retry-After" = u32, description = "Seconds to wait before retrying."))),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub async fn scoped_quote(
    State(state): State<AppState>,
    Extension(seals): Extension<Arc<QuoteSeals>>,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    Extension(providers): Extension<Option<Arc<ProviderRuntime>>>,
    Extension(reads): Extension<ReadCapacity>,
    caller: GatewayCaller,
    Query(query): Query<QuoteScopeQuery>,
    headers: HeaderMap,
    Json(mut input): Json<QuoteInput>,
) -> ApiResult<Json<Quote>> {
    let access = query.resolve(&state, caller).await?;
    if input.offer_thresholds.is_some() {
        route_performance::require_evidence_access(access.can_read_requests)?;
    }
    let scope = access.for_client(query.client_ref.as_deref())?;
    let catalog = catalog.current();
    let target = query.pinned_offer_id.as_deref().map_or(QuoteTarget::Any, QuoteTarget::Offer);
    let mut quote = reads.routing(&state.pool, async |connection| {
        super::operation_assets::verify_in(&mut *connection, scope, &access, input.operation.as_mut()).await?;
        super::chat_input::validate_scoped_asset_quote(&input, providers.as_deref())?;
        let policies = Policies::load_for(&mut *connection, scope, &access).await?;
        let availability = RouteAvailability::load(&mut *connection, AvailabilityInput {
            scope, catalog: &catalog, providers: providers.as_deref(), quote: &input, policies: &policies,
        }).await?;
        let quote = catalog.scoped_quote(input, scope, &policies, &availability, target)?;
        route_performance::for_comparison(
            &mut *connection, scope, &catalog, providers.as_deref(), quote, access.can_read_requests,
        ).await
    }).await?;
    quote.include_model_rating(&state.pool, &catalog).await;
    seals.seal(&mut quote, scope)?;
    route_performance::apply_visibility(&access, &mut quote);
    super::cost_reconciliation::rate_verification::annotate(
        &state.pool, scope.account.as_str(), &catalog, providers.as_deref(), &mut quote,
    ).await;
    ReadRecheck { state: &state, headers }.confirm_quote(scope, access.can_read_requests).await?;
    Ok(Json(quote))
}

pub async fn get(
    State(state): State<AppState>,
    auth: AuthContext,
    Query(query): Query<ScopeQuery>,
) -> ApiResult<Json<PolicyView>> {
    let (account, project) = managed_target(&state, &auth, query).await?;
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY").await?;
    let revision = current(&mut *tx, &account, project.as_ref()).await?;
    let report = view(&mut tx, &account, project.as_ref(), revision).await?;
    tx.commit().await?;
    access::recheck_browser_account_admin(&state.pool, &auth, &account).await?;
    Ok(Json(report))
}

#[derive(Serialize)]
pub struct PolicyView {
    #[serde(flatten)]
    revision: Revision,
    #[serde(skip_serializing_if = "Option::is_none")]
    monthly_budget: Option<MonthlyBudget>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    budget_windows: Vec<BudgetWindow>,
    #[serde(skip_serializing_if = "Option::is_none")]
    active_requests: Option<ActiveRequests>,
}

#[derive(Serialize)]
struct BudgetWindow {
    period: BudgetPeriod,
    limit_usd_nanos: i64,
    reserved_usd_nanos: String,
    resets_at: Option<chrono::DateTime<chrono::Utc>>,
}

async fn view(
    conn: &mut sqlx::PgConnection,
    account: &AccountId,
    project: Option<&GatewayProjectId>,
    mut revision: Revision,
) -> ApiResult<PolicyView> {
    let limits = revision.policy.scope_budgets();
    let monthly_budget = match limits.monthly {
        Some(limit) => Some(monthly_budget::usage(&mut *conn, account, project, None, Some(limit)).await?),
        None => None,
    };
    let mut budget_windows = Vec::new();
    for (period, limit) in limits.periodic() {
        let usage = monthly_budget::scope_usage(&mut *conn, account, project, limit, period).await?;
        budget_windows.push(BudgetWindow {
            period, limit_usd_nanos: limit, reserved_usd_nanos: usage.reserved_usd_nanos, resets_at: usage.resets_at,
        });
    }
    let active_requests = if revision.policy.active_request_limits.is_empty() {
        None
    } else {
        Some(active_requests::usage(&mut *conn, account, project).await?)
    };
    // Service principal rules are edited and read through their scoped management route.
    revision.policy.principal_guardrails.clear();
    revision.policy.project_guardrails = Default::default();
    Ok(PolicyView { revision, monthly_budget, budget_windows, active_requests })
}

#[utoipa::path(
    post, path = "/v1/catalog/quotes/scoped", operation_id = "quoteProjectModel", tag = "catalog",
    summary = "Quote a named model within a project",
    description = "Applies project policy and connection availability. A project key requires requests:submit. Use /v1/quotes/scoped for automatic model selection or pinned offers.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(ScopeQuery, ("client_ref" = Option<String>, Query, description = "Use the same client reference when submitting.")),
    request_body = QuoteInput,
    responses(
        (status = 200, description = "Signed model quote without provider and offer IDs on candidates.", body = ModelQuote),
        (status = 503, description = "Routing evidence is busy. Retry the same quote.", body = crate::error::GatewayError,
            headers(("Retry-After" = u32, description = "Seconds to wait before retrying."))),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn scoped_model_quote(
    State(state): State<AppState>,
    Extension(seals): Extension<Arc<QuoteSeals>>,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    Extension(providers): Extension<Option<Arc<ProviderRuntime>>>,
    Extension(reads): Extension<ReadCapacity>,
    caller: GatewayCaller,
    Query(query): Query<QuoteScopeQuery>,
    headers: HeaderMap,
    Json(mut input): Json<QuoteInput>,
) -> ApiResult<Json<ModelQuote>> {
    if input.is_auto() {
        return Err(ApiError::BadRequest("use /v1/quotes/scoped for automatic model selection".into()));
    }
    if query.pinned_offer_id.is_some() {
        return Err(ApiError::BadRequest("offer pins require /v1/quotes/scoped".into()));
    }
    if !input.fallback_offer_ids.is_empty() {
        return Err(ApiError::BadRequest("fallback offers require /v1/quotes/scoped".into()));
    }
    if input.offer_thresholds.is_some() {
        return Err(ApiError::BadRequest("offer thresholds require /v1/quotes/scoped".into()));
    }
    input.provider = None;
    input.model = public_model_id(&input.model).to_owned();
    let access = query.resolve(&state, caller).await?;
    let scope = access.for_client(query.client_ref.as_deref())?;
    let catalog = catalog.current();
    let mut quote = reads.routing(&state.pool, async |connection| {
        super::operation_assets::verify_in(&mut *connection, scope, &access, input.operation.as_mut()).await?;
        super::chat_input::validate_scoped_asset_quote(&input, providers.as_deref())?;
        let policies = Policies::load_for(&mut *connection, scope, &access).await?;
        let availability = RouteAvailability::load(&mut *connection, AvailabilityInput {
            scope, catalog: &catalog, providers: providers.as_deref(), quote: &input, policies: &policies,
        }).await?;
        let quote = catalog.scoped_quote(input, scope, &policies, &availability, QuoteTarget::Any)?;
        route_performance::for_comparison(
            &mut *connection, scope, &catalog, providers.as_deref(), quote, access.can_read_requests,
        ).await
    }).await?;
    quote.include_model_rating(&state.pool, &catalog).await;
    seals.seal(&mut quote, scope)?;
    route_performance::apply_visibility(&access, &mut quote);
    super::cost_reconciliation::rate_verification::annotate(
        &state.pool, scope.account.as_str(), &catalog, providers.as_deref(), &mut quote,
    ).await;
    ReadRecheck { state: &state, headers }.confirm_quote(scope, access.can_read_requests).await?;
    Ok(Json(catalog.model_quote(quote)))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PolicyUpdate {
    expected_revision: i32,
    policy: Policy,
}

pub async fn update(
    State(state): State<AppState>,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    auth: AuthContext,
    Query(query): Query<ScopeQuery>,
    Json(mut update): Json<PolicyUpdate>,
) -> ApiResult<Json<PolicyView>> {
    let (account, project) = managed_target(&state, &auth, query).await?;
    update.policy.validate_layer(project.is_some())?;
    update.policy.validate(&catalog.current())?;
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    access::lock_browser_account_write(&mut tx, &auth, &account).await?;
    let prior = current(&mut *tx, &account, project.as_ref()).await?;
    if prior.revision != update.expected_revision {
        return Err(ApiError::Conflict(
            "routing policy changed; reload its current revision".into(),
        ));
    }
    update.policy.keep_managed_fields(&prior.policy);
    let next = prior.next(update.policy)?;
    save_revision(&mut tx, &auth, &account, project.as_ref(), &next, None).await?;
    let report = view(&mut tx, &account, project.as_ref(), next).await?;
    access::lock_browser_account_admin(&mut tx, &auth, &account).await?;
    tx.commit().await?;
    Ok(Json(report))
}

pub(super) enum PolicyAuditTarget<'a> {
    Principal(&'a GatewayPrincipalId),
    Credential(&'a GatewayProjectKeyId),
}

/// Append the revision and its audit record under the account write lock.
pub(super) async fn save_revision(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    auth: &AuthContext,
    account: &AccountId,
    project: Option<&GatewayProjectId>,
    next: &Revision,
    target: Option<PolicyAuditTarget<'_>>,
) -> ApiResult<()> {
    let encoded = serde_json::to_value(&next.policy)
        .map_err(|_| ApiError::Internal("could not encode routing policy".into()))?;
    storage::insert(
        &mut **tx,
        account,
        project,
        next.revision,
        &encoded,
        &auth.user.id,
    )
    .await?;
    let (target_type, target_id) = match target {
        Some(PolicyAuditTarget::Principal(id)) => ("gateway_service_principal", id.as_str()),
        Some(PolicyAuditTarget::Credential(id)) => ("gateway_project_key", id.as_str()),
        None => ("gateway_routing_policy", project.map_or(account.as_str(), GatewayProjectId::as_str)),
    };
    projects::audit(
        tx,
        account,
        &auth.user.id,
        AuditEvent::GatewayRoutingPolicyChanged,
        target_type,
        target_id,
    )
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "snake_case")]
enum Layer {
    Organization,
    Project,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct DraftPreview {
    layer: Layer,
    policy: Policy,
    input: QuoteInput,
}

pub async fn preview(
    State(state): State<AppState>,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    Extension(providers): Extension<Option<Arc<ProviderRuntime>>>,
    Extension(reads): Extension<ReadCapacity>,
    auth: AuthContext,
    Query(query): Query<ScopeQuery>,
    Json(mut draft): Json<DraftPreview>,
) -> ApiResult<Json<Quote>> {
    let (account, project) = managed_target(&state, &auth, query).await?;
    let project = project.ok_or_else(|| ApiError::BadRequest("project_id is required".into()))?;
    let catalog = catalog.current();
    draft.policy.validate_layer(matches!(draft.layer, Layer::Project))?;
    draft.policy.validate(&catalog)?;
    let scope = RequestScope {
        account: &account,
        project: &project,
        client_ref: None,
    };
    let mut quote = reads.routing(&state.pool, async |connection| {
        let mut policies = Policies::load(&mut *connection, scope).await?;
        let proposed = match draft.layer {
            Layer::Organization => &mut policies.organization,
            Layer::Project => &mut policies.project,
        };
        draft.policy.keep_managed_fields(&proposed.policy);
        *proposed = proposed.next(draft.policy)?;
        let availability = RouteAvailability::load(&mut *connection, AvailabilityInput {
            scope, catalog: &catalog, providers: providers.as_deref(), quote: &draft.input, policies: &policies,
        }).await?;
        let quote = catalog.scoped_quote(draft.input, scope, &policies, &availability, QuoteTarget::Any)?;
        route_performance::rank(&mut *connection, scope, &catalog, providers.as_deref(), quote).await
    }).await?;
    quote.include_model_rating(&state.pool, &catalog).await;
    access::recheck_browser_account_admin(&state.pool, &auth, &account).await?;
    Ok(Json(quote.into_preview()))
}

pub(super) async fn current<'e>(
    exec: impl sqlx::PgExecutor<'e>,
    account: &AccountId,
    project: Option<&GatewayProjectId>,
) -> ApiResult<Revision> {
    storage::current(exec, account, project)
        .await?
        .into_iter()
        .find(|row| row.project_id.is_some() == project.is_some())
        .map(Revision::from_row)
        .transpose()
        .map(Option::unwrap_or_default)
}

pub(super) async fn managed_target(
    state: &AppState,
    auth: &AuthContext,
    query: ScopeQuery,
) -> ApiResult<(AccountId, Option<GatewayProjectId>)> {
    let account = query
        .account_id
        .ok_or_else(|| ApiError::BadRequest("account_id is required".into()))?;
    let organization = OrganizationQuery::new(account);
    if let Some(project_id) = query.project_id {
        let (account, project) =
            projects::managed_project(state, auth, &organization, &project_id).await?;
        return Ok((account, Some(project.id)));
    }
    let account = organization.account()?;
    require_account_role(&state.pool, &auth.user.id, &account, MemberRole::ADMINS).await?;
    Ok((account, None))
}
