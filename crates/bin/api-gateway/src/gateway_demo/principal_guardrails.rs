use std::{collections::BTreeSet, sync::Arc};

use axum::{extract::{Extension, Path, Query, State}, Json};
use db_queries::{gateway_projects::principal_budget, gateway_requests::RequestScope};
use ids::{AccountId, GatewayPrincipalId, GatewayProjectId};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    access::{self, parse_id},
    catalog::{public_model_id, reserved_model_id, valid_identifier, Catalog, Offer, Provider},
    catalog_refresh::CatalogStore,
    data_handling::DataRequirements,
    projects::{managed_project, OrganizationQuery},
    routing_policy::{Policies, PolicySubject},
    routing_settings::{current, save_revision, PolicyAuditTarget},
};
use crate::{error::{ApiError, ApiResult}, middleware::AuthContext, state::AppState};

const MAX_CONFIGURED: usize = 256;
const MAX_MODELS: usize = 64;
const MAX_PROVIDERS: usize = 32;

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq, Serialize, ToSchema)]
#[serde(default, deny_unknown_fields)]
pub(super) struct Guardrail {
    /// Concrete catalog model IDs. An empty allowlist denies all models.
    #[serde(skip_serializing_if = "Option::is_none")]
    allowed_models: Option<BTreeSet<String>>,
    /// Provider IDs. An empty allowlist denies all providers.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) allowed_providers: Option<BTreeSet<Provider>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(super) data_requirements: Option<DataRequirements>,
}

impl Guardrail {
    pub(super) fn is_empty(&self) -> bool {
        self.allowed_models.is_none() && self.allowed_providers.is_none() && self.data_requirements.is_none()
    }

    pub(super) fn normalize(&mut self, catalog: &Catalog) -> ApiResult<()> {
        if self.allowed_models.as_ref().is_some_and(|models| {
            models.len() > MAX_MODELS || models.iter().any(|model| {
                reserved_model_id(model) || !valid_identifier(model) || catalog.resolve_model(model) != model
            })
        }) {
            return Err(ApiError::BadRequest("select up to 64 concrete model IDs".into()));
        }
        if self.allowed_providers.as_ref().is_some_and(|providers| providers.len() > MAX_PROVIDERS) {
            return Err(ApiError::BadRequest("select up to 32 provider IDs".into()));
        }
        if let Some(data) = &mut self.data_requirements {
            data.normalize().map_err(|message| ApiError::BadRequest(message.into()))?;
            if data.is_omitted() { self.data_requirements = None; }
        }
        Ok(())
    }

    pub(super) fn allows(&self, offer: &Offer) -> bool {
        self.allows_model(&offer.model)
            && self.allowed_providers.as_ref().is_none_or(|providers| providers.contains(&offer.provider))
    }

    pub(super) fn allows_model(&self, model: &str) -> bool {
        self.allowed_models.as_ref().is_none_or(|models| models.contains(public_model_id(model)))
    }
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct GuardrailUpdate {
    expected_revision: i32,
    /// Send an empty object to clear this principal's guardrail.
    guardrail: Guardrail,
}

#[derive(Serialize, ToSchema)]
pub(super) struct GuardrailView {
    #[schema(value_type = String)]
    principal_id: GatewayPrincipalId,
    /// Current project routing revision.
    revision: i32,
    guardrail: Guardrail,
    /// Assigned project guardrail, applied in addition to the direct guardrail.
    #[serde(skip_serializing_if = "Option::is_none")]
    assigned_guardrail: Option<String>,
    /// Policy-eligible concrete models in the current catalog.
    eligible_models: BTreeSet<String>,
    /// Providers with at least one policy-eligible offer in the current catalog.
    eligible_providers: BTreeSet<Provider>,
    effective_data_requirements: DataRequirements,
}

#[utoipa::path(
    get, path = "/v1/projects/{project}/service-principals/{principal}/guardrail",
    operation_id = "getServicePrincipalGuardrail", tag = "native",
    security(("session_cookie" = [])),
    params(("project" = String, Path), ("principal" = String, Path), ("account_id" = String, Query)),
    responses((status = 200, body = GuardrailView, description = "Principal guardrail and effective project eligibility."),
              (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn get(
    State(state): State<AppState>,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    auth: AuthContext,
    Path((project, principal)): Path<(String, String)>,
    Query(query): Query<OrganizationQuery>,
) -> ApiResult<Json<GuardrailView>> {
    let (account, project) = managed_project(&state, &auth, &query, &project).await?;
    let principal = parse_id(&principal, "principal_id")?;
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY").await?;
    if principal_budget::find(&mut *tx, &account, &project.id, &principal).await?.is_none() {
        return Err(missing());
    }
    let output = view(&mut tx, &catalog.current(), &account, &project.id, principal).await?;
    tx.commit().await?;
    access::recheck_browser_account_admin(&state.pool, &auth, &account).await?;
    Ok(Json(output))
}

#[utoipa::path(
    put, path = "/v1/projects/{project}/service-principals/{principal}/guardrail",
    operation_id = "setServicePrincipalGuardrail", tag = "native",
    security(("session_cookie" = [])),
    params(("project" = String, Path), ("principal" = String, Path), ("account_id" = String, Query)),
    request_body = GuardrailUpdate,
    responses((status = 200, body = GuardrailView, description = "Saved guardrail and effective project eligibility."),
              (status = 409, description = "The project routing revision changed."),
              (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn update(
    State(state): State<AppState>,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    auth: AuthContext,
    Path((project, principal)): Path<(String, String)>,
    Query(query): Query<OrganizationQuery>,
    Json(mut input): Json<GuardrailUpdate>,
) -> ApiResult<Json<GuardrailView>> {
    let (account, project) = managed_project(&state, &auth, &query, &project).await?;
    let principal = parse_id(&principal, "principal_id")?;
    let catalog = catalog.current();
    let clear_guardrail = input.guardrail.is_empty();
    input.guardrail.normalize(&catalog)?;
    let mut tx = state.pool.begin_with("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    access::lock_browser_account_write(&mut tx, &auth, &account).await?;
    let mut prior = current(&mut *tx, &account, Some(&project.id)).await?;
    let active = principal_budget::find(&mut *tx, &account, &project.id, &principal).await?.is_some();
    if !active && !(input.guardrail.is_empty() && prior.policy.principal_guardrails.contains_key(&principal)) {
        return Err(missing());
    }
    if prior.revision != input.expected_revision {
        return Err(ApiError::Conflict("routing policy changed; reload the guardrail".into()));
    }
    let guards = &mut prior.policy.principal_guardrails;
    if !clear_guardrail {
        DataRequirements::retain_privacy_requirements(&mut input.guardrail.data_requirements,
            guards.get(&principal).and_then(|guard| guard.data_requirements.as_ref()));
    }
    let changed = if input.guardrail.is_empty() {
        guards.remove(&principal).is_some()
    } else if guards.get(&principal) == Some(&input.guardrail) {
        false
    } else {
        if !guards.contains_key(&principal) && guards.len() >= MAX_CONFIGURED {
            return Err(ApiError::BadRequest("this project has 256 service principal guardrails".into()));
        }
        guards.insert(principal.clone(), input.guardrail);
        true
    };
    if changed {
        let policy = std::mem::take(&mut prior.policy);
        let next = prior.next(policy)?;
        save_revision(&mut tx, &auth, &account, Some(&project.id), &next, Some(PolicyAuditTarget::Principal(&principal))).await?;
    }
    let output = view(&mut tx, &catalog, &account, &project.id, principal).await?;
    access::lock_browser_account_admin(&mut tx, &auth, &account).await?;
    tx.commit().await?;
    Ok(Json(output))
}

async fn view(
    conn: &mut sqlx::PgConnection,
    catalog: &Catalog,
    account: &AccountId,
    project: &GatewayProjectId,
    principal: GatewayPrincipalId,
) -> ApiResult<GuardrailView> {
    let scope = RequestScope { account, project, client_ref: None };
    let policies = Policies::load(conn, scope).await?.with_recorded_subject(PolicySubject::principal(&principal));
    let guardrail = policies.project.policy.principal_guardrails.get(&principal).cloned().unwrap_or_default();
    let assigned_guardrail = policies.project.policy.project_guardrails.assignment(&principal).map(str::to_owned);
    let requirements = policies.data_requirements_in_cell(catalog, None);
    let mut eligible_models = BTreeSet::new();
    let mut eligible_providers = BTreeSet::new();
    for offer in catalog.offers.iter().filter(|offer| {
        policies.allows_offer(catalog, offer, scope) && requirements.mismatch(offer.data_handling.as_ref()).is_none()
    }) {
        eligible_models.insert(public_model_id(&offer.model).to_owned());
        eligible_providers.insert(offer.provider.clone());
    }
    Ok(GuardrailView {
        principal_id: principal,
        revision: policies.project.revision,
        guardrail,
        assigned_guardrail,
        eligible_models,
        eligible_providers,
        effective_data_requirements: requirements,
    })
}

fn missing() -> ApiError {
    ApiError::NotFound("active service principal not found".into())
}
