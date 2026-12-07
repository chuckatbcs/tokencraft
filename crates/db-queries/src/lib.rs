//! Reusable PostgreSQL queries grouped by table or repository domain.
//!
//! Compile-checked queries use a migrated development database. Runtime query builders bind
//! data values and assemble SQL from fixed fragments. See this crate's `AGENTS.md` for query,
//! typed ID, and transaction conventions.

pub mod account_audit_logs;
pub mod accounts;
pub mod api_keys;
pub mod artcraft_oidc;
pub mod email_changes;
pub mod email_sends;
pub mod email_verifications;
pub mod files;
pub mod gateway_mcp;
pub mod gateway_inference_apps;
pub mod gateway_inference_batches;
pub mod gateway_operations;
pub mod gateway_dispatch_controls;
pub mod gateway_provider_dispatch_evidence;
pub mod gateway_credits;
pub mod gateway_chat_presets;
pub mod gateway_evaluation_suites;
pub mod gateway_catalog_releases;
pub mod gateway_catalog_watch;
pub mod gateway_usage_reports;
pub mod gateway_chat_response_cache;
pub mod gateway_response_cache_activity;
pub mod gateway_checkout;
pub mod gateway_provider_credentials;
pub mod gateway_requests;
pub mod gateway_supplier_settlements;
pub mod gateway_projects;
pub mod gateway_management_keys;
pub mod gateway_credential_inventory;
pub mod gateway_key_lifetime;
pub mod gateway_key_networks;
pub mod gateway_routing_policies;
pub mod gateway_exports;
pub mod gateway_archive_retirement;
pub mod gateway_archive_schedule;
pub mod gateway_archives;
pub mod gateway_webhooks;
pub mod inbound_webhooks;
pub mod invitations;
pub mod job_events;
pub mod job_slices;
pub mod jobs;
pub mod members;
pub mod outputs;
pub mod password_resets;
pub mod provider_calls;
pub mod sessions;
pub mod sso;
pub mod storage_craft_imports;
pub mod user_audit_logs;
pub mod user_avatar_files;
pub mod user_avatars;
pub mod users;
pub mod workflows;

// Row structs are re-exported at the crate root for ergonomic imports by consumers.
pub use account_audit_logs::AccountAuditLog;
pub use accounts::Account;
pub use api_keys::ApiKey;
pub use email_changes::EmailChange;
pub use email_sends::EmailSend;
pub use email_verifications::EmailVerification;
pub use files::FileRow;
pub use inbound_webhooks::InboundWebhook;
pub use invitations::Invitation;
pub use job_slices::JobSlice;
pub use jobs::Job;
pub use members::AccountMember;
pub use outputs::Output;
pub use password_resets::PasswordReset;
pub use provider_calls::ProviderCall;
pub use sessions::Session;
pub use sso::SsoConnection;
pub use user_audit_logs::UserAuditLog;
pub use user_avatar_files::UserAvatarFile;
pub use user_avatars::UserAvatar;
pub use users::User;

/// The age and recipient match of a recorded authentication link issuance.
pub struct RecentLinkIssue {
  pub age_seconds: i64,
  pub same_identity: bool,
}

pub mod model_review_briefs;
pub mod model_reviews;
