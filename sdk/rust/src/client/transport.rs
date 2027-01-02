//! HTTP construction, authentication, deadlines and response decoding.
//! Only the explicitly replayable operations may issue another attempt.
use std::time::Duration;

use reqwest::header::{
    ACCEPT, AUTHORIZATION, CACHE_CONTROL, ETAG, HeaderMap, HeaderValue, IF_NONE_MATCH,
};
use reqwest::{Client, Method, RequestBuilder, Response, StatusCode, Url};
use serde::de::DeserializeOwned;

use super::TokenCraftClient;
use super::retry::{retry_after, retryable, transport_backoff, validate_duration};
use crate::content::verify_download;
use crate::{ArtifactRef, Error, VerifiedArtifact, WaitOptions, valid_id};

impl TokenCraftClient {
    pub fn new(base_url: &str, api_key: Option<&str>) -> Result<Self, Error> {
        Self::with_timeout(base_url, api_key, Duration::from_secs(30))
    }

    pub fn with_timeout(
        base_url: &str,
        api_key: Option<&str>,
        timeout: Duration,
    ) -> Result<Self, Error> {
        validate_duration(timeout)?;
        let invalid_url = || {
            Error::InvalidInput(
                "use HTTPS or loopback HTTP without URL credentials, query or fragment",
            )
        };
        let mut origin = Url::parse(base_url).map_err(|_| invalid_url())?;
        let loopback = matches!(origin.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if !(origin.scheme() == "https" || (origin.scheme() == "http" && loopback))
            || !origin.username().is_empty()
            || origin.password().is_some()
            || origin.query().is_some()
            || origin.fragment().is_some()
        {
            return Err(invalid_url());
        }
        if !origin.path().ends_with('/') {
            origin
                .path_segments_mut()
                .map_err(|_| invalid_url())?
                .push("");
        }

        let bearer = api_key
            .map(|value| {
                let invalid = || Error::InvalidInput("supply a valid TokenCraft API key");
                if value.is_empty()
                    || value.len() > 512
                    || !value.bytes().all(|byte| byte.is_ascii_graphic())
                {
                    return Err(invalid());
                }
                let mut header =
                    HeaderValue::from_str(&format!("Bearer {value}")).map_err(|_| invalid())?;
                header.set_sensitive(true);
                Ok(header)
            })
            .transpose()?;

        let mut builder = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .retry(reqwest::retry::never())
            .timeout(timeout);
        if loopback {
            builder = builder.no_proxy();
        }
        let http = builder
            .build()
            .map_err(|source| Error::from_http(source, None))?;
        Ok(Self {
            origin,
            bearer,
            http,
            app_ref: None,
            submit_traceparent: None,
            timeout,
            submit_max_attempts: 1,
            download_max_attempts: 1,
            usage_max_attempts: 1,
        })
    }

    pub(crate) async fn poll<T: DeserializeOwned>(
        &self,
        request: RequestBuilder,
        id: &str,
        options: WaitOptions,
        done: impl Fn(&T) -> Result<bool, Error>,
    ) -> Result<T, Error> {
        validate_duration(options.timeout)?;
        validate_duration(options.poll_interval)?;
        tokio::time::timeout(options.timeout, async {
            let mut validator: Option<HeaderValue> = None;
            loop {
                let mut request = request
                    .try_clone()
                    .ok_or(Error::InvalidInput("polling request cannot be replayed"))?;
                if let Some(tag) = &validator {
                    request = request.header(IF_NONE_MATCH, tag.clone());
                }
                let suggested_delay = match Self::poll_once::<T>(request, id, &mut validator).await
                {
                    Ok((Some(value), _)) if done(&value)? => return Ok(value),
                    Ok((_, delay)) => delay,
                    Err(Error::Transport { .. } | Error::Timeout { .. }) => Duration::ZERO,
                    Err(error) => return Err(error),
                };
                let delay = options.poll_interval.max(suggested_delay);
                tokio::time::sleep(delay.min(options.timeout)).await;
            }
        })
        .await
        .map_err(|_| Error::Timeout {
            request_id: Some(id.to_owned()),
        })?
    }

    async fn poll_once<T: DeserializeOwned>(
        request: RequestBuilder,
        id: &str,
        validator: &mut Option<HeaderValue>,
    ) -> Result<(Option<T>, Duration), Error> {
        let response = request
            .send()
            .await
            .map_err(|source| Error::from_http(source, Some(id.to_owned())))?;
        let status = response.status();
        let suggested_delay = retry_after(&response);
        let unchanged = status == StatusCode::NOT_MODIFIED && validator.is_some();
        let unavailable = retryable(status) && suggested_delay.is_some();
        let delay = suggested_delay.unwrap_or_default();
        if unchanged || unavailable {
            return Ok((None, delay));
        }
        let tag = response.headers().get(ETAG).cloned();
        let value = Self::decode(response, Some(id)).await?;
        *validator = tag;
        Ok((Some(value), delay))
    }

    pub(crate) fn request_for(
        &self,
        method: Method,
        id: &str,
        suffix: &str,
    ) -> Result<RequestBuilder, Error> {
        if !valid_id(id, "req_") {
            return Err(Error::InvalidInput("supply a valid TokenCraft request ID"));
        }
        self.request(method, &format!("v1/requests/{id}{suffix}"), true)
    }

    pub(crate) fn request(
        &self,
        method: Method,
        path: &str,
        authenticated: bool,
    ) -> Result<RequestBuilder, Error> {
        let url = self
            .origin
            .join(path)
            .map_err(|_| Error::InvalidInput("invalid gateway route"))?;
        let request = self
            .http
            .request(method, url)
            .header(ACCEPT, "application/json");
        if authenticated {
            Ok(request.header(
                AUTHORIZATION,
                self.bearer.as_ref().ok_or(Error::MissingKey)?.clone(),
            ))
        } else {
            Ok(request)
        }
    }

    pub(crate) async fn send<T: DeserializeOwned>(
        &self,
        request: RequestBuilder,
        id_hint: Option<&str>,
    ) -> Result<T, Error> {
        let response = request
            .send()
            .await
            .map_err(|source| Error::from_http(source, id_hint.map(str::to_owned)))?;
        Self::decode(response, id_hint).await
    }

    pub(crate) async fn download_verified(
        &self,
        request: RequestBuilder,
        id: &str,
        reference: Option<&ArtifactRef>,
        max_bytes: usize,
    ) -> Result<VerifiedArtifact, Error> {
        let mut headers = HeaderMap::new();
        headers.insert(ACCEPT, HeaderValue::from_static("application/octet-stream"));
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
        let request = request.headers(headers);

        let deadline = tokio::time::Instant::now() + self.timeout;
        let mut request_id = id.to_owned();
        let mut remaining = self.download_max_attempts;
        let result = tokio::time::timeout_at(deadline, async {
            loop {
                if tokio::time::Instant::now() >= deadline {
                    return Err(Error::Timeout {
                        request_id: Some(request_id.clone()),
                    });
                }
                remaining -= 1;
                let may_retry = remaining > 0;
                let attempt_number = self.download_max_attempts - remaining;
                let attempt = request
                    .try_clone()
                    .ok_or(Error::InvalidInput("download request cannot be replayed"))?;
                let response = match attempt.send().await {
                    Ok(response) => response,
                    Err(source) if may_retry && source.is_request() && !source.is_timeout() => {
                        tokio::time::sleep(transport_backoff(attempt_number)).await;
                        continue;
                    }
                    Err(source) => return Err(Error::from_http(source, Some(request_id.clone()))),
                };
                if let Some(id) = response_request_id(&response) {
                    request_id = id.to_owned();
                }
                if may_retry && retryable(response.status()) {
                    if let Some(delay) = retry_after(&response) {
                        drop(response);
                        tokio::time::sleep(delay.min(self.timeout)).await;
                        continue;
                    }
                }
                match verify_download(response, &request_id, reference, max_bytes).await {
                    Err(Error::Transport { .. }) if may_retry => {
                        tokio::time::sleep(transport_backoff(attempt_number)).await;
                    }
                    result => return result,
                }
            }
        })
        .await;
        result.map_err(|_| Error::Timeout {
            request_id: Some(request_id),
        })?
    }

    pub(super) async fn decode<T: DeserializeOwned>(
        response: Response,
        id_hint: Option<&str>,
    ) -> Result<T, Error> {
        let (response, request_id) = Self::checked_response(response, id_hint).await?;
        response
            .json()
            .await
            .map_err(|source| Error::from_http(source, request_id))
    }

    pub(crate) async fn checked_response(
        response: Response,
        id_hint: Option<&str>,
    ) -> Result<(Response, Option<String>), Error> {
        let request_id = response_request_id(&response)
            .or(id_hint)
            .map(str::to_owned);
        if response.status().is_success() {
            return Ok((response, request_id));
        }
        Err(Error::from_gateway(response, request_id).await)
    }

    pub(crate) async fn send_idempotent<T: DeserializeOwned>(
        &self,
        request: RequestBuilder,
    ) -> Result<(T, StatusCode, HeaderMap), Error> {
        if self.submit_max_attempts == 1 {
            let response = request
                .send()
                .await
                .map_err(|source| Error::from_http(source, None))?;
            return Self::decode_submission(response, None).await;
        }

        let request = request
            .build()
            .map_err(|source| Error::from_http(source, None))?;
        let mut remaining = self.submit_max_attempts;
        let mut request_id = None;
        let deadline = tokio::time::Instant::now() + self.timeout;
        let result = tokio::time::timeout_at(deadline, async {
            loop {
                if tokio::time::Instant::now() >= deadline {
                    return Err(Error::Timeout {
                        request_id: request_id.clone(),
                    });
                }
                remaining -= 1;
                let may_retry = remaining > 0;
                let attempt_number = self.submit_max_attempts - remaining;
                let attempt = request
                    .try_clone()
                    .ok_or(Error::InvalidInput("submission body cannot be replayed"))?;
                let response = match self.http.execute(attempt).await {
                    Ok(response) => response,
                    Err(source) if may_retry && source.is_request() && !source.is_timeout() => {
                        tokio::time::sleep(transport_backoff(attempt_number)).await;
                        continue;
                    }
                    Err(source) => return Err(Error::from_http(source, request_id.clone())),
                };
                if let Some(id) = response_request_id(&response) {
                    request_id = Some(id.to_owned());
                }
                if may_retry && retryable(response.status()) {
                    if let Some(delay) = retry_after(&response) {
                        drop(response);
                        tokio::time::sleep(delay.min(self.timeout)).await;
                        continue;
                    }
                }
                let successful = response.status().is_success();
                match Self::decode_submission(response, request_id.as_deref()).await {
                    Err(Error::Transport { .. }) if successful && may_retry => {
                        tokio::time::sleep(transport_backoff(attempt_number)).await;
                    }
                    result => return result,
                }
            }
        })
        .await;
        result.map_err(|_| Error::Timeout { request_id })?
    }

    async fn decode_submission<T: DeserializeOwned>(
        response: Response,
        id_hint: Option<&str>,
    ) -> Result<(T, StatusCode, HeaderMap), Error> {
        let (response, request_id) = Self::checked_response(response, id_hint).await?;
        let status = response.status();
        let headers = response.headers().clone();
        let value = response
            .json()
            .await
            .map_err(|source| Error::from_http(source, request_id))?;
        Ok((value, status, headers))
    }

    pub(super) async fn read_usage<T>(
        &self,
        request: RequestBuilder,
        consume: impl AsyncFnOnce(Response, Option<String>) -> Result<T, Error>,
    ) -> Result<T, Error> {
        if self.usage_max_attempts == 1 {
            let response = request
                .send()
                .await
                .map_err(|source| Error::from_http(source, None))?;
            let request_id = response_request_id(&response).map(str::to_owned);
            return consume(response, request_id).await;
        }
        let deadline = tokio::time::Instant::now() + self.timeout;
        let mut request_id = None;
        let mut remaining = self.usage_max_attempts;
        let result = tokio::time::timeout_at(deadline, async {
            loop {
                if tokio::time::Instant::now() >= deadline {
                    return Err(Error::Timeout {
                        request_id: request_id.clone(),
                    });
                }
                remaining -= 1;
                let attempt = request
                    .try_clone()
                    .ok_or(Error::InvalidInput("usage request cannot be replayed"))?;
                let response = attempt
                    .send()
                    .await
                    .map_err(|source| Error::from_http(source, request_id.clone()))?;
                if let Some(id) = response_request_id(&response) {
                    request_id = Some(id.to_owned());
                }
                if remaining > 0 && retryable(response.status()) {
                    if let Some(delay) = retry_after(&response) {
                        drop(response);
                        tokio::time::sleep(delay.min(self.timeout)).await;
                        continue;
                    }
                }
                return consume(response, request_id.clone()).await;
            }
        })
        .await;
        result.map_err(|_| Error::Timeout { request_id })?
    }
}

fn response_request_id(response: &Response) -> Option<&str> {
    ["tokencraft-request-id", "x-request-id"]
        .into_iter()
        .find_map(|name| {
            response
                .headers()
                .get(name)
                .and_then(|value| value.to_str().ok())
                .filter(|value| valid_id(value, "req_"))
        })
}
