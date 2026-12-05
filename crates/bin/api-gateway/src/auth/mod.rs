//! Authentication: password hashing, email canonicalization, the session-token (JWT),
//! cookie helpers, and the flow logic (`service`). Handlers stay thin over this.

pub mod artcraft;
pub mod cookie;
pub mod email;
pub mod github;
pub mod google;
pub mod password;
pub mod service;
pub mod sso_verify;
pub mod token;

pub(crate) const ACCOUNT_API_KEY_PREFIX: &str = "tokencraft_api_";
const LEGACY_ACCOUNT_API_KEY_PREFIX: &str = "foundation_api_";

pub(crate) fn account_api_key_suffix(value: &str) -> Option<&str> {
  value
    .strip_prefix(ACCOUNT_API_KEY_PREFIX)
    .or_else(|| value.strip_prefix(LEGACY_ACCOUNT_API_KEY_PREFIX))
}
