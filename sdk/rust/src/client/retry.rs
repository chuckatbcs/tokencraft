//! Per-operation replay limits, server backpressure hints and local backoff.
use std::time::{Duration, Instant, SystemTime};

use super::TokenCraftClient;
use crate::Error;
use reqwest::{Response, StatusCode, header::RETRY_AFTER};

impl TokenCraftClient {
    /// Allow up to 8 attempts on native submissions and workflow invocations, including the first.
    ///
    /// Retries share the client's timeout and reuse the same body and idempotency key.
    /// They cover interrupted transfers and HTTP 429 or 503 with a valid Retry-After.
    pub fn with_submit_max_attempts(mut self, attempts: u8) -> Result<Self, Error> {
        if !(1..=8).contains(&attempts) {
            return Err(Error::InvalidInput("supply 1 to 8 submission attempts"));
        }
        self.submit_max_attempts = attempts;
        Ok(self)
    }

    /// Allow up to 8 attempts for artifact and workflow output downloads, including the first.
    ///
    /// Retries cover interrupted transfers and HTTP 429 or 503 with a valid Retry-After.
    /// All attempts and the final verified transfer share the client's timeout.
    /// The default is one attempt.
    pub fn with_download_max_attempts(mut self, attempts: u8) -> Result<Self, Error> {
        if !(1..=8).contains(&attempts) {
            return Err(Error::InvalidInput("supply 1 to 8 download attempts"));
        }
        self.download_max_attempts = attempts;
        Ok(self)
    }

    /// Allow up to 8 attempts for a Usage page, including the first.
    ///
    /// The default is one attempt. A retry requires HTTP 429 or 503 with a
    /// valid Retry-After. Every attempt shares the client's timeout.
    pub fn with_usage_max_attempts(mut self, attempts: u8) -> Result<Self, Error> {
        if !(1..=8).contains(&attempts) {
            return Err(Error::InvalidInput("supply 1 to 8 usage attempts"));
        }
        self.usage_max_attempts = attempts;
        Ok(self)
    }
}

pub(super) fn retryable(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::TOO_MANY_REQUESTS | StatusCode::SERVICE_UNAVAILABLE
    )
}

pub(super) fn transport_backoff(attempt_number: u8) -> Duration {
    Duration::from_millis((100 << (attempt_number - 1)).min(1_000))
}

pub(super) fn retry_after(response: &Response) -> Option<Duration> {
    let mut values = response.headers().get_all(RETRY_AFTER).iter();
    let value = values.next()?.to_str().ok()?.trim();
    if values.next().is_some() || value.is_empty() {
        return None;
    }
    if value.bytes().all(|byte| byte.is_ascii_digit()) {
        return Some(Duration::from_secs(value.parse().unwrap_or(u64::MAX)));
    }
    httpdate::parse_http_date(value)
        .ok()
        .map(|date| date.duration_since(SystemTime::now()).unwrap_or_default())
}

pub(super) fn validate_duration(value: Duration) -> Result<(), Error> {
    if value.is_zero() || Instant::now().checked_add(value).is_none() {
        return Err(Error::InvalidInput(
            "supply a positive, representable timeout or polling interval",
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_hints_only_apply_to_backpressure() {
        let codes: Vec<u16> = (100..=599)
            .filter(|&code| retryable(StatusCode::from_u16(code).unwrap()))
            .collect();
        assert_eq!(codes, [429, 503]);
    }

    #[test]
    fn transport_backoff_is_capped_across_the_whole_attempt_budget() {
        let delays: Vec<u128> = (1..8)
            .map(|attempt| transport_backoff(attempt).as_millis())
            .collect();
        assert_eq!(delays, [100, 200, 400, 800, 1000, 1000, 1000]);
    }
}
