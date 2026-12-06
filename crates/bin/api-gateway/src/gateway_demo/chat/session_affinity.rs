use db_queries::gateway_requests::{chat_session_routes, RequestScope};
use serde::{Deserialize, Serialize};
use sqlx::PgConnection;
use utoipa::ToSchema;

use super::{
    provider_routing::ProviderRouting,
    super::{
        catalog::{digest, public_model_id, Catalog},
        providers::ProviderRuntime,
        quote::{Quote, Reason},
    },
};
use crate::error::{ApiError, ApiResult};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ChatSessionAffinity)]
pub(in crate::gateway_demo) enum Outcome {
    /// The previous successful route is the selected offer.
    Applied,
    /// The virtual router selected the previous concrete model through a different eligible offer.
    AppliedModel,
    /// No unexpired success was recorded for this scoped session and model or router.
    NoRecentSuccess,
    /// The previous route was no longer eligible for this request.
    PriorRouteUnavailable,
    /// Explicit routing preferences or configured ranking took precedence.
    RoutingOverride,
}

pub(in crate::gateway_demo) struct Identity {
    pub intent: String,
    pub route: String,
    pub group_id: String,
}

pub(super) fn valid_id(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
}

impl Identity {
    pub(in crate::gateway_demo) fn new(
        runtime: &ProviderRuntime,
        scope: RequestScope<'_>,
        actor: &str,
        credential: &str,
        model: &str,
        session: &str,
        service_tier: super::super::service_tier::ServiceTier,
    ) -> ApiResult<Self> {
        let fields = serde_json::to_vec(&(
            "chat-session-intent-v1", scope.account, scope.project, scope.client_ref,
            actor, public_model_id(model), session,
        )).map_err(|_| ApiError::Internal("could not encode chat session intent".into()))?;
        // A rotated credential can replay an existing receipt for the same actor.
        let intent = runtime.payloads.fingerprint(&fields);
        let route = if service_tier.is_default() {
            format!("chat-session-route-v1/{intent}/{credential}")
        } else {
            format!("chat-session-route-v2/{intent}/{credential}/{}", service_tier.as_str())
        };
        let route = if model == "auto" || super::is_chat_router(model) {
            format!("chat-session-virtual-route-v1/{route}")
        } else { route };
        let route = runtime.payloads.fingerprint(route.as_bytes());
        let group = serde_json::to_vec(&(
            "chat-session-receipt-group-v1", scope.account, scope.project, scope.client_ref,
            actor, credential, session,
        )).map_err(|_| ApiError::Internal("could not encode chat session group".into()))?;
        let group_id = format!("ses_{}", runtime.payloads.fingerprint(&group));
        Ok(Self { intent, route, group_id })
    }

    pub(in crate::gateway_demo) fn pin_route(&mut self, runtime: &ProviderRuntime, model: &str) {
        self.route = runtime.payloads.fingerprint(
            format!("chat-session-release-route-v1/{}/{model}", self.route).as_bytes(),
        );
    }
}

pub(in crate::gateway_demo) async fn apply(
    connection: &mut PgConnection,
    scope: RequestScope<'_>,
    credential: &str,
    session: &Identity,
    catalog: &Catalog,
    runtime: &ProviderRuntime,
    quote: &mut Quote,
) -> ApiResult<()> {
    if quote.input.provider.is_some()
        || quote.pinned_offer_id.is_some()
        || quote.input.preferred_providers.is_some()
        || quote.provider_routing.as_ref().is_some_and(ProviderRouting::has_explicit_preference)
        || quote.routing.as_ref().is_some_and(|routing| {
            routing.provider_preference.is_some() || routing.route_ranking.is_some()
                || routing.chat_provider_sort.and_then(|decision| decision.applied()).is_some()
        })
    {
        quote.session_affinity = Some(Outcome::RoutingOverride);
        return Ok(());
    }
    let Some(prior) = chat_session_routes::get(connection, scope, credential, &session.route).await? else {
        quote.session_affinity = Some(Outcome::NoRecentSuccess);
        return Ok(());
    };
    let same_binding = catalog.offers.iter().find(|offer| offer.id == prior.offer_id).is_some_and(|offer| {
        offer.provider.as_str() == prior.provider
            && offer.upstream_model.as_deref() == Some(prior.upstream_model.as_str())
            && runtime.chat_offer(offer).is_some_and(|(_, binding_digest)| binding_digest == prior.binding_digest)
    });
    let virtual_model = quote.input.selects_model();
    let remembered_model = prior.concrete_model.as_deref().map(public_model_id);
    let exact = quote.candidates.iter().position(|candidate| {
        same_binding && candidate.offer_id == prior.offer_id && candidate.reason == Reason::Eligible
            && (!virtual_model || remembered_model.is_some_and(|model| candidate.model.as_deref() == Some(model)))
    }).map(|index| (index, Outcome::Applied));
    let model = || {
        let model = remembered_model.filter(|_| virtual_model)?;
        quote.candidates.iter().position(|candidate| {
            candidate.model.as_deref() == Some(model) && candidate.reason == Reason::Eligible
        }).map(|index| (index, Outcome::AppliedModel))
    };
    let Some((index, outcome)) = exact.or_else(model) else {
        quote.session_affinity = Some(Outcome::PriorRouteUnavailable);
        return Ok(());
    };
    if index != 0 {
        quote.candidates[..=index].rotate_right(1);
        if virtual_model {
            let model = quote.candidates[0].model.clone();
            quote.candidates.sort_by_key(|candidate| candidate.reason != Reason::Eligible || candidate.model != model);
        }
        let selected = &quote.candidates[0].offer_id;
        quote.id = format!("quo_{}", digest(format!("chat-session-selection-v1/{}/{selected}", quote.id)));
        quote.selected_offer_id = Some(selected.clone());
    }
    quote.session_affinity = Some(outcome);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::valid_id;

    #[test]
    fn session_ids_are_opaque_ascii_and_length_bounded() {
        for valid in ["a".to_owned(), "conversation.7_next-2".to_owned(), "c".repeat(128)] {
            assert!(valid_id(&valid));
        }
        for invalid in [String::new(), "two words".to_owned(), "thread/12".to_owned(), "é".to_owned(), "c".repeat(129)] {
            assert!(!valid_id(&invalid));
        }
    }
}
