use reqwest::Url;
use serde::Deserialize;

use crate::{valid_id, Error};

pub struct InferenceAppAuthorization<'a> {
    pub client_id: &'a str,
    pub redirect_uri: &'a str,
    pub state: &'a str,
    pub code_challenge: &'a str,
}

pub struct InferenceAppExchange<'a> {
    pub client_id: &'a str,
    pub redirect_uri: &'a str,
    pub code: &'a str,
    pub code_verifier: &'a str,
}

/// A one-time inference app credential. Keep `access_token` private.
#[derive(Deserialize)]
pub struct InferenceAppToken {
    pub access_token: String,
    pub token_type: String,
    pub expires_in: u64,
    pub expires_at: String,
    pub key_id: String,
    pub client_id: String,
}

pub(crate) fn validate_app(client_id: &str, redirect_uri: &str) -> Result<(), Error> {
    let invalid = || Error::InvalidInput("supply the registered inference app and exact callback URI");
    let url = Url::parse(redirect_uri).map_err(|_| invalid())?;
    let local = url.scheme() == "http" && matches!(url.host_str(), Some("127.0.0.1" | "[::1]")) && url.port().is_some();
    if !valid_id(client_id, "svc_") || redirect_uri.len() > 1024 || url.as_str() != redirect_uri
        || url.host().is_none() || !url.username().is_empty() || url.password().is_some()
        || url.query().is_some() || url.fragment().is_some() || (url.scheme() != "https" && !local)
    {
        return Err(invalid());
    }
    Ok(())
}

pub(crate) fn unreserved(value: &str) -> bool {
    value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~'))
}

pub(crate) fn digest(value: &str) -> bool {
    value.len() == 43
        && value.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_'))
        && value.as_bytes().last().is_some_and(|byte| b"AEIMQUYcgkosw048".contains(byte))
}
