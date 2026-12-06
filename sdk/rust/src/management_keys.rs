use reqwest::StatusCode;
use serde::{Deserialize, Serialize};

use crate::{CredentialBudgetPeriod, Error, valid_id};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub enum ManagedInferenceScope {
    #[serde(rename = "requests:submit")]
    Submit,
    #[serde(rename = "requests:read")]
    Read,
    #[serde(rename = "requests:cancel")]
    Cancel,
    #[serde(rename = "usage:read")]
    Usage,
}

#[derive(Clone, Debug, Serialize)]
pub struct ManagedInferenceKeyInput {
    pub name: String,
    pub scopes: Vec<ManagedInferenceScope>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expires_in_days: Option<u16>,
}

#[derive(Clone, Debug, Serialize)]
pub struct ManagedInferenceKeyBudget {
    pub limit_usd_nanos: u64,
    pub period: CredentialBudgetPeriod,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ManagedInferenceKey {
    pub id: String,
    pub principal_id: String,
    pub name: String,
    pub scopes: Vec<ManagedInferenceScope>,
    pub client_ref: Option<String>,
    pub key_prefix: String,
    pub created_at: String,
    pub expires_at: String,
    pub revoked_at: Option<String>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct ManagedInferenceKeyPage {
    pub keys: Vec<ManagedInferenceKey>,
    pub next_before: Option<String>,
}

#[derive(Deserialize)]
pub struct ManagedInferenceKeyReceipt {
    #[serde(flatten)]
    pub key: ManagedInferenceKey,
    /// Available only on first issuance.
    pub token: Option<String>,
}

impl ManagedInferenceKeyReceipt {
    pub(super) fn checked(self, status: StatusCode) -> Result<Self, Error> {
        let valid = match status {
            StatusCode::CREATED => self.token.as_deref().is_some_and(|token| {
                project_token_suffix(token, 64) && token.starts_with(&self.key.key_prefix)
            }),
            StatusCode::OK => self.token.is_none(),
            _ => false,
        };
        if !valid || !valid_id(&self.key.id, "pkey_") || !valid_id(&self.key.principal_id, "svc_")
            || !project_token_suffix(&self.key.key_prefix, 8)
        {
            return Err(credential_response_error(status, "the gateway returned an inconsistent credential receipt"));
        }
        Ok(self)
    }
}

fn project_token_suffix(value: &str, count: usize) -> bool {
    value.strip_prefix("tc_project_").is_some_and(|suffix| suffix.len() == count
        && suffix.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')))
}

pub(super) fn checked_inference_key_id(id: &str) -> Result<(), Error> {
    if !valid_id(id, "pkey_") { return Err(Error::InvalidInput("supply a valid inference credential ID")); }
    Ok(())
}

pub(super) fn credential_response_error(status: StatusCode, message: &str) -> Error {
    Error::Gateway { status, code: "invalid_response".into(), message: message.into(), request_id: None }
}
