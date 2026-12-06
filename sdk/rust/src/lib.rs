//! Async access to the TokenCraft native gateway from a trusted Rust service.

mod analytics;
mod benchmarks;
mod client;
mod audio;
mod chat_batches;
mod chat_presets;
mod compatible_chat;
mod background_responses;
mod request_metadata;
mod endpoint_performance;
mod content;
mod decisions;
mod embeddings;
mod error;
mod extractions;
mod generation_metadata;
mod management_keys;
mod images;
mod videos;
mod inference;
mod inference_apps;
mod models;
mod operations;
mod rerank;
mod request_sessions;
mod router_activity;
mod tool_checks;
mod trace;
mod webhooks;
mod workload_identity;
mod workflows;

pub use client::TokenCraftClient;
pub use analytics::*;
pub use benchmarks::*;
pub use audio::*;
pub use chat_batches::*;
pub use chat_presets::*;
pub use compatible_chat::*;
pub use background_responses::*;
pub use request_metadata::*;
pub use endpoint_performance::{
    EndpointLatency, EndpointLatencyBasis, EndpointPerformance, EndpointPerformanceBucket,
    EndpointPerformanceInterval, EndpointPerformanceOptions, EndpointPerformanceRange, EndpointThroughput,
    EndpointToolQuality, PerformanceEndpoint, PerformanceEndpointInventory, ToolQualityEvidence,
};
pub use content::*;
pub use decisions::*;
pub use embeddings::*;
pub use error::Error;
pub use extractions::*;
pub use generation_metadata::*;
pub use management_keys::*;
pub use images::*;
pub use videos::*;
pub use inference::*;
pub use inference_apps::{InferenceAppAuthorization, InferenceAppExchange, InferenceAppToken};
pub use models::*;
pub use operations::*;
pub use rerank::*;
pub use request_sessions::*;
pub use router_activity::*;
pub use tool_checks::*;
pub use trace::*;
pub use webhooks::{
    verify_catalog_webhook, CatalogAliasPromotion, CatalogReleaseData, VerifiedCatalogWebhook,
    verify_budget_webhook, verify_otlp_test, verify_webhook, verify_webhook_test, verify_workflow_webhook,
    BudgetWebhookData, BudgetWebhookPeriod, BudgetWebhookScope, VerificationError, VerifiedBudgetWebhook,
    VerifiedOtlpTest, VerifiedWebhook, VerifiedWebhookTest, VerifiedWorkflowWebhook, WebhookData, WebhookKind,
    WebhookOptions, WebhookTestData, WorkflowWebhookData, WorkflowWebhookKind, WorkflowWebhookStatus,
};

pub use workflows::*;
pub use workload_identity::WorkloadIdentityToken;

fn valid_id(value: &str, prefix: &str) -> bool {
    value.strip_prefix(prefix).is_some_and(|suffix| {
        const DIGITS: &[u8] = b"0123456789abcdefghjkmnpqrstvwxyz";
        suffix.len() == 26 && suffix.bytes().all(|byte| DIGITS.contains(&byte))
    })
}
