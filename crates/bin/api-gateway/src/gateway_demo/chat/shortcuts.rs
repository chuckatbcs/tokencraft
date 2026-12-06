use db_queries::gateway_requests::RequestScope;
use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::provider_routing::{ProviderRouting, Sort};
use super::super::{
    catalog::{public_model_id, reserved_model_id, valid_identifier, Adapter, Catalog},
    quote::QuoteInput,
    requests::QuoteSelection,
    routing_policy::Policies,
};
use crate::error::{ApiError, ApiResult};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ChatRoutingShortcut)]
pub(in crate::gateway_demo) enum Shortcut {
    Floor,
    Nitro,
}

impl Shortcut {
    pub(in crate::gateway_demo) fn parse(reference: &str) -> Option<(&str, Self)> {
        let (base, suffix) = reference.rsplit_once(':')?;
        let shortcut = match suffix {
            "floor" => Self::Floor,
            "nitro" => Self::Nitro,
            _ => return None,
        };
        valid_identifier(base).then_some((base, shortcut))
    }

    pub(in crate::gateway_demo) fn as_str(self) -> &'static str {
        match self {
            Self::Floor => ":floor",
            Self::Nitro => ":nitro",
        }
    }

    fn sort(self) -> Sort {
        match self {
            Self::Floor => Sort::Price,
            Self::Nitro => Sort::Throughput,
        }
    }
}

pub(super) fn valid_model_ref(reference: &str) -> bool {
    valid_identifier(reference) || Shortcut::parse(reference).is_some()
}

pub(in crate::gateway_demo) fn normalize_intent(input: &mut QuoteInput, selection: &QuoteSelection) -> ApiResult<()> {
    if !valid_identifier(&input.model)
        && matches!(selection, QuoteSelection::Chat | QuoteSelection::ConfiguredChat { .. })
    {
        if let Some((base, _)) = Shortcut::parse(&input.model) {
            // Let a full-length catalog ID carry a suffix without putting an
            // invalid catalog ID in the quote or changing the wire intent.
            let base = base.to_owned();
            let original = std::mem::replace(&mut input.model, base);
            let normalized = input.normalize();
            input.model = original;
            return normalized;
        }
    }
    input.normalize()
}

/// Resolve shortcuts after durable replay lookup so catalog collisions and
/// policy edits never reinterpret an accepted idempotent request.
pub(in crate::gateway_demo) fn apply(
    input: &mut QuoteInput,
    selection: &mut QuoteSelection,
    catalog: &Catalog,
    scope: RequestScope<'_>,
    policies: &Policies,
) -> ApiResult<Option<Shortcut>> {
    let mut applied = None;
    let mut resolve = |model: &mut String| -> ApiResult<()> {
        let Some((base, shortcut)) = Shortcut::parse(model) else { return Ok(()) };
        let literal = catalog.resolve_model(model);
        if catalog.offers.iter().any(|offer| {
            offer.adapter == Adapter::OpenAiCompatibleChat
                && public_model_id(&offer.model) == literal
                && catalog.model_offer_visible(offer, Some((policies, scope)))
        }) {
            return Ok(());
        }
        if reserved_model_id(base) {
            return Err(ApiError::BadRequest("routing suffixes require a concrete chat model or release alias".into()));
        }
        if applied.is_some_and(|existing| shortcut != existing) {
            return Err(ApiError::BadRequest("use the same routing suffix across an ordered model list".into()));
        }
        *model = public_model_id(base).to_owned();
        applied = Some(shortcut);
        Ok(())
    };
    match selection {
        QuoteSelection::Chat => resolve(&mut input.model)?,
        QuoteSelection::ConfiguredChat { preset: None, model_fallbacks, .. } => {
            resolve(&mut input.model)?;
            for model in model_fallbacks.iter_mut() {
                resolve(model)?;
            }
        }
        _ => return Ok(None),
    }
    let Some(shortcut) = applied else { return Ok(None) };
    let sort = shortcut.sort();
    let body_routing = matches!(selection, QuoteSelection::ConfiguredChat { provider: Some(_), .. });
    if !body_routing && input.preferred_providers.as_ref().is_some_and(|order| !order.is_empty() || sort != Sort::Price) {
        return Err(ApiError::BadRequest("the model routing suffix conflicts with the preferred provider header".into()));
    }
    match selection {
        QuoteSelection::ConfiguredChat { provider, model_fallbacks, .. } => {
            if model_fallbacks.iter().enumerate().any(|(index, model)| {
                *model == input.model || model_fallbacks[..index].contains(model)
            }) {
                return Err(ApiError::BadRequest("use distinct model aliases after applying routing suffixes".into()));
            }
            *provider = Some(provider.take().unwrap_or_default().with_shortcut(sort)?);
        }
        QuoteSelection::Chat => {
            *selection = QuoteSelection::ConfiguredChat {
                provider: Some(ProviderRouting::default().with_shortcut(sort)?),
                preset: None, model_fallbacks: Vec::new(), session_id: None,
                response_healing: false, context_compression: false, prompt_cache_key: None, tool_result_max_bytes: None,
            };
        }
        _ => unreachable!("only compatible chat has a routing shortcut"),
    }
    input.preferred_providers = Some(Vec::new());
    Ok(Some(shortcut))
}
