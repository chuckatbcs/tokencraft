use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CodingBenchmarkRequirement {
    pub series_id: String,
    pub min_score_bps: u16,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct CodingBenchmarkEvidence {
    pub series_id: String,
    pub score_bps: u16,
    pub as_of: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ModelBenchmarkScope {
    Public,
    Project,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct ModelBenchmarkOptions<'a> {
    pub scope: Option<ModelBenchmarkScope>,
    pub series: Option<&'a str>,
    pub client_ref: Option<&'a str>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ModelBenchmarkReport {
    pub version: u8,
    pub models: Vec<ModelBenchmarkSelection>,
    pub series: Vec<ModelBenchmarkSeries>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ModelBenchmarkSelection {
    pub requested_model: String,
    pub resolved_model: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ModelBenchmarkSeries {
    pub id: String,
    pub source: String,
    pub task: String,
    pub metric: String,
    pub unit: ModelBenchmarkUnit,
    pub direction: ModelBenchmarkDirection,
    pub as_of: String,
    pub minimum: f64,
    pub maximum: f64,
    #[serde(default)]
    pub coding_quality: bool,
    pub citation_url: Option<String>,
    pub scores: Vec<ModelBenchmarkScore>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ModelBenchmarkUnit {
    Score,
    Percent,
    Ratio,
    Count,
    Seconds,
    Milliseconds,
    TokensPerSecond,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum ModelBenchmarkDirection {
    HigherIsBetter,
    LowerIsBetter,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ModelBenchmarkScore {
    pub model: String,
    pub value: f64,
}
