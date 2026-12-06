use std::{collections::BTreeSet, sync::Arc};

use anyhow::ensure;
use axum::{extract::{Query, State}, http::HeaderMap, Extension, Json};
use chrono::{DateTime, Utc};
use db_queries::gateway_requests::RequestScope;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{
    access::{self, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
    catalog::{public_model_id, Catalog, Offer, MAX_OFFERS},
    catalog_refresh::CatalogStore,
    routing_policy::Policies,
};
use crate::{error::ApiResult, state::AppState};

pub(super) mod impact;

#[derive(Clone, Default, Deserialize, Serialize)]
#[serde(transparent)]
pub(super) struct Schedule(Vec<Retirement>);

#[derive(Clone, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Retirement {
    model: String,
    retire_at: DateTime<Utc>,
    #[serde(skip_serializing_if = "Option::is_none")]
    replacement_model: Option<String>,
}

impl Schedule {
    pub(super) fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(super) fn validate(&mut self, offers: &[Offer]) -> anyhow::Result<()> {
        ensure!(self.0.len() <= MAX_OFFERS, "model_retirements accepts up to {MAX_OFFERS} models");
        let models: BTreeSet<_> = offers.iter().map(|offer| public_model_id(&offer.model)).collect();
        self.0.sort_unstable_by(|a, b| a.model.cmp(&b.model));
        ensure!(self.0.windows(2).all(|pair| pair[0].model != pair[1].model),
            "model_retirements must name distinct models");
        for row in &self.0 {
            ensure!(models.contains(row.model.as_str()),
                "model_retirements entry {} must name a concrete catalog model", row.model);
            if let Some(replacement) = &row.replacement_model {
                ensure!(*replacement != row.model && models.contains(replacement.as_str()),
                    "replacement for {} must name a different concrete catalog model", row.model);
                ensure!(self.deadline(replacement).is_none_or(|at| at > row.retire_at),
                    "replacement for {} must retire after the model it replaces", row.model);
            }
        }
        Ok(())
    }

    pub(super) fn deadline(&self, model: &str) -> Option<DateTime<Utc>> {
        self.0.binary_search_by(|row| row.model.as_str().cmp(model)).ok().map(|index| self.0[index].retire_at)
    }
}

#[derive(Serialize, ToSchema)]
struct ModelRetirement {
    model: String,
    retire_at: DateTime<Utc>,
    retired: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    replacement_model: Option<String>,
    /// Current release aliases pointing to this concrete model.
    aliases: Vec<String>,
}

#[derive(Serialize, ToSchema)]
pub(super) struct RetirementSchedule {
    catalog_revision: String,
    checked_at: DateTime<Utc>,
    retirements: Vec<ModelRetirement>,
}

impl Catalog {
    pub(super) fn model_expiration(&self, model: &str) -> Option<DateTime<Utc>> {
        self.model_retirements.deadline(self.resolve_model(model))
    }

    pub(super) fn model_retired(&self, model: &str, now: DateTime<Utc>) -> bool {
        self.model_expiration(model).is_some_and(|deadline| now >= deadline)
    }

    fn retirement_schedule(&self, scope: Option<(&Policies, RequestScope<'_>)>, now: DateTime<Utc>) -> RetirementSchedule {
        let requirements = scope.map(|(policies, _)| policies.data_requirements(None));
        let visible: BTreeSet<_> = self.offers.iter()
            .filter(|offer| self.model_offer_visible(offer, scope)
                && !super::consumer_funding::is_reserved_offer(self, offer)
                && requirements.as_ref().is_none_or(|rules| {
                    rules.mismatch(offer.data_handling.as_ref()).is_none()
                }))
            .map(|offer| public_model_id(&offer.model)).collect();
        let mut retirements: Vec<_> = self.model_retirements.0.iter()
            .filter(|row| visible.contains(row.model.as_str()))
            .map(|row| ModelRetirement {
                model: row.model.clone(),
                retire_at: row.retire_at,
                retired: now >= row.retire_at,
                replacement_model: row.replacement_model.as_ref().filter(|id| {
                    visible.contains(id.as_str()) && !self.model_retired(id, now)
                }).cloned(),
                aliases: self.model_aliases.for_model(&row.model).map(str::to_owned).collect(),
            }).collect();
        retirements.sort_unstable_by(|a, b| (a.retire_at, &a.model).cmp(&(b.retire_at, &b.model)));
        RetirementSchedule { catalog_revision: self.revision.clone(), checked_at: now, retirements }
    }
}

#[utoipa::path(
    get, path = "/v1/catalog/retirements", operation_id = "listPublicModelRetirements", tag = "catalog",
    responses((status = 200, description = "Public models with a scheduled or elapsed retirement.", body = RetirementSchedule)),
)]
pub(super) async fn public(Extension(store): Extension<Arc<CatalogStore>>) -> Json<RetirementSchedule> {
    Json(store.current().retirement_schedule(None, Utc::now()))
}

#[utoipa::path(
    get, path = "/v1/catalog/retirements/scoped", operation_id = "listProjectModelRetirements", tag = "catalog",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(ScopeQuery),
    responses(
        (status = 200, description = "Project-visible models with a scheduled or elapsed retirement.", body = RetirementSchedule),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn scoped(
    State(state): State<AppState>,
    Extension(store): Extension<Arc<CatalogStore>>,
    caller: GatewayCaller,
    Query(query): Query<ScopeQuery>,
    headers: HeaderMap,
) -> ApiResult<Json<RetirementSchedule>> {
    let access = access::resolve(&state, caller, query, Permission::SubmitRequests).await?;
    let scope = access.scope();
    let schedule = super::scope_read(&state.pool, async |conn| {
        let policies = Policies::load_for(conn, scope, &access).await?;
        Ok(store.current().retirement_schedule(Some((&policies, scope)), Utc::now()))
    }).await?;
    ReadRecheck { state: &state, headers }.confirm(scope, Permission::SubmitRequests).await?;
    Ok(Json(schedule))
}

#[cfg(test)]
mod tests {
    use serde_json::{json, Value};

    use super::*;

    fn catalog(retirements: Value) -> anyhow::Result<Catalog> {
        let offer = |id: &str| json!({
            "id": id, "provider": "self_hosted", "model": id, "adapter": "mock", "mock_latency_ms": 100,
            "pricing": {"kind": "text", "usd_nanos_per_1000_input_tokens": 0, "usd_nanos_per_1000_output_tokens": 0},
        });
        Catalog::parse(&serde_json::to_vec(&json!({
            "version": 1, "offers": [offer("earlier"), offer("later")],
            "model_aliases": {"stable": "earlier"}, "model_retirements": retirements,
        }))?)
    }

    #[test]
    fn deadlines_are_exact_and_declarations_are_order_independent() {
        let early = json!({"model": "earlier", "retire_at": "2027-01-01T03:00:00+03:00", "replacement_model": "later"});
        let late = json!({"model": "later", "retire_at": "2027-02-01T00:00:00Z"});
        let first = catalog(json!([early, late])).unwrap();
        let second = catalog(json!([late, early])).unwrap();
        assert_eq!(first.revision, second.revision);
        let cutoff = "2027-01-01T00:00:00Z".parse::<DateTime<Utc>>().unwrap();
        assert_eq!(first.model_expiration("stable"), Some(cutoff));
        assert!(!first.model_retired("stable", cutoff - chrono::TimeDelta::nanoseconds(1)));
        assert!(first.model_retired("stable", cutoff));
        assert!(!first.model_retired("later", cutoff));
    }

    #[test]
    fn rejects_ambiguous_or_invalid_retirement_plans() {
        let early = json!({"model": "earlier", "retire_at": "2027-01-01T00:00:00Z", "replacement_model": "later"});
        for declaration in [
            json!([early, early]),
            json!([{"model": "stable", "retire_at": "2027-01-01T00:00:00Z"}]),
            json!([{"model": "earlier", "retire_at": "2027-01-01T00:00:00Z", "replacement_model": "unknown"}]),
            json!([{"model": "earlier", "retire_at": "2027-01-01T00:00:00Z", "replacement_model": "earlier"}]),
            json!([early, {"model": "later", "retire_at": "2027-01-01T00:00:00Z"}]),
        ] {
            assert!(catalog(declaration).is_err());
        }
    }
}
