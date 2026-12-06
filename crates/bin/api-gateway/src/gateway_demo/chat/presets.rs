use axum::http::{HeaderMap, HeaderValue, StatusCode};
use db_queries::{gateway_chat_presets, gateway_requests::RequestScope};
use serde::{Deserialize, Serialize};
use sqlx::PgPool;
use utoipa::ToSchema;

use super::{header, max_price::{self, MaxPrice}, model_routing, provider_routing::{ProviderRouting, Sort}, quantization::Quantization, ChatError, ChatRequest};
use crate::error::{ApiError, ApiResult};
use super::super::{catalog::{valid_identifier, Provider}, chat_input::{Message, Role}, chat_presets::valid_slug, read_capacity::scope_read};

pub(crate) const RESOLVED_PRESET: &str = "tokencraft-chat-preset";

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ChatPresetProviderRouting)]
pub(in crate::gateway_demo) struct PresetProviderRouting {
    /// Restrict all model attempts to these catalog provider IDs.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(min_items = 1, max_items = 32)]
    only: Option<Vec<Provider>>,
    /// Exclude these catalog provider IDs from all model attempts.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[schema(max_items = 32)]
    ignore: Vec<Provider>,
    /// Prefer providers in this order within each model. Supply either order or sort.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(min_items = 1, max_items = 32)]
    order: Option<Vec<Provider>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sort: Option<PresetProviderSort>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(min_items = 1, max_items = 11)]
    quantizations: Option<Vec<Quantization>>,
    /// Hard prompt or completion unit ceilings in USD per million tokens for every attempt.
    #[serde(default, deserialize_with = "max_price::present", skip_serializing_if = "Option::is_none")]
    max_price: Option<MaxPrice>,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ChatPresetProviderSort)]
enum PresetProviderSort {
    Price,
    Latency,
    Throughput,
    Balanced,
}

impl PresetProviderRouting {
    pub(in crate::gateway_demo) fn validate(&self) -> ApiResult<()> {
        match self.routing().normalize() {
            Ok(Some(_)) => Ok(()),
            Ok(None) => Err(ApiError::BadRequest("supply at least one preset provider preference".into())),
            Err(_) => Err(ApiError::BadRequest("preset provider rules require distinct provider IDs and quantization levels, with either order or sort".into())),
        }
    }

    fn routing(&self) -> ProviderRouting {
        let sort = self.sort.map(|sort| match sort {
            PresetProviderSort::Price => Sort::Price,
            PresetProviderSort::Latency => Sort::Latency,
            PresetProviderSort::Throughput => Sort::Throughput,
            PresetProviderSort::Balanced => Sort::Balanced,
        });
        ProviderRouting::preset(self.only.clone(), self.ignore.clone(), self.order.clone(), sort, self.quantizations.clone(), self.max_price)
    }
}

pub(in crate::gateway_demo) fn normalize_models(model: &mut String, fallbacks: Vec<String>) -> Result<Vec<String>, ChatError> {
    if fallbacks.is_empty() {
        return Ok(fallbacks);
    }
    if fallbacks.iter().any(|model| !valid_identifier(model)) {
        return Err(ChatError::parameter("invalid_value", "Use valid catalog model aliases in a saved preset.", "models"));
    }
    let models = std::iter::once(std::mem::take(model)).chain(fallbacks).collect();
    model_routing::normalize(model, Some(models))
}

pub(in crate::gateway_demo) fn decode_provider(value: Option<serde_json::Value>) -> ApiResult<Option<PresetProviderRouting>> {
    let provider = value.map(serde_json::from_value::<PresetProviderRouting>).transpose()
        .map_err(|_| ApiError::Internal("invalid saved chat preset provider rules".into()))?;
    Ok(provider)
}

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[schema(as = AppliedChatPreset)]
pub(in crate::gateway_demo) struct PresetReference {
    pub slug: String,
    pub revision: i64,
}

impl PresetReference {
    pub(super) fn header(&self) -> Result<HeaderValue, ChatError> {
        let resolved = format!("@preset/{}@{}", self.slug, self.revision);
        HeaderValue::from_str(&resolved)
            .map_err(|_| ApiError::Internal("invalid saved chat preset identity".into()).into())
    }
}

fn reference(model: &str) -> Result<Option<(&str, Option<i64>)>, ChatError> {
    let Some(reference) = model.strip_prefix("@preset/") else { return Ok(None) };
    let (slug, revision) = reference.split_once('@').map_or((reference, None), |(slug, revision)| (slug, Some(revision)));
    let invalid = || ChatError::parameter(
        "invalid_preset", "Use @preset/<slug> or @preset/<slug>@<revision>.", "model",
    );
    if !valid_slug(slug) {
        return Err(invalid());
    }
    let revision = revision.map(|value| {
        value.parse::<i64>().ok().filter(|revision| *revision > 0 && revision.to_string() == value).ok_or_else(invalid)
    }).transpose()?;
    Ok(Some((slug, revision)))
}

pub(super) async fn resolve(
    pool: &PgPool,
    scope: RequestScope<'_>,
    headers: &HeaderMap,
    body: &mut ChatRequest,
) -> Result<Option<PresetReference>, ChatError> {
    let Some((slug, revision)) = reference(&body.model)? else { return Ok(None) };
    if scope.client_ref.is_some() {
        return Err(ChatError::new(StatusCode::FORBIDDEN, "preset_scope", "Chat presets require an unbound project request."));
    }
    if revision.is_none() && header(headers, "idempotency-key")?.is_some() {
        return Err(ChatError::parameter(
            "preset_revision_required", "Pin a preset revision when supplying an Idempotency-Key.", "model",
        ));
    }
    let preset = scope_read(pool, async |connection| {
        Ok(gateway_chat_presets::get(connection, scope, slug, revision).await?)
    }).await?
        .ok_or_else(|| ChatError::new(StatusCode::NOT_FOUND, "preset_not_found", "The preset revision was not found in this project."))?;
    body.model = preset.model;
    body.models = Some(preset.fallback_models);
    if let Some(preferences) = decode_provider(preset.provider_routing)? {
        if body.provider.is_some() {
            return Err(ChatError::parameter("conflicting_parameters", "This preset revision already defines provider routing. Use its saved rules.", "provider"));
        }
        body.provider = Some(preferences.routing());
    }
    body.temperature = body.temperature.or(preset.temperature);
    body.top_p = body.top_p.or(preset.top_p);
    if let Some(message) = preset.system_message {
        body.messages.insert(0, Message::plain(Role::System, message));
    }
    Ok(Some(PresetReference { slug: preset.slug, revision: preset.revision }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accepts_only_canonical_scoped_preset_aliases() {
        assert_eq!(reference("studio_chat").ok(), Some(None));
        assert_eq!(reference("@preset/review-bot").ok(), Some(Some(("review-bot", None))));
        assert_eq!(reference("@preset/review-bot@3").ok(), Some(Some(("review-bot", Some(3)))));
        for alias in ["@preset/", "@preset/mixedCase", "@preset/a--b", "@preset/a/b", "@preset/a@0", "@preset/a@01", "@preset/a@+2", "@preset/a@2@3"] {
            assert!(reference(alias).is_err(), "{alias}");
        }
    }
}
