use serde::{Deserialize, Serialize};
use utoipa::ToSchema;

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum ServiceTier {
    #[default]
    Default,
    Flex,
    #[serde(alias = "fast")]
    Priority,
    Ultrafast,
}

impl ServiceTier {
    pub(super) fn is_default(&self) -> bool {
        *self == Self::Default
    }

    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Default => "default",
            Self::Flex => "flex",
            Self::Priority => "priority",
            Self::Ultrafast => "ultrafast",
        }
    }

    pub(super) fn recorded(value: Option<&str>) -> Option<Self> {
        match value.unwrap_or("default") {
            "default" => Some(Self::Default),
            "flex" => Some(Self::Flex),
            "priority" => Some(Self::Priority),
            "ultrafast" => Some(Self::Ultrafast),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Deserialize, ToSchema)]
#[serde(rename_all = "snake_case")]
pub(super) enum RequestedServiceTier {
    Default,
    Flex,
    Priority,
    /// Alias for priority.
    Fast,
    Ultrafast,
}

impl From<RequestedServiceTier> for ServiceTier {
    fn from(requested: RequestedServiceTier) -> Self {
        match requested {
            RequestedServiceTier::Default => Self::Default,
            RequestedServiceTier::Flex => Self::Flex,
            RequestedServiceTier::Priority | RequestedServiceTier::Fast => Self::Priority,
            RequestedServiceTier::Ultrafast => Self::Ultrafast,
        }
    }
}
