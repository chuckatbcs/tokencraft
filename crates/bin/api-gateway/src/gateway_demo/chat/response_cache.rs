use std::time::Duration;

use axum::http::{HeaderMap, HeaderValue, StatusCode};
use chrono::{DateTime, Utc};
use db_queries::{
    gateway_chat_response_cache::{self as storage, CacheKey, Reservation},
    gateway_requests::RequestScope,
    gateway_response_cache_activity::{self as activity, Reuse},
};
use ids::GatewayRequestId;
use tokio::{sync::Semaphore, time};

use super::super::{
    access::Access,
    catalog::{digest, Adapter},
    catalog_refresh::CatalogStore,
    chat_input,
    providers::ProviderRuntime,
    read_capacity::scope_read,
    requests::{validate_app_ref, AdmissionInput, QuoteSelection},
    routing_policy::Policies,
    write_capacity::WriteKind,
};
use super::{header, ChatError, Wire};
use crate::error::ApiError;

pub(crate) const OPT_IN: &str = "x-tokencraft-cache";
pub(crate) const TTL_OPT_IN: &str = "x-tokencraft-cache-ttl";
pub(crate) const STATUS: &str = "tokencraft-cache-status";
const DEFAULT_TTL_SECONDS: u16 = 300;
static ACTIVITY_WRITES: Semaphore = Semaphore::const_new(8);

fn cache_ttl(headers: &HeaderMap) -> Result<Option<u16>, ChatError> {
    let opt_in = header(headers, OPT_IN)?;
    if let Some(seconds) = header(headers, TTL_OPT_IN)? {
        if opt_in.is_some() {
            return Err(ChatError::parameter(
                "conflicting_parameters",
                "Supply either X-TokenCraft-Cache or X-TokenCraft-Cache-TTL.",
                TTL_OPT_IN,
            ));
        }
        return seconds.parse::<u16>().ok()
            .filter(|ttl| (1..=DEFAULT_TTL_SECONDS).contains(ttl) && seconds.bytes().all(|byte| byte.is_ascii_digit()))
            .map(Some)
            .ok_or_else(|| ChatError::parameter("invalid_cache_option", "Use a cache lifetime of 1 to 300 whole seconds.", TTL_OPT_IN));
    }
    match opt_in {
        None | Some("false") => Ok(None),
        Some("true") => Ok(Some(DEFAULT_TTL_SECONDS)),
        _ => Err(ChatError::parameter("invalid_cache_option", "Use true or false for X-TokenCraft-Cache.", OPT_IN)),
    }
}

pub(super) struct CacheRequest<'a, 'scope> {
    pub pool: &'a db::PgPool,
    pub catalog: &'a CatalogStore,
    pub runtime: &'a ProviderRuntime,
    pub access: &'scope Access,
    pub scope: RequestScope<'scope>,
    pub wire: &'a Wire,
    pub headers: &'a HeaderMap,
    pub request: &'a AdmissionInput,
    pub explicit_key: bool,
    pub has_metadata: bool,
}

pub(super) enum Cache<'a> {
    Disabled,
    Bypass,
    Reserved(CacheSlot<'a>),
}

pub(super) struct CacheSlot<'a> {
    key: CacheKey<'a>,
    fingerprint: String,
    nonce: String,
    catalog_revision: String,
    model_retire_at: Option<DateTime<Utc>>,
    was_ready: bool,
}

impl Cache<'_> {
    pub(super) async fn validate_output(
        &self,
        pool: &db::PgPool,
        result: &chat_input::ChatResult,
        replayed: bool,
    ) -> Result<(), ChatError> {
        let Self::Reserved(slot) = self else {
            return Ok(());
        };
        if result.tool_calls.is_empty() && result.images.is_empty() && result.audio.is_none() {
            return Ok(());
        }
        if let Err(error) = storage::expire(pool, slot.key, &slot.nonce).await {
            tracing::debug!(%error, "could not expire cache slot for non-text output");
        }
        if replayed {
            return Err(ChatError::new(
                StatusCode::CONFLICT,
                "cache_invalidated",
                "The stored result has non-text output. Retry to request a current response.",
            ));
        }
        Ok(())
    }

    pub(super) fn admission_key(&self) -> Option<&str> {
        match self {
            Self::Reserved(slot) => Some(&slot.nonce),
            _ => None,
        }
    }

    pub(super) fn reuses_response(&self, replayed: bool) -> bool {
        matches!(self, Self::Reserved(_)) && replayed
    }

    pub(super) fn status(&self, replayed: bool) -> Option<HeaderValue> {
        let value = match (self, replayed) {
            (Self::Disabled, _) => return None,
            (Self::Bypass, _) => "BYPASS",
            (Self::Reserved(slot), true) if slot.was_ready => "HIT",
            (Self::Reserved(_), true) => "COALESCED",
            (Self::Reserved(_), false) => "MISS",
        };
        Some(HeaderValue::from_static(value))
    }

    /// Recheck opt-in replays immediately before handing off the response. Normal
    /// admission already verifies credentials and the buffered path verifies content.
    pub(super) async fn confirm(
        &self,
        pool: &db::PgPool,
        catalog: &CatalogStore,
        replayed: bool,
    ) -> Result<(), ChatError> {
        let Self::Reserved(slot) = self else {
            return Ok(());
        };
        if !replayed {
            return Ok(());
        }
        let current = scope_read(pool, async |connection| {
            Ok(storage::get(connection, slot.key).await?)
        })
        .await?;
        if catalog.current().revision != slot.catalog_revision
            || slot.model_retire_at.is_some_and(|deadline| Utc::now() >= deadline)
            || !current.is_some_and(|entry| {
                entry.live
                    && entry.ready
                    && entry.fingerprint == slot.fingerprint
                    && entry.nonce == slot.nonce
            })
        {
            return Err(ChatError::new(StatusCode::CONFLICT, "cache_invalidated",
                "The cached response expired or its routing policy changed. Retry to request a current response."));
        }
        Ok(())
    }

    /// Count a successful gateway handoff once, independently of the request's original receipt.
    /// Activity pressure may drop evidence and must leave the response available.
    pub(super) async fn observe_reuse(
        &self,
        pool: &db::PgPool,
        request: &GatewayRequestId,
        actor_id: &str,
        replayed: bool,
    ) {
        let (Self::Reserved(slot), true) = (self, replayed) else { return };
        let Ok(_permit) = ACTIVITY_WRITES.try_acquire() else { return };
        let outcome = if slot.was_ready { Reuse::Hit } else { Reuse::Coalesced };
        let shard = i16::from(rand::random::<u8>() % activity::SHARDS);
        let result = time::timeout(Duration::from_millis(75), async {
            let mut tx = pool.begin().await?;
            sqlx::query(
                "SELECT set_config(name, least(limit_ms, coalesce(nullif(setting::int, 0), limit_ms))::text, true)
                 FROM pg_settings
                 JOIN (VALUES ('lock_timeout', 25), ('statement_timeout', 50)) AS limits(name, limit_ms) USING (name)",
            ).execute(&mut *tx).await?;
            activity::record(&mut tx, slot.key.scope, request, slot.key.credential_id, actor_id, shard, outcome).await?;
            tx.commit().await
        }).await;
        match result {
            Ok(Ok(())) => {},
            Ok(Err(error)) => tracing::debug!(sqlstate = ?error.as_database_error().and_then(|e| e.code()), "response cache activity write skipped"),
            Err(_) => tracing::debug!("response cache activity write timed out"),
        }
    }
}

pub(super) async fn prepare<'scope>(
    context: CacheRequest<'_, 'scope>,
) -> Result<Cache<'scope>, ChatError> {
    let CacheRequest {
        pool,
        catalog,
        runtime,
        access,
        scope,
        wire,
        headers,
        request,
        explicit_key,
        has_metadata,
    } = context;
    let Some(ttl_seconds) = cache_ttl(headers)? else { return Ok(Cache::Disabled) };
    let Some(credential_id) = access.admitting_key_id.as_deref() else {
        return Ok(Cache::Bypass);
    };
    if explicit_key || has_metadata || request.input.reasoning_max_tokens.is_some()
        || !matches!(wire, Wire::Chat { .. })
        || request.stream
        || request.webhook_subscription_id.is_some()
        || !matches!(request.selection, QuoteSelection::Chat)
        || request.input.is_auto()
        || super::shortcuts::Shortcut::parse(&request.input.model).is_some()
        || !request.chat_parameters.is_empty()
        || ["traceparent", "tracestate", "baggage"]
            .iter()
            .any(|header| headers.contains_key(*header))
    {
        return Ok(Cache::Bypass);
    }
    let Some(messages) = &request.messages else {
        return Ok(Cache::Bypass);
    };
    let mut quote = request.input.clone();
    chat_input::bind_operation(&mut quote.operation, messages, &request.chat_parameters, request.chat_options)?;
    if quote.operation.is_some() {
        return Ok(Cache::Bypass);
    }
    quote.normalize()?;
    validate_app_ref(request.app_ref.as_deref())?;

    // Use the ordinary admission lane for this short write. Scope and version
    // checks run while the account's policy writers are excluded.
    let mut write = WriteKind::Admission.begin(pool, scope.account).await?;
    let tx = write.transaction();
    access.lock_mutation_subject(tx).await?;
    access.lock_submission_authority(tx).await?;
    let policies = Policies::load_for(&mut **tx, scope, access).await?;
    let catalog = catalog.current();
    // A review can expire without a catalog or policy revision. Admit normally
    // when freshness is required so the route and send fences evaluate it.
    if policies.data_requirements_in_cell(&catalog, quote.data_requirements.as_ref()).require_current_assurance == Some(true) {
        return Ok(Cache::Bypass);
    }
    let model_retire_at = catalog.model_expiration(&quote.model);
    if model_retire_at.is_some_and(|deadline| Utc::now() >= deadline) {
        return Ok(Cache::Bypass);
    }
    let mut bindings = Vec::new();
    for offer in catalog.offers.iter().filter(|offer| {
        offer.adapter == Adapter::OpenAiCompatibleChat
            && quote.considers(&catalog, offer)
            && offer.service_tier == quote.service_tier
            && offer.supports_reasoning(quote.reasoning_effort)
            && quote
                .provider
                .as_ref()
                .is_none_or(|provider| &offer.provider == provider)
            && policies.allows_offer(&catalog, offer, scope)
    }) {
        let Some(binding) = runtime.managed_offer_billing_binding(offer) else {
            return Ok(Cache::Bypass);
        };
        if offer
            .local_binding
            .as_deref()
            .is_some_and(|name| runtime.compute_stack(name).is_some())
        {
            return Ok(Cache::Bypass);
        }
        bindings.push((&offer.id, binding));
    }
    if bindings.is_empty() {
        return Ok(Cache::Bypass);
    }
    let scope_identity = (scope.account.as_str(), scope.project.as_str(), credential_id, &access.actor_id,
        scope.client_ref, &request.app_ref);
    let policy_identity = (&catalog.revision, policies.organization.revision, policies.project.revision,
        bindings, runtime.managed_credits_enabled);
    let request_identity = (quote, messages, request.chat_options);
    let identity = if ttl_seconds == DEFAULT_TTL_SECONDS {
        serde_json::to_vec(&("chat-response-cache:v1", scope_identity, policy_identity, request_identity))
    } else {
        serde_json::to_vec(&("chat-response-cache:ttl:v1", ttl_seconds, scope_identity, policy_identity, request_identity))
    }.map_err(|_| ApiError::Internal("could not encode cache identity".into()))?;
    let fingerprint = runtime.payloads.fingerprint(&identity);
    let bucket = u8::from_str_radix(&fingerprint[..2], 16)
        .expect("fingerprint is hex")
        .into();
    let key = CacheKey {
        scope,
        credential_id,
        bucket,
    };
    storage::lock(&mut **tx, key)
        .await
        .map_err(ApiError::from)?;
    if let Some(entry) = storage::get(&mut **tx, key).await.map_err(ApiError::from)? {
        let matches = entry.fingerprint == fingerprint;
        let occupied = entry.pending || entry.reservation_open || entry.live && entry.ready;
        if !matches && occupied {
            return Ok(Cache::Bypass);
        }
        if matches && occupied {
            return Ok(Cache::Reserved(CacheSlot {
                key,
                fingerprint,
                nonce: entry.nonce,
                catalog_revision: catalog.revision.clone(),
                model_retire_at,
                was_ready: entry.live && entry.ready,
            }));
        }
    }
    let nonce = GatewayRequestId::generate().to_string();
    let admission_digest = digest(nonce.as_bytes());
    storage::reserve(
        &mut **tx,
        key,
        Reservation {
            actor_id: &access.actor_id,
            app_ref: request.app_ref.as_deref(),
            fingerprint: &fingerprint,
            nonce: &nonce,
            admission_digest: &admission_digest,
            catalog_revision: &catalog.revision,
            organization_revision: policies.organization.revision,
            project_revision: policies.project.revision,
            ttl_seconds,
        },
    )
    .await
    .map_err(ApiError::from)?;
    write.commit().await?;
    // Keep expiry cleanup off the reservation transaction's lock graph.
    if let Err(error) = storage::prune(pool).await {
        tracing::debug!(%error, "cache slot pruning failed");
    }
    Ok(Cache::Reserved(CacheSlot {
        key,
        fingerprint,
        nonce,
        catalog_revision: catalog.revision.clone(),
        model_retire_at,
        was_ready: false,
    }))
}
