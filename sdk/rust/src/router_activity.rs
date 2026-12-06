use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ChatRouter {
    AutoCode,
    ZeroRated,
}

#[derive(Clone, Copy, Debug, Default, Serialize)]
pub struct RouterActivityOptions<'a> {
    pub from: Option<&'a str>,
    pub to: Option<&'a str>,
    pub client_ref: Option<&'a str>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RouterActivity {
    pub project_id: String,
    pub client_ref: Option<String>,
    pub router: ChatRouter,
    pub from: String,
    pub to: String,
    pub buckets: Vec<RouterActivityBucket>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RouterActivityBucket {
    pub day: String,
    pub model: String,
    pub provider: String,
    pub requests: u32,
    pub succeeded: u32,
    pub failed: u32,
    pub pending: u32,
    pub unconfirmed: u32,
    pub canceled: u32,
    pub fell_back: u32,
    pub provider_cost_requests: u32,
    pub estimated_usd_nanos: String,
    pub provider_reported_usd_nanos: Option<String>,
    pub latest_request_id: String,
    pub latest_request_at: String,
}
