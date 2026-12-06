use super::{
    provider_routing::ProviderRouting,
    shortcuts,
    super::{
        availability::{AvailabilityInput, RouteAvailability},
        catalog::{digest, public_model_id, reserved_model_id},
        quote::{Quote, QuoteTarget, MAX_QUOTE_ALTERNATIVES},
        route_performance,
    },
    ChatError,
};
use crate::error::{ApiError, ApiResult};

/// Normalize the compatible models array into a primary and ordered backups.
pub(super) fn normalize(model: &mut String, models: Option<Vec<String>>) -> Result<Vec<String>, ChatError> {
    let Some(models) = models else { return Ok(Vec::new()) };
    if !model.is_empty() {
        return Err(ChatError::parameter("conflicting_parameters", "Supply either model or models.", "models"));
    }
    if !(1..=MAX_QUOTE_ALTERNATIVES + 1).contains(&models.len())
        || models.iter().any(|name| reserved_model_id(name) || !shortcuts::valid_model_ref(name))
    {
        return Err(ChatError::parameter("invalid_value", "Supply one to four TokenCraft model aliases in order.", "models"));
    }
    let mut models = models.into_iter().map(|name| public_model_id(&name).to_owned()).collect::<Vec<_>>();
    if models.iter().enumerate().any(|(index, name)| models[..index].contains(name)) {
        return Err(ChatError::parameter("invalid_value", "Supply distinct model aliases.", "models"));
    }
    *model = models.remove(0);
    Ok(models)
}

/// Rank providers within each model, then keep the caller's order between models.
pub(in crate::gateway_demo) async fn quote(
    connection: &mut sqlx::PgConnection,
    base: AvailabilityInput<'_, '_>,
    availability: &RouteAvailability,
    order: &[String],
    provider: Option<&ProviderRouting>,
) -> ApiResult<Quote> {
    quote_with_tool_quality(connection, base, availability, order, provider, None).await
}

pub(in crate::gateway_demo) async fn quote_with_tool_quality(
    connection: &mut sqlx::PgConnection,
    base: AvailabilityInput<'_, '_>,
    availability: &RouteAvailability,
    order: &[String],
    provider: Option<&ProviderRouting>,
    tool_quality_cohort: Option<&str>,
) -> ApiResult<Quote> {
    let AvailabilityInput { scope, catalog, providers, quote: input, policies } = base;
    let target = provider.map_or(QuoteTarget::Chat, QuoteTarget::RoutedChat);
    let mut selected: Option<Quote> = None;
    let mut unavailable: Option<Quote> = None;
    let mut resolved_order = Vec::new();
    let mut uses_aliases = false;
    for model in order {
        let mut input = input.clone();
        input.model.clone_from(model);
        let candidate = match catalog.scoped_quote(input, scope, policies, availability, target) {
            Ok(quote) => quote,
            Err(ApiError::NotFound(_)) => continue,
            Err(error) => return Err(error),
        };
        let mut candidate = route_performance::rank_with_tool_quality(
            &mut *connection, scope, catalog, providers, candidate, tool_quality_cohort,
        ).await?;
        let resolved = candidate.resolved_model.as_deref().unwrap_or(model);
        if resolved_order.iter().any(|name| name == resolved) {
            return Err(ApiError::BadRequest("models must resolve to distinct concrete models".into()));
        }
        uses_aliases |= candidate.resolved_model.is_some();
        resolved_order.push(resolved.to_owned());
        for offer in &mut candidate.candidates {
            offer.model = Some(resolved.to_owned());
        }
        if let Some(selected) = &mut selected {
            selected.candidates.append(&mut candidate.candidates);
        } else if candidate.selected_candidate().is_some() {
            selected = Some(candidate);
        } else if let Some(unavailable) = &mut unavailable {
            unavailable.candidates.append(&mut candidate.candidates);
        } else {
            unavailable = Some(candidate);
        }
    }
    let mut quote = if let Some(mut quote) = selected {
        if let Some(mut unavailable) = unavailable {
            quote.candidates.append(&mut unavailable.candidates);
        }
        quote
    } else {
        unavailable.ok_or_else(|| ApiError::NotFound("none of the requested chat models was found".into()))?
    };
    let identity = serde_json::to_vec(&(&quote.id, order, &quote.candidates))
        .map_err(|_| ApiError::Internal("could not encode model fallback quote".into()))?;
    quote.id = format!("quo_{}", digest(identity));
    quote.model_order = order.to_vec();
    if uses_aliases {
        quote.resolved_model_order = resolved_order;
    }
    Ok(quote)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ordered_models_require_distinct_named_aliases() {
        let mut primary = String::new();
        let result = normalize(&mut primary, Some(vec!["alpha".into(), "gamma".into(), "beta".into()])).ok().unwrap();
        assert_eq!(primary, "alpha");
        assert_eq!(result, ["gamma", "beta"]);
        assert!(normalize(&mut primary, Some(vec!["beta".into()])).is_err());
        for bad in [vec![], vec!["auto".into()], vec!["auto-code".into()], vec!["alpha".into(), "alpha".into()], vec!["@preset/x".into()]] {
            assert!(normalize(&mut String::new(), Some(bad)).is_err());
        }
    }
}
