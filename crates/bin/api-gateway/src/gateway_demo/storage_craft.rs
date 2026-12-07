//! Import a user-approved Storage Craft selection into private project input assets.

use std::{sync::Arc, time::Duration};

use anyhow::{anyhow, ensure};
use axum::{
    body::Bytes,
    extract::{Query, State},
    http::{
        header::{CACHE_CONTROL, ORIGIN, REFERRER_POLICY},
        HeaderMap,
    },
    response::{IntoResponse, Redirect, Response},
    Extension, Json,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use chrono::{DateTime, Utc};
use db_queries::{gateway_requests::RequestScope, sso, storage_craft_imports};
use reqwest::{Client, Url};
use ring::rand::{SecureRandom, SystemRandom};
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use sha2::{Digest, Sha256};
use utoipa::ToSchema;

use super::{
    access::{self, Access, GatewayCaller, Permission, ScopeQuery},
    catalog::digest,
    handlers::single_header,
    operation_assets::{prepare_upload, upload_type, MAX_UPLOAD_BYTES},
    providers::ProviderRuntime,
    sealed::SealedBytes,
    CLIENT_REF,
};
use crate::{
    auth::artcraft::canonical_user_id,
    error::{ApiError, ApiResult},
    middleware::{AuthContext, Caller},
    state::AppState,
};

const APP: &str = "tokencraft";
pub(super) const START: &str = "/v1/assets/import/storage-craft";
pub(super) const CALLBACK: &str = "/v1/assets/import/storage-craft/callback";
const MAX_SELECTION: usize = 20;
const JSON_LIMIT: usize = 64 * 1024;
static IMPORT_CAPACITY: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);

pub(super) struct Settings {
    origin: Url,
    console: Url,
    callback: Url,
    app_secret: String,
    http: Client,
    vault: SealedBytes,
}

impl Settings {
    pub(super) fn load(
        console: &str,
        session_secret: &str,
        hosted: bool,
    ) -> anyhow::Result<Option<Arc<Self>>> {
        let origin = std::env::var("TOKENCRAFT_STORAGE_CRAFT_ORIGIN").ok();
        let secret = std::env::var("TOKENCRAFT_STORAGE_CRAFT_APP_SECRET").ok();
        let access_id = std::env::var("TOKENCRAFT_STORAGE_CRAFT_ACCESS_CLIENT_ID").ok();
        let access_secret = std::env::var("TOKENCRAFT_STORAGE_CRAFT_ACCESS_CLIENT_SECRET").ok();
        if origin.is_none() && secret.is_none() && access_id.is_none() && access_secret.is_none() {
            return Ok(None);
        }
        let origin = parse_origin(
            &origin.ok_or_else(|| anyhow!("Storage Craft import requires an HTTPS origin"))?,
            hosted,
        )?;
        let console = parse_origin(console, hosted)?;
        ensure!(
            origin != console,
            "Storage Craft and TokenCraft must have different origins"
        );
        let app_secret = secret
            .filter(|value| handle(value))
            .ok_or_else(|| anyhow!("Storage Craft needs an independent 32-byte app secret"))?;
        ensure!(
            app_secret != session_secret,
            "Use an independent Storage Craft app secret"
        );
        let mut headers = HeaderMap::new();
        match (access_id, access_secret) {
            (None, None) => {}
            (Some(id), Some(secret)) if !id.is_empty() && !secret.is_empty() => {
                headers.insert(
                    "cf-access-client-id",
                    id.parse()
                        .map_err(|_| anyhow!("invalid Storage Craft Access client ID"))?,
                );
                let mut value: axum::http::HeaderValue = secret
                    .parse()
                    .map_err(|_| anyhow!("invalid Storage Craft Access client secret"))?;
                value.set_sensitive(true);
                headers.insert("cf-access-client-secret", value);
            }
            _ => return Err(anyhow!("Provide both Storage Craft Access client settings")),
        }
        let http = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .default_headers(headers)
            .connect_timeout(Duration::from_secs(5))
            .timeout(Duration::from_secs(15))
            .build()?;
        let root: [u8; 32] = Sha256::digest(session_secret).into();
        Ok(Some(Arc::new(Self {
            origin,
            callback: console.join(CALLBACK)?,
            console,
            app_secret,
            http,
            vault: SealedBytes::new(&root, b"tokencraft/storage-craft-picker/v1"),
        })))
    }

    fn endpoint(&self, path: &str) -> Url {
        self.origin.join(path).expect("static Storage Craft path")
    }
}

fn parse_origin(value: &str, hosted: bool) -> anyhow::Result<Url> {
    let url = Url::parse(value).map_err(|_| anyhow!("invalid Storage Craft or console origin"))?;
    let loopback = !hosted
        && url.scheme() == "http"
        && matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"));
    ensure!(
        (url.scheme() == "https" || loopback)
            && url.has_host()
            && url.path() == "/"
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "Storage Craft requires an HTTPS origin or an HTTP loopback origin in development",
    );
    Ok(url)
}

fn handle(value: &str) -> bool {
    value.len() == 43
        && URL_SAFE_NO_PAD
            .decode(value)
            .is_ok_and(|bytes| bytes.len() == 32)
}

fn random_handle() -> ApiResult<String> {
    let mut bytes = [0; 32];
    SystemRandom::new()
        .fill(&mut bytes)
        .map_err(|_| ApiError::Internal("could not start Storage Craft import".into()))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes))
}

fn binding(settings: &Settings, auth: &AuthContext, scope: RequestScope<'_>, flow: &str) -> String {
    format!(
        "{}/{}/{}/{}/{flow}",
        settings.origin,
        auth.session_id.as_str(),
        scope.account.as_str(),
        scope.project.as_str()
    ) + "/"
        + scope.client_ref.unwrap_or_default()
}

async fn identity_id<'e>(
    executor: impl sqlx::PgExecutor<'e>,
    auth: &AuthContext,
) -> ApiResult<String> {
    if auth.is_impersonation() {
        return Err(ApiError::Forbidden(
            "Use your own TokenCraft session to import from Storage Craft.".into(),
        ));
    }
    sso::artcraft_subject(executor, &auth.user.id)
        .await?
        .as_deref()
        .and_then(canonical_user_id)
        .ok_or_else(|| {
            ApiError::Forbidden(
                "Connect ArtCraft ID in TokenCraft settings to import from Storage Craft.".into(),
            )
        })
}

async fn project_access(
    state: &AppState,
    auth: &AuthContext,
    query: ScopeQuery,
) -> ApiResult<Access> {
    let access = access::resolve(
        state,
        GatewayCaller::Account(Caller::Session(auth.clone())),
        query,
        Permission::SubmitRequests,
    )
    .await?;
    if !access.can_read_requests {
        return Err(ApiError::Forbidden(
            "Storage Craft import requires access to the project's input assets.".into(),
        ));
    }
    Ok(access)
}

#[derive(Serialize, ToSchema)]
pub(super) struct PickerStart {
    authorization_url: String,
}

#[utoipa::path(
    post, path = "/v1/assets/import/storage-craft", operation_id = "startStorageCraftAssetImport", tag = "media",
    summary = "Open the Storage Craft picker for a project",
    description = "Creates a single-use picker attempt for a browser session. Requires a linked ArtCraft ID and permission to submit and read requests in the project.",
    security(("session_cookie" = [])),
    params(ScopeQuery, ("X-TokenCraft-Client-Ref" = Option<String>, Header, description = "Authorized client reference.")),
    responses((status = 200, body = PickerStart, description = "Storage Craft consent URL."),
        (status = "default", response = super::RequestErrorResponse))
)]
pub(super) async fn start(
    State(state): State<AppState>,
    Extension(settings): Extension<Option<Arc<Settings>>>,
    auth: AuthContext,
    Query(query): Query<ScopeQuery>,
    headers: HeaderMap,
) -> ApiResult<Json<PickerStart>> {
    let settings = settings
        .ok_or_else(|| ApiError::NotFound("Storage Craft import is unavailable.".into()))?;
    if single_header(&headers, ORIGIN.as_str())?
        != Some(settings.console.origin().ascii_serialization().as_str())
    {
        return Err(ApiError::Forbidden(
            "Start the import from the TokenCraft console.".into(),
        ));
    }
    identity_id(&state.pool, &auth).await?;
    let access = project_access(&state, &auth, query).await?;
    let scope = access.for_client(single_header(&headers, CLIENT_REF)?)?;
    let flow = random_handle()?;
    let verifier = random_handle()?;
    let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(&verifier));
    let sealed = settings
        .vault
        .seal(
            &binding(&settings, &auth, scope, &flow),
            verifier.into_bytes(),
        )
        .ok_or_else(|| {
            ApiError::Internal("could not seal the Storage Craft picker attempt".into())
        })?;
    storage_craft_imports::save(
        &state.pool,
        &auth.session_id,
        &Sha256::digest(&flow),
        scope,
        &sealed,
    )
    .await?;
    let mut picker = settings.endpoint("/connect");
    picker.query_pairs_mut().extend_pairs([
        ("app", APP),
        ("redirect", settings.callback.as_str()),
        ("intent", "pick"),
        ("state", &flow),
        ("challenge", &challenge),
    ]);
    Ok(Json(PickerStart {
        authorization_url: picker.into(),
    }))
}

#[derive(Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub(super) struct PickerCallback {
    state: String,
    code: Option<String>,
    error: Option<String>,
}

#[utoipa::path(
    get, path = "/v1/assets/import/storage-craft/callback", operation_id = "completeStorageCraftAssetImport", tag = "media",
    summary = "Import the approved Storage Craft selection",
    description = "Exchanges a single-use picker code on the original browser session. Imports at most 16 MiB total, with all assets committed in one transaction.",
    security(("session_cookie" = [])),
    params(PickerCallback),
    responses((status = 303, description = "Return to the TokenCraft input asset library."),
        (status = "default", response = super::RequestErrorResponse))
)]
pub(super) async fn complete(
    State(state): State<AppState>,
    Extension(settings): Extension<Option<Arc<Settings>>>,
    Extension(runtime): Extension<Option<Arc<ProviderRuntime>>>,
    auth: Result<AuthContext, ApiError>,
    Query(query): Query<PickerCallback>,
) -> ApiResult<Response> {
    let settings = settings
        .ok_or_else(|| ApiError::NotFound("Storage Craft import is unavailable.".into()))?;
    let mut destination = settings
        .console
        .join("/dashboard/requests/library")
        .expect("static library path");
    destination
        .query_pairs_mut()
        .append_pair("library_view", "inputs");
    let Ok(auth) = auth else {
        return Ok(result(destination, "expired"));
    };
    if auth.is_impersonation() || !handle(&query.state) {
        return Ok(result(destination, "expired"));
    }
    let Some(attempt) =
        storage_craft_imports::take(&state.pool, &auth.session_id, &Sha256::digest(&query.state))
            .await?
    else {
        return Ok(result(destination, "expired"));
    };
    destination
        .path_segments_mut()
        .expect("console URL has path segments")
        .clear()
        .extend(["dashboard", &attempt.account_id, "requests", "library"]);
    destination
        .query_pairs_mut()
        .append_pair("project_id", &attempt.project_id);
    if query.error.as_deref() == Some("access_denied") && query.code.is_none() {
        return Ok(result(destination, "cancelled"));
    }
    let Some(code) = query.code.filter(|code| {
        query.error.is_none() && code.strip_prefix("pick_code_").is_some_and(handle)
    }) else {
        return Ok(result(destination, "expired"));
    };
    let Some(runtime) = runtime else {
        return Ok(result(destination, "unavailable"));
    };
    let Ok(_permit) = IMPORT_CAPACITY.try_acquire() else {
        return Ok(result(destination, "busy"));
    };
    let project = ScopeQuery {
        account_id: Some(attempt.account_id),
        project_id: Some(attempt.project_id),
    };
    let input = Import {
        state: &state,
        settings: &settings,
        runtime: &runtime,
        auth: &auth,
    };
    let import = input.commit(
        project,
        attempt.client_ref.as_deref(),
        &query.state,
        &attempt.sealed_verifier,
        &code,
    );
    let status = match tokio::time::timeout(Duration::from_secs(75), import).await {
        Ok(Ok(())) => "complete",
        Ok(Err(ImportError::Identity)) => "different_identity",
        Ok(Err(ImportError::Selection)) => "unsupported_selection",
        Ok(Err(ImportError::Unavailable)) => "unavailable",
        Err(_) => "unavailable",
    };
    Ok(result(destination, status))
}

fn result(mut url: Url, status: &str) -> Response {
    url.query_pairs_mut().append_pair("storage_import", status);
    (
        [
            (CACHE_CONTROL, "no-store"),
            (REFERRER_POLICY, "no-referrer"),
        ],
        Redirect::to(url.as_str()),
    )
        .into_response()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Grant {
    access_token: String,
    craft_user_id: Option<String>,
    expires_at: DateTime<Utc>,
    scope: String,
}

#[derive(Deserialize)]
struct Selection {
    items: Vec<SelectedFile>,
}

#[derive(Deserialize)]
struct SelectedFile {
    id: String,
    mime: String,
    size: usize,
}

#[derive(Debug)]
enum ImportError {
    Identity,
    Selection,
    Unavailable,
}

impl From<ApiError> for ImportError {
    fn from(_: ApiError) -> Self {
        Self::Unavailable
    }
}

impl From<sqlx::Error> for ImportError {
    fn from(_: sqlx::Error) -> Self {
        Self::Unavailable
    }
}

async fn read_bounded(
    mut response: reqwest::Response,
    maximum: usize,
) -> Result<Vec<u8>, ImportError> {
    let invalid = || ImportError::Unavailable;
    if !response.status().is_success()
        || response
            .content_length()
            .is_some_and(|size| size > maximum as u64)
    {
        return Err(invalid());
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| invalid())? {
        if chunk.len() > maximum - bytes.len() {
            return Err(invalid());
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

async fn storage_json<T: DeserializeOwned>(response: reqwest::Response) -> Result<T, ImportError> {
    let bytes = read_bounded(response, JSON_LIMIT).await?;
    serde_json::from_slice(&bytes).map_err(|_| ImportError::Unavailable)
}

fn validate_selection(files: &[SelectedFile]) -> Result<(), ImportError> {
    if files.is_empty() || files.len() > MAX_SELECTION {
        return Err(ImportError::Selection);
    }
    let mut total = 0;
    let mut ids = std::collections::HashSet::new();
    for file in files {
        if file.size == 0
            || file.size > MAX_UPLOAD_BYTES - total
            || !upload_type(&file.mime)
            || id_core::encode_uuid("usr", &file.id).is_none()
            || !ids.insert(file.id.to_ascii_lowercase())
        {
            return Err(ImportError::Selection);
        }
        total += file.size;
    }
    Ok(())
}

struct Import<'a> {
    state: &'a AppState,
    settings: &'a Settings,
    runtime: &'a ProviderRuntime,
    auth: &'a AuthContext,
}

impl Import<'_> {
    async fn commit(
        &self,
        project: ScopeQuery,
        client: Option<&str>,
        flow: &str,
        sealed: &[u8],
        code: &str,
    ) -> Result<(), ImportError> {
        let subject = identity_id(&self.state.pool, self.auth)
            .await
            .map_err(|_| ImportError::Identity)?;
        let access = project_access(self.state, self.auth, project).await?;
        let scope = access.for_client(client)?;
        let settings = self.settings;
        let verifier = settings
            .vault
            .open(&binding(settings, self.auth, scope, flow), sealed)
            .and_then(|bytes| String::from_utf8(bytes).ok())
            .filter(|value| handle(value))
            .ok_or(ImportError::Unavailable)?;
        let response = settings.http.post(settings.endpoint("/v1/app/token")).bearer_auth(&settings.app_secret)
            .json(&serde_json::json!({
                "app": APP, "redirect": settings.callback.as_str(), "code": code, "verifier": verifier, "intent": "pick",
            })).send().await.map_err(|_| ImportError::Unavailable)?;
        let grant: Grant = storage_json(response).await?;
        if grant.craft_user_id.as_deref() != Some(subject.as_str()) {
            return Err(ImportError::Identity);
        }
        if grant.scope != "files.import"
            || grant.expires_at <= Utc::now()
            || !grant
                .access_token
                .strip_prefix("pick_token_")
                .is_some_and(handle)
        {
            return Err(ImportError::Unavailable);
        }
        let response = settings
            .http
            .get(settings.endpoint("/v1/imports"))
            .bearer_auth(&grant.access_token)
            .send()
            .await
            .map_err(|_| ImportError::Unavailable)?;
        let selection: Selection = storage_json(response).await?;
        validate_selection(&selection.items)?;

        let mut prepared = Vec::with_capacity(selection.items.len());
        for file in selection.items {
            let url = settings.endpoint(&format!("/v1/imports/{}/content", file.id));
            let response = settings
                .http
                .get(url)
                .bearer_auth(&grant.access_token)
                .send()
                .await
                .map_err(|_| ImportError::Unavailable)?;
            let bytes = read_bounded(response, file.size).await?;
            if bytes.len() != file.size {
                return Err(ImportError::Unavailable);
            }
            let checksum = digest(&bytes);
            let asset = prepare_upload(
                self.runtime,
                scope,
                &file.mime,
                checksum,
                Bytes::from(bytes),
            )
            .await
            .map_err(|error| match error {
                ApiError::BadRequest(_) => ImportError::Selection,
                _ => ImportError::Unavailable,
            })?;
            prepared.push(asset);
        }
        let mut tx = self.state.pool.begin().await?;
        access.lock_mutation_subject(&mut tx).await?;
        access.lock_submission_authority(&mut tx).await?;
        access.lock_request_read_authority(&mut tx).await?;
        if identity_id(&mut *tx, self.auth)
            .await
            .map_err(|_| ImportError::Identity)?
            != subject
        {
            return Err(ImportError::Identity);
        }
        for asset in prepared {
            asset.save(&mut tx, scope).await?;
        }
        tx.commit().await?;
        Ok(())
    }
}
