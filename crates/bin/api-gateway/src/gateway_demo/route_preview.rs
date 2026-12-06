use std::sync::Arc;

use axum::{
    extract::{Path, Query, State},
    http::HeaderMap,
    Extension, Json,
};
use chrono::{DateTime, Utc};
use db_queries::gateway_requests::RequestScope;
use serde::{Deserialize, Serialize};

use super::{
    access::{self, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
    availability::{AvailabilityInput, RouteAvailability},
    catalog::{Catalog, Provider},
    catalog_refresh::CatalogStore,
    chat::model_routing,
    handlers::parse_request_id,
    providers::ProviderRuntime,
    quote::{Quote, QuoteInput, QuoteProfile, QuoteTarget},
    requests, route_performance,
    routing_policy::{Policies, PolicySubject},
};
use crate::{
    error::{ApiError, ApiResult},
    state::AppState,
};

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = RoutePreviewOptions)]
pub(super) struct Options {
    /// Replace the saved per-request cost cap for this preview.
    max_total_usd_nanos: Option<i64>,
    /// Replace the saved provider order. An empty list uses estimated cost.
    preferred_providers: Option<Vec<Provider>>,
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
enum UnavailableReason {
    PinnedOfferUnavailable,
    WorkloadUnavailable,
}

#[derive(Serialize, utoipa::ToSchema)]
pub(super) struct RoutePreview {
    observed_at: DateTime<Utc>,
    recorded: Quote,
    current: Option<Quote>,
    #[serde(skip_serializing_if = "Option::is_none")]
    unavailable_reason: Option<UnavailableReason>,
}

#[utoipa::path(
    post, path = "/v1/requests/{id}/route-preview", operation_id = "previewGatewayRequestRoute", tag = "native",
    summary = "Compare a saved route with a current quote",
    description = "Requotes the saved workload under current policy in a read-only transaction scoped to the original client.",
    security(("project_api_key" = []), ("session_cookie" = []), ("api_key" = [])),
    params(("id" = String, Path, description = "Durable request ID."), ScopeQuery),
    request_body = Options,
    responses(
        (status = 200, description = "Recorded route and read-only current preview.", body = RoutePreview),
        (status = 404, description = "Saved request is outside scope or unavailable.", body = crate::error::GatewayError),
        (status = 503, description = "Routing evidence is busy. Retry the same preview.", body = crate::error::GatewayError,
            headers(("Retry-After" = u32, description = "Seconds to wait before retrying."))),
        (status = "default", response = super::RequestErrorResponse),
    ),
)]
pub(super) async fn preview(
    State(state): State<AppState>,
    Extension(catalog): Extension<Arc<CatalogStore>>,
    Extension(providers): Extension<Option<Arc<ProviderRuntime>>>,
    Extension(reads): Extension<super::read_capacity::ReadCapacity>,
    caller: GatewayCaller,
    Query(query): Query<ScopeQuery>,
    Path(raw): Path<String>,
    headers: HeaderMap,
    Json(options): Json<Options>,
) -> ApiResult<Json<RoutePreview>> {
    let access = access::resolve(&state, caller, query, Permission::ReadRequests).await?;
    let id = parse_request_id(&raw)?;

    let catalog = catalog.current();
    let (client_ref, preview) = reads.routing(&state.pool, async |connection| {
        let request = requests::get(&mut *connection, access.scope(), &id).await?;
        let client_ref = request.client_ref;
        let scope = RequestScope { client_ref: client_ref.as_deref(), ..access.scope() };
        let subject = PolicySubject::recorded(request.api_key_ref.as_deref(), request.credential_id.as_deref());
        let mut recorded = request.quote;
        let profile = recorded.profile.unwrap_or_default();
        let mut input = fresh_input(&recorded);
        if let Some(cap) = options.max_total_usd_nanos {
            input.max_total_usd_nanos = Some(cap);
        }
        let replace_provider_order = options.preferred_providers.is_some();
        if let Some(order) = options.preferred_providers {
            input.preferred_providers = Some(order);
        }
        match super::operation_assets::verify_in(&mut *connection, scope, &access, input.operation.as_mut()).await {
            Ok(()) => {}
            Err(ApiError::NotFound(_)) => return Ok((client_ref, RoutePreview {
                observed_at: Utc::now(), recorded, current: None,
                unavailable_reason: Some(UnavailableReason::WorkloadUnavailable),
            })),
            Err(error) => return Err(error),
        }

        let policies = Policies::load_for(&mut *connection, scope, &access).await?
            .with_recorded_subject(subject);
        let original_routing = recorded.provider_routing.clone();
        if replace_provider_order {
            if let Some(routing) = recorded.provider_routing.as_mut() {
                routing.replace_effective_cost_for_preview();
            }
        }
        let current = requote(&mut *connection, scope, &catalog, providers.as_deref(), policies, input, &recorded).await;
        recorded.provider_routing = original_routing;
        let (current, unavailable_reason) = match current {
            Ok(mut quote) => {
                quote.profile = Some(profile);
                quote.image_edit = recorded.image_edit;
                quote.chat_options = recorded.chat_options;
                quote.chat_preset.clone_from(&recorded.chat_preset);
                quote.chat_routing_shortcut = recorded.chat_routing_shortcut;
                quote.include_alternatives();
                (Some(quote.into_preview()), None)
            }
            Err(ApiError::NotFound(_)) => (
                None,
                Some(if recorded.pinned_offer_id.is_some() {
                    UnavailableReason::PinnedOfferUnavailable
                } else {
                    UnavailableReason::WorkloadUnavailable
                }),
            ),
            Err(error) => return Err(error),
        };
        let preview = RoutePreview { observed_at: Utc::now(), recorded, current, unavailable_reason };
        Ok((client_ref, preview))
    }).await?;
    let scope = RequestScope { client_ref: client_ref.as_deref(), ..access.scope() };
    ReadRecheck { state: &state, headers }.confirm(scope, Permission::ReadRequests).await?;
    Ok(Json(preview))
}

pub(super) fn fresh_input(recorded: &Quote) -> QuoteInput {
    let mut input = recorded.input.clone();
    if recorded.provider_routing.is_some() || recorded.can_switch_models() {
        input.fallback_offer_ids.clear();
    }
    input
}

/// Re-evaluate a saved workload after its caller has checked any referenced assets.
pub(super) async fn requote(
    connection: &mut sqlx::PgConnection,
    scope: RequestScope<'_>,
    catalog: &Catalog,
    providers: Option<&ProviderRuntime>,
    mut policies: Policies,
    input: QuoteInput,
    recorded: &Quote,
) -> ApiResult<Quote> {
    let profile = recorded.profile.unwrap_or_default();
    if profile == QuoteProfile::Chat && recorded.decision.is_none() && recorded.extraction.is_none()
        && recorded.classification.is_none() && recorded.synthesis.is_none()
    {
        policies.apply_chat_provider_default(&input, recorded.provider_routing.as_ref(), recorded.session_affinity.is_some())?;
    }
    let availability = RouteAvailability::load_for_models(&mut *connection, AvailabilityInput {
        scope, catalog, providers, quote: &input, policies: &policies,
    }, &recorded.model_order).await?;
    let quote = match profile {
        QuoteProfile::QueueMedia => requests::media_quote(catalog, input, scope, &policies, providers, &availability, recorded.image_edit),
        QuoteProfile::Chat if !recorded.model_order.is_empty() => {
            return model_routing::quote(&mut *connection, AvailabilityInput {
                scope, catalog, providers, quote: &input, policies: &policies,
            }, &availability, &recorded.model_order, recorded.provider_routing.as_ref()).await;
        }
        QuoteProfile::Chat => {
            let target = recorded.provider_routing.as_ref().map_or(QuoteTarget::Chat, QuoteTarget::RoutedChat);
            catalog.scoped_quote(input, scope, &policies, &availability, target)
        }
        QuoteProfile::Native => {
            let target = recorded.pinned_offer_id.as_deref().map_or(QuoteTarget::Any, QuoteTarget::Offer);
            catalog.scoped_quote(input, scope, &policies, &availability, target)
        }
    }?;
    route_performance::rank_with_tool_quality(connection, scope, catalog, providers, quote, None).await
}
