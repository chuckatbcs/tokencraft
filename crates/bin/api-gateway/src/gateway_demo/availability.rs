use std::collections::{BTreeMap, BTreeSet};

use chrono::{DateTime, Utc};
use db_queries::{
    gateway_dispatch_controls,
    gateway_provider_credentials::{self, Effective},
    gateway_requests::{queue_cooldowns, RequestScope},
    model_reviews::{self, UsageFilter},
};

use crate::{error::ApiResult, model_reviews::MIN_QUALITY_RATINGS};

use super::{
    catalog::{alternate_model_id, public_model_id, Catalog, Offer},
    chat::{auto_code, zero_rated},
    providers::ProviderRuntime,
    quote::{QuoteInput, Reason, Workload},
    routing_policy::Policies,
};

#[derive(Default)]
pub(super) struct RouteAvailability {
    queue: BTreeMap<String, DateTime<Utc>>,
    offer_holds: BTreeMap<String, DateTime<Utc>>,
    model_exclusions: BTreeMap<String, Reason>,
    compute_unavailable: BTreeSet<String>,
    credentials: BTreeMap<String, CredentialPin>,
    chat_router_bindings: BTreeSet<String>,
}

pub(super) struct AvailabilityInput<'scope, 'a> {
    pub scope: RequestScope<'scope>,
    pub catalog: &'a Catalog,
    pub providers: Option<&'a ProviderRuntime>,
    pub quote: &'a QuoteInput,
    pub policies: &'a Policies,
}

impl RouteAvailability {
    pub(super) async fn for_pool(
        pool: &db::PgPool,
        input: AvailabilityInput<'_, '_>,
    ) -> ApiResult<Self> {
        let mut connection = pool.acquire().await?;
        Self::load(&mut connection, input).await
    }

    pub(super) async fn load(
        connection: &mut sqlx::PgConnection,
        input: AvailabilityInput<'_, '_>,
    ) -> ApiResult<Self> {
        Self::load_for_models(connection, input, &[]).await
    }

    pub(super) async fn load_for_models(
        connection: &mut sqlx::PgConnection,
        input: AvailabilityInput<'_, '_>,
        additional_models: &[String],
    ) -> ApiResult<Self> {
        let AvailabilityInput { scope, catalog, providers, quote, policies } = input;
        quote.validate_model_selection()?;
        let offers = catalog.offers.iter().filter(|offer| {
            policies.shares_connection(catalog, &offer.connection_id(), scope)
                && (quote.considers(catalog, offer)
                    || additional_models.iter().any(|model| catalog.resolve_model(model) == public_model_id(&offer.model)))
                && quote.provider.as_ref().is_none_or(|provider| &offer.provider == provider)
        });
        let model_exclusions = match policies.resolution(catalog, quote).filter(|_| quote.selects_model()) {
            Some(resolution) if resolution.min_quality.is_some() || resolution.min_usage_accounts.is_some() => {
                let models = offers
                    .clone()
                    .filter(|offer| policies.allows_offer(catalog, offer, scope))
                    .map(|offer| public_model_id(&offer.model).to_owned())
                    .collect::<BTreeSet<_>>()
                    .into_iter()
                    .collect();
                model_exclusions(connection, models, resolution).await?
            }
            _ => BTreeMap::new(),
        };
        let offer_holds = gateway_dispatch_controls::active_offer_holds(&mut *connection, scope.account, scope.project)
            .await?.into_iter().map(|row| (row.offer_id, row.resume_at)).collect();
        let mut result = Self { model_exclusions, offer_holds, ..Self::default() };
        let Some(providers) = providers else {
            return Ok(result);
        };
        if quote.is_chat_router() || (quote.is_auto() && matches!(quote.workload, Workload::Text { .. })) {
            result.chat_router_bindings = offers.clone()
                .filter(|offer| if quote.is_zero_rated() {
                    zero_rated::eligible_binding(catalog, providers, offer).is_some()
                } else if quote.is_auto_code() {
                    auto_code::eligible_binding(catalog, providers, offer).is_some()
                } else {
                    providers.chat_offer(offer).is_some()
                })
                .map(|offer| offer.id.clone()).collect();
        }
        result.credentials = credential_pins(connection, scope, providers, offers.clone()).await?;
        result.compute_unavailable = offers.clone()
            .filter(|offer| !providers.has_compute_route(offer, scope.account, policies))
            .map(|offer| offer.id.clone()).collect();
        if matches!(quote.workload, Workload::Text { .. }) {
            return Ok(result);
        }
        let queued: Vec<_> = offers
            .filter_map(|offer| providers.queue_offer_binding(offer).map(|binding| (offer, binding)))
            .collect();
        if !queued.is_empty() {
            let active = queue_cooldowns::active(&mut *connection, scope).await?;
            result.queue = queued
                .into_iter()
                .filter_map(|(offer, binding)| {
                    let cooldown = active.iter().find(|entry| {
                        entry.binding_digest == binding
                            && offer.upstream_model.as_deref() == Some(entry.upstream_model.as_str())
                    })?;
                    Some((offer.id.clone(), cooldown.available_after))
                })
                .collect();
        }
        Ok(result)
    }

    pub(super) fn model_exclusion(&self, model: &str) -> Option<Reason> {
        self.model_exclusions.get(model).copied()
    }

    pub(super) fn compute_unavailable(&self, offer_id: &str) -> bool {
        self.compute_unavailable.contains(offer_id)
    }

    pub(super) fn chat_router_ready(&self, offer: &str) -> bool {
        self.chat_router_bindings.contains(offer)
    }

    pub(super) fn credential_exclusion(&self, offer: &str) -> Option<Reason> {
        match self.credentials.get(offer)? {
            CredentialPin::Usable(_) => None,
            CredentialPin::Unavailable => Some(Reason::ProviderCredentialUnavailable),
            CredentialPin::ModelExcluded => Some(Reason::ProviderCredentialModelExcluded),
        }
    }

    pub(super) fn credential(&self, offer: &str) -> Option<&Effective> {
        match self.credentials.get(offer)? {
            CredentialPin::Usable(key) => Some(key),
            CredentialPin::Unavailable | CredentialPin::ModelExcluded => None,
        }
    }

    pub(super) fn available_after(
        &self,
        offer_id: &str,
        now: DateTime<Utc>,
    ) -> Option<DateTime<Utc>> {
        self.queue
            .get(offer_id)
            .copied()
            .filter(|deadline| *deadline > now)
    }

    pub(super) fn held_until(&self, offer_id: &str, now: DateTime<Utc>) -> Option<DateTime<Utc>> {
        self.offer_holds.get(offer_id).copied().filter(|deadline| *deadline > now)
    }

    pub(super) fn for_send_authorization(mut self) -> Self {
        // The send transaction handles a hold by releasing the claim back to the queue.
        self.offer_holds.clear();
        self
    }
}

pub(super) enum CredentialPin {
    Usable(Effective),
    Unavailable,
    ModelExcluded,
}

pub(super) async fn credential_pins<'a>(
    connection: &mut sqlx::PgConnection,
    scope: RequestScope<'_>,
    providers: &ProviderRuntime,
    offers: impl Iterator<Item = &'a Offer>,
) -> ApiResult<BTreeMap<String, CredentialPin>> {
    let tenant_offers: Vec<_> = offers.filter_map(|offer| {
        let name = offer.local_binding.as_deref()?;
        let (adapter, digest) = providers.tenant_binding(name)?;
        (adapter == offer.adapter).then_some((offer, name, adapter.as_str(), digest))
    }).collect();
    if tenant_offers.is_empty() {
        return Ok(BTreeMap::new());
    }
    if super::features::private_features_disabled() {
        return Ok(tenant_offers.into_iter()
            .map(|(offer, ..)| (offer.id.clone(), CredentialPin::Unavailable)).collect());
    }
    let bindings: Vec<_> = tenant_offers.iter()
        .map(|(_, name, adapter, _)| ((*adapter).to_owned(), (*name).to_owned()))
        .collect::<BTreeSet<_>>().into_iter().collect();
    let effective = gateway_provider_credentials::effective(connection, scope, &bindings).await?;
    Ok(tenant_offers.into_iter().map(|(offer, name, adapter, digest)| {
        let pin = match effective.iter().find(|key| key.binding == name && key.adapter == adapter
            && key.usable && key.binding_digest == digest) {
            Some(key) if key.allowed_models.as_ref().is_some_and(|models|
                !models.iter().any(|model| model == public_model_id(&offer.model))) => CredentialPin::ModelExcluded,
            Some(key) => CredentialPin::Usable(key.clone()),
            None => CredentialPin::Unavailable,
        };
        (offer.id.clone(), pin)
    }).collect())
}

async fn model_exclusions(
    connection: &mut sqlx::PgConnection,
    mut models: Vec<String>,
    resolution: super::routing_policy::Resolution,
) -> ApiResult<BTreeMap<String, Reason>> {
    let mut exclusions = BTreeMap::new();
    if let Some(minimum) = resolution.min_quality {
        let ratings: BTreeMap<_, _> = model_reviews::model_ratings(&mut *connection, &models)
            .await?
            .into_iter()
            .map(|row| (row.model, (row.rating_count, row.rating_total)))
            .collect();
        models.retain(|model| {
            let (count, total) = ratings.get(model).copied().unwrap_or_default();
            let reason = if count < MIN_QUALITY_RATINGS {
                Reason::InsufficientModelRatings
            } else if i128::from(total) < i128::from(count) * i128::from(minimum.value) {
                Reason::BelowModelQuality
            } else {
                return true;
            };
            exclusions.insert(model.clone(), reason);
            false
        });
    }
    if let Some(minimum) = resolution.min_usage_accounts.filter(|_| !models.is_empty()) {
        let aliases: Vec<_> = models.iter()
            .map(|model| alternate_model_id(model).unwrap_or(model).to_owned())
            .collect();
        let qualified: BTreeSet<_> = model_reviews::used_models(
            connection,
            UsageFilter { models: &models, aliases: &aliases, minimum_accounts: i64::from(minimum.value) },
        ).await?.into_iter().collect();
        exclusions.extend(
            models.into_iter().filter(|model| !qualified.contains(model)).map(|model| (model, Reason::BelowModelUsage))
        );
    }
    Ok(exclusions)
}
