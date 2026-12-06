use serde::{Deserialize, Serialize};

use crate::{Provider, UsageGrouping};

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AnalyticsWindow {
    Fixed { from: String, to: String },
    Rolling { days: u16 },
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
pub struct AnalyticsFilters {
    pub client_ref: Option<String>,
    pub app_ref: Option<String>,
    pub api_key_ref: Option<String>,
    pub credential_id: Option<String>,
    pub provider: Option<Provider>,
    pub model: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AnalyticsMetric {
    #[default]
    Requests,
    Outputs,
    Estimates,
    Provider,
    Settlements,
    Fixture,
    InputTokens,
    OutputTokens,
    ReasoningTokens,
    CachedInputTokens,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum AnalyticsChartInterval {
    #[default]
    Auto,
    Day,
    Week,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(default)]
pub struct AnalyticsChart {
    pub metric: AnalyticsMetric,
    pub interval: AnalyticsChartInterval,
    pub compare_previous: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AnalyticsReportSpec {
    pub window: AnalyticsWindow,
    #[serde(default)]
    pub filters: AnalyticsFilters,
    pub group_by: UsageGrouping,
    pub secondary_group_by: Option<UsageGrouping>,
    #[serde(default)]
    pub chart: AnalyticsChart,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct AnalyticsClassification {
    pub classifier: String,
    pub revision: i32,
    pub dimension: String,
    pub label: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct AnalyticsMetadata {
    pub dimensions: Vec<UsageGrouping>,
    pub chart_metrics: Vec<AnalyticsMetric>,
    pub chart_intervals: Vec<AnalyticsChartInterval>,
    pub max_days: u16,
    pub max_groups_per_page: u16,
}
