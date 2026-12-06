use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

use super::{ProviderRouting, Sort};
use crate::{
    error::{ApiError, ApiResult},
    gateway_demo::quote::QuoteInput,
};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ProjectChatRouting)]
pub(in crate::gateway_demo) struct ProjectDefault {
    pub(in crate::gateway_demo) sort: Sort,
    #[serde(default)]
    pub(in crate::gateway_demo) enforce: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
#[schema(as = ProjectChatSortSource)]
pub(in crate::gateway_demo) enum Source {
    ProjectDefault,
    ProjectRequirement,
    RequestPreference,
}

impl Source {
    pub(in crate::gateway_demo) fn label(self) -> &'static str {
        match self {
            Self::ProjectDefault => "Project default",
            Self::ProjectRequirement => "Required by project",
            Self::RequestPreference => "Request preference took precedence",
        }
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, ToSchema)]
#[schema(as = ProjectChatSortDecision)]
pub(in crate::gateway_demo) struct Decision {
    /// The configured project sort at admission. Request preference can take precedence.
    pub(in crate::gateway_demo) sort: Sort,
    pub(in crate::gateway_demo) source: Source,
}

impl Decision {
    pub(in crate::gateway_demo) fn applied(self) -> Option<Sort> {
        (!matches!(self.source, Source::RequestPreference)).then_some(self.sort)
    }
}

impl ProjectDefault {
    pub(in crate::gateway_demo) fn resolve(
        self,
        input: &QuoteInput,
        routing: Option<&ProviderRouting>,
        session_affinity: bool,
    ) -> ApiResult<Decision> {
        let request_sort = routing.and_then(|controls| controls.sort)
            .or_else(|| input.preferred_providers.as_ref().is_some_and(Vec::is_empty).then_some(Sort::Price));
        let order = input.preferred_providers.as_ref().is_some_and(|providers| !providers.is_empty())
            || routing.is_some_and(|controls| controls.order.is_some() || controls.ordered_offers().is_some());
        let targets = routing.is_some_and(|controls| controls.performance_targets.is_some());
        let source = if self.enforce {
            if order || targets || request_sort.is_some_and(|sort| sort != self.sort) {
                return Err(ApiError::Forbidden(
                    "the project requires its configured chat provider sort; remove conflicting sort, order, or performance targets".into(),
                ));
            }
            Source::ProjectRequirement
        } else if request_sort.is_some() || order || targets || session_affinity {
            Source::RequestPreference
        } else {
            Source::ProjectDefault
        };
        Ok(Decision { sort: self.sort, source })
    }
}
