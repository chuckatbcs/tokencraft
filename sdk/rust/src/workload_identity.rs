use serde::Deserialize;

/// A short-lived TokenCraft bearer. Keep `access_token` private.
#[derive(Deserialize)]
pub struct WorkloadIdentityToken {
    pub access_token: String,
    pub token_type: String,
    pub expires_in: u64,
    pub expires_at: String,
    pub account_id: String,
    pub project_id: String,
    pub principal_id: String,
    pub credential_id: String,
}
