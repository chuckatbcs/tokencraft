mod audio_format;
pub(super) mod animated_gif;
pub(super) mod binding_check;
pub(super) mod preflight;
pub(crate) mod completion;
pub(super) mod connector;
mod mesh_format;
pub(super) mod local_chat;
pub(super) mod rollout;
mod chat_transport;
mod fallback;
mod payloads;
mod queue;
mod raster_image;
pub(super) mod openai_image_edit;
mod static_svg;
pub(super) mod video;
mod worker;

use std::{collections::BTreeMap, sync::Arc, time::Duration};

use anyhow::{ensure, Context};
use chrono::Utc;
use db_queries::gateway_requests::{
    self,
    queued_runs::{self, ClaimedQueuePoll},
    ClaimedProviderRun, DispatchAuthorization, RequestScope, RunOutcome, UpstreamObservation,
};
use reqwest::Url;
use serde::Deserialize;
use tokio::sync::Semaphore;
use super::artifact_storage::ArtifactStorage;
use super::artifacts;
use super::catalog::{digest, Adapter, Catalog, Offer};
use super::catalog_refresh::CatalogStore;
use super::chat_input::ChatInput;
use super::data_handling::{DataHandling, DataRequirements};
use super::routing_policy::{Policies, PolicySubject};
use connector::{Connectors, FetchError};
pub(super) use connector::Connector as QueueConnector;
use queue::{Observation, Submission};
use chat_transport::{ChatCall, ChatDispatch, StreamSink};
pub(super) use chat_transport::{stream_chunk_purpose, ChatClient, SubmitOutcome};
pub(super) use fallback::approved_targets;
pub(super) use payloads::{DispatchInputKind, MAX_ENCRYPTED_RESULT_BYTES};
use payloads::{ContentEncryption, Payloads, ResultEncodingError};

pub struct ProviderRuntime {
    pub payloads: Payloads,
    completion_tokens: completion::CompletionTokens,
    pub(super) artifact_storage: Option<Arc<ArtifactStorage>>,
    pub(super) content_archive: Option<Arc<super::content_history::Store>>,
    pub(super) vault: Option<super::provider_credentials::Vault>,
    pub(super) pdf_text: Option<super::pdf_text::Extractor>,
    pub(super) pdf_ocr: Option<super::pdf_ocr::Extractor>,
    pub(super) managed_credits_enabled: bool,
    local_chat: ChatBindings,
    connectors: Connectors,
    pub(super) streams: Arc<Semaphore>,
    pub(super) stream_batch_reads: Arc<Semaphore>,
    pub(super) buffered_chat_reads: Arc<Semaphore>,
    pub(super) stream_detach_writes: Semaphore,
}

struct Binding<T> {
    digest: String,
    client: T,
    consumer_byok: Option<super::consumer_funding::Integration>,
}

type ChatBindings = BTreeMap<String, Binding<ChatClient>>;

impl ProviderRuntime {
    pub(super) fn load(catalog: &Catalog, session_secret: &str, managed_credits_enabled: bool) -> anyhow::Result<Option<Self>> {
        let (local_chat, connectors) = load_bindings(catalog)?;
        if local_chat.is_empty() && connectors.is_empty() { return Ok(None); }
        let root = std::env::var("TOKENCRAFT_DEMO_PAYLOAD_KEY")
            .context("set TOKENCRAFT_DEMO_PAYLOAD_KEY to a persistent 32-byte hex key")?;
        let mut payload_key = [0; 32];
        hex::decode_to_slice(root, &mut payload_key).map_err(|_| {
            anyhow::anyhow!("TOKENCRAFT_DEMO_PAYLOAD_KEY must be a 32-byte hex key")
        })?;
        let content = ContentEncryption::load(&payload_key, session_secret)?;
        let tenant_keys = connectors.has_tenant_keys() || local_chat.values().any(|binding| binding.client.requires_tenant_key());
        let vault = tenant_keys
            .then(|| super::provider_credentials::Vault::load(std::iter::once(&payload_key).chain(content.roots())))
            .transpose()?;
        Ok(Some(Self {
            payloads: Payloads::new(&payload_key, &content),
            completion_tokens: completion::CompletionTokens::new(&payload_key),
            artifact_storage: ArtifactStorage::load()?.map(Arc::new),
            content_archive: super::content_history::Store::load()?.map(Arc::new),
            vault,
            pdf_text: super::pdf_text::Extractor::load()?,
            pdf_ocr: super::pdf_ocr::Extractor::load()?,
            managed_credits_enabled,
            local_chat,
            connectors,
            streams: Arc::new(Semaphore::new(MAX_SSE_READERS)),
            stream_batch_reads: Arc::new(Semaphore::new(super::read_capacity::MAX_CHAT_READS_PER_STYLE)),
            buffered_chat_reads: Arc::new(Semaphore::new(super::read_capacity::MAX_CHAT_READS_PER_STYLE)),
            stream_detach_writes: Semaphore::new(1),
        }))
    }

    pub(super) fn has_chat_binding(&self, name: &str) -> bool {
        self.local_chat.contains_key(name)
    }

    pub(super) fn is_loopback_connector(&self, name: &str) -> bool {
        self.connectors.is_loopback_binding(name)
    }

    pub(super) fn compute_stacks(&self) -> impl Iterator<Item = &local_chat::compute::ComputeStack> {
        self.local_chat.values().filter_map(|binding| binding.client.compute_stack())
    }

    pub(super) fn compute_stack(&self, name: &str) -> Option<&local_chat::compute::ComputeStack> {
        self.local_chat.get(name)?.client.compute_stack()
    }

    pub(super) fn has_compute_route(
        &self,
        offer: &Offer,
        account: &ids::AccountId,
        policies: &Policies,
    ) -> bool {
        self.chat_offer(offer).and_then(|(client, _)| client.compute_stack()).is_none_or(|stack| {
            stack.has_target(account, super::compute_providers::order(policies, &stack.name))
        })
    }

    pub(super) fn chat_offer(&self, offer: &Offer) -> Option<(&ChatClient, &str)> {
        let binding = match offer.adapter {
            Adapter::OpenAiCompatibleChat => self.local_chat.get(offer.local_binding.as_deref()?),
            _ => None,
        }?;
        Some((&binding.client, &binding.digest))
    }

    pub(super) fn managed_direct_chat_binding(&self, offer: &Offer) -> Option<&str> {
        self.chat_offer(offer).filter(|(binding, _)| !binding.requires_tenant_key() && binding.compute_stack().is_none())
            .map(|(_, digest)| digest)
    }

    pub(super) fn tenant_binding(&self, name: &str) -> Option<(Adapter, &str)> {
        self.local_chat.get(name).filter(|binding| binding.client.requires_tenant_key())
            .map(|binding| (Adapter::OpenAiCompatibleChat, binding.digest.as_str()))
            .or_else(|| self.connectors.for_offer(name).filter(|binding| binding.tenant_keys)
                .map(|binding| (Adapter::ConnectorQueue, binding.digest.as_str())))
    }

    async fn pinned_credential(
        &self, pool: &db::PgPool, request: &str, binding: &str, version: Option<i32>,
    ) -> sqlx::Result<Option<reqwest::header::HeaderValue>> {
        match (&self.vault, version) {
            (Some(vault), Some(_)) => vault.pinned(pool, request, binding).await,
            _ => Ok(None),
        }
    }

    pub(super) fn pin_catalog(&self, catalog: &mut Catalog) -> anyhow::Result<()> {
        pin_catalog(catalog, &self.local_chat, &self.connectors)
    }

    pub(super) fn accepts_workflow_frame(&self, offer: &Offer) -> bool {
        self.queue_offer_binding(offer)
            .and_then(|binding| self.connectors.by_digest(binding))
            .is_some_and(|connector| connector.accepts_workflow_frames)
    }

    pub(super) fn accepts_image_edit(&self, offer: &Offer) -> bool {
        offer.image_edit && self.queue_offer_binding(offer)
            .and_then(|binding| self.connectors.by_digest(binding))
            .is_some_and(|connector| connector.accepts_image_edits)
    }

    pub(super) fn image_preview_connector(&self, binding: &str) -> Option<&QueueConnector> {
        self.connectors.by_digest(binding).filter(|connector| connector.accepts_image_previews)
    }

    pub(super) fn billing_connector(&self, digest: &str) -> Option<&QueueConnector> {
        self.connectors.by_digest(digest).filter(|connector| !connector.tenant_keys && connector.billing_evidence.enabled())
    }

    pub(super) fn managed_offer_billing_binding<'a>(&'a self, offer: &Offer) -> Option<&'a str> {
        match offer.adapter {
            Adapter::ConnectorQueue => self.managed_queue_binding(offer.local_binding.as_deref()?)
                .map(|binding| binding.digest.as_str()),
            Adapter::OpenAiCompatibleChat => self.chat_offer(offer)
                .filter(|(client, _)| !client.requires_tenant_key())
                .map(|(_, digest)| digest),
            _ => None,
        }
    }

    pub(super) fn managed_queue_binding(&self, name: &str) -> Option<&QueueConnector> {
        self.connectors.for_offer(name).filter(|binding| !binding.tenant_keys)
    }

    pub(super) fn queue_offer_binding(&self, offer: &Offer) -> Option<&str> {
        match offer.adapter {
            Adapter::ConnectorQueue => self.connectors
                .for_offer(offer.local_binding.as_deref()?).map(|binding| binding.digest.as_str()),
            _ => None,
        }
    }

    pub(super) fn connector_binding_names(&self) -> impl Iterator<Item = &str> {
        self.connectors.binding_names()
    }

}

fn load_bindings(catalog: &Catalog) -> anyhow::Result<(ChatBindings, Connectors)> {
    let chat = local_chat::load(catalog)?;
    let queue = Connectors::load(catalog)?;
    ensure!(
        !chat.iter().any(|(name, binding)| binding.client.requires_tenant_key()
            && queue.for_offer(name).is_some_and(|connector| connector.tenant_keys)),
        "tenant chat and media bindings must use distinct names"
    );
    Ok((chat, queue))
}

pub(super) fn pin_configured_catalog(
    catalog: &mut Catalog,
    candidate: Option<&mut Catalog>,
) -> anyhow::Result<()> {
    let (local_chat, connectors) = load_bindings(catalog)?;
    pin_catalog(catalog, &local_chat, &connectors)?;
    if let Some(candidate) = candidate {
        pin_catalog(candidate, &local_chat, &connectors)?;
    }
    Ok(())
}

fn pin_catalog(
    catalog: &mut Catalog,
    local_chat: &ChatBindings,
    connectors: &Connectors,
) -> anyhow::Result<()> {
    let consumer_chat = local_chat.iter().filter_map(|(name, binding)| {
        Some((name.as_str(), Adapter::OpenAiCompatibleChat, binding.consumer_byok.as_ref()?))
    });
    let consumer_queue = connectors.binding_names().filter_map(|name| {
        Some((name, Adapter::ConnectorQueue, connectors.for_offer(name)?.consumer_byok.as_ref()?))
    });
    super::consumer_funding::configure_connections(catalog, consumer_chat.chain(consumer_queue),
        |name| connectors.for_offer(name).map(|binding| binding.tenant_keys))?;
    for offer in &catalog.offers {
        if offer.capabilities.iter().any(|capability| capability.kind == super::capabilities::OperationKind::ImageToVideo) {
            ensure!(offer.local_binding.as_deref().and_then(|binding| connectors.for_offer(binding))
                .is_some_and(|binding| binding.accepts_workflow_frames),
                "offer {} requires a queue binding that accepts a first frame", offer.id);
        }
        if offer.image_edit {
            ensure!(offer.local_binding.as_deref().and_then(|binding| connectors.for_offer(binding))
                .is_some_and(|binding| binding.accepts_image_edits),
                "offer {} requires a queue binding that accepts image edits", offer.id);
        }
        if openai_image_edit::reviewed(offer) {
            ensure!(offer.local_binding.as_deref().and_then(|name| connectors.for_offer(name))
                .is_some_and(openai_image_edit::accepts_binding),
                "offer {} requires a managed GPT Image edit binding with receipt lookup and polling", offer.id);
        }
        if offer.capabilities.iter().any(|capability| capability.features.contains(&super::capabilities::Feature::ImagePreviews)) {
            ensure!(offer.adapter == Adapter::ConnectorQueue
                && offer.local_binding.as_deref().and_then(|binding| connectors.for_offer(binding))
                    .is_some_and(|binding| binding.accepts_image_previews),
                "offer {} requires a managed queue binding that accepts image previews", offer.id);
        }
        if connector::declares_compressed_images(offer) {
            ensure!(offer.local_binding.as_deref().and_then(|name| connectors.for_offer(name))
                .is_some_and(|binding| binding.accepts_jpeg_webp),
                "offer {} requires a managed queue binding that accepts JPEG and WebP", offer.id);
        }
        if animated_gif::declares(offer) {
            ensure!(offer.local_binding.as_deref().and_then(|name| connectors.for_offer(name))
                .is_some_and(|binding| binding.accepts_animated_gif),
                "offer {} requires a managed queue binding that accepts animated GIFs", offer.id);
        }
        if video::declares_seed(offer) {
            ensure!(offer.local_binding.as_deref().and_then(|name| connectors.for_offer(name))
                .is_some_and(|binding| binding.accepts_video_seed),
                "offer {} requires a managed queue binding that accepts video seed", offer.id);
        }
        if super::rerank::documents::declares(offer) {
            ensure!(offer.adapter == Adapter::ConnectorQueue
                && offer.local_binding.as_deref().and_then(|name| connectors.for_offer(name))
                    .is_some_and(|binding| binding.accepts_rerank_images),
                "offer {} requires a managed queue binding that accepts reranking with images", offer.id);
        }
        if offer.adapter.supports_chat() {
            let binding = offer.local_binding.as_ref().and_then(|name| local_chat.get(name));
            if offer.quantization.is_some() {
                ensure!(binding.is_some_and(|binding| binding.client.compute_stack().is_none()),
                    "quantization on offer {} requires a direct compatible chat binding", offer.id);
            }
            if offer.zero_rated {
                ensure!(binding.is_some_and(|binding| !binding.client.requires_tenant_key() && binding.client.compute_stack().is_none())
                    && !super::consumer_funding::is_reserved_offer(catalog, offer),
                    "zero_rated offer {} requires a direct operator-managed chat binding", offer.id);
            }
            let regions = offer.data_handling.as_ref().and_then(|policy| policy.processing_regions.as_deref());
            if let (Some(binding), Some(regions)) = (binding, regions) {
                ensure!(binding.client.covers_compute_regions(regions),
                    "processing_regions omit a configured compute target for offer {}", offer.id);
            }
        }
    }
    let digests: Vec<_> = local_chat.iter()
            .filter(|(name, _)| catalog.offers.iter().any(|offer|
                offer.adapter == Adapter::OpenAiCompatibleChat
                    && offer.local_binding.as_ref() == Some(*name)))
            .map(|(_, binding)| binding.digest.as_str())
        .chain(connectors.active_digests()).collect();
    if !digests.is_empty() {
        let encoded = if catalog.provider_connections.is_empty() {
            serde_json::to_vec(&(&catalog.revision, digests))?
        } else {
            serde_json::to_vec(&(&catalog.revision, digests, &catalog.provider_connections))?
        };
        catalog.revision = format!("demo_{}", digest(encoded));
    }
    Ok(())
}

pub(super) fn fixture_endpoint(raw: &str, path: &str) -> anyhow::Result<Url> {
    let endpoint = Url::parse(raw).map_err(|_| anyhow::anyhow!("invalid provider fixture URL"))?;
    ensure!(
        (raw.starts_with("http://127.0.0.1:") || raw.starts_with("http://[::1]:"))
            && endpoint.scheme() == "http"
            && matches!(endpoint.host_str(), Some("127.0.0.1" | "[::1]"))
            && endpoint.port().is_some_and(|port| port > 0)
            && endpoint.path() == path
            && endpoint.username().is_empty()
            && endpoint.password().is_none()
            && endpoint.query().is_none()
            && endpoint.fragment().is_none(),
        "provider fixtures require the exact endpoint on a literal loopback IP and port"
    );
    Ok(endpoint)
}

pub(super) const MAX_SSE_READERS: usize = 32;
pub(super) const MAX_PROVIDER_TASKS: usize = 4;

impl ProviderRuntime {
    pub(super) fn local_binding_digests(&self) -> impl Iterator<Item = &str> {
        self.local_chat.values().map(|binding| binding.digest.as_str())
    }

    pub(super) fn connector_binding_digests(&self) -> impl Iterator<Item = &str> {
        self.connectors.active_digests()
    }

    pub(super) fn poll_binding_digests(&self) -> impl Iterator<Item = &str> {
        self.connectors.digests()
    }

    pub(super) fn lookup_binding_digests(&self) -> impl Iterator<Item = &str> {
        self.connectors.recovery_digests()
    }
}

pub(super) fn spawn(
    pool: db::PgPool,
    runtime: Arc<ProviderRuntime>,
    catalog: Arc<CatalogStore>,
    readiness: Arc<super::readiness::Readiness>,
) {
    if runtime.vault.is_some() {
        let pool = pool.clone();
        let readiness = Arc::clone(&readiness);
        readiness.tasks().spawn(async move {
            let mut timer = tokio::time::interval(Duration::from_secs(30));
            timer.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            while readiness.work_tick(&mut timer).await {
                if let Err(error) = db_queries::gateway_provider_credentials::clear_retired(&pool).await {
                    log_database_error(&error);
                }
            }
        });
    }
    readiness.tasks().spawn(worker::run(pool, runtime, catalog, readiness));
}

async fn dispatch(
    pool: &db::PgPool,
    runtime: &ProviderRuntime,
    catalog_store: &CatalogStore,
    run: ClaimedProviderRun,
) -> sqlx::Result<()> {
    let current_catalog = catalog_store.current();
    let catalog = current_catalog.as_ref();
    let scope = RequestScope {
        account: &run.account_id,
        project: &run.project_id,
        client_ref: None,
    };
    let binding = match run.adapter.as_str() {
        "connector_queue" => runtime.connectors.name_by_digest(&run.binding_digest),
        "openai_compatible_chat" => runtime.local_chat.iter()
            .find(|(_, entry)| entry.digest == run.binding_digest).map(|(name, _)| name.as_str()),
        _ => None,
    };
    let connection = super::provider_access::connection_id(&run.provider, &run.adapter, binding);
    let active_offer = catalog.offers.iter().find(|offer| {
        offer.id == run.offer_id && offer.adapter.as_str() == run.adapter
            && offer.connection_id() == connection
    });
    if dispatch_model_retired(catalog, &run, active_offer) {
        return reject_dispatch(pool, &run, "provider_model_retired").await;
    }
    let admitted_tier = super::service_tier::ServiceTier::recorded(run.service_tier.as_deref());
    if active_offer.is_some_and(|offer| Some(offer.service_tier) != admitted_tier) {
        return reject_dispatch(pool, &run, "provider_service_tier_unavailable").await;
    }
    if let Some(requested) = run.reasoning_effort.as_deref() {
        let supported = super::reasoning::ReasoningEffort::recorded(requested).is_some_and(|effort| {
            active_offer.is_some_and(|offer| offer.supports_reasoning(Some(effort)))
        });
        if !supported {
            return reject_dispatch(pool, &run, "provider_reasoning_effort_unavailable").await;
        }
    }
    if let Some(tokens) = run.reasoning_max_tokens.as_deref() {
        if tokens.parse().ok().and_then(|tokens| active_offer?.reasoning_budget(tokens)).is_none() {
            return reject_dispatch(pool, &run, "provider_reasoning_budget_unavailable").await;
        }
    }
    let (Ok(provider), Ok(policies)) = (run.provider.parse(), Policies::load(pool, scope).await) else {
        tracing::warn!("provider dispatch policy could not be verified");
        return reject_dispatch(pool, &run, "provider_policy_unavailable").await;
    };
    let policies = policies.with_recorded_subject(PolicySubject::recorded(Some(&run.actor_id), run.admitting_key_id.as_deref()));
    if !policies.allows_principal_model(&run.model)
        || active_offer.is_some_and(|offer| !policies.allows_principal_offer(offer))
    {
        return reject_dispatch(pool, &run, "provider_blocked_by_principal_guardrail").await;
    }
    let handling = offer_data(runtime, catalog, &run);
    if !policies.allows_credential_model(&run.model)
        || active_offer.is_some_and(|offer| !policies.allows_credential_offer(offer))
        || policies.credential_data_blocked(handling)
    {
        return reject_dispatch(pool, &run, "provider_blocked_by_credential_guardrail").await;
    }
    let rejection = if active_offer.is_some_and(|offer| !runtime.has_compute_route(offer, &run.account_id, &policies)) {
        Some("compute_targets_excluded")
    } else if active_offer.is_none() || !policies.allows_provider(&provider)
        || !policies.allows_connection(catalog, &connection, scope)
    {
        Some("provider_blocked_by_policy")
    } else { None };
    if let Some(reason) = rejection {
        return reject_dispatch(pool, &run, reason).await;
    }
    let Ok(admitted) = run.data_requirements.as_ref().map(DataRequirements::deserialize).transpose() else {
        return reject_dispatch(pool, &run, "provider_policy_unavailable").await;
    };
    let rules = policies.data_requirements_in_cell(catalog, admitted.as_ref());
    if !rules.is_empty() && rules.mismatch(handling).is_some() {
        return reject_dispatch(pool, &run, "provider_data_handling_blocked").await;
    }
    if let Some(reason) = active_offer.and_then(|offer| offer.chat_limits)
        .and_then(|limits| limits.dispatch_rejection(run.chat_workload.as_ref()))
    {
        return reject_dispatch(pool, &run, reason).await;
    }
    if run.zero_rated && !super::chat::zero_rated::still_eligible(catalog, runtime, &run) {
        return reject_dispatch(pool, &run, "provider_zero_rating_unavailable").await;
    }
    if let Some(reason) = super::chat::auto_code::dispatch_rejection(catalog, runtime, &run) {
        return reject_dispatch(pool, &run, reason).await;
    }
    use fallback::ActiveOfferEstimate;
    let alternate_estimated_usd_nanos = match fallback::active_offer_estimate(pool, runtime, catalog, &run, &policies).await {
        Ok(ActiveOfferEstimate::Primary) => None,
        Ok(ActiveOfferEstimate::ApprovedAlternate(estimate)) => Some(estimate),
        _ => return reject_dispatch(pool, &run, "provider_fallback_offer_unavailable").await,
    };
    let authorization = DispatchAuthorization {
        organization: policies.organization.revision,
        project: policies.project.revision,
        alternate_estimated_usd_nanos,
        credential_model: if run.credential_version.is_some() {
            recorded_offer(runtime, catalog, &run).map(|offer| super::catalog::public_model_id(&offer.model))
        } else { None },
    };
    if run.adapter == "connector_queue" {
        return submit_connector(pool, runtime, catalog_store, run, authorization, &policies, &rules).await;
    }
    execute(pool, runtime, catalog_store, run, authorization, &policies, &rules).await
}

async fn reject_dispatch(pool: &db::PgPool, run: &ClaimedProviderRun, reason: &str) -> sqlx::Result<()> {
    gateway_requests::finish_provider_run(
        pool, &run.request_id, run.lease, RunOutcome::Rejected(reason), Default::default(),
    ).await
}

fn recorded_offer<'a>(
    runtime: &ProviderRuntime,
    catalog: &'a Catalog,
    run: &ClaimedProviderRun,
) -> Option<&'a Offer> {
    let offer = catalog.offers.iter().find(|offer| offer.id == run.offer_id)?;
    if offer.provider.as_str() != run.provider
        || offer.adapter.as_str() != run.adapter
        || offer.upstream_model.as_deref() != Some(run.upstream_model.as_str())
    {
        return None;
    }
    let binding = runtime.queue_offer_binding(offer)
        .or_else(|| runtime.chat_offer(offer).map(|(_, digest)| digest));
    if binding != Some(run.binding_digest.as_str()) {
        return None;
    }
    Some(offer)
}

fn offer_data<'a>(
    runtime: &ProviderRuntime,
    catalog: &'a Catalog,
    run: &ClaimedProviderRun,
) -> Option<&'a DataHandling> {
    recorded_offer(runtime, catalog, run)?.data_handling.as_ref()
}

fn dispatch_model_retired(catalog: &Catalog, run: &ClaimedProviderRun, offer: Option<&Offer>) -> bool {
    let now = Utc::now();
    offer.is_some_and(|offer| catalog.model_retired(&offer.model, now))
        || catalog.model_retirements.deadline(super::catalog::public_model_id(&run.model))
            .is_some_and(|deadline| now >= deadline)
}

fn data_requirements_met(
    requirements: &DataRequirements, catalog: &Catalog, runtime: &ProviderRuntime, run: &ClaimedProviderRun,
) -> bool {
    let handling = offer_data(runtime, catalog, run);
    let inside = catalog.cell_processing_regions.as_ref().is_none_or(|regions|
        super::data_handling::processing_within(regions, handling));
    inside && requirements.mismatch(handling).is_none()
}

#[derive(Default)]
struct ChatDispatchConstraints {
    quantizations: Option<Vec<super::chat::quantization::Quantization>>,
    max_price: Option<super::chat::max_price::MaxPrice>,
    prompt_cache_namespace: Option<super::chat::prompt_cache_key::Namespace>,
    response_parent: Option<ids::GatewayRequestId>,
    synthesis_sources: Vec<ids::GatewayRequestId>,
    synthesis_input_bound: Option<u32>,
}

async fn execute(
    pool: &db::PgPool,
    runtime: &ProviderRuntime,
    catalog_store: &CatalogStore,
    run: ClaimedProviderRun,
    authorization: DispatchAuthorization<'_>,
    policies: &Policies,
    data_requirements: &DataRequirements,
) -> sqlx::Result<()> {
    let id = run.request_id.as_str();
    let binding = runtime.local_chat.values().find(|entry| entry.digest == run.binding_digest);
    let Some(binding) = binding else {
        return reject_dispatch(pool, &run, "provider_binding_unavailable").await;
    };
    let Some(bytes) = runtime.payloads.open_dispatch(pool, &run, DispatchInputKind::Chat).await? else {
        return reject_dispatch(pool, &run, "provider_input_unavailable").await;
    };
    let continuation = serde_json::from_slice::<super::chat::responses::context::Dispatch<'_>>(&bytes).ok();
    let bytes = continuation.as_ref().map_or(bytes.as_slice(), |state| state.payload.get().as_bytes());
    let budget = serde_json::from_slice::<super::reasoning::Dispatch<'_>>(bytes).ok();
    let bytes = budget.as_ref().map_or(bytes, |sealed| sealed.payload.get().as_bytes());
    let (mut input, taxonomy, mut constraints) = if let Some(dispatch) = super::chat::quantization::decode_dispatch(bytes) {
        (dispatch.chat, None, ChatDispatchConstraints {
            quantizations: dispatch.requested_quantizations,
            max_price: dispatch.max_price,
            prompt_cache_namespace: dispatch.prompt_cache_namespace,
            ..Default::default()
        })
    } else if let Some((input, namespace)) =
        super::chat::prompt_cache_key::decode_dispatch(bytes)
    {
        (input, None, ChatDispatchConstraints { prompt_cache_namespace: Some(namespace), ..Default::default() })
    } else if let Some(input) = super::decisions::decode_dispatch(bytes)
        .or_else(|| super::extractions::decode_dispatch(bytes))
    {
        (input, None, ChatDispatchConstraints::default())
    } else if let Some((input, taxonomy)) = super::classifiers::materialize(pool, runtime, &run, bytes).await? {
        (input, Some(taxonomy), ChatDispatchConstraints::default())
    } else if let Some(dispatch) = super::chat_synthesis::Dispatch::decode(bytes) {
        let Some(synthesis) = dispatch.materialize(pool, runtime, &run).await? else {
            return reject_dispatch(pool, &run, "provider_synthesis_evidence_unavailable").await;
        };
        (synthesis.chat, None, ChatDispatchConstraints {
            synthesis_sources: synthesis.sources, synthesis_input_bound: Some(synthesis.max_input_tokens),
            ..Default::default()
        })
    } else {
        return reject_dispatch(pool, &run, "provider_input_unavailable").await;
    };
    if input.reasoning_effort.map(super::reasoning::ReasoningEffort::as_str) != run.reasoning_effort.as_deref() {
        return reject_dispatch(pool, &run, "provider_input_unavailable").await;
    }
    let budget = budget.map(|sealed| sealed.reasoning_budget_v1);
    if budget.map(|budget| budget.tokens.to_string()).as_deref() != run.reasoning_max_tokens.as_deref()
        || budget.is_some_and(|budget| budget.tokens >= input.max_tokens || input.reasoning_effort.is_some())
    {
        return reject_dispatch(pool, &run, "provider_input_unavailable").await;
    }
    input.reasoning_budget = budget;
    if let Some(continuation) = &continuation {
        if !continuation.hydrate(pool, runtime, &run.request_id, &mut input).await? {
            return reject_dispatch(pool, &run, "provider_response_context_unavailable").await;
        }
        constraints.response_parent = Some(continuation.previous_response_context.clone());
    }
    let Ok(rules) = policies.outbound_chat_rules() else {
        return reject_dispatch(pool, &run, "outbound_chat_policy_unavailable").await;
    };
    if let Some(rules) = &rules {
        let exact = input.extraction.as_ref().is_some_and(|selection| selection.source_evidence);
        if let Err(error) = super::extractions::enforce_source_policy(rules, &mut input.messages, exact) {
            let reason = match error {
                super::extractions::SourcePolicyError::Blocked(id) => {
                    tracing::debug!(request_id = %run.request_id, rule_id = id, "outbound chat rejected by project content policy");
                    crate::error::OUTBOUND_CHAT_TEXT_BLOCKED
                }
                super::extractions::SourcePolicyError::Changed => "extraction_source_redacted",
            };
            return reject_dispatch(pool, &run, reason).await;
        }
    }
    if continuation.as_ref().is_some_and(|state| !super::chat_input::validate_messages(&input.messages, state.max_input_tokens)) {
        return reject_dispatch(pool, &run, "provider_response_context_too_large").await;
    }
    if constraints.synthesis_input_bound.is_some_and(|bound| !super::chat_input::validate_messages(&input.messages, bound)) {
        return reject_dispatch(pool, &run, "provider_synthesis_evidence_too_large").await;
    }
    let Some(outcome) = submit_chat(
        pool, runtime, catalog_store, binding, &run, authorization, input, taxonomy.is_some(), constraints, data_requirements,
    ).await?
        else { return Ok(()); };
    match outcome {
        SubmitOutcome::Completed(completion) => {
            let observation = chat_observation(&completion);
            if let Some(taxonomy) = taxonomy {
                let labels = taxonomy.labels(&completion.result);
                let outcome = labels.as_ref().map_or(
                    RunOutcome::InvalidCompletion("provider_classification_invalid"),
                    |labels| RunOutcome::Classified { labels },
                );
                return gateway_requests::finish_provider_run(pool, id, run.lease, outcome, observation).await;
            }
            let payload = runtime.payloads.seal_result(id, &completion.result);
            let outcome = match payload.as_deref() {
                Ok(payload) => RunOutcome::Completed {
                    payload,
                    outputs: 1,
                    artifacts: &[],
                },
                Err(ResultEncodingError::TooLarge) => RunOutcome::Uncertain("provider_response_too_large"),
                Err(ResultEncodingError::Unavailable) => RunOutcome::Uncertain("provider_result_unavailable"),
            };
            gateway_requests::finish_provider_run(pool, id, run.lease, outcome, observation).await
        }
        SubmitOutcome::InvalidCompletion(completion, reason) => {
            // The provider completed and can report usage, so this must not trigger fallback.
            gateway_requests::finish_provider_run(
                pool, id, run.lease, RunOutcome::InvalidCompletion(reason),
                chat_observation(&completion),
            ).await
        }
        SubmitOutcome::Rejected(reason) => {
            if fallback::offer_rejected(pool, runtime, &catalog_store.current(), &run, reason).await {
                return Ok(());
            }
            gateway_requests::finish_provider_run(
                pool,
                id,
                run.lease,
                RunOutcome::Rejected(reason),
                Default::default(),
            )
            .await
        }
        SubmitOutcome::Uncertain(reason) => {
            gateway_requests::finish_provider_run(
                pool,
                id,
                run.lease,
                RunOutcome::Uncertain(reason),
                Default::default(),
            )
            .await
        }
        SubmitOutcome::Interrupted(completion) => {
            let partial_usage = completion.input_tokens.is_some()
                || completion.output_tokens.is_some()
                || completion.cost_usd_nanos.is_some();
            gateway_requests::finish_provider_run(
                pool,
                id,
                run.lease,
                RunOutcome::Uncertain("provider_stream_interrupted"),
                UpstreamObservation {
                    finish_reason: None,
                    partial_usage,
                    reasoning_tokens: None,
                    ..chat_observation(&completion)
                },
            )
            .await
        }
        SubmitOutcome::UnrecognizedToolReply(quality) => {
            gateway_requests::finish_provider_run(
                pool, id, run.lease, RunOutcome::Uncertain("provider_response_unrecognized"),
                UpstreamObservation { tool_quality_outcome: Some(quality.as_str()), ..Default::default() },
            ).await
        }
    }
}

fn chat_observation(completion: &chat_transport::Completion) -> UpstreamObservation<'_> {
    UpstreamObservation {
        handle: Some(&completion.handle),
        model: completion.model.as_deref(),
        provider: completion.provider.as_deref(),
        finish_reason: completion.result.finish_reason.as_deref(),
        input_tokens: completion.input_tokens,
        output_tokens: completion.output_tokens,
        input_image_tokens: None,
        input_text_tokens: None,
        reasoning_tokens: completion.reasoning_tokens,
        cached_input_tokens: completion.cached_input_tokens,
        cache_write_input_tokens: completion.cache_write_input_tokens,
        response_healing: completion.response_healing.map(super::chat::response_healing::Outcome::as_str),
        tool_quality_outcome: completion.tool_quality.map(super::chat::tool_quality::Outcome::as_str),
        reported_usd_nanos: completion.cost_usd_nanos,
        partial_usage: false,
    }
}

async fn submit_chat(
    pool: &db::PgPool,
    runtime: &ProviderRuntime,
    catalog: &CatalogStore,
    binding: &Binding<ChatClient>,
    run: &ClaimedProviderRun,
    authorization: DispatchAuthorization<'_>,
    mut input: ChatInput,
    classification: bool,
    constraints: ChatDispatchConstraints,
    data_requirements: &DataRequirements,
) -> sqlx::Result<Option<SubmitOutcome>> {
    let missing = Some(SubmitOutcome::Rejected("provider_credential_unavailable"));
    if binding.client.requires_tenant_key() != run.credential_version.is_some() { return Ok(missing); }
    let tenant_key = runtime.pinned_credential(pool, &run.request_id, &run.binding_digest, run.credential_version).await?;
    if binding.client.requires_tenant_key() && tenant_key.is_none() { return Ok(missing); }
    if let Some(namespace) = constraints.prompt_cache_namespace {
        let Some(key) = super::chat::prompt_cache_key::upstream_key(&catalog.current(), runtime, run, &namespace)
            else { return Ok(Some(SubmitOutcome::Rejected("provider_prompt_cache_key_unavailable"))); };
        input.prompt_cache_key = Some(key);
    }
    if !data_requirements_met(data_requirements, &catalog.current(), runtime, run) {
        return Ok(Some(SubmitOutcome::Rejected("provider_data_handling_blocked")));
    }
    if classification {
        let current = catalog.current();
        let admitted = run.data_requirements.as_ref().and_then(|value| DataRequirements::deserialize(value).ok());
        if !admitted.as_ref().is_some_and(|rules| rules.max_retention_seconds == Some(0)
            && rules.mismatch(offer_data(runtime, &current, run)).is_none())
        {
            return Ok(Some(SubmitOutcome::Rejected("provider_data_handling_blocked")));
        }
        if !gateway_requests::begin_classifier_submission(pool, run, authorization).await? { return Ok(None); }
    } else if let Some(parent) = &constraints.response_parent {
        if !gateway_requests::begin_response_continuation(pool, run, authorization, parent).await? { return Ok(None); }
    } else if !constraints.synthesis_sources.is_empty() {
        if !gateway_requests::begin_synthesis_submission(pool, run, authorization, &constraints.synthesis_sources).await? {
            return Ok(None);
        }
    } else if !gateway_requests::begin_provider_submission(pool, run, authorization).await? {
        return Ok(None);
    }
    if let Some(budget) = input.reasoning_budget {
        let current = catalog.current();
        if recorded_offer(runtime, &current, run).and_then(|offer| offer.reasoning_budget(budget.tokens)) != Some(budget) {
            return Ok(Some(SubmitOutcome::Rejected("provider_reasoning_budget_unavailable")));
        }
    }
    if constraints.quantizations.is_some() || constraints.max_price.is_some() {
        let current = catalog.current();
        let offer = super::chat::quantization::dispatch_offer(&current, runtime, run);
        if constraints.quantizations.as_ref().is_some_and(|levels| !offer.is_some_and(|offer|
            super::chat::quantization::allows(levels, offer.quantization)))
        {
            return Ok(Some(SubmitOutcome::Rejected("provider_quantization_unavailable")));
        }
        if constraints.max_price.is_some_and(|limits| !offer.is_some_and(|offer|
            limits.allows_current(&current, offer, Utc::now())))
        {
            return Ok(Some(SubmitOutcome::Rejected("provider_unit_price_unavailable")));
        }
    }
    if run.zero_rated && !super::chat::zero_rated::still_eligible(&catalog.current(), runtime, run) {
        return Ok(Some(SubmitOutcome::Rejected("provider_zero_rating_unavailable")));
    }
    if run.auto_code_max_estimate_usd_nanos.is_some() {
        if let Some(reason) = super::chat::auto_code::dispatch_rejection(&catalog.current(), runtime, run) {
            return Ok(Some(SubmitOutcome::Rejected(reason)));
        }
    }
    input.group_tool_calls_for_dispatch();
    if input.options.has_advanced_sampling() || input.parameters.logprobs {
        let snapshot = catalog.current();
        let offer = recorded_offer(runtime, &snapshot, run);
        let capability = offer.and_then(|offer| {
            offer.capabilities.iter().find(|capability| capability.kind == super::capabilities::OperationKind::Chat)
        });
        if input.options.has_advanced_sampling()
            && !capability.is_some_and(|capability| input.options.sampling_features().all(|feature| capability.features.contains(&feature)))
        {
            return Ok(Some(SubmitOutcome::Rejected("provider_sampling_unavailable")));
        }
        if input.parameters.logprobs
            && !capability.is_some_and(|capability| input.parameters.logprob_features().all(|feature| capability.features.contains(&feature)))
        {
            return Ok(Some(SubmitOutcome::Rejected("provider_logprobs_unavailable")));
        }
    }
    let current = catalog.current();
    if dispatch_model_retired(&current, run, recorded_offer(runtime, &current, run)) {
        return Ok(Some(SubmitOutcome::Rejected("provider_model_retired")));
    }
    if let Some(cap) = run.effective_cost_max_estimate_usd_nanos {
        use super::route_performance::effective_cost;
        let offer = recorded_offer(runtime, &current, run).filter(|offer| !current.expired_offer(&offer.id, Utc::now()));
        let workload = run.chat_workload.as_ref().and_then(|terms| super::quote::Workload::deserialize(terms).ok());
        let within_cap = offer.zip(workload.as_ref()).is_some_and(|(offer, workload)| {
            effective_cost::worst_case(offer, workload).is_some_and(|estimate| estimate <= cap)
                && constraints.max_price.is_none_or(|limits| effective_cost::worst_case_pricing(offer)
                    .is_some_and(|pricing| limits.allows(&pricing)))
        });
        if !within_cap {
            return Ok(Some(SubmitOutcome::Rejected("provider_effective_cost_unavailable")));
        }
    }
    if !data_requirements_met(data_requirements, &current, runtime, run) {
        return Ok(Some(SubmitOutcome::Rejected("provider_data_handling_blocked")));
    }
    if input.stream {
        return binding
            .client
            .stream(
                &run.upstream_model,
                input,
                StreamSink {
                    pool,
                    request: &run.request_id,
                    trace_id: run.trace_id.as_deref(),
                    lease: run.lease,
                    payloads: &runtime.payloads,
                },
                tenant_key.as_ref(),
            )
            .await.map(Some);
    }
    Ok(Some(binding
        .client
        .submit_for_run(ChatCall {
            model: &run.upstream_model,
            input: &input,
            stream: false,
            tenant_key: tenant_key.as_ref(),
            dispatch: Some(ChatDispatch {
                pool: Some(pool),
                request_id: &run.request_id,
                trace_id: run.trace_id.as_deref(),
                lease: run.lease,
            }),
        })
        .await))
}

async fn submit_connector(
    pool: &db::PgPool,
    runtime: &ProviderRuntime,
    catalog: &CatalogStore,
    run: ClaimedProviderRun,
    authorization: DispatchAuthorization<'_>,
    policies: &Policies,
    data_requirements: &DataRequirements,
) -> sqlx::Result<()> {
    let id = run.request_id.as_str();
    let submitted = match runtime.connectors.by_digest(&run.binding_digest) {
        Some(connector) => match connector::open_input(pool, &runtime.payloads, &run).await? {
            Some(mut input) => {
                use connector::MediaInput;
                use super::plugin_inference::Payload;
                let rerank = if matches!(input, MediaInput::Inference { operation: Payload::RerankReferences { .. } }) {
                    let MediaInput::Inference { operation: Payload::RerankReferences { query, documents, top_n } } = input
                        else { unreachable!("matching rerank reference payload") };
                    if !connector.accepts_rerank_images {
                        return reject_dispatch(pool, &run, "provider_rerank_images_unsupported").await;
                    }
                    let scope = RequestScope {
                        account: &run.account_id, project: &run.project_id, client_ref: run.client_ref.as_deref(),
                    };
                    let prepared = Box::pin(super::rerank::documents::prepare(pool, scope, runtime, documents)).await;
                    let Ok((documents, images)) = prepared else {
                        return reject_dispatch(pool, &run, "provider_rerank_image_unavailable").await;
                    };
                    input = MediaInput::Inference { operation: Payload::Rerank { query, documents, top_n } };
                    Some(images)
                } else {
                    None
                };
                if let MediaInput::Inference { operation: Payload::ChatBatch { rows } } = &mut input {
                    let Ok(rules) = policies.outbound_chat_rules() else {
                        return reject_dispatch(pool, &run, "outbound_chat_policy_unavailable").await;
                    };
                    if rules.as_ref().is_some_and(|rules| super::provider_chat_batch::enforce_outbound(rows, rules).is_err()) {
                        return reject_dispatch(pool, &run, crate::error::OUTBOUND_CHAT_TEXT_BLOCKED).await;
                    }
                }
                let openai_edit = matches!(input, MediaInput::ImageEdit { .. })
                    && openai_image_edit::matches_route(&run.provider, &run.upstream_model);
                let edit_inputs = if openai_edit {
                    let verified = tokio::task::spawn_blocking(move || {
                        let verified = openai_image_edit::verified_inputs(&input);
                        (input, verified)
                    }).await;
                    match verified {
                        Ok((original, Some(verified))) => {
                            input = original;
                            Some(verified)
                        }
                        _ => return reject_dispatch(pool, &run, "provider_image_edit_input_invalid").await,
                    }
                } else {
                    None
                };
                let key = runtime.pinned_credential(pool, id, &run.binding_digest, run.credential_version).await?;
                let settings_rejection = || {
                    let timestamps = input.transcription_timestamps();
                    let voice = input.speech_voice();
                    let background = input.image_background();
                    let preview = input.requests_image_preview();
                    let vector = input.requests_svg();
                    let compressed = input.compressed_output();
                    let animation = matches!(&input, MediaInput::Image { output, .. } if animated_gif::requested(output));
                    let video_seed = matches!(&input, MediaInput::Video { output, .. } if output.seed.is_some());
                    if timestamps.is_none() && voice.is_none() && background.is_none() && !preview && !vector
                        && compressed.is_none() && edit_inputs.is_none() && !animation && !video_seed && rerank.is_none() { return None; }
                    let current = catalog.current();
                    let offer = current.offers.iter().find(|offer| offer.id == run.offer_id
                        && offer.provider.as_str() == run.provider
                        && offer.upstream_model.as_deref() == Some(run.upstream_model.as_str())
                        && runtime.queue_offer_binding(offer) == Some(run.binding_digest.as_str()));
                    if edit_inputs.as_ref().is_some_and(|inputs| !openai_image_edit::accepts_binding(connector)
                        || !offer.is_some_and(|offer| openai_image_edit::still_supported(&input, offer, inputs)))
                    {
                        return Some("provider_image_edit_unavailable");
                    }
                    if timestamps.is_some_and(|requested| !offer.is_some_and(|offer| requested.supported_by(offer))) {
                        return Some("provider_transcription_timestamps_unavailable");
                    }
                    if voice.is_some_and(|voice| !offer.and_then(|offer| offer.capability(super::capabilities::OperationKind::SpeechSynthesis))
                        .is_some_and(|capability| capability.allows_speech_voice(voice)))
                    {
                        return Some("provider_speech_voice_unavailable");
                    }
                    if background.is_some_and(|(kind, background)| {
                        !offer.and_then(|offer| offer.capability(kind))
                            .is_some_and(|capability| capability.output.backgrounds.contains(&background))
                    }) {
                        return Some("provider_image_background_unavailable");
                    }
                    if preview && (!connector.accepts_image_previews || !offer
                        .and_then(|offer| offer.capability(super::capabilities::OperationKind::TextToImage))
                        .is_some_and(|capability| capability.features.contains(&super::capabilities::Feature::ImagePreviews)))
                    {
                        return Some("provider_image_preview_unavailable");
                    }
                    if vector && !offer.is_some_and(|offer| offer.capability(super::capabilities::OperationKind::TextToImage)
                        .is_some_and(|capability| capability.output.formats.contains(&super::capabilities::OutputFormat::Svg)))
                    {
                        return Some("provider_svg_output_unavailable");
                    }
                    if compressed.is_some_and(|output| preview || !connector.accepts_jpeg_webp
                        || !offer.and_then(|offer| offer.capability(super::capabilities::OperationKind::TextToImage))
                            .is_some_and(|capability| capability.output.supports(output)))
                    {
                        return Some("provider_image_compression_unavailable");
                    }
                    if animation && !offer.is_some_and(|offer| animated_gif::still_supported(&input, offer, connector)) {
                        return Some("provider_image_animation_unavailable");
                    }
                    if video_seed && (!connector.accepts_video_seed || run.upstream_model != video::WAN_SEED_MODEL
                        || !offer.is_some_and(|offer| video::accepts_seed(&input, offer)))
                    {
                        return Some("provider_video_seed_unavailable");
                    }
                    if rerank.as_ref().is_some_and(|images| !offer.is_some_and(|offer| images.supports(offer))) {
                        return Some("provider_rerank_images_unsupported");
                    }
                    None
                };
                let batch_rate_available = || {
                    let MediaInput::Inference { operation: Payload::ChatBatch { rows } } = &input else { return true; };
                    let Ok((units, _, _)) = super::provider_chat_batch::terms(rows) else { return false; };
                    let Some(cap) = run.provider_batch_max_estimate_usd_nanos else { return false; };
                    recorded_offer(runtime, &catalog.current(), &run).is_some_and(|offer| {
                        use super::{capabilities::OperationKind, catalog::Pricing};
                        matches!(offer.pricing, Pricing::Inference {
                            operation: OperationKind::ChatBatch, usd_nanos_per_unit, max_units, ..
                        } if units <= max_units && i64::from(units) * usd_nanos_per_unit <= cap)
                    })
                };
                if connector.tenant_keys != run.credential_version.is_some()
                    || (connector.tenant_keys && key.is_none())
                {
                    Submission::Rejected("provider_credential_unavailable")
                } else if let Some(reason) = settings_rejection() {
                    Submission::Rejected(reason)
                } else if !batch_rate_available() {
                    Submission::Rejected("provider_batch_rate_unavailable")
                } else if !data_requirements_met(data_requirements, &catalog.current(), runtime, &run) {
                    Submission::Rejected("provider_data_handling_blocked")
                } else {
                    let begin = match &rerank {
                        Some(images) => gateway_requests::begin_rerank_submission(pool, &run, authorization, &images.ids).await?,
                        None => gateway_requests::begin_provider_submission(pool, &run, authorization).await?,
                    };
                    if !begin {
                        return Ok(());
                    }
                    let current = catalog.current();
                    if dispatch_model_retired(&current, &run, recorded_offer(runtime, &current, &run)) {
                        Submission::Rejected("provider_model_retired")
                    } else if let Some(reason) = settings_rejection() {
                        Submission::Rejected(reason)
                    } else if !batch_rate_available() {
                        Submission::Rejected("provider_batch_rate_unavailable")
                    } else if data_requirements_met(data_requirements, &catalog.current(), runtime, &run) {
                        connector.submit(&run, input, &runtime.completion_tokens, key.as_ref()).await
                    } else {
                        Submission::Rejected("provider_data_handling_blocked")
                    }
                }
            }
            None => Submission::Rejected("provider_input_unavailable"),
        },
        None => Submission::Rejected("provider_binding_unavailable"),
    };
    record_queue_submission(pool, runtime, &catalog.current(), &run, submitted).await
}

async fn record_queue_submission(
    pool: &db::PgPool,
    runtime: &ProviderRuntime,
    catalog: &Catalog,
    run: &ClaimedProviderRun,
    submitted: Submission,
) -> sqlx::Result<()> {
    let id = run.request_id.as_str();
    let outcome = match submitted {
        Submission::Accepted(handle) => {
            match queued_runs::acknowledge_queue(pool, id, run.lease, &handle, &run.adapter).await {
                Err(error) if queued_runs::is_handle_conflict(&error) => {
                    tracing::warn!("connector returned a handle assigned to another request");
                    RunOutcome::Uncertain("connector_submission_unconfirmed")
                }
                result => return result,
            }
        }
        Submission::Unavailable(limit) => {
            return gateway_requests::record_queue_throttle(
                pool, run, limit.cooldown_ms, limit.retry_after_ms.map(|wait| wait.max(50)),
            ).await;
        }
        Submission::Rejected(reason) => {
            if fallback::offer_rejected(pool, runtime, catalog, run, reason).await {
                return Ok(());
            }
            RunOutcome::Rejected(reason)
        }
        Submission::Uncertain(reason) => RunOutcome::Uncertain(reason),
    };
    gateway_requests::finish_provider_run(pool, id, run.lease, outcome, Default::default()).await
}

async fn observe_queue(
    pool: &db::PgPool,
    runtime: &ProviderRuntime,
    mut task: ClaimedQueuePoll,
) -> sqlx::Result<()> {
    use queued_runs::PollRetry;

    let id = task.request_id.as_str();
    let Some(connector) = runtime.connectors.by_digest(&task.binding_digest) else {
        return gateway_requests::finish_provider_run(
            pool,
            id,
            task.lease,
            RunOutcome::Uncertain("provider_binding_unavailable"),
            Default::default(),
        )
        .await;
    };
    let fresh_key = || {
        runtime.pinned_credential(pool, id, &task.binding_digest, task.credential_version)
    };
    let status = {
        let key = fresh_key().await?;
        if connector.tenant_keys != task.credential_version.is_some()
            || (connector.tenant_keys && key.is_none())
        {
            return gateway_requests::finish_provider_run(
                pool,
                id,
                task.lease,
                RunOutcome::Uncertain("provider_credential_unavailable"),
                Default::default(),
            )
            .await;
        }
        if task.charge_recorded {
            Observation::Ready(None)
        } else {
            // Ask for a charge until the first valid one has been stored.
            connector.poll(pool, &task, key.as_ref()).await?
        }
    };
    // An already-authorized poll may finish during revocation. Each later
    // artifact call obtains the pinned key again.
    let result = fetch_observed_result(pool, &task, status, connector.fetch(&task, &fresh_key)).await?;
    let observation = UpstreamObservation {
        model: Some(&task.upstream_model),
        provider: None,
        ..Default::default()
    };
    match result {
        Observation::StillRunning(state) => {
            queued_runs::defer_queue_poll(pool, &task, PollRetry::State(state)).await
        }
        Observation::Retry => queued_runs::defer_queue_poll(pool, &task, PollRetry::Retry).await,
        Observation::RetryAfter(delay) => {
            queued_runs::defer_queue_poll(pool, &task, PollRetry::RetryAfter(delay)).await
        }
        Observation::Rejected(reason) => {
            gateway_requests::finish_provider_run(
                pool,
                id,
                task.lease,
                RunOutcome::Rejected(reason),
                observation,
            )
            .await
        }
        Observation::Uncertain(reason) => {
            gateway_requests::finish_provider_run(
                pool, id, task.lease, RunOutcome::Uncertain(reason), observation,
            ).await
        }
        Observation::Ready(media) => {
            let usage = match &media {
                artifacts::FetchedMedia::Images { usage, .. } => *usage,
                _ => None,
            };
            let details = usage.and_then(|usage| usage.input_tokens_details);
            let observation = UpstreamObservation {
                input_tokens: match &media {
                    artifacts::FetchedMedia::Structured(result) => result.reported_input_tokens(),
                    _ => usage.map(|usage| usage.input_tokens),
                },
                output_tokens: usage.map(|usage| usage.output_tokens),
                input_image_tokens: details.and_then(|details| details.image_tokens),
                input_text_tokens: details.and_then(|details| details.text_tokens),
                ..observation
            };
            let Ok(request) = id.parse() else {
                return queued_runs::defer_queue_poll(pool, &task, PollRetry::State("completed")).await;
            };
            let prepare = artifacts::prepare(
                pool, runtime.artifact_storage.as_deref(), &runtime.payloads.media, &request, media,
            );
            tokio::pin!(prepare);
            let staged = if runtime.artifact_storage.as_ref().is_some_and(|store| store.backend() == "s3") {
                // Keep the short recovery lease while network publication makes progress.
                let mut renewals = tokio::time::interval(Duration::from_secs(8));
                renewals.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    tokio::select! {
                        biased;
                        _ = renewals.tick() => {
                            let Some(lease) = queued_runs::renew_publication(pool, id, task.lease).await? else {
                                return Ok(());
                            };
                            task.lease = lease;
                        }
                        result = &mut prepare => break result,
                    }
                }
            } else {
                prepare.await
            };
            let Some((manifest, media)) = staged else {
                return queued_runs::defer_queue_poll(pool, &task, PollRetry::State("completed")).await;
            };
            let payload = match runtime.payloads.seal_result(id, &manifest) {
                Ok(payload) => payload,
                Err(ResultEncodingError::Unavailable) =>
                    return queued_runs::defer_queue_poll(pool, &task, PollRetry::State("completed")).await,
                Err(ResultEncodingError::TooLarge) => return gateway_requests::finish_provider_run(
                    pool, id, task.lease, RunOutcome::Rejected("provider_artifact_invalid"), observation,
                ).await,
            };
            gateway_requests::finish_provider_run(
                pool,
                id,
                task.lease,
                RunOutcome::Completed {
                    payload: &payload,
                    outputs: task.expected_outputs,
                    artifacts: &media,
                },
                observation,
            )
            .await
        }
    }
}

async fn fetch_observed_result(
    pool: &db::PgPool,
    task: &ClaimedQueuePoll,
    status: Observation<Option<queued_runs::ProviderCharge>>,
    fetch: impl std::future::Future<Output = Result<artifacts::FetchedMedia, FetchError>> + Send,
) -> sqlx::Result<Observation<artifacts::FetchedMedia>> {
    let charge = match status {
        Observation::Ready(charge) => charge,
        Observation::RetryAfter(delay) => return Ok(Observation::RetryAfter(delay)),
        // The stored terminal observation for this handle allows another retrieval
        // even if the optional status read for a late charge fails.
        _ if task.result_observed => None,
        Observation::StillRunning(state) => return Ok(Observation::StillRunning(state)),
        Observation::Rejected(reason) => return Ok(Observation::Rejected(reason)),
        Observation::Uncertain(reason) => return Ok(Observation::Uncertain(reason)),
        Observation::Retry => return Ok(Observation::Retry),
    };
    if !queued_runs::record_result_observed(pool, task, charge.as_ref()).await? {
        return Ok(Observation::Retry);
    }
    Ok(match fetch.await {
        Ok(media) => Observation::Ready(media),
        Err(FetchError::Unavailable) => Observation::StillRunning("completed"),
        Err(FetchError::RetryAfter(delay)) => Observation::RetryAfter(delay),
        Err(FetchError::InvalidArtifact) => Observation::Rejected("provider_artifact_invalid"),
        Err(FetchError::Expired) => Observation::Uncertain("provider_artifact_expired"),
        Err(FetchError::CredentialUnavailable) =>
            Observation::Uncertain("provider_credential_unavailable"),
        Err(FetchError::Database(error)) => return Err(error),
    })
}

fn log_database_error(error: &sqlx::Error) {
    tracing::warn!(sqlstate = ?error.as_database_error().and_then(|error| error.code()), "provider worker database operation failed");
}
