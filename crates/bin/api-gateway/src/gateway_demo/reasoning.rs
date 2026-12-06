use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};
use serde_json::{json, value::RawValue, Value};
use utoipa::ToSchema;

use crate::error::{ApiError, ApiResult};

pub(super) const MAX_BUDGET: u32 = 63_999;

#[derive(Clone, Copy, Debug, Deserialize, Eq, Ord, PartialEq, PartialOrd, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ReasoningEffort {
    None,
    Minimal,
    Low,
    Medium,
    High,
    Xhigh,
}

impl ReasoningEffort {
    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::Minimal => "minimal",
            Self::Low => "low",
            Self::Medium => "medium",
            Self::High => "high",
            Self::Xhigh => "xhigh",
        }
    }

    pub(super) fn recorded(value: &str) -> Option<Self> {
        Some(match value {
            "none" => Self::None,
            "minimal" => Self::Minimal,
            "low" => Self::Low,
            "medium" => Self::Medium,
            "high" => Self::High,
            "xhigh" => Self::Xhigh,
            _ => return None,
        })
    }
}

#[derive(Clone, Deserialize, ToSchema)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum ReasoningRequest {
    Effort { effort: ReasoningEffort },
    Budget {
        /// Exact reasoning token budget, below the total completion limit.
        #[schema(minimum = 1, maximum = 63999)]
        max_tokens: u32,
    },
}

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct OfferReasoning {
    /// Native effort values accepted by this configured compatible chat binding and model.
    #[serde(default)]
    pub supported_efforts: BTreeSet<ReasoningEffort>,
    /// Native token-budget support declared for this offer's upstream model and binding.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub budget: Option<OfferReasoningBudget>,
}

impl OfferReasoning {
    pub(super) fn valid(&self) -> bool {
        (!self.supported_efforts.is_empty() || self.budget.is_some())
            && self.budget.as_ref().is_none_or(|budget| {
                budget.min_tokens > 0 && budget.min_tokens <= budget.max_tokens && budget.max_tokens <= MAX_BUDGET
            })
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
pub enum BudgetDialect {
    #[serde(rename = "gemini_openai")]
    GeminiOpenAi,
}

#[derive(Clone, Debug, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub struct OfferReasoningBudget {
    pub dialect: BudgetDialect,
    pub min_tokens: u32,
    pub max_tokens: u32,
}

impl OfferReasoningBudget {
    pub(super) fn approve(&self, tokens: u32) -> Option<Budget> {
        (self.min_tokens..=self.max_tokens).contains(&tokens).then_some(Budget { dialect: self.dialect, tokens })
    }
}

#[derive(Clone, Copy, Deserialize, Eq, PartialEq, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Budget {
    pub(super) dialect: BudgetDialect,
    pub(super) tokens: u32,
}

impl Budget {
    pub(super) fn wire_extra(self) -> Value {
        match self.dialect {
            BudgetDialect::GeminiOpenAi => json!({
                "google": { "thinking_config": { "thinking_budget": self.tokens, "include_thoughts": false } },
            }),
        }
    }
}

/// The separate encrypted payload format makes legacy workers fail closed.
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Dispatch<'a> {
    pub(super) reasoning_budget_v1: Budget,
    #[serde(borrow)]
    pub(super) payload: &'a RawValue,
}

impl Dispatch<'_> {
    pub(super) fn wrap(budget: Budget, bytes: &[u8]) -> ApiResult<Vec<u8>> {
        let malformed = |_| ApiError::Internal("could not encode reasoning budget for dispatch".into());
        let payload = serde_json::from_slice::<&RawValue>(bytes).map_err(malformed)?;
        serde_json::to_vec(&Dispatch { reasoning_budget_v1: budget, payload }).map_err(malformed)
    }
}
