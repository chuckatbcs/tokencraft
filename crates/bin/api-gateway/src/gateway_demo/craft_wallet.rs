//! Server-side billing client for the account-owned Craft Wallet.

use std::{sync::Arc, time::Duration};

use anyhow::{Context, ensure};
use axum::{
    Extension, Json, Router,
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, header},
    routing::get,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use reqwest::{Client, Method, Url};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use utoipa::{IntoParams, ToSchema};

use super::{access::ScopeQuery, funding_access, requests::valid_idempotency_key};
use crate::{
    error::{ApiError, ApiResult},
    middleware::AuthContext,
    state::AppState,
};

#[cfg(test)]
mod reader_contract;
mod reads;
mod settlement;
#[cfg(test)]
mod tests;

pub(super) use settlement::{queue, spawn};

const PATH: &str = "/v1/billing/craft-wallet";
const PRIVATE_BINDING_ORIGIN: &str = "http://tokencraft-wallet.invalid";

pub(super) struct Settings {
    origin: Url,
    console: Url,
    key: String,
    http: Client,
    read_only: bool,
}

#[derive(Clone, Copy)]
enum WalletItem {
    Topup,
    Capture,
    Release,
}

impl Settings {
    pub(super) fn load(console: &str, development: bool) -> anyhow::Result<Option<Arc<Self>>> {
        let origin = std::env::var("TOKENCRAFT_CRAFT_WALLET_ORIGIN").ok();
        let key = std::env::var("TOKENCRAFT_CRAFT_WALLET_KEY").ok();
        let read_only = match std::env::var("TOKENCRAFT_CRAFT_WALLET_READ_ONLY").as_deref() {
            Ok("true") => true,
            Ok("false") | Err(std::env::VarError::NotPresent) => false,
            _ => anyhow::bail!("set TOKENCRAFT_CRAFT_WALLET_READ_ONLY to true or false"),
        };
        let (origin, key) = match (origin, key, read_only) {
            (None, None, false) => return Ok(None),
            (Some(origin), Some(key), _) => (origin, key),
            _ => anyhow::bail!("configure both Craft Wallet connection settings"),
        };
        ensure!(
            development || read_only,
            "the Craft Wallet sandbox requires the development profile"
        );
        ensure!(
            URL_SAFE_NO_PAD
                .decode(&key)
                .is_ok_and(|bytes| bytes.len() == 32),
            "Craft Wallet requires a 32-byte base64url credential"
        );
        let parse = |raw: &str, allow_loopback: bool| -> anyhow::Result<Url> {
            let url = Url::parse(raw).context("invalid Craft Wallet origin")?;
            ensure!(
                url.has_host()
                    && url.username().is_empty()
                    && url.password().is_none()
                    && url.path() == "/"
                    && url.query().is_none()
                    && url.fragment().is_none()
                    && (url.scheme() == "https"
                        || (allow_loopback && url.scheme() == "http"
                            && matches!(
                                url.host_str(),
                                Some("localhost" | "127.0.0.1" | "[::1]")
                            ))),
                "Craft Wallet requires an exact HTTPS or loopback origin"
            );
            Ok(url)
        };
        let origin = if read_only && origin == PRIVATE_BINDING_ORIGIN {
            Url::parse(PRIVATE_BINDING_ORIGIN)?
        } else {
            parse(&origin, development)?
        };
        Ok(Some(Arc::new(Self {
            origin,
            console: parse(console, development)?,
            key,
            http: Client::builder()
                .no_proxy()
                .timeout(Duration::from_secs(8))
                .redirect(reqwest::redirect::Policy::none())
                .build()?,
            read_only,
        })))
    }

    pub(super) fn sandbox(&self) -> bool {
        !self.read_only
    }

    fn prepare_receipt(&self, receipt: &mut TopupReceipt) -> ApiResult<()> {
        if self.read_only {
            receipt.checkout_url = None;
        }
        verify_checkout(receipt)
    }

    async fn billing_response<T: DeserializeOwned>(&self, request: reqwest::RequestBuilder) -> ApiResult<T> {
        let response = request.send().await.map_err(|_| unavailable())?;
        if response.status().is_success() {
            if self.read_only && response.headers().get("X-Craft-Wallet-Environment").and_then(|value| value.to_str().ok())
                != Some("production")
            {
                return Err(unavailable());
            }
            return response.json().await.map_err(|_| unavailable());
        }
        Err(match response.status().as_u16() {
            401 => ApiError::Forbidden(
                "This TokenCraft profile needs a matching active Craft account link.".into(),
            ),
            403 => ApiError::Forbidden("This TokenCraft deployment is missing a required Craft Wallet permission.".into()),
            404 => ApiError::NotFound("Craft Wallet top-up not found.".into()),
            409 => {
                let reason = response.json::<Rejection>().await.ok();
                let message = match reason.as_ref().map(|reason| reason.error.as_str()) {
                    Some("wallet_funding_limit") => {
                        "This amount exceeds your 24-hour top-up limit. Choose a smaller amount or try again later."
                    }
                    Some("wallet_balance_limit") => {
                        "This top-up would exceed your wallet balance limit. Choose a smaller amount or check pending payments."
                    }
                    Some("wallet_checkout_limit") => {
                        "Finish an open checkout or wait for it to expire before starting another."
                    }
                    Some("wallet_account_closed") => "This Craft Wallet is closed.",
                    _ => "Craft Wallet could not accept this action. Refresh and try again.",
                };
                ApiError::Conflict(message.into())
            }
            _ => unavailable(),
        })
    }

    fn request(&self, method: Method, path: &'static str) -> reqwest::RequestBuilder {
        let mut url = self.origin.clone();
        url.set_path(path);
        self.authorize(reqwest::Request::new(method, url))
    }

    fn authorize(&self, request: reqwest::Request) -> reqwest::RequestBuilder {
        reqwest::RequestBuilder::from_parts(self.http.clone(), request)
            .bearer_auth(&self.key)
            .header("X-Craft-Client", "tokencraft")
    }

    // Choose the destination and operation before admitting one opaque identifier.
    // Recheck the final address before attaching the service credential.
    fn item_request(&self, item: WalletItem, id: &str) -> Option<reqwest::RequestBuilder> {
        if !safe_receipt_segment(id) {
            return None;
        }
        let (method, prefix, suffix) = match item {
            WalletItem::Topup => (Method::GET, "/v1/topups", None),
            WalletItem::Capture => (Method::POST, "/v2/holds", Some("capture")),
            WalletItem::Release => (Method::POST, "/v2/holds", Some("release")),
        };
        let mut request = reqwest::Request::new(method, self.origin.clone());
        let url = request.url_mut();
        url.set_path(prefix);
        url.path_segments_mut().ok()?.push(id).extend(suffix);
        if url.origin() != self.origin.origin()
            || url.query().is_some()
            || url.fragment().is_some()
            || !url.path_segments()?.eq(prefix[1..].split('/').chain([id]).chain(suffix))
        {
            return None;
        }
        Some(self.authorize(request))
    }

    fn owner_request(&self, method: Method, path: &'static str, owner: &Owner) -> reqwest::RequestBuilder {
        self.linked_request(method, path, &owner.user_id, &owner.linked_subject)
    }

    fn linked_request(&self, method: Method, path: &'static str, user: &str, subject: &str) -> reqwest::RequestBuilder {
        linked(self.request(method, path), user, subject)
    }
}

fn linked(request: reqwest::RequestBuilder, user: &str, subject: &str) -> reqwest::RequestBuilder {
    request
        .header("X-Craft-Linked-Subject", subject)
        .header("X-Craft-Local-User", user)
}

fn unavailable() -> ApiError {
    ApiError::ServiceUnavailable("Craft Wallet is temporarily unavailable.".into())
}

#[derive(Clone, Debug)]
struct Owner {
    linked_subject: String,
    user_id: String,
    account: String,
}

async fn owner(state: &AppState, auth: AuthContext, query: ScopeQuery) -> ApiResult<Owner> {
    let access = funding_access::session_access(state, auth.clone(), query).await?;
    let mut connection = state.pool.acquire().await?;
    let scope = access.scope();
    if !funding_access::owner_scope(&mut connection, scope, auth.user.id.as_str(), true).await? {
        return Err(ApiError::Forbidden(
            "Use your personal default project to access Craft Wallet.".into(),
        ));
    }
    let linked_subject = db_queries::sso::artcraft_subject(&mut *connection, &auth.user.id)
        .await?
        .ok_or_else(|| {
            ApiError::Forbidden("Connect Craft ID in settings to use Craft Wallet.".into())
        })?;
    Ok(Owner {
        linked_subject,
        user_id: auth.user.id.to_string(),
        account: scope.account.to_string(),
    })
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct WalletBalance {
    currency: String,
    /// Signed integer string in units of 10^-24 USD.
    pub(super) posted_usd_units: String,
    /// Spendable units of 10^-24 USD, as an integer string.
    pub(super) available_usd_units: String,
    /// Held units of 10^-24 USD, as an integer string.
    pub(super) reserved_usd_units: String,
    pub(super) under_review: bool,
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct WalletPageQuery {
    account_id: Option<String>,
    project_id: Option<String>,
    /// Fetch records older than the prior page's next cursor.
    before: Option<String>,
    /// Page size from 1 to 100. Defaults to 25.
    limit: Option<u8>,
}

impl WalletPageQuery {
    fn scope(&self) -> ScopeQuery {
        ScopeQuery { account_id: self.account_id.clone(), project_id: self.project_id.clone() }
    }

    fn page_request(&self, wallet: &Settings, path: &'static str, owner: &Owner) -> ApiResult<reqwest::RequestBuilder> {
        let limit = self.limit.unwrap_or(25);
        if !(1..=100).contains(&limit) {
            return Err(ApiError::BadRequest("Supply a page size from 1 to 100.".into()));
        }
        let request = wallet.owner_request(Method::GET, path, owner).query(&[("limit", limit)]);
        Ok(match &self.before {
            Some(before) => request.query(&[("before", before)]),
            None => request,
        })
    }
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
struct WalletEntry {
    id: String,
    kind: String,
    caller: String,
    /// Request ID for TokenCraft job entries.
    reference: Option<String>,
    /// Signed integer string in units of 10^-24 USD.
    delta_usd_units: String,
    posted_at: chrono::DateTime<chrono::Utc>,
}

#[derive(Deserialize, Serialize, ToSchema)]
pub(super) struct WalletHistory {
    entries: Vec<WalletEntry>,
    // An explicit null is the end of history. A missing field is contract drift.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    next: Option<String>,
}

#[derive(Clone, Copy, Default, Deserialize, PartialEq, Eq, Serialize, ToSchema)]
#[serde(rename_all = "lowercase")]
enum PaymentProvider {
    #[default]
    Stripe,
    Paypal,
}

#[derive(Deserialize, Serialize, ToSchema)]
struct PaymentOption {
    id: PaymentProvider,
    label: String,
}

#[derive(Deserialize, Serialize, ToSchema)]
pub(super) struct FundingOptions {
    packs: Vec<u32>,
    providers: Vec<PaymentOption>,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
pub(super) struct TopupRequest {
    amount_cents: u32,
    #[serde(default)]
    provider: PaymentProvider,
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(rename_all = "camelCase")]
pub(super) struct TopupReceipt {
    id: String,
    #[serde(default)]
    provider: PaymentProvider,
    currency: String,
    amount_cents: u32,
    checkout_url: Option<String>,
    closed_at: Option<String>,
    paid_at: Option<String>,
    created_at: Option<chrono::DateTime<chrono::Utc>>,
    expires_at: String,
    refunded_cents: u32,
    presentment_currency: Option<String>,
    presentment_amount: Option<String>,
}

#[derive(Deserialize, Serialize, ToSchema)]
pub(super) struct WalletTopups {
    topups: Vec<TopupReceipt>,
    next: Option<String>,
}

fn verify_checkout(receipt: &TopupReceipt) -> ApiResult<()> {
    if let Some(value) = &receipt.checkout_url {
        let url = Url::parse(value).map_err(|_| unavailable())?;
        let origin = match receipt.provider {
            PaymentProvider::Stripe => "https://checkout.stripe.com",
            PaymentProvider::Paypal => "https://www.sandbox.paypal.com",
        };
        if url.origin().ascii_serialization() != origin
            || !url.username().is_empty()
            || url.password().is_some()
            || (receipt.provider == PaymentProvider::Stripe
                && !url.path().strip_prefix("/c/pay/cs_test_").is_some_and(|id| {
                    !id.is_empty() && id.bytes().all(|byte| byte.is_ascii_alphanumeric())
                }))
            || (receipt.provider == PaymentProvider::Paypal && url.path() != "/checkoutnow")
        {
            return Err(unavailable());
        }
    }
    Ok(())
}

fn safe_receipt_segment(id: &str) -> bool {
    id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id.len() <= 128
        && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
}

fn safe_history_cursor(id: &str) -> bool {
    id.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && id.len() <= 128
        && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
}

#[utoipa::path(get, path = "/v1/billing/craft-wallet", tag = "billing", params(ScopeQuery),
    security(("session_cookie" = [])),
    responses((status = 200, description = "USD balance for the linked Craft account.", body = WalletBalance)))]
pub(super) async fn balance(
    State(state): State<AppState>,
    Extension(wallet): Extension<Arc<Settings>>,
    auth: AuthContext,
    Query(query): Query<ScopeQuery>,
) -> ApiResult<Json<WalletBalance>> {
    let owner = owner(&state, auth, query).await?;
    Ok(Json(
        linked_balance(&wallet, &owner.user_id, &owner.linked_subject).await?,
    ))
}

#[utoipa::path(get, path = "/v1/billing/craft-wallet/history", tag = "billing", params(WalletPageQuery),
    security(("session_cookie" = [])),
    responses((status = 200, description = "Posted activity for the linked Craft account.", body = WalletHistory)))]
pub(super) async fn history(
    State(state): State<AppState>,
    Extension(wallet): Extension<Arc<Settings>>,
    auth: AuthContext,
    Query(query): Query<WalletPageQuery>,
) -> ApiResult<Json<WalletHistory>> {
    if query.before.as_ref().is_some_and(|before| {
        !safe_history_cursor(before)
    }) {
        return Err(ApiError::BadRequest("Supply a valid wallet activity cursor.".into()));
    }
    let owner = owner(&state, auth, query.scope()).await?;
    Ok(Json(reads::history_page(&wallet, &owner, &query).await?))
}

#[utoipa::path(get, path = "/v1/billing/craft-wallet/topups", tag = "billing", params(WalletPageQuery),
    security(("session_cookie" = [])),
    responses((status = 200, description = "TokenCraft top-up receipts for the linked Craft account.", body = WalletTopups)))]
pub(super) async fn list_topups(
    State(state): State<AppState>,
    Extension(wallet): Extension<Arc<Settings>>,
    auth: AuthContext,
    Query(query): Query<WalletPageQuery>,
) -> ApiResult<Json<WalletTopups>> {
    if query.before.as_deref().is_some_and(|before| !safe_receipt_segment(before)) {
        return Err(ApiError::BadRequest("Supply a valid top-up cursor.".into()));
    }
    let owner = owner(&state, auth, query.scope()).await?;
    let mut page: WalletTopups = wallet.billing_response(query.page_request(&wallet, "/v1/topups", &owner)?).await?;
    for receipt in &mut page.topups {
        wallet.prepare_receipt(receipt)?;
    }
    Ok(Json(page))
}

#[utoipa::path(get, path = "/v1/billing/craft-wallet/options", tag = "billing", params(ScopeQuery),
    security(("session_cookie" = [])),
    responses((status = 200, description = "Available payment providers and USD top-ups.", body = FundingOptions)))]
pub(super) async fn funding_options(
    State(state): State<AppState>,
    Extension(wallet): Extension<Arc<Settings>>,
    auth: AuthContext,
    Query(query): Query<ScopeQuery>,
) -> ApiResult<Json<FundingOptions>> {
    let owner = owner(&state, auth, query).await?;
    if wallet.read_only {
        return Ok(Json(FundingOptions { packs: vec![], providers: vec![] }));
    }
    Ok(Json(wallet.billing_response(wallet.owner_request(Method::GET, "/v1/topups/options", &owner)).await?))
}

#[utoipa::path(post, path = "/v1/billing/craft-wallet/topups", tag = "billing", params(ScopeQuery,
    ("Idempotency-Key" = String, Header, description = "Stable key for the top-up intent.")),
    request_body = TopupRequest, security(("session_cookie" = [])),
    responses((status = 200, description = "Sandbox checkout for a USD top-up.", body = TopupReceipt)))]
pub(super) async fn start(
    State(state): State<AppState>,
    Extension(wallet): Extension<Arc<Settings>>,
    auth: AuthContext,
    Query(query): Query<ScopeQuery>,
    headers: HeaderMap,
    Json(input): Json<TopupRequest>,
) -> ApiResult<Json<TopupReceipt>> {
    if headers
        .get(header::ORIGIN)
        .and_then(|value| value.to_str().ok())
        != Some(wallet.console.origin().ascii_serialization().as_str())
    {
        return Err(ApiError::Forbidden(
            "Start the top-up from the TokenCraft console.".into(),
        ));
    }
    let mut keys = headers.get_all("idempotency-key").iter();
    let key = keys
        .next()
        .and_then(|value| value.to_str().ok())
        .filter(|value| keys.next().is_none() && valid_idempotency_key(value))
        .ok_or_else(|| ApiError::BadRequest("Supply one valid Idempotency-Key.".into()))?;
    if !matches!(input.amount_cents, 1000 | 2500 | 5000) {
        return Err(ApiError::BadRequest("Choose a listed USD top-up.".into()));
    }
    let owner = owner(&state, auth, query).await?;
    let receipt: TopupReceipt = wallet.billing_response(wallet.owner_request(Method::POST, "/v1/topups", &owner)
        .header("Idempotency-Key", key)
        .json(&serde_json::json!({
            "amountCents": input.amount_cents, "provider": input.provider,
            "returnPath": format!("/dashboard/{}/billing", owner.account),
        }))).await?;
    if receipt.provider != input.provider || receipt.amount_cents != input.amount_cents || receipt.currency != "USD" {
        return Err(unavailable());
    }
    verify_checkout(&receipt)?;
    Ok(Json(receipt))
}

#[utoipa::path(get, path = "/v1/billing/craft-wallet/topups/{id}", tag = "billing", params(ScopeQuery,
    ("id" = String, Path, description = "Craft Wallet top-up ID.")), security(("session_cookie" = [])),
    responses((status = 200, description = "The linked account's top-up receipt.", body = TopupReceipt)))]
pub(super) async fn status(
    State(state): State<AppState>,
    Extension(wallet): Extension<Arc<Settings>>,
    auth: AuthContext,
    Path(id): Path<String>,
    Query(query): Query<ScopeQuery>,
) -> ApiResult<Json<TopupReceipt>> {
    let request = wallet.item_request(WalletItem::Topup, &id)
        .ok_or_else(|| ApiError::NotFound("Craft Wallet top-up not found.".into()))?;
    let owner = owner(&state, auth, query).await?;
    let mut receipt: TopupReceipt = wallet
        .billing_response(linked(request, &owner.user_id, &owner.linked_subject))
        .await?;
    if receipt.id != id {
        return Err(unavailable());
    }
    wallet.prepare_receipt(&mut receipt)?;
    Ok(Json(receipt))
}

pub(super) fn routes(wallet: Arc<Settings>) -> Router<AppState> {
    let topups = get(list_topups);
    let topups = if wallet.sandbox() {
        topups.post(start).layer(DefaultBodyLimit::max(2048))
    } else {
        topups
    };
    Router::new()
        .route(PATH, get(balance))
        .route("/v1/billing/craft-wallet/history", get(history))
        .route("/v1/billing/craft-wallet/options", get(funding_options))
        .route("/v1/billing/craft-wallet/topups", topups)
        .route("/v1/billing/craft-wallet/topups/:id", get(status))
        .layer(Extension(wallet))
        .layer(axum::middleware::map_response(
            |mut response: axum::response::Response| async move {
                response.headers_mut().insert(
                    header::CACHE_CONTROL,
                    header::HeaderValue::from_static("no-store"),
                );
                response
            },
        ))
}

#[derive(Deserialize)]
struct Rejection {
    error: String,
}

pub(super) async fn linked_balance(
    wallet: &Settings,
    user: &str,
    subject: &str,
) -> ApiResult<WalletBalance> {
    let balance: WalletBalance = wallet.billing_response(
        wallet.linked_request(Method::GET, "/v2/wallet", user, subject),
    ).await?;
    balance.checked()
}
