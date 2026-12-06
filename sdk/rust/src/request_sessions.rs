use crate::RequestStatus;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, Serialize)]
pub struct RequestSessionOptions<'a> {
    pub client_ref: Option<&'a str>,
    pub from: Option<&'a str>,
    pub to: Option<&'a str>,
    pub after: Option<&'a str>,
    pub limit: Option<u8>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RequestSessionWindow {
    pub from: String,
    pub to: String,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RequestSessionStatuses {
    pub queued: u32,
    pub running: u32,
    pub succeeded: u32,
    pub failed: u32,
    pub canceled: u32,
    pub awaiting_reconciliation: u32,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RequestSessionSummary {
    pub id: String,
    pub first_request_at: String,
    pub last_request_at: String,
    pub requests: u32,
    pub statuses: RequestSessionStatuses,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RequestSessionList {
    pub window: RequestSessionWindow,
    pub requests: u32,
    pub total_sessions: u32,
    pub sessions: Vec<RequestSessionSummary>,
    pub next_after: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RequestSessionTokens {
    pub reported_requests: u32,
    pub input: Option<i64>,
    pub output: Option<i64>,
    pub reasoning: Option<i64>,
    pub cached_input: Option<i64>,
    pub cache_write_input: Option<i64>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RequestSessionProvider {
    pub provider: String,
    pub requests: u32,
    pub succeeded: u32,
    pub upstream_observed: u32,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RequestSessionReceipt {
    pub id: String,
    pub created_at: String,
    pub status: RequestStatus,
    pub model: String,
    pub provider: String,
    pub reported_provider: Option<String>,
    pub estimated_usd_nanos: String,
    pub provider_reported_usd_nanos: Option<String>,
    pub tokens: RequestSessionTokens,
}

#[derive(Clone, Debug, Deserialize)]
pub struct RequestSessionDetail {
    pub window: RequestSessionWindow,
    pub session: RequestSessionSummary,
    pub estimated_usd_nanos: String,
    pub provider_reported_usd_nanos: Option<String>,
    pub provider_reported_requests: u32,
    pub tokens: RequestSessionTokens,
    pub providers: Vec<RequestSessionProvider>,
    pub requests: Vec<RequestSessionReceipt>,
    pub next_after: Option<String>,
}
