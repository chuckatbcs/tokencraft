use std::path::Path;
use std::sync::Arc;

use axum::extract::DefaultBodyLimit;
use axum::routing::{delete, get, post, put};
use axum::{Extension, Router};

use crate::state::AppState;

mod access;
mod analytics;
mod adaptive;
mod admin_usage;
mod archive_blobs;
mod archive_bucket;
mod archive_events;
mod archive_retirement;
mod archives;
mod artifact_files;
mod artifact_storage;
pub(crate) mod artifacts;
mod availability;
mod budget_alerts;
pub(crate) mod capabilities;
mod image_edits;
mod images;
mod image_previews;
mod image_usage;
mod videos;
mod request_metadata;
mod catalog;
mod catalog_benchmarks;
pub(crate) mod catalog_import;
mod catalog_observations;
mod catalog_refresh;
mod catalog_releases;
mod model_lifecycle;
mod model_metadata;
pub(crate) mod chat;
mod audio_discovery;
pub(crate) mod compatible_audio;
mod transcript;
mod compatible_inference;
pub(crate) mod embeddings;
pub(crate) mod content_history;
mod cell;
mod chat_input;
mod chat_limits;
mod chat_presets;
mod evaluation_suites;
mod client_budgets;
mod classifiers;
mod workload_identity;
mod compute_evidence;
mod cost_reconciliation;
mod prompt_cache_cost;
mod compute_providers;
mod data_handling;
mod current_key;
mod credential_budgets;
mod debug_trace;
mod decisions;
mod extractions;
mod dispatch_control;
mod provider_impact;
mod discovery;
mod exports;
mod features;
mod generation_metadata;
mod handlers;
mod history_histogram;
mod router_activity;
mod inference_apps;
mod local_files;
mod management_keys;
mod credential_inventory;
mod key_lifetime;
mod key_networks;
mod mcp;
mod operations;
mod operation_assets;
mod storage_craft;
mod craft_wallet;
mod pdf_text;
mod pdf_ocr;
pub(crate) mod media;
mod project_keys;
mod projects;
pub(crate) mod plugin_inference;
pub(crate) mod plugin_batches;
pub(crate) mod chat_batches;
pub(crate) mod chat_synthesis;
mod provider_chat_batch;
mod polling;
mod principal_budgets;
mod principal_guardrails;
mod project_guardrails;
mod process;
mod provider_access;
mod provider_onboarding;
mod provider_credentials;
mod provider_directory;
mod endpoint_performance;
mod consumer_funding;
mod funding_access;
mod commerce;
mod provider_recheck;
mod providers;
mod public_catalog;
pub(crate) use providers::completion as connector_completion;
mod quote;
mod quote_seals;
mod readiness;
mod read_capacity;
pub(crate) use read_capacity::{community_read, credential_read, scope_read, CredentialRead};
pub(crate) use readiness::Shutdown;
mod capacity;
mod transaction_start;
mod write_capacity;
mod request_capacity;
mod submission_limits;
mod request_location;
mod request_worker;
mod response_bytes;
pub(crate) mod request_content;
mod requests;
mod retry_after;
mod route_performance;
mod route_preview;
mod routing_decision_timing;
mod release_aliases;
mod rerank;
mod web_search;
mod web_fetch;
mod reasoning;
mod routing_policy;
mod outbound_chat_policy;
mod routing_impact;
mod routing_promotion;
mod routing_settings;
mod sealed;
mod service_tier;
mod settlements;
mod upstream_history;
mod upstream_labels;
mod usage;
mod request_sessions;
mod webhooks;
mod workflows;

use catalog::Catalog;
use catalog_refresh::CatalogStore;
pub(crate) use routing_policy::PROVIDER_PREFERENCE_HEADER;
pub(crate) use chat::{
    CACHE_OPT_IN, CACHE_STATUS, CACHE_TTL_OPT_IN, CLIENT_REF, CONTEXT_MESSAGES_DROPPED_HEADER, MAX_COST_NANOS, PROVIDER_HEADER, RESOLVED_PRESET, RESPONSE_HEALING_HEADER,
    TOOL_RESULTS_TRUNCATED_HEADER,
    ROUTING_METADATA_HEADER, SERVICE_TIER_HEADER, WEBHOOK_SUBSCRIPTION_ID,
    X_REQUEST_ID, X_SHOULD_RETRY,
};
pub(crate) use exports::{
    EXPORT_CLIENT_HEADER, EXPORT_PROJECT_HEADER, EXPORT_VERSION_HEADER, FEED_AS_OF_HEADER,
    HAS_MORE_HEADER, NEXT_AFTER_HEADER, PUBLICATION_PENDING_HEADER, SHA256_HEADER,
};
pub(crate) use handlers::{RECEIPT_CHECKED_AT_HEADER, REQUEST_ID_HEADER};
pub(crate) use debug_trace::TRACE_OBSERVED_AT_HEADER;
pub(crate) use requests::APP_REF;
pub(crate) use process::ProcessRole;

#[derive(utoipa::OpenApi)]
#[openapi(
    paths(
        readiness::ready,
        cost_reconciliation::admin::list,
        cost_reconciliation::admin::history,
        cost_reconciliation::admin::review,
        cost_reconciliation::rate_verification::get,
        cost_reconciliation::rate_verification::verify,
        submission_limits::get,
        submission_limits::increase,
        dispatch_control::get,
        dispatch_control::set,
        dispatch_control::list_holds,
        dispatch_control::set_holds,
        provider_impact::list,
        provider_recheck::schedule,
        workflows::review::decide,
        handlers::catalog,
        catalog_releases::list,
        catalog_releases::watch::get,
        catalog_releases::watch::update,
        model_lifecycle::public,
        model_lifecycle::scoped,
        model_lifecycle::impact::report,
        catalog_benchmarks::public,
        catalog_benchmarks::scoped,
        catalog_releases::rss::list,
        handlers::models,
        handlers::scoped_models,
        handlers::compatible_models,
        inference_apps::list,
        inference_apps::register,
        inference_apps::revoke,
        inference_apps::consent::show,
        inference_apps::exchange,
        handlers::compatible_embedding_models,
        request_sessions::list,
        request_sessions::detail,
        audio_discovery::list_speech,
        audio_discovery::speech,
        audio_discovery::list_transcription,
        audio_discovery::transcription,
        current_key::get,
        credential_budgets::get_project,
        credential_budgets::update_project,
        credential_budgets::get_account,
        credential_budgets::update_account,
        discovery::offers,
        endpoint_performance::get,
        endpoint_performance::list,
        provider_directory::get,
        handlers::model_quote,
        routing_settings::scoped_model_quote,
        handlers::quote,
        routing_settings::scoped_quote,
        budget_alerts::list,
        client_budgets::list,
        client_budgets::get,
        client_budgets::update,
        principal_budgets::get,
        principal_budgets::update,
        principal_guardrails::get,
        principal_guardrails::update,
        project_guardrails::get,
        project_guardrails::update,
        workload_identity::exchange,
        chat_presets::list,
        chat_presets::create,
        chat_presets::get,
        chat_presets::update,
        chat_presets::list_versions,
        chat_presets::get_version,
        chat_presets::restore_version,
        evaluation_suites::list,
        evaluation_suites::create,
        evaluation_suites::get,
        evaluation_suites::update,
        evaluation_suites::list_versions,
        evaluation_suites::get_version,
        chat_presets::management::list,
        chat_presets::management::create,
        chat_presets::management::get,
        chat_presets::management::update,
        chat_presets::management::versions,
        chat_presets::management::version,
        handlers::submit,
        handlers::recover_receipt,
        image_edits::submit,
        operation_assets::upload,
        storage_craft::start,
        storage_craft::complete,
        operation_assets::inventory::list,
        operation_assets::inventory::retire,
        operation_assets::inventory::retain,
        operation_assets::metadata,
        operation_assets::artifact_metadata,
        handlers::list,
        history_histogram::get,
        router_activity::get,
        routing_impact::preview,
        outbound_chat_policy::preview,
        routing_promotion::preview,
        routing_promotion::apply,
        upstream_history::list,
        handlers::detail,
        generation_metadata::get,
        decisions::submit,
        decisions::get,
        extractions::submit,
        extractions::get,
        classifiers::list,
        classifiers::versions,
        classifiers::update,
        classifiers::submit,
        classifiers::labels,
        management_keys::list,
        credential_inventory::list,
        key_lifetime::get,
        key_networks::get,
        key_networks::update,
        key_lifetime::update,
        management_keys::create,
        management_keys::revoke,
        management_keys::automation::list,
        management_keys::automation::issue,
        management_keys::automation::rotate,
        management_keys::automation::revoke,
        images::submit,
        images::get,
        image_previews::get,
        images::models,
        images::endpoints,
        videos::submit,
        videos::history::list,
        videos::get,
        videos::content,
        videos::models,
        videos::endpoints,
        request_metadata::get,
        analytics::meta,
        analytics::query,
        analytics::saved::list,
        analytics::saved::get,
        analytics::saved::put,
        analytics::saved::delete,
        rerank::create,
        web_search::submit,
        web_fetch::submit,
        handlers::events,
        debug_trace::get,
        debug_trace::baseline::get,
        debug_trace::otlp::download,
        route_preview::preview,
        provider_credentials::list,
        provider_credentials::save,
        provider_credentials::revoke,
        consumer_funding::list,
        consumer_funding::credits,
        consumer_funding::connect,
        consumer_funding::disconnect,
        consumer_funding::preview,
        consumer_funding::submit,
        commerce::capabilities,
        features::capabilities,
        commerce::history,
        commerce::create,
        commerce::status,
        commerce::refund,
        craft_wallet::balance,
        craft_wallet::history,
        craft_wallet::list_topups,
        craft_wallet::funding_options,
        craft_wallet::start,
        craft_wallet::status,
        handlers::result,
        artifacts::download,
        handlers::cancel,
        usage::report,
        usage::response_cache::report,
        usage::report_csv,
        admin_usage::accounts,
        admin_usage::projects,
        admin_usage::keys,
        exports::feed,
        exports::create,
        exports::list,
        webhooks::handlers::destination_ids,
        webhooks::handlers::trace_destination_ids,
        webhooks::handlers::list_subscriptions,
        webhooks::handlers::get_subscription,
        webhooks::handlers::create,
        webhooks::handlers::create_with_receipt,
        webhooks::handlers::rotate,
        webhooks::handlers::rotate_with_receipt,
        webhooks::handlers::verification::send_test,
        webhooks::handlers::revoke,
        webhooks::handlers::list_deliveries,
        webhooks::handlers::detail,
        webhooks::handlers::redrive,
        webhooks::handlers::redrive_with_receipt,
    ),
    components(schemas(crate::error::GatewayError, discovery::ModelSort, credential_inventory::InventoryReview),
        responses(RequestErrorResponse)),
    tags(
        (name = "native", description = "Quote, execute, and inspect requests with the configured local provider catalog."),
        (name = "webhooks", description = "Manage project webhooks with an organization administrator session. Available when the operator has configured webhook destinations."),
        (name = "billing", description = "Discover commerce settings and manage prepaid funding where enabled."),
        (name = "workflows", description = "Review paused workflow runs with a project administrator session."),
    ),
)]
pub(crate) struct NativeApiDoc;

#[derive(utoipa::ToResponse)]
#[response(description = "Gateway rejection or HTTP request extraction error.")]
#[allow(dead_code)]
enum RequestErrorResponse {
    Json(#[content("application/json")] crate::error::GatewayError),
    Text(#[content("text/plain")] String),
}

pub(crate) struct DemoConfig {
    role: ProcessRole,
    quote_seals: Arc<quote_seals::QuoteSeals>,
    readiness: Arc<readiness::Readiness>,
    capacity_access: Option<Arc<capacity::Access>>,
    read_capacity: read_capacity::ReadCapacity,
    legacy_operations: bool,
    fal_billing: Option<Arc<cost_reconciliation::FalBilling>>,
    commerce: commerce::Commerce,
    checkout: Option<Arc<commerce::Checkout>>,
    test_checkout: bool,
    catalog: Arc<CatalogStore>,
    webhooks: Option<Arc<webhooks::WebhookConfig>>,
    providers: Option<Arc<providers::ProviderRuntime>>,
    storage_craft: Option<Arc<storage_craft::Settings>>,
    craft_wallet: Option<Arc<craft_wallet::Settings>>,
    archives: Option<Arc<archive_blobs::ArchiveStorage>>,
    mcp: Option<mcp::Settings>,
    inference_apps: Option<inference_apps::Settings>,
    workload_trust: Option<Arc<workload_identity::Trust>>,
    workflows: Option<Arc<workflows::Security>>,
}

#[derive(Clone)]
pub(crate) struct ScopedModels(Arc<CatalogStore>);

impl ScopedModels {
    pub(crate) fn contains_public(&self, slug: &str) -> bool {
        self.0.current().contains_public_model(slug)
    }
}

impl DemoConfig {
    pub(crate) fn shutdown(&self) -> Shutdown {
        self.readiness.shutdown()
    }

    pub(crate) fn scoped_models(&self) -> ScopedModels {
        ScopedModels(Arc::clone(&self.catalog))
    }

    pub(crate) async fn verify_funding_database(&self, pool: &db::PgPool, hosted: bool) -> anyhow::Result<()> {
        if !self.craft_wallet.as_deref().is_some_and(craft_wallet::Settings::sandbox) {
            anyhow::ensure!(!db_queries::gateway_craft_wallet::contains_sandbox_jobs(pool).await?,
                "use a fresh database before running outside the Craft Wallet sandbox");
        }
        if hosted || self.commerce.managed_credits() && !self.test_checkout {
            anyhow::ensure!(
                !db_queries::gateway_checkout::contains_test_funding(pool).await?,
                "a database containing test checkout funding cannot serve real managed inference"
            );
        }
        if hosted {
            if let Some(checkout) = &self.checkout {
                checkout.verify_database_access().await?;
            }
        }
        Ok(())
    }

    pub(crate) fn observe_catalog_releases(&self, pool: db::PgPool) {
        catalog_releases::spawn(pool, &self.catalog, Arc::clone(&self.readiness));
    }
}

pub(crate) fn media_router(
    state: &AppState,
    config: Option<&DemoConfig>,
) -> Router<AppState> {

    let gateway = config.map(|config| media::MediaGateway {
        app: state.clone(),
        catalog: Arc::clone(&config.catalog),
        quote_seals: Arc::clone(&config.quote_seals),
        providers: config.providers.clone(),
        webhooks: config.webhooks.clone(),
        read_capacity: config.read_capacity.clone(),
    });
        // Project-key middleware handles admission. The route never falls back to a hosted job.
        async fn project_key_required() -> axum::http::StatusCode {
            axum::http::StatusCode::UNAUTHORIZED
        }
        Router::new()
            .route("/v1/image", post(project_key_required))
            .route(image_edits::PATH, post(project_key_required))
            .route("/v1/video", post(project_key_required))
            .route("/v1/audio", post(project_key_required))
            .route("/v1/3d", post(project_key_required))
            .route_layer(axum::middleware::from_fn_with_state(gateway, media::project_media))
}

pub(crate) fn startup_config(
    environment: &config::Environment,
    database_url: &str,
    session_secret: &str,
    console_origin: &str,
    role: ProcessRole,
) -> anyhow::Result<Option<DemoConfig>> {
    let Some(path) = std::env::var_os("TOKENCRAFT_CORE_CATALOG") else {
        anyhow::ensure!(role == ProcessRole::Combined, "separate process roles require the scoped gateway profile");
        anyhow::ensure!(
            std::env::var_os("TOKENCRAFT_MCP_ORIGIN").is_none(),
            "TokenCraft MCP requires the scoped gateway profile"
        );
        anyhow::ensure!(
            std::env::var_os("TOKENCRAFT_WORKLOAD_TRUST").is_none(),
            "TokenCraft workload identity requires the scoped gateway profile"
        );
        anyhow::ensure!(
            std::env::var_os("TOKENCRAFT_INFERENCE_OAUTH_ORIGIN").is_none(),
            "TokenCraft inference app authorization requires the scoped gateway profile"
        );
        anyhow::ensure!(
            std::env::var_os("TOKENCRAFT_STORAGE_CRAFT_ORIGIN").is_none(),
            "Storage Craft import requires the scoped gateway profile"
        );
        anyhow::ensure!(std::env::var_os("TOKENCRAFT_CRAFT_WALLET_ORIGIN").is_none()
            && std::env::var_os("TOKENCRAFT_CRAFT_WALLET_KEY").is_none()
            && std::env::var_os("TOKENCRAFT_CRAFT_WALLET_READ_ONLY").is_none(),
            "Craft Wallet requires the scoped gateway profile");
        return Ok(None);
    };
    let hosted = environment.is_hosted();
    if !hosted {
        anyhow::ensure!(environment.is_dev(), "set FOUNDATION_ENV to development, staging, or production");
        let db: sqlx::postgres::PgConnectOptions = database_url.parse()
            .map_err(|_| anyhow::anyhow!("invalid development database connection settings"))?;
        let host = db.get_host();
        anyhow::ensure!(
            host == "localhost" || host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback()),
            "the development gateway requires a loopback database"
        );
    }
    let mut catalog = Catalog::load_gateway(Path::new(&path))?;
    anyhow::ensure!(
        !hosted || catalog.offers.iter().all(|offer| offer.adapter != catalog::Adapter::Mock),
        "the hosted catalog requires connector-backed offers"
    );
    let commerce = commerce::Commerce::from_env();
    let checkout_processors = commerce::Checkout::configured_processors(commerce, environment)?;
    let test_checkout = checkout_processors
        .iter()
        .any(|id| id != payment_providers::STRIPE_LIVE_ID);
    let checkout = if role.serves_api() {
        commerce::Checkout::load(&checkout_processors, database_url, console_origin)?
    } else {
        None
    };
    let craft_wallet = craft_wallet::Settings::load(console_origin, environment.is_dev())?;
    let wallet_sandbox = craft_wallet.as_deref().is_some_and(craft_wallet::Settings::sandbox);
    anyhow::ensure!(craft_wallet.is_none() || checkout_processors.is_empty(),
        "use either Craft Wallet or TokenCraft checkout in a sandbox instance");
    let commerce = commerce.with_checkout(checkout.is_some()).with_craft_wallet(craft_wallet.is_some());
    let mut providers = providers::ProviderRuntime::load(&catalog, session_secret, commerce.managed_credits())?;
    if let Some(runtime) = providers.as_mut() {
        runtime.shared_wallet = wallet_sandbox;
    }
    let providers = providers.map(Arc::new);
    let storage_craft = if role.serves_api() { storage_craft::Settings::load(console_origin, session_secret, hosted)? } else { None };
    anyhow::ensure!(storage_craft.is_none() || providers.is_some(), "Storage Craft import requires encrypted input asset storage");
    if let Some(runtime) = &providers {
        runtime.pin_catalog(&mut catalog)?;
        if test_checkout || wallet_sandbox {
            consumer_funding::validate_test_checkout_bindings(&catalog, runtime)?;
        }
    }
    let readiness = Arc::new(readiness::Readiness::with_cell(
        cell::load()?,
        role,
        providers.is_some(),
        providers.as_ref().and_then(|runtime| runtime.artifact_storage.as_deref())
            .map_or("postgresql", artifact_storage::ArtifactStorage::backend),
    ));
    Ok(Some(DemoConfig {
        role,
        quote_seals: Arc::new(quote_seals::QuoteSeals::new(session_secret)),
        readiness,
        fal_billing: if role.runs_workers() {
            cost_reconciliation::FalBilling::load(environment, providers.as_deref())?.map(Arc::new)
        } else {
            None
        },
        capacity_access: capacity::Access::load()?,
        read_capacity: read_capacity::ReadCapacity::new(),
        legacy_operations: matches!(std::env::var("TOKENCRAFT_ENABLE_LEGACY_OPERATIONS").as_deref(), Ok("true")),
        commerce,
        checkout,
        test_checkout,
        providers,
        storage_craft,
        craft_wallet,
        catalog: Arc::new(CatalogStore::load(Arc::new(catalog))?),
        webhooks: webhooks::WebhookConfig::load(hosted)?.map(Arc::new),
        archives: archive_blobs::ArchiveStorage::load()?.map(Arc::new),
        mcp: if role.serves_api() { mcp::Settings::from_env(session_secret)? } else { None },
        inference_apps: if role.serves_api() { inference_apps::Settings::from_env(session_secret, hosted)? } else { None },
        workload_trust: if role.serves_api() { workload_identity::Trust::load(session_secret)?.map(Arc::new) } else { None },
        workflows: workflows::Security::load()?,
    }))
}

fn router(config: DemoConfig) -> Router<AppState> {
    let enabled = !features::private_features_disabled();
    let features = features::Features {
        byok: enabled,
        workflows: enabled && config.workflows.is_some(),
        storage_craft_import: config.storage_craft.as_ref().map(|_| true),
    };
    let router = Router::new()
        .route("/v1/features", get(features::capabilities))
        .route(
            "/v1/projects/:project/providers",
            get(provider_onboarding::inventory)
                .post(provider_onboarding::preview)
                .layer(DefaultBodyLimit::max(32 * 1024)),
        )
        .route(
            "/v1/providers",
            get(provider_onboarding::organization_inventory)
                .post(provider_onboarding::organization_preview)
                .layer(DefaultBodyLimit::max(32 * 1024)),
        )
        .route("/v1/provider-access", put(provider_access::update))
        .route("/v1/compute-providers", get(compute_providers::inventory).put(compute_providers::update))
        .route("/v1/compute-providers/preview", post(compute_providers::preview).layer(DefaultBodyLimit::max(8 * 1024)))
        .route("/v1/routing-policy/history", get(provider_access::history))
        .route("/v1/rate-limits", get(submission_limits::get))
        .route("/v1/rate-limits/increase", post(submission_limits::increase).layer(DefaultBodyLimit::max(1024)))
        .route("/v1/provider-credentials/:binding", get(provider_credentials::list).put(provider_credentials::save))
        .route("/v1/provider-credentials/:binding/:version", delete(provider_credentials::revoke))
        .route("/v1/commerce", get(commerce::capabilities))
        .merge(consumer_funding::routes(config.commerce.managed_credits()))
        .route("/v1/operations/dispatch", get(dispatch_control::get).put(dispatch_control::set))
        .route("/v1/operations/offer-holds", get(dispatch_control::list_holds).put(dispatch_control::set_holds)
            .layer(DefaultBodyLimit::max(16 * 1024)))
        .route("/v1/operations/provider-impact", get(provider_impact::list))
        .route("/v1/projects/:project/requests/:request/recheck", post(provider_recheck::schedule))
        .route("/v1/catalog/offers", get(handlers::catalog))
        .route("/v1/catalog/releases", get(catalog_releases::list))
        .route("/v1/projects/:project/catalog-watch", get(catalog_releases::watch::get)
            .put(catalog_releases::watch::update).layer(DefaultBodyLimit::max(2048)))
        .route("/v1/catalog/retirements", get(model_lifecycle::public))
        .route("/v1/catalog/retirements/scoped", get(model_lifecycle::scoped))
        .route("/v1/catalog/retirements/scoped/:model/impact", get(model_lifecycle::impact::report))
        .route("/v1/catalog/benchmarks", get(catalog_benchmarks::public))
        .route("/v1/catalog/benchmarks/scoped", get(catalog_benchmarks::scoped))
        .route(catalog_releases::rss::PATH, get(catalog_releases::rss::list))
        .route("/v1/catalog/models", get(handlers::models))
        .route("/v1/catalog/models/scoped", get(handlers::scoped_models))
        .route("/v1/catalog/models/:model/offers", get(discovery::offers))
        .route("/v1/catalog/models/:model/offers/:offer_id/performance", get(endpoint_performance::get))
        .route("/v1/catalog/performance/endpoints", get(endpoint_performance::list))
        .route("/v1/catalog/providers/scoped", get(provider_directory::get))
        .route("/v1/models", get(handlers::compatible_models))
        .route("/v1/key", get(current_key::get))
        .route("/v1/projects/:project/keys/:key/budget", get(credential_budgets::get_project).put(credential_budgets::update_project))
        .route("/v1/accounts/:account_id/api_keys/:key_id/budget", get(credential_budgets::get_account).put(credential_budgets::update_account))
        .route("/v1/catalog/quotes", post(handlers::model_quote))
        .route("/v1/catalog/quotes/scoped", post(routing_settings::scoped_model_quote))
        .route("/v1/quotes", post(handlers::quote))
        .route("/v1/quotes/scoped", post(routing_settings::scoped_quote))
        .route(
            "/v1/routing-policy",
            get(routing_settings::get).put(routing_settings::update),
        )
        .route(
            "/v1/routing-policy/preview",
            post(routing_settings::preview),
        )
        .route("/v1/routing-policy/impact", post(routing_impact::preview).layer(DefaultBodyLimit::max(16 * 1024)))
        .route("/v1/routing-policy/chat-content/preview", post(outbound_chat_policy::preview)
            .layer(DefaultBodyLimit::max(outbound_chat_policy::PREVIEW_BODY_LIMIT)))
        .route("/v1/projects/:target/routing-policy/promotion/preview", post(routing_promotion::preview).layer(DefaultBodyLimit::max(1024)))
        .route("/v1/projects/:target/routing-policy/promotion", axum::routing::put(routing_promotion::apply).layer(DefaultBodyLimit::max(1024)))
        .route("/v1/chat/completions", post(chat::complete).layer(DefaultBodyLimit::max(chat::MAX_CHAT_BODY)))
        .route("/v1/chat/tool-checks", post(chat::tool_checks::check).layer(DefaultBodyLimit::max(chat::tool_checks::MAX_BODY)))
        .route("/v1/decisions", post(decisions::submit).layer(DefaultBodyLimit::max(decisions::MAX_BODY)))
        .route("/v1/decisions/:id", get(decisions::get))
        .route("/v1/extractions", post(extractions::submit).layer(DefaultBodyLimit::max(extractions::MAX_BODY)))
        .route("/v1/extractions/:id", get(extractions::get))
        .route("/v1/images", post(images::submit).layer(DefaultBodyLimit::max(images::MAX_BODY)))
        .route("/v1/images/:id", get(images::get))
        .route("/v1/images/:id/preview", get(image_previews::get))
        .route("/v1/images/models", get(images::models))
        .route("/v1/images/models/:model/endpoints", get(images::endpoints))
        .route("/v1/videos", get(videos::history::list)
            .post(videos::submit).layer(DefaultBodyLimit::max(videos::MAX_BODY)))
        .route("/v1/videos/:id", get(videos::get))
        .route("/v1/videos/:id/content", get(videos::content))
        .route("/v1/videos/models", get(videos::models))
        .route("/v1/videos/models/:model/endpoints", get(videos::endpoints))
        .route("/v1/requests/:id/metadata", get(request_metadata::get))
        .route("/v1/rerank", post(rerank::create).layer(DefaultBodyLimit::max(compatible_inference::MAX_BODY)))
        .route("/v1/search", post(web_search::submit).layer(DefaultBodyLimit::max(web_search::MAX_BODY)))
        .route("/v1/web/fetch", post(web_fetch::submit).layer(DefaultBodyLimit::max(web_fetch::MAX_BODY)))
        .route("/v1/auth/workload-exchange", post(workload_identity::exchange)
            .layer(DefaultBodyLimit::max(workload_identity::MAX_BODY_BYTES)))
        .route("/v1/chat/batches", get(chat_batches::list)
            .post(chat_batches::create).layer(DefaultBodyLimit::max(256 * 1024)))
        .route("/v1/chat/batches/:id", get(chat_batches::detail))
        .route("/v1/chat/batches/:id/cancel", post(chat_batches::cancel))
        .route("/v1/chat/batches/:id/synthesis/quote", post(chat_synthesis::quote).layer(DefaultBodyLimit::max(16 * 1024)))
        .route("/v1/chat/batches/:id/synthesis", post(chat_synthesis::submit).layer(DefaultBodyLimit::max(16 * 1024)))
        .route("/v1/responses", post(chat::responses::create).layer(DefaultBodyLimit::max(chat::MAX_CHAT_BODY)))
        .route("/v1/responses/:id", get(chat::responses::background::get))
        .route("/v1/responses/:id/cancel", post(chat::responses::background::cancel))
        .route("/v1/messages", post(chat::anthropic::create).layer(DefaultBodyLimit::max(chat::MAX_CHAT_BODY)))
        .route("/v1/inference", post(plugin_inference::create).layer(DefaultBodyLimit::max(256 * 1024)))
        .route("/v1/embeddings", post(embeddings::create).layer(DefaultBodyLimit::max(compatible_inference::MAX_BODY)))
        .route("/v1/audio/speech", post(compatible_audio::speech).layer(DefaultBodyLimit::max(compatible_audio::MAX_SPEECH_BODY)))
        .route("/v1/audio/transcriptions", post(compatible_audio::transcription).layer(DefaultBodyLimit::max(compatible_audio::MAX_TRANSCRIPTION_BODY)))
        .route("/v1/audio/speech/models", get(audio_discovery::list_speech))
        .route("/v1/audio/speech/models/:model", get(audio_discovery::speech))
        .route("/v1/audio/transcriptions/models", get(audio_discovery::list_transcription))
        .route("/v1/audio/transcriptions/models/:model", get(audio_discovery::transcription))
        .route("/v1/embeddings/models", get(handlers::compatible_embedding_models))
        .route("/v1/inference/batches", post(plugin_batches::create).layer(DefaultBodyLimit::max(256 * 1024)))
        .route("/v1/inference/batches/:id", get(plugin_batches::detail))
        .route("/v1/assets", get(operation_assets::inventory::list).post(operation_assets::upload))
        .route(storage_craft::START, post(storage_craft::start))
        .route(storage_craft::CALLBACK, get(storage_craft::complete))
        .route("/v1/assets/:asset_id", get(operation_assets::metadata).delete(operation_assets::inventory::retire))
        .route("/v1/assets/:asset_id/retain", post(operation_assets::inventory::retain))
        .route("/v1/requests", get(handlers::list).post(handlers::submit)
            .layer(DefaultBodyLimit::max(requests::INLINE_JSON_BYTES)))
        .route("/v1/upstream-requests", get(upstream_history::list))
        .route("/v1/model-requests", get(handlers::model_list).post(handlers::submit)
            .layer(DefaultBodyLimit::max(requests::INLINE_JSON_BYTES)))
        .route("/v1/requests/histogram", get(history_histogram::get))
        .route("/v1/requests/router-activity", get(router_activity::get))
        .route("/v1/model-requests/:id", get(handlers::model_detail))
        .route("/v1/model-requests/:id/cancel", post(handlers::model_cancel))
        .route("/v1/model-requests/:id/result", get(handlers::result))
        .route("/v1/model-requests/:id/artifacts/:slot", get(artifacts::download))
        .route("/v1/requests/receipt", get(handlers::recover_receipt))
        .route("/v1/requests/:id", get(handlers::detail))
        .route("/v1/generations/:id", get(generation_metadata::get))
        .route("/v1/requests/:id/location", get(request_location::get))
        .route("/v1/requests/:id/events", get(handlers::events))
        .route("/v1/requests/:id/trace", get(debug_trace::get))
        .route("/v1/requests/:id/trace/baseline", get(debug_trace::baseline::get))
        .route("/v1/requests/:id/trace/otlp", get(debug_trace::otlp::download))
        .route("/v1/connector-jobs/:id/completion", post(connector_completion::receive))
        .route("/v1/requests/:id/route-preview", post(route_preview::preview))
        .route("/v1/requests/:id/result", get(handlers::result))
        .route("/v1/requests/sessions", get(request_sessions::list))
        .route("/v1/requests/sessions/:session_id", get(request_sessions::detail))
        .route("/v1/requests/:id/content", get(content_history::get))
        .route("/v1/requests/:id/content/restore", post(content_history::restore_job::enqueue))
        .route("/v1/requests/:id/content/retrieve", post(content_history::retrieve))
        .route("/v1/requests/:id/content/artifacts/:slot", get(artifacts::download_archived))
        .route("/v1/requests/:id/artifacts/:slot", get(artifacts::download))
        .route("/v1/requests/:id/artifacts/:slot/metadata", get(operation_assets::artifact_metadata))
        .route("/v1/requests/:id/cancel", post(handlers::cancel))
        .route("/v1/usage", get(usage::report))
        .route("/v1/usage/response-cache", get(usage::response_cache::report))
        .route("/v1/analytics/meta", get(analytics::meta))
        .route("/v1/analytics/query", post(analytics::query).layer(DefaultBodyLimit::max(8192)))
        .route("/v1/analytics/reports", get(analytics::saved::list))
        .route("/v1/analytics/reports/:id",
            get(analytics::saved::get).put(analytics::saved::put).delete(analytics::saved::delete)
                .layer(DefaultBodyLimit::max(8192)))
        .route("/v1/usage/budget-alerts", get(budget_alerts::list))
        .route("/v1/usage.csv", get(usage::report_csv))
        .route("/v1/admin/accounts", get(admin_usage::accounts))
        .route("/v1/admin/accounts/:account/projects", get(admin_usage::projects))
        .route("/v1/admin/accounts/:account/projects/:project/keys", get(admin_usage::keys))
        .route("/v1/exports", get(exports::list).post(exports::create))
        .route("/v1/exports/events", get(exports::feed))
        .route("/v1/exports/:id", get(exports::detail))
        .route("/v1/exports/:id/data", get(exports::data))
        .route("/v1/projects", get(projects::list).post(projects::create))
        .route("/v1/admin/cost-reconciliation", get(cost_reconciliation::admin::list))
        .route(
            "/v1/admin/cost-reconciliation/:request/rate-verification",
            get(cost_reconciliation::rate_verification::get)
                .post(cost_reconciliation::rate_verification::verify)
                .layer(DefaultBodyLimit::max(4096)),
        )
        .route(
            "/v1/admin/cost-reconciliation/:request/reviews",
            get(cost_reconciliation::admin::history)
                .post(cost_reconciliation::admin::review)
                .layer(DefaultBodyLimit::max(4096)),
        )
        .route(
            "/v1/projects/:project/requests/:request/settlements",
            get(settlements::list).post(settlements::record),
        )
        .route(
            "/v1/projects/:project/requests/:request/content",
            delete(request_content::delete),
        )
        .route("/v1/projects/:project/client-budgets", get(client_budgets::list))
        .route("/v1/projects/:project/classifiers", get(classifiers::list))
        .route("/v1/projects/:project/classifiers/:slug", put(classifiers::update).layer(DefaultBodyLimit::max(16 * 1024)))
        .route("/v1/projects/:project/classifiers/:slug/versions", get(classifiers::versions))
        .route("/v1/projects/:project/requests/:request/classifications", post(classifiers::submit).layer(DefaultBodyLimit::max(4096)))
        .route("/v1/projects/:project/classifications", get(classifiers::labels))
        .merge(chat_presets::router())
        .merge(evaluation_suites::router())
        .route(
            "/v1/projects/:project/client-budgets/:client_ref",
            get(client_budgets::get).put(client_budgets::update),
        )
        .route("/v1/projects/:project/grants", get(projects::grants))
        .route(
            "/v1/projects/:project/grants/:user",
            put(projects::set_grant).delete(projects::revoke_grant),
        )
        .route("/v1/projects/:project/credentials", get(project_keys::list))
        .route("/v1/organizations/:account/credential-inventory", get(credential_inventory::list))
        .route("/v1/organizations/:account/key-lifetime", get(key_lifetime::get)
            .put(key_lifetime::update).layer(DefaultBodyLimit::max(1024)))
        .route("/v1/organizations/:account/key-networks", get(key_networks::get)
            .put(key_networks::update).layer(DefaultBodyLimit::max(4096)))
        .route("/v1/projects/:project/management-keys", get(management_keys::list)
            .post(management_keys::create).layer(DefaultBodyLimit::max(management_keys::MAX_BODY)))
        .route("/v1/projects/:project/management-keys/:id", delete(management_keys::revoke))
        .route("/v1/management/inference-keys", get(management_keys::automation::list)
            .post(management_keys::automation::issue).layer(DefaultBodyLimit::max(management_keys::MAX_BODY)))
        .route("/v1/management/inference-keys/:key/rotate", post(management_keys::automation::rotate)
            .layer(DefaultBodyLimit::max(management_keys::MAX_BODY)))
        .route("/v1/management/inference-keys/:key", delete(management_keys::automation::revoke))
        .route("/v1/projects/:project/credentials/attached", put(project_keys::select_attached))
        .route(
            "/v1/projects/:project/service-principals",
            post(project_keys::create_principal),
        )
        .route(
            "/v1/projects/:project/service-principals/:principal",
            delete(project_keys::revoke_principal),
        )
        .route(
            "/v1/projects/:project/service-principals/:principal/keys",
            post(project_keys::rotate_key),
        )
        .route(
            "/v1/projects/:project/service-principals/:principal/budget",
            get(principal_budgets::get).put(principal_budgets::update),
        )
        .route("/v1/projects/:project/service-principals/:principal/guardrail",
            get(principal_guardrails::get).put(principal_guardrails::update))
        .route("/v1/projects/:project/routing-guardrails",
            get(project_guardrails::get).put(project_guardrails::update))
        .route(
            "/v1/projects/:project/keys/:key",
            delete(project_keys::revoke_key),
        );
    let router = if config.legacy_operations {
        router
            .route("/v1/setup/status", get(readiness::setup))
            .route("/v1/operations/queues", get(operations::queues))
            .route("/v1/operations/artifact-publication", get(operations::publication))
    } else {
        router
    };
    let router = match config.mcp {
        Some(settings) => router.merge(mcp::router(settings)),
        None => router,
    };
    let router = match config.inference_apps {
        Some(settings) => router.merge(inference_apps::router(settings)),
        None => router,
    };
    let router = if let Some(security) = config.workflows.filter(|_| features.workflows) {
        router.merge(workflows::router(security))
    } else {
        router
    };
    let router = router
        .layer(Extension(features))
        .layer(Extension(config.commerce))
        .layer(Extension(config.readiness))
        .layer(Extension(Arc::clone(&config.catalog)))
        .layer(Extension(config.quote_seals))
        .layer(Extension(config.workload_trust))
        .layer(Extension(config.providers))
        .layer(Extension(config.storage_craft))
        .layer(Extension(config.craft_wallet.clone().filter(|wallet| wallet.sandbox())))
        .layer(Extension(config.webhooks.clone()));
    let router = match config.webhooks {
        Some(webhooks) => router.merge(webhooks::router(webhooks, config.catalog)),
        None => router,
    };
    let router = match config.checkout {
        Some(checkout) => router.merge(commerce::routes(checkout)),
        None => router,
    };
    let router = match config.craft_wallet {
        Some(wallet) => router.merge(craft_wallet::routes(wallet)),
        None => router,
    };
    let archive_storage = config.archives.clone();
    let router = match config.archives {
        Some(storage) => router.merge(archives::router(storage)),
        None => router,
    };
    router
        .layer(Extension(archive_storage))
        .layer(Extension(exports::Capacity::new(exports::MAX_EXPORTS_IN_FLIGHT)))
        .layer(Extension(config.read_capacity))
        .layer(Extension(artifacts::DownloadCapacity::new()))
        .layer(DefaultBodyLimit::max(8192))
}

pub(crate) fn probe_router<S: Clone + Send + Sync + 'static>(config: &DemoConfig) -> Router<S> {
    let router = Router::new().route("/ready", get(readiness::ready));
    let router = if let Some(access) = &config.capacity_access {
        router.route("/internal/capacity", get(capacity::inspect).layer(Extension(Arc::clone(access))))
    } else {
        router
    };
    router
        .layer(Extension(Arc::clone(&config.readiness)))
        .layer(Extension(config.providers.clone()))
        .layer(Extension(config.read_capacity.clone()))
        .layer(axum::middleware::map_response(crate::middleware::cache_control::apply))
}

impl DemoConfig {
    pub(crate) async fn verify_cell(&self, conn: &mut sqlx::PgConnection) -> anyhow::Result<()> {
        cell::verify(conn, self.readiness.cell()).await
    }
}

pub(crate) fn mount_api_routes(base: Router<AppState>, config: DemoConfig) -> Router<AppState> {
    let probes = probe_router(&config);
    let readiness = Arc::clone(&config.readiness);
    base.merge(router(config))
        .route_layer(axum::middleware::from_fn_with_state(
            readiness, readiness::require_database_schema,
        ))
        .merge(probes)
}

pub(crate) fn spawn_background_tasks(pool: db::PgPool, config: &DemoConfig) {
    Arc::clone(&config.readiness).observe_database(pool.clone());
    // Worker replicas also evaluate rates when admitting workflow steps.
    config.catalog.spawn();
    if let Some(checkout) = &config.checkout {
        Arc::clone(checkout).spawn(Arc::clone(&config.readiness));
    }
    if let Some(storage) = config.providers.as_ref().and_then(|runtime| runtime.artifact_storage.as_ref()) {
        Arc::clone(storage).spawn(pool.clone(), Arc::clone(&config.readiness), config.role.runs_workers());
    }

    if !config.role.runs_workers() {
        return;
    }
    if let Some(wallet) = config.craft_wallet.as_ref().filter(|wallet| wallet.sandbox()) {
        craft_wallet::spawn(pool.clone(), Arc::clone(wallet), Arc::clone(&config.readiness));
    }
    workflows::spawn(pool.clone(), config);
    cost_reconciliation::spawn(
        pool.clone(), config.fal_billing.clone(), config.providers.clone(), Arc::clone(&config.readiness),
    );
    if let Some(webhooks) = &config.webhooks {
        webhooks::spawn(pool.clone(), Arc::clone(webhooks), Arc::clone(&config.catalog), Arc::clone(&config.readiness));
    }
    if let Some(providers) = &config.providers {
        if let Some(store) = &providers.content_archive {
            Arc::clone(store).spawn(pool.clone(), Arc::clone(providers), Arc::clone(&config.readiness));
        }
        providers::spawn(
            pool.clone(), Arc::clone(providers), Arc::clone(&config.catalog), Arc::clone(&config.readiness),
        );
    }
    if let Some(storage) = &config.archives {
        archives::spawn(pool.clone(), Arc::clone(storage), Arc::clone(&config.readiness));
    }
    exports::spawn_publication(pool.clone(), Arc::clone(&config.readiness));
    request_worker::spawn(pool, Arc::clone(&config.readiness));
}
