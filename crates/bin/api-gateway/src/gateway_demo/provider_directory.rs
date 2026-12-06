use std::sync::Arc;

use axum::{extract::{Extension, Query, State}, http::HeaderMap, Json};
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    access::{self, GatewayCaller, Permission, ScopeQuery},
    catalog::{public_model_id, Adapter, Provider},
    catalog_refresh::CatalogStore,
    data_handling::{AssuranceStatus, DataHandling, DataMismatch, DataRequirements, RetentionTier},
    routing_policy::Policies,
    service_tier::ServiceTier,
};
use crate::{error::ApiResult, state::AppState};

#[derive(Serialize, ToSchema)]
pub(super) struct ProviderDirectory {
    account_id: String,
    project_id: String,
    #[schema(required = true)]
    client_ref: Option<String>,
    catalog_revision: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    cell_processing_regions: Option<Vec<String>>,
    data_requirements: DataRequirements,
    offers: Vec<DirectoryOffer>,
}

#[derive(Serialize, ToSchema)]
struct DirectoryOffer {
    offer_id: String,
    model: String,
    provider: Provider,
    adapter: Adapter,
    service_tier: ServiceTier,
    consumer_funding_required: bool,
    /// Configured declarations for this upstream offer. Omitted values are unknown.
    #[serde(skip_serializing_if = "Option::is_none")]
    data_handling: Option<DataHandling>,
    retention_tier: RetentionTier,
    assurance_status: AssuranceStatus,
    data_policy: DataPolicy,
}

#[derive(Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum DataPolicy {
    NoRequirements,
    MeetsRequirements,
    RegionUnmet,
    RetentionUnmet,
    RetentionPurposeUnmet,
    TrainingUnmet,
    AssuranceUnmet,
}

impl DataPolicy {
    fn evaluate(requirements: &DataRequirements, data: Option<&DataHandling>, date: chrono::NaiveDate) -> Self {
        match requirements.mismatch_at(data, date) {
            Some(DataMismatch::Region) => Self::RegionUnmet,
            Some(DataMismatch::Retention) => Self::RetentionUnmet,
            Some(DataMismatch::RetentionPurpose) => Self::RetentionPurposeUnmet,
            Some(DataMismatch::Training) => Self::TrainingUnmet,
            Some(DataMismatch::Assurance) => Self::AssuranceUnmet,
            None if requirements.is_empty() => Self::NoRequirements,
            None => Self::MeetsRequirements,
        }
    }
}

#[derive(Deserialize, utoipa::IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct DirectoryQuery {
    account_id: Option<String>,
    project_id: Option<String>,
    /// Exact reviewed offer tier.
    retention_tier: Option<RetentionTier>,
}

#[utoipa::path(
    get, path = "/v1/catalog/providers/scoped", operation_id = "listProjectProviderDirectory", tag = "catalog",
    summary = "Inspect project-visible provider data handling",
    description = "Lists catalog declarations and dated operator reviews for exact upstream offers visible in the authorized project. Data policy status evaluates region, duration, purpose, training-use, and current assurance requirements. Use a scoped quote for workload eligibility and availability.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(DirectoryQuery),
    responses((status = 200, description = "One project-scoped catalog snapshot of provider offers.", body = ProviderDirectory),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn get(
    State(state): State<AppState>,
    Extension(store): Extension<Arc<CatalogStore>>,
    caller: GatewayCaller,
    Query(query): Query<DirectoryQuery>,
    headers: HeaderMap,
) -> ApiResult<Json<ProviderDirectory>> {
    let scope = ScopeQuery { account_id: query.account_id, project_id: query.project_id };
    let access = access::resolve(&state, caller, scope, Permission::SubmitRequests).await?;
    let scope = access.scope();
    let policies = super::scope_read(&state.pool, async |conn| {
        Policies::load_for(conn, scope, &access).await
    }).await?;
    let catalog = store.current();
    let now = chrono::Utc::now();
    let data_requirements = policies.data_requirements_in_cell(&catalog, None);
    let mut offers: Vec<_> = catalog.offers.iter()
        .filter(|offer| !catalog.model_retired(&offer.model, now) && policies.discoverable_offer(&catalog, offer, scope))
        .filter_map(|offer| {
            let retention_tier = RetentionTier::from_declaration(offer.data_handling.as_ref());
            if query.retention_tier.is_some_and(|tier| tier != retention_tier) {
                return None;
            }
            Some(DirectoryOffer {
                offer_id: offer.id.clone(),
                model: public_model_id(&offer.model).to_owned(),
                provider: offer.provider.clone(),
                adapter: offer.adapter,
                service_tier: offer.service_tier,
                consumer_funding_required: super::consumer_funding::is_reserved_offer(&catalog, offer),
                data_handling: offer.data_handling.clone(),
                retention_tier,
                assurance_status: AssuranceStatus::at(offer.data_handling.as_ref(), now.date_naive()),
                data_policy: DataPolicy::evaluate(&data_requirements, offer.data_handling.as_ref(), now.date_naive()),
            })
        })
        .collect();
    offers.sort_unstable_by(|a, b| (&a.provider, &a.model, &a.offer_id).cmp(&(&b.provider, &b.model, &b.offer_id)));
    access::ReadRecheck { state: &state, headers }.confirm(scope, Permission::SubmitRequests).await?;
    Ok(Json(ProviderDirectory {
        account_id: scope.account.to_string(),
        project_id: scope.project.to_string(),
        client_ref: scope.client_ref.map(str::to_owned),
        catalog_revision: catalog.revision.clone(),
        cell_processing_regions: catalog.cell_processing_regions.clone(),
        data_requirements,
        offers,
    }))
}
