use serde::Serialize;
use serde_json::{json, Value};
use utoipa::ToSchema;

use super::{ApiError, ApiResult, Catalog, Policy};

#[derive(Clone, Copy, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
enum PromotionField {
    Defaults,
    OutputDefaults,
    RouteRanking,
    ChatProviderRouting,
    MinQuality,
    MinUsageAccounts,
    AdvisorEnabled,
}

#[derive(Serialize, ToSchema)]
pub(in crate::gateway_demo) struct PromotionChange {
    field: PromotionField,
    current: Value,
    proposed: Value,
}

impl Policy {
    pub(in crate::gateway_demo) fn promote_preferences(
        &self,
        source: &Self,
        catalog: &Catalog,
    ) -> ApiResult<(Self, Vec<PromotionChange>)> {
        let mut proposed = self.clone();
        proposed.defaults.max_relative_error_bps = source.defaults.max_relative_error_bps;
        proposed.defaults.video_max_relative_error_bps = source.defaults.video_max_relative_error_bps;
        proposed.output_defaults.clone_from(&source.output_defaults);
        proposed.route_ranking = source.route_ranking;
        proposed.chat_provider_routing = source.chat_provider_routing;
        proposed.min_quality = source.min_quality;
        proposed.min_usage_accounts = source.min_usage_accounts;
        proposed.advisor_enabled = source.advisor_enabled;
        // Validate a copy against the current catalog without rewriting target-owned fields.
        let mut checked = proposed.clone();
        checked.validate_layer(true)?;
        checked.validate(catalog)?;
        proposed.output_defaults = checked.output_defaults;

        use PromotionField::*;
        let mut changes = Vec::new();
        let aspect_ratios = |policy: &Self| json!({
            "max_relative_error_bps": policy.defaults.max_relative_error_bps,
            "video_max_relative_error_bps": policy.defaults.video_max_relative_error_bps,
        });
        change(&mut changes, Defaults, &aspect_ratios(self), &aspect_ratios(&proposed))?;
        change(&mut changes, OutputDefaults, &self.output_defaults, &proposed.output_defaults)?;
        change(&mut changes, RouteRanking, &self.route_ranking, &proposed.route_ranking)?;
        change(&mut changes, ChatProviderRouting, &self.chat_provider_routing, &proposed.chat_provider_routing)?;
        change(&mut changes, MinQuality, &self.min_quality, &proposed.min_quality)?;
        change(&mut changes, MinUsageAccounts, &self.min_usage_accounts, &proposed.min_usage_accounts)?;
        change(&mut changes, AdvisorEnabled, &self.advisor_enabled, &proposed.advisor_enabled)?;
        Ok((proposed, changes))
    }
}

fn change<T: Serialize>(changes: &mut Vec<PromotionChange>, field: PromotionField, prior: &T, next: &T) -> ApiResult<()> {
    let encode = |value| serde_json::to_value(value)
        .map_err(|_| ApiError::Internal("could not encode routing policy review".into()));
    let (current, proposed) = (encode(prior)?, encode(next)?);
    if current != proposed {
        changes.push(PromotionChange { field, current, proposed });
    }
    Ok(())
}
