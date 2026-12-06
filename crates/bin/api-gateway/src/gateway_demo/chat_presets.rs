pub(super) mod management;

use axum::{
    extract::{DefaultBodyLimit, Path, Query, State},
    http::{HeaderMap, StatusCode},
    routing::{get as route_get, post},
    Json, Router,
};
use chrono::{DateTime, Utc};
use db_queries::{
    account_audit_logs::{self, NewAccountAuditLog},
    gateway_chat_presets::{self, NewVersion, PresetVersion},
    gateway_requests::RequestScope,
};
use enums::AuditEvent;
use ids::{GatewayManagementKeyId, UserId};
use serde::{Deserialize, Serialize};
use utoipa::{IntoParams, ToSchema};

use super::{
    access::{self, Access, GatewayCaller, Permission, ReadRecheck, ScopeQuery},
    catalog::{reserved_model_id, valid_identifier},
    chat::presets::{decode_provider, normalize_models, PresetProviderRouting},
    chat_input::ChatOptions,
    credential_budgets::direct_session,
    projects::{managed_project, OrganizationQuery},
    read_capacity::scope_read,
    write_capacity::WriteKind,
};
use crate::{
    error::{ApiError, ApiResult},
    middleware::AuthContext,
    state::AppState,
};

const PAGE_SIZE: usize = 25;
const MAX_SYSTEM_MESSAGE_BYTES: usize = 4096;
const MAX_BODY_BYTES: usize = 32 * 1024;

pub(super) fn router() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/projects/:project/presets",
            route_get(list)
                .post(create)
                .layer(DefaultBodyLimit::max(MAX_BODY_BYTES)),
        )
        .route(
            "/v1/projects/:project/presets/:slug",
            route_get(get)
                .put(update)
                .layer(DefaultBodyLimit::max(MAX_BODY_BYTES)),
        )
        .route(
            "/v1/projects/:project/presets/:slug/versions",
            route_get(list_versions),
        )
        .route(
            "/v1/projects/:project/presets/:slug/versions/:revision",
            route_get(get_version),
        )
        .route(
            "/v1/projects/:project/presets/:slug/versions/:revision/restore",
            post(restore_version).layer(DefaultBodyLimit::max(1024)),
        )
        .merge(management::router())
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct ReadQuery {
    /// Required for browser sessions. Optional for bearer keys already scoped to an account.
    account_id: Option<String>,
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct ListQuery {
    /// Required for browser sessions. Optional for bearer keys already scoped to an account.
    account_id: Option<String>,
    /// The previous page's next_after slug.
    after: Option<String>,
}

#[derive(Deserialize, IntoParams)]
#[serde(deny_unknown_fields)]
#[into_params(parameter_in = Query)]
pub(super) struct VersionsQuery {
    /// Required for browser sessions. Optional for bearer keys already scoped to an account.
    account_id: Option<String>,
    /// The previous page's next_before revision.
    before: Option<i64>,
}

#[derive(Deserialize, Serialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ChatPresetConfig)]
pub(super) struct Config {
    /// TokenCraft catalog model alias.
    #[schema(
        min_length = 1,
        max_length = 64,
        pattern = "^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$"
    )]
    model: String,
    /// Additional concrete catalog aliases, attempted in order after the primary model.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[schema(max_items = 3)]
    fallback_models: Vec<String>,
    /// Saved provider controls apply to every model in the chain.
    #[serde(skip_serializing_if = "Option::is_none")]
    provider: Option<PresetProviderRouting>,
    /// Shared system instructions up to 4096 UTF-8 bytes.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(min_length = 1, max_length = 4096)]
    system_message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(minimum = 0, maximum = 2)]
    temperature: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schema(minimum = 0, maximum = 1)]
    top_p: Option<f64>,
}

impl Config {
    fn validate(&mut self) -> ApiResult<()> {
        if !valid_identifier(&self.model) {
            return Err(ApiError::BadRequest(
                "invalid chat preset model alias".into(),
            ));
        }
        if self.system_message.as_deref().is_some_and(|message| {
            message.trim().is_empty()
                || message.len() > MAX_SYSTEM_MESSAGE_BYTES
                || message.contains('\0')
        }) {
            return Err(ApiError::BadRequest(
                "system_message must be nonblank text of at most 4096 UTF-8 bytes".into(),
            ));
        }
        let options = ChatOptions {
            temperature: self.temperature,
            top_p: self.top_p,
            ..Default::default()
        };
        if let Some(field) = options.invalid_parameter() {
            return Err(ApiError::BadRequest(format!("invalid chat preset {field}")));
        }
        if let Some(provider) = &self.provider {
            if reserved_model_id(&self.model) {
                return Err(ApiError::BadRequest("saved provider rules require a concrete model alias".into()));
            }
            provider.validate()?;
        }
        self.fallback_models = normalize_models(&mut self.model, std::mem::take(&mut self.fallback_models))
            .map_err(|_| ApiError::BadRequest("supply a primary model and up to three distinct concrete fallback aliases".into()))?;
        Ok(())
    }
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ChatPresetCreate)]
pub(super) struct Create {
    #[schema(min_length = 1, max_length = 48, pattern = "^[a-z0-9]+(-[a-z0-9]+)*$")]
    slug: String,
    config: Config,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ChatPresetUpdate)]
pub(super) struct Update {
    #[schema(minimum = 1)]
    expected_revision: i64,
    config: Config,
}

#[derive(Deserialize, ToSchema)]
#[serde(deny_unknown_fields)]
#[schema(as = ChatPresetRestore)]
pub(super) struct Restore {
    /// The current revision reviewed by the administrator before restoring.
    #[schema(minimum = 2)]
    expected_revision: i64,
}

#[derive(Serialize, ToSchema)]
#[schema(as = ChatPreset)]
pub(super) struct Preset {
    slug: String,
    revision: i64,
    config: Config,
    created_at: DateTime<Utc>,
}

impl TryFrom<PresetVersion> for Preset {
    type Error = ApiError;

    fn try_from(row: PresetVersion) -> ApiResult<Self> {
        Ok(Self {
            slug: row.slug,
            revision: row.revision,
            config: Config {
                model: row.model,
                fallback_models: row.fallback_models,
                provider: decode_provider(row.provider_routing)?,
                system_message: row.system_message,
                temperature: row.temperature,
                top_p: row.top_p,
            },
            created_at: row.created_at,
        })
    }
}

#[derive(Serialize, ToSchema)]
#[schema(as = ChatPresetPage)]
pub(super) struct PresetPage {
    presets: Vec<Preset>,
    next_after: Option<String>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = ChatPresetVersionPage)]
pub(super) struct VersionPage {
    versions: Vec<Preset>,
    next_before: Option<i64>,
}

#[derive(Serialize, ToSchema)]
#[schema(as = ChatPresetRestoreReceipt)]
pub(super) struct RestoreReceipt {
    /// The immutable revision created by the restore, also returned on replay.
    preset: Preset,
    restored_from_revision: i64,
    /// The current revision at the time of this response. It may be newer on replay.
    current_revision: i64,
}

#[utoipa::path(
    get, path = "/v1/projects/{project}/presets", operation_id = "listProjectChatPresets", tag = "native",
    security(("session_cookie" = []), ("project_api_key" = []), ("api_key" = [])),
    params(("project" = String, Path, description = "Project ID."), ListQuery),
    responses((status = 200, description = "Latest revision of each chat preset in slug order.", body = PresetPage),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn list(
    State(state): State<AppState>,
    caller: GatewayCaller,
    headers: HeaderMap,
    Path(project): Path<String>,
    Query(query): Query<ListQuery>,
) -> ApiResult<Json<PresetPage>> {
    let access = reader(&state, caller, project, query.account_id).await?;
    let scope = access.scope();
    let page = load_page(&state, scope, query.after.as_deref()).await?;
    ReadRecheck { state: &state, headers }.confirm(scope, Permission::ReadRequests).await?;
    Ok(Json(page))
}

async fn load_page(state: &AppState, scope: RequestScope<'_>, after: Option<&str>) -> ApiResult<PresetPage> {
    if let Some(after) = after {
        check_slug(after)?;
    }
    let rows = scope_read(&state.pool, async |connection| {
        Ok(gateway_chat_presets::list(
            connection,
            scope,
            after,
            (PAGE_SIZE + 1) as i64,
        )
        .await?)
    })
    .await?;
    let next_after = (rows.len() > PAGE_SIZE).then(|| rows[PAGE_SIZE - 1].slug.clone());
    Ok(PresetPage {
        presets: rows.into_iter().take(PAGE_SIZE).map(Preset::try_from).collect::<ApiResult<_>>()?,
        next_after,
    })
}

#[utoipa::path(
    post, path = "/v1/projects/{project}/presets", operation_id = "createProjectChatPreset", tag = "native",
    security(("session_cookie" = [])),
    params(("project" = String, Path, description = "Project ID."), ("account_id" = String, Query, description = "Organization account ID.")),
    request_body = Create,
    responses((status = 201, description = "Created chat preset revision 1.", body = Preset),
        (status = 409, description = "A chat preset with this slug already exists."),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn create(
    State(state): State<AppState>,
    auth: AuthContext,
    Path(project): Path<String>,
    Query(query): Query<OrganizationQuery>,
    Json(input): Json<Create>,
) -> ApiResult<(StatusCode, Json<Preset>)> {
    let row = save(
        &state,
        &auth,
        &query,
        &project,
        &input.slug,
        0,
        input.config,
    )
    .await?;
    Ok((StatusCode::CREATED, Json(row)))
}

#[utoipa::path(
    get, path = "/v1/projects/{project}/presets/{slug}", operation_id = "getProjectChatPreset", tag = "native",
    security(("session_cookie" = []), ("project_api_key" = []), ("api_key" = [])),
    params(("project" = String, Path, description = "Project ID."), ("slug" = String, Path, description = "Chat preset slug."), ReadQuery),
    responses((status = 200, description = "Latest chat preset revision.", body = Preset),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn get(
    State(state): State<AppState>,
    caller: GatewayCaller,
    headers: HeaderMap,
    Path((project, slug)): Path<(String, String)>,
    Query(query): Query<ReadQuery>,
) -> ApiResult<Json<Preset>> {
    let access = reader(&state, caller, project, query.account_id).await?;
    read_version(&state, headers, access.scope(), &slug, None).await
}

#[utoipa::path(
    put, path = "/v1/projects/{project}/presets/{slug}", operation_id = "updateProjectChatPreset", tag = "native",
    security(("session_cookie" = [])),
    params(("project" = String, Path, description = "Project ID."), ("slug" = String, Path, description = "Chat preset slug."),
        ("account_id" = String, Query, description = "Organization account ID.")),
    request_body = Update,
    responses((status = 200, description = "New chat preset revision.", body = Preset),
        (status = 409, description = "The preset revision changed."),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn update(
    State(state): State<AppState>,
    auth: AuthContext,
    Path((project, slug)): Path<(String, String)>,
    Query(query): Query<OrganizationQuery>,
    Json(input): Json<Update>,
) -> ApiResult<Json<Preset>> {
    if !(1..i64::MAX).contains(&input.expected_revision) {
        return Err(ApiError::BadRequest(
            "invalid expected chat preset revision".into(),
        ));
    }
    Ok(Json(
        save(
            &state,
            &auth,
            &query,
            &project,
            &slug,
            input.expected_revision,
            input.config,
        )
        .await?,
    ))
}

#[utoipa::path(
    get, path = "/v1/projects/{project}/presets/{slug}/versions", operation_id = "listProjectChatPresetVersions", tag = "native",
    security(("session_cookie" = []), ("project_api_key" = []), ("api_key" = [])),
    params(("project" = String, Path, description = "Project ID."), ("slug" = String, Path, description = "Chat preset slug."), VersionsQuery),
    responses((status = 200, description = "Immutable chat preset revisions in newest-first order.", body = VersionPage),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn list_versions(
    State(state): State<AppState>,
    caller: GatewayCaller,
    headers: HeaderMap,
    Path((project, slug)): Path<(String, String)>,
    Query(query): Query<VersionsQuery>,
) -> ApiResult<Json<VersionPage>> {
    let access = reader(&state, caller, project, query.account_id).await?;
    let scope = access.scope();
    let page = load_versions(&state, scope, &slug, query.before).await?;
    ReadRecheck { state: &state, headers }.confirm(scope, Permission::ReadRequests).await?;
    Ok(Json(page.ok_or_else(missing)?))
}

async fn load_versions(
    state: &AppState, scope: RequestScope<'_>, slug: &str, before: Option<i64>,
) -> ApiResult<Option<VersionPage>> {
    check_slug(slug)?;
    if before.is_some_and(|before| before < 1) {
        return Err(ApiError::BadRequest(
            "invalid chat preset revision cursor".into(),
        ));
    }
    let rows = scope_read(&state.pool, async |connection| {
        let rows = gateway_chat_presets::versions(
            &mut *connection,
            scope,
            slug,
            before,
            (PAGE_SIZE + 1) as i64,
        )
        .await?;
        if rows.is_empty()
            && gateway_chat_presets::get(connection, scope, slug, None)
                .await?
                .is_none()
        {
            return Ok(None);
        }
        Ok(Some(rows))
    })
    .await?;
    let Some(rows) = rows else { return Ok(None) };
    let next_before = (rows.len() > PAGE_SIZE).then(|| rows[PAGE_SIZE - 1].revision);
    Ok(Some(VersionPage {
        versions: rows.into_iter().take(PAGE_SIZE).map(Preset::try_from).collect::<ApiResult<_>>()?,
        next_before,
    }))
}

#[utoipa::path(
    get, path = "/v1/projects/{project}/presets/{slug}/versions/{revision}", operation_id = "getProjectChatPresetVersion", tag = "native",
    security(("session_cookie" = []), ("project_api_key" = []), ("api_key" = [])),
    params(("project" = String, Path, description = "Project ID."), ("slug" = String, Path, description = "Chat preset slug."),
        ("revision" = i64, Path, description = "Exact immutable revision."), ReadQuery),
    responses((status = 200, description = "Exact chat preset revision.", body = Preset),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn get_version(
    State(state): State<AppState>,
    caller: GatewayCaller,
    headers: HeaderMap,
    Path((project, slug, revision)): Path<(String, String, i64)>,
    Query(query): Query<ReadQuery>,
) -> ApiResult<Json<Preset>> {
    let access = reader(&state, caller, project, query.account_id).await?;
    read_version(&state, headers, access.scope(), &slug, Some(revision)).await
}

#[utoipa::path(
    post, path = "/v1/projects/{project}/presets/{slug}/versions/{revision}/restore", operation_id = "restoreProjectChatPreset", tag = "native",
    summary = "Publish an earlier chat preset configuration as a new current revision",
    security(("session_cookie" = [])),
    params(("project" = String, Path, description = "Project ID."), ("slug" = String, Path, description = "Chat preset slug."),
        ("revision" = i64, Path, description = "Earlier immutable revision to copy."),
        ("account_id" = String, Query, description = "Organization account ID.")),
    request_body = Restore,
    responses((status = 201, description = "Restored as a new revision.", body = RestoreReceipt),
        (status = 200, description = "The original immutable receipt for this administrator's same restore.", body = RestoreReceipt),
        (status = 409, description = "The current revision does not match the one reviewed."),
        (status = "default", response = super::RequestErrorResponse)),
)]
pub(super) async fn restore_version(
    State(state): State<AppState>, auth: AuthContext, headers: HeaderMap,
    Path((project, slug, source)): Path<(String, String, i64)>, Query(query): Query<OrganizationQuery>,
    Json(input): Json<Restore>,
) -> ApiResult<(StatusCode, Json<RestoreReceipt>)> {
    direct_session(&auth, &headers)?;
    check_slug(&slug)?;
    let expected = input.expected_revision;
    if source < 1 || source >= expected || expected == i64::MAX {
        return Err(ApiError::BadRequest("restore requires an earlier chat preset revision and a valid current revision".into()));
    }
    let (account, project) = managed_project(&state, &auth, &query, &project).await?;
    let scope = RequestScope { account: &account, project: &project.id, client_ref: None };
    let kind = WriteKind::ContentMutation;
    let mut write = kind.begin(&state.pool, &account).await?;
    let tx = write.transaction();
    let result = async {
        access::lock_browser_subject(tx, &auth, &account).await?;
        access::lock_browser_account_admin(tx, &auth, &account).await?;
        access::lock_browser_project(tx, &auth, scope).await?;
        let author = &auth.user.id;
        let (row, status) = if let Some(saved) = gateway_chat_presets::restore(&mut **tx, scope, &slug, expected, source, author).await? {
            account_audit_logs::create_account_audit_log(&mut **tx, NewAccountAuditLog {
                account_id: &account, event: AuditEvent::GatewayChatPresetRestored,
                actor_user_id: Some(author), user_id: None, target_type: Some("gateway_chat_preset"), target_id: Some(&slug),
                data: Some(serde_json::json!({ "project_id": scope.project, "revision": saved.revision,
                    "restored_from_revision": source, "expected_revision": expected })), ip: None,
            }).await?;
            (saved, StatusCode::CREATED)
        } else if let Some(restored) = gateway_chat_presets::restored(&mut **tx, scope, &slug, expected + 1, source, author).await? {
            (restored, StatusCode::OK)
        } else {
            if gateway_chat_presets::get(&mut **tx, scope, &slug, Some(source)).await?.is_none() {
                return Err(missing());
            }
            return Err(ApiError::Conflict("chat preset changed; reload its current revision before restoring".into()));
        };
        let current_revision = if status == StatusCode::CREATED {
            row.revision
        } else {
            gateway_chat_presets::get(&mut **tx, scope, &slug, None).await?.ok_or_else(missing)?.revision
        };
        Ok((status, Json(RestoreReceipt { preset: row.try_into()?, restored_from_revision: source, current_revision })))
    }.await.map_err(|error| kind.backpressure(error))?;
    write.commit().await?;
    Ok(result)
}

async fn reader(
    state: &AppState,
    caller: GatewayCaller,
    project: String,
    account_id: Option<String>,
) -> ApiResult<Access> {
    let access = access::resolve(
        state,
        caller,
        ScopeQuery {
            account_id,
            project_id: Some(project),
        },
        Permission::ReadRequests,
    )
    .await?;
    if access.scope().client_ref.is_some() {
        return Err(ApiError::Forbidden(
            "chat presets require access without a client binding".into(),
        ));
    }
    Ok(access)
}

async fn read_version(
    state: &AppState,
    headers: HeaderMap,
    scope: RequestScope<'_>,
    slug: &str,
    revision: Option<i64>,
) -> ApiResult<Json<Preset>> {
    let row = load_version(state, scope, slug, revision).await?;
    ReadRecheck { state, headers }.confirm(scope, Permission::ReadRequests).await?;
    Ok(Json(row.ok_or_else(missing)?))
}

async fn load_version(
    state: &AppState, scope: RequestScope<'_>, slug: &str, revision: Option<i64>,
) -> ApiResult<Option<Preset>> {
    if revision.is_some_and(|value| value < 1) {
        return Err(ApiError::BadRequest("invalid chat preset revision".into()));
    }
    check_slug(slug)?;
    let row = scope_read(&state.pool, async |connection| {
        Ok(gateway_chat_presets::get(connection, scope, slug, revision).await?)
    })
    .await?;
    row.map(Preset::try_from).transpose()
}

async fn save(
    state: &AppState,
    auth: &AuthContext,
    query: &OrganizationQuery,
    project: &str,
    slug: &str,
    expected_revision: i64,
    config: Config,
) -> ApiResult<Preset> {
    let (account, project) = managed_project(state, auth, query, project).await?;
    let scope = RequestScope {
        account: &account,
        project: &project.id,
        client_ref: None,
    };
    let mut tx = state
        .pool
        .begin_with("BEGIN ISOLATION LEVEL READ COMMITTED")
        .await?;
    access::lock_browser_subject(&mut tx, auth, &account).await?;
    access::lock_browser_account_admin(&mut tx, auth, &account).await?;
    let preset = append_version(&mut tx, scope, Author::User(&auth.user.id), slug, expected_revision, config).await?;
    tx.commit().await?;
    Ok(preset)
}

enum Author<'a> {
    User(&'a UserId),
    ManagementKey(&'a GatewayManagementKeyId),
}

async fn append_version(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>, scope: RequestScope<'_>, author: Author<'_>,
    slug: &str, expected_revision: i64, mut config: Config,
) -> ApiResult<Preset> {
    check_slug(slug)?;
    config.validate()?;
    let provider_routing = config.provider.as_ref().map(serde_json::to_value).transpose()
        .map_err(|_| ApiError::Internal("could not encode chat preset provider rules".into()))?;
    let (user, key, author_id) = match author {
        Author::User(user) => (Some(user), None, user.as_str()),
        Author::ManagementKey(key) => (None, Some(key), key.as_str()),
    };
    let saved = gateway_chat_presets::append(
        &mut **tx,
        scope,
        NewVersion {
            slug,
            expected_revision,
            model: &config.model,
            fallback_models: &config.fallback_models,
            provider_routing: provider_routing.as_ref(),
            system_message: config.system_message.as_deref(),
            temperature: config.temperature,
            top_p: config.top_p,
            created_by: author_id,
        },
    )
    .await?;
    let Some(saved) = saved else {
        if expected_revision == 0 {
            return Err(ApiError::Conflict("chat preset already exists".into()));
        }
        if gateway_chat_presets::get(&mut **tx, scope, slug, None)
            .await?
            .is_none()
        {
            return Err(missing());
        }
        return Err(ApiError::Conflict(
            "chat preset changed; reload its current revision".into(),
        ));
    };
    account_audit_logs::create_account_audit_log(&mut **tx, NewAccountAuditLog {
        account_id: scope.account, event: AuditEvent::GatewayChatPresetChanged,
        actor_user_id: user, user_id: None, target_type: Some("gateway_chat_preset"), target_id: Some(slug),
        data: Some(serde_json::json!({
            "project_id": scope.project, "revision": saved.revision,
            "source": if key.is_some() { "management_key" } else { "session" },
            "management_key_id": key,
        })),
        ip: None,
    }).await?;
    saved.try_into()
}

pub(super) fn valid_slug(slug: &str) -> bool {
    slug.len() <= 48
        && slug.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        })
}

fn check_slug(slug: &str) -> ApiResult<()> {
    if !valid_slug(slug) {
        return Err(ApiError::BadRequest("chat preset slug must use 1–48 lowercase letters or digits separated by single hyphens".into()));
    }
    Ok(())
}

fn missing() -> ApiError {
    ApiError::NotFound("chat preset not found".into())
}

#[cfg(test)]
mod tests;
