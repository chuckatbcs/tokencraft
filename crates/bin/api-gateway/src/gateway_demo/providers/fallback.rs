use chrono::Utc;
use serde_json::{Map, Value};
use db_queries::{
    gateway_requests::{offer_fallback, ClaimedProviderRun, RequestScope},
    gateway_routing_policies,
};
use sqlx::Acquire;

use super::ProviderRuntime;
use crate::{
    error::{ApiError, ApiResult},
    gateway_demo::{
        availability::{AvailabilityInput, RouteAvailability},
        catalog::{digest, Catalog, Offer},
        quote::{Candidate, Quote, QuoteInput, QuoteTarget, Reason},
        service_tier::ServiceTier,
        request_capacity,
        route_performance,
        routing_policy::{Policies, PolicySubject},
    },
};

fn restore_admitted_inputs(recorded: &mut Quote, runtime: &ProviderRuntime, run: &ClaimedProviderRun) -> bool {
    let Some(operation) = recorded.input.operation.as_mut().filter(|operation| !operation.assets.is_empty()) else {
        return true;
    };
    let Some(inputs) = super::connector::verified_inputs(&runtime.payloads, run)
        .filter(|inputs| inputs.len() == operation.assets.len()) else { return false };
    operation.verified_inputs = inputs;
    true
}

fn binding_digest<'a>(runtime: &'a ProviderRuntime, offer: &Offer) -> Option<&'a str> {
    runtime.queue_offer_binding(offer).or_else(|| runtime.chat_offer(offer).map(|(_, digest)| digest))
}

fn current_estimate(recorded: &Quote, offer: &Offer, current: &Candidate) -> Option<i64> {
    if recorded.performance_sort() == Some(crate::gateway_demo::chat::provider_routing::Sort::EffectiveCost) {
        let pricing = route_performance::effective_cost::worst_case_pricing(offer)?;
        if recorded.provider_routing.as_ref().and_then(|routing| routing.max_price()).is_some_and(|limit| !limit.allows(&pricing)) {
            return None;
        }
        route_performance::effective_cost::worst_case(offer, &recorded.input.workload)
    } else {
        current.estimated_usd_nanos
    }
}

fn target_fingerprint(runtime: &ProviderRuntime, offer: &Offer) -> Option<String> {
    let identity = ("approved_fallback_v1", offer.id.as_str(), offer.provider.as_str(), offer.adapter.as_str(),
        binding_digest(runtime, offer)?, offer.upstream_model.as_deref()?);
    let material = if offer.service_tier.is_default() {
        serde_json::to_vec(&identity)
    } else {
        serde_json::to_vec(&(identity, offer.service_tier))
    };
    material.ok().map(digest)
}

pub(in crate::gateway_demo) fn approved_targets(
    catalog: &Catalog,
    runtime: Option<&ProviderRuntime>,
    ids: &[String],
    tier: ServiceTier,
) -> ApiResult<Option<Value>> {
    if ids.is_empty() {
        return Ok(None);
    }
    let runtime = runtime.ok_or(ApiError::QuoteStale)?;
    let mut targets = Map::new();
    for id in ids {
        let fingerprint = catalog.offers.iter().find(|offer| &offer.id == id && offer.service_tier == tier)
            .and_then(|offer| target_fingerprint(runtime, offer)).ok_or(ApiError::QuoteStale)?;
        targets.insert(id.clone(), Value::String(fingerprint));
    }
    Ok(Some(Value::Object(targets)))
}

fn matches_target(runtime: &ProviderRuntime, offer: &Offer, approved: &Value) -> bool {
    approved.get(&offer.id).and_then(Value::as_str).is_some_and(|expected| {
        target_fingerprint(runtime, offer).is_some_and(|actual| actual == expected)
    })
}

fn approved_alternative<'a>(quote: &'a Quote, primary: &Candidate, id: &str) -> Option<&'a Candidate> {
    quote.candidates.iter().find(|candidate| {
        candidate.offer_id == id && quote.input.fallback_offer_ids.contains(&candidate.offer_id)
            && candidate.service_tier == primary.service_tier
            && candidate.service_tier == quote.input.service_tier
            && if !quote.can_switch_models() {
                candidate.comparable_to(primary)
            } else {
                candidate.offer_id != primary.offer_id && candidate.reason == Reason::Eligible
                    && candidate.model.as_ref().is_some_and(|model| {
                        quote.is_virtual_chat_route() || quote.approved_model_order().contains(model)
                    })
                    && candidate.same_output_shape(primary)
            }
    })
}

fn fallback_input(recorded: &Quote) -> QuoteInput {
    let mut input = recorded.pinned_model_input();
    // Keep the protections recorded at admission even if current policy relaxes.
    if let Some(admitted) = recorded.routing.as_ref().and_then(|resolution| resolution.data_requirements.as_ref()) {
        input.data_requirements.get_or_insert_with(Default::default).intersect(admitted);
    }
    input.fallback_offer_ids.clear();
    // Fallback quotes pin a concrete route after separately verifying the original threshold.
    input.coding_benchmark = None;
    input
}

pub(super) async fn offer_rejected(
    pool: &db::PgPool,
    runtime: &ProviderRuntime,
    catalog: &Catalog,
    run: &ClaimedProviderRun,
    reason: &str,
) -> bool {
    if !run.fallback_requested || !matches!(reason, "connector_rejected" | "provider_rate_limited") {
        return false;
    }
    match reschedule(pool, runtime, catalog, run, reason).await {
        Ok(changed) => changed,
        Err(_) => {
            tracing::warn!("approved offer fallback could not be verified");
            false
        }
    }
}

pub(super) enum ActiveOfferEstimate {
    Primary,
    ApprovedAlternate(i64),
    Unavailable,
}

/// Recheck the switched target, rates, and policy before authorizing its send.
pub(super) async fn active_offer_estimate(
    pool: &db::PgPool,
    runtime: &ProviderRuntime,
    catalog: &Catalog,
    run: &ClaimedProviderRun,
    policies: &Policies,
) -> ApiResult<ActiveOfferEstimate> {
    if !run.fallback_requested {
        return Ok(ActiveOfferEstimate::Primary);
    }
    let Some(active) = offer_fallback::active_quote(pool, run).await? else { return Ok(ActiveOfferEstimate::Primary) };
    let Some(offer) = catalog.offers.iter().find(|offer| {
        offer.id == run.offer_id
            && offer.provider.as_str() == run.provider
            && offer.adapter.as_str() == run.adapter
            && offer.upstream_model.as_deref() == Some(run.upstream_model.as_str())
            && binding_digest(runtime, offer) == Some(run.binding_digest.as_str())
            && active.approved_fallback_targets.as_ref().is_none_or(|targets| matches_target(runtime, offer, targets))
    }) else {
        return Ok(ActiveOfferEstimate::Unavailable);
    };
    let mut recorded: Quote = serde_json::from_value(active.quote)
        .map_err(|_| ApiError::Internal("could not decode active offer fallback".into()))?;
    if recorded.expires_at.is_none_or(|expires| expires <= Utc::now())
        || !restore_admitted_inputs(&mut recorded, runtime, run)
        || recorded.input.coding_benchmark.as_ref().is_some_and(|floor| {
            !super::super::chat::auto_code::meets_coding_floor(catalog, offer, floor)
        })
    {
        return Ok(ActiveOfferEstimate::Unavailable);
    }
    let Some(primary) = recorded.selected_candidate() else { return Ok(ActiveOfferEstimate::Unavailable) };
    let Some(approved) = approved_alternative(&recorded, primary, &run.offer_id) else {
        return Ok(ActiveOfferEstimate::Unavailable);
    };
    if recorded.provider_routing.as_ref().is_some_and(|routing| {
        !routing.allows(&offer.provider) || !routing.allows_offer(&offer.id) || !routing.allows_quantization(offer.quantization)
            || routing.max_price().is_some_and(|limits| !limits.allows_current(catalog, offer, Utc::now()))
    }) {
        return Ok(ActiveOfferEstimate::Unavailable);
    }
    let scope = RequestScope {
        account: &run.account_id,
        project: &run.project_id,
        client_ref: active.client_ref.as_deref(),
    };
    let mut input = fallback_input(&recorded);
    let by_model = recorded.can_switch_models();
    if let Some(model) = approved.model.as_ref().filter(|_| by_model) {
        input.model.clone_from(model);
    }
    let availability = RouteAvailability::for_pool(pool, AvailabilityInput {
        scope, catalog, providers: Some(runtime),
        quote: if recorded.is_virtual_chat_route() { &recorded.input } else { &input }, policies,
    }).await?.for_send_authorization();
    let current = match catalog.scoped_quote(input, scope, policies, &availability, QuoteTarget::Offer(&run.offer_id)) {
        Ok(quote) => quote,
        Err(ApiError::NotFound(_)) => return Ok(ActiveOfferEstimate::Unavailable),
        Err(error) => return Err(error),
    };
    let current = route_performance::rank(pool, scope, catalog, Some(runtime), current).await?;
    let estimate = current.selected_candidate()
        .filter(|candidate| if by_model { candidate.same_output_shape(approved) } else { candidate.same_applied_output(approved) })
        .and_then(|candidate| current_estimate(&recorded, offer, candidate))
        .filter(|estimate| approved.estimated_usd_nanos.is_some_and(|maximum| *estimate <= maximum));
    Ok(estimate.map_or(ActiveOfferEstimate::Unavailable, ActiveOfferEstimate::ApprovedAlternate))
}

async fn reschedule(
    pool: &db::PgPool,
    runtime: &ProviderRuntime,
    catalog: &Catalog,
    run: &ClaimedProviderRun,
    reason: &str,
) -> ApiResult<bool> {
    let mut tx = pool.begin_with("BEGIN ISOLATION LEVEL READ COMMITTED").await?;
    gateway_routing_policies::lock_for_admission(&mut *tx, &run.account_id).await?;
    let Some(state) = offer_fallback::lock_state(&mut tx, run).await? else { return Ok(false) };
    let mut recorded: Quote = serde_json::from_value(state.quote)
        .map_err(|_| ApiError::Internal("could not decode approved offer fallback".into()))?;
    if recorded.expires_at.is_none_or(|expires| expires <= Utc::now())
        || !restore_admitted_inputs(&mut recorded, runtime, run)
    {
        return Ok(false);
    }
    let Some(primary) = recorded.selected_candidate() else { return Ok(false) };
    let scope = RequestScope {
        account: &run.account_id,
        project: &run.project_id,
        client_ref: state.client_ref.as_deref(),
    };
    let policies = Policies::load(&mut *tx, scope).await?
        .with_recorded_subject(PolicySubject::recorded(Some(&run.actor_id), run.admitting_key_id.as_deref()));
    let mut input = fallback_input(&recorded);
    let by_model = recorded.can_switch_models();
    let availability = RouteAvailability::load_for_models(&mut tx, AvailabilityInput {
        scope, catalog, providers: Some(runtime),
        quote: if recorded.is_virtual_chat_route() { &recorded.input } else { &input }, policies: &policies,
    }, recorded.approved_model_order()).await?;
    for id in &recorded.input.fallback_offer_ids {
        let Some(offer) = catalog.offers.iter().find(|offer| &offer.id == id
            && offer.adapter.as_str() == run.adapter
            && offer.service_tier == recorded.input.service_tier
            && recorded.provider_routing.as_ref().is_none_or(|routing| routing.allows(&offer.provider) && routing.allows_offer(&offer.id)
                && routing.allows_quantization(offer.quantization)
                && routing.max_price().is_none_or(|limits| limits.allows_current(catalog, offer, Utc::now())))
            && matches_target(runtime, offer, &state.approved_fallback_targets)) else { continue };
        if recorded.input.is_zero_rated() && super::super::chat::zero_rated::eligible_binding(catalog, runtime, offer).is_none() {
            continue;
        }
        if recorded.input.is_auto_code() && super::super::chat::auto_code::eligible_binding(catalog, runtime, offer).is_none() {
            continue;
        }
        if recorded.input.coding_benchmark.as_ref().is_some_and(|floor| {
            !super::super::chat::auto_code::meets_coding_floor(catalog, offer, floor)
        }) {
            continue;
        }
        let Some(binding) = binding_digest(runtime, offer) else { continue };
        if if by_model { id == &run.offer_id || state.previously_used_offers.contains(id) }
            else { binding == run.binding_digest || state.previously_used_bindings.iter().any(|used| used == binding) }
        {
            continue;
        }
        let Some(upstream_model) = offer.upstream_model.as_deref() else { continue };
        let Some(quoted) = approved_alternative(&recorded, primary, id) else { continue };
        let model = quoted.model.as_deref().filter(|_| by_model);
        if let Some(model) = model {
            input.model = model.to_owned();
        }
        let current = match catalog.scoped_quote(input.clone(), scope, &policies, &availability, QuoteTarget::Offer(id)) {
            Ok(quote) => quote,
            Err(ApiError::NotFound(_)) => continue,
            Err(error) => return Err(error),
        };
        let current = route_performance::rank(&mut *tx, scope, catalog, Some(runtime), current).await?;
        let Some(candidate) = current.selected_candidate().filter(|candidate| {
            if by_model { candidate.same_output_shape(quoted) } else { candidate.comparable_to(primary) }
        }) else {
            continue;
        };
        let Some(estimate) = current_estimate(&recorded, offer, candidate).filter(|estimate|
            quoted.estimated_usd_nanos.is_some_and(|maximum| *estimate <= maximum)) else { continue };
        let mut savepoint = tx.begin().await?;
        let changed = offer_fallback::reschedule(&mut savepoint, run, offer_fallback::NextOffer {
            offer_id: id, provider: offer.provider.as_str(), binding_digest: binding, upstream_model, model,
            estimated_usd_nanos: estimate, credential: availability.credential(id),
        }, reason).await?;
        if !changed {
            savepoint.rollback().await?;
            continue;
        }
        match request_capacity::enforce(&mut savepoint, scope, &policies, &offer.provider).await {
            Ok(()) => {
                savepoint.commit().await?;
                tx.commit().await?;
                return Ok(true);
            }
            Err(ApiError::ActiveRequestLimit { .. }) => savepoint.rollback().await?,
            Err(error) => return Err(error),
        }
    }
    tx.rollback().await?;
    Ok(false)
}
